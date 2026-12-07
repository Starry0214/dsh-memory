/**
 * src/dream-capacity-guard.js —— [4.5.55] Dream 容量治理机械硬约束闭环
 *
 * 将原本仅写在系统提示词里的软约束转为代码级硬闸，覆盖 4 个闭环环节：
 *   1) 稳定层写入硬闸（checkStableLayerBudget）：同时校验字符上限与 UTF-8 字节上限（防 4574B→4891B 写穿 4608B）；
 *   2) 超限主题 append 硬闸（checkTopicAppendQuota）：非 index 档超限主题禁止继续纯 append（先拆/压缩后写）；
 *   3) 结算兜底自动分片（enforceOverlimitFallbackSplits）：LLM 未拆清时按安全切分点启发式自动 splitTopic（上限 2 个/轮，跳过 index 档与不可拆主题防死循环）；
 *   4) Dream 写入自动去重取代（findSupersedeCandidate / runDreamAutoSupersede）：本地词面预筛 + ④maintenanceLlm 判定同一事实 → 自动 supersedeSentence 写 supersedes_id 审计链。
 */
import * as cloudLlm from "../memtopic/src/cloud-llm-assist.mjs";

export const DEFAULT_CAPACITY_CFG = Object.freeze({
  mainLimit: 9000,
  detailLimit: 40000,
  indexLimit: 200000,
  stableCharLimits: Object.freeze({ "global.md": 3000, "index.md": 2000 }),
  stableByteLimits: Object.freeze({ "global.md": 4608, "index.md": 4608 }),
  maxAutoSplitsPerRound: 2,
  maxSplitsPerTopicPerRound: 2,
  fallbackRatioTrigger: 1.5,
  fallbackStuckTrigger: 2,
  minSentencesForSplit: 4,
  supersedeTimeoutMs: 5000,
  supersedeMaxChecksPerPatch: 3,
  supersedeContextMaxChars: 5000,
  supersedeFullTopicThreshold: 3500,
});

const INDEX_NAME_RE = /(?:字面量|系统|全局|历史|总)?索引(?:汇总|目录|卷\d*)?$|目录$|清单$|明细\d+$|精确字面量|卷\d+$/i;
const NOTE_NAME_RE = /^笔记·/;
const BOUNDARY_LINE_RE = /^(\s*#+\s|\s*[-*]\s*\d{4}-\d{2}-\d{2}|\s*\[\d{4}-\d{2}-\d{2}\])/;

export function classifyTopicTier(topic, level = "") {
  const name = String((topic && topic.name) || "");
  if (String(level || "").toLowerCase() === "index" || INDEX_NAME_RE.test(name)) return "index";
  if (NOTE_NAME_RE.test(name)) return "note";
  if (level === "detail") return "detail";
  return "main";
}

export function tierLimitOf(tier, cfg = DEFAULT_CAPACITY_CFG) {
  if (tier === "index") return cfg.indexLimit;
  if (tier === "detail" || tier === "note") return cfg.detailLimit;
  return cfg.mainLimit;
}

/**
 * ① 稳定层（global.md / index.md）写入硬闸：
 *   - 终文必须同时满足 chars <= CHAR_LIMIT 且 utf8Bytes <= SIZE_WARN（4608B）；
 *   - 若原文件已超限，本次修改必须实现「净缩减」（bytes < prevBytes 且 chars <= prevChars），否则机械拒写。
 */
export function checkStableLayerBudget(rel, prevText, nextText, cfg = DEFAULT_CAPACITY_CFG) {
  const key = String(rel || "").replace(/^\/+/, "");
  const charLim = cfg.stableCharLimits[key];
  const byteLim = cfg.stableByteLimits[key];
  if (!charLim && !byteLim) return { ok: true };
  const prev = String(prevText || "");
  const next = String(nextText || "");
  const prevChars = prev.length;
  const nextChars = next.length;
  const prevBytes = Buffer.byteLength(prev, "utf8");
  const nextBytes = Buffer.byteLength(next, "utf8");

  const overChars = charLim && nextChars > charLim;
  const overBytes = byteLim && nextBytes > byteLim;
  if (!overChars && !overBytes) return { ok: true, prevChars, nextChars, prevBytes, nextBytes };

  const wasOver = (charLim && prevChars > charLim) || (byteLim && prevBytes > byteLim);
  // 若原文件已超限且本轮在净压缩，允许逐步收敛；严禁变胖或原地踏步
  if (wasOver && nextBytes < prevBytes && nextChars <= prevChars) {
    return { ok: true, shrinking: true, prevChars, nextChars, prevBytes, nextBytes };
  }
  const reasons = [];
  if (overChars) reasons.push(`字符 ${nextChars} > 上限 ${charLim}`);
  if (overBytes) reasons.push(`UTF-8 字节 ${nextBytes}B > 上限 ${byteLim}B`);
  return {
    ok: false,
    code: "STABLE_LAYER_OVERLIMIT",
    message: `人工稳定层 ${key} 写入超限（${reasons.join("；")}，原 ${prevChars} 字/${prevBytes}B）：禁止 dream 将稳定层写超限，请先压缩或下沉旧节后再写`,
    prevChars, nextChars, prevBytes, nextBytes,
  };
}

/**
 * ② 超限主题 append 硬闸：
 *   - index 档（如 20 万字精确字面量索引）豁免（走专用 rollover 滚转）；
 *   - main / detail 档若当前已超限，禁止继续纯 append（必须先 memory_split_topic 分片或用 edit/delete 压缩）。
 */
export function checkTopicAppendQuota({ topicId, name, currentChars, addChars = 0, tier = "main", force = false }, cfg = DEFAULT_CAPACITY_CFG) {
  if (force === true) return { ok: true };
  if (tier === "index") return { ok: true, exempt: "index-tier" };
  const limit = tierLimitOf(tier, cfg);
  const cur = Number(currentChars) || 0;
  const add = Number(addChars) || 0;
  if (cur > limit) {
    return {
      ok: false,
      code: "TOPIC_OVERLIMIT_SPLIT_REQUIRED",
      message: `主题 ${topicId}「${name}」（${tier} 档）当前 ${cur} 字已超上限 ${limit}（+${cur - limit}），机械禁止继续 append（拟追加 ${add} 字）：请先调 memory_split_topic 拆出子主题，或改用 edit/delete 压缩`,
      currentChars: cur,
      limit,
    };
  }
  return { ok: true, currentChars: cur, limit };
}

/**
 * 安全切分点启发式（解决「语义分片 vs 机械切」矛盾）：
 *   优先在 [35%, 65%] 区间内寻找日期/标题边界切分尾部句子；找不到则按 45% 切分。
 *   单次至少留 2 句在原主题、至少移走 2 句，绝不切空。
 */
export function pickSafeSplitCount(sentences) {
  const n = Array.isArray(sentences) ? sentences.length : 0;
  if (n < 4) return 0;
  const lo = Math.max(2, Math.floor(n * 0.35));
  const hi = Math.min(n - 2, Math.ceil(n * 0.65));
  const mid = Math.floor(n * 0.55); // 保留前 ~55%，移走尾部 ~45%
  let bestCutIdx = -1;
  let bestDist = Infinity;
  for (let i = lo; i <= hi; i++) {
    const txt = String((sentences[i] && sentences[i].text) || "");
    if (BOUNDARY_LINE_RE.test(txt)) {
      const d = Math.abs(i - mid);
      if (d < bestDist) { bestDist = d; bestCutIdx = i; }
    }
  }
  const cutIdx = bestCutIdx >= 0 ? bestCutIdx : mid;
  const tailCount = n - cutIdx;
  if (tailCount < 2 || cutIdx < 2) return 0;
  return tailCount;
}

/**
 * ③ Dream 结算兜底自动分片：
 *   - 语义分片仍是首选项（Dream 运行期间由 LLM 调 memory_split_topic）；
 *   - 仅当结算时仍有严重超限（ratio >= 1.5 或 stuckRounds >= 2）且非 index 档主题未被 LLM 拆清时，
 *     代码层兜底自动调用 store.splitTopic（每轮上限 maxAutoSplitsPerRound=2），并标记不可拆主题防死循环。
 */
/**
 * 从 MemoryStore 扫描当前所有超限的活跃非索引主题（按超限倍率降序）。
 */
export function collectOverlimitTopicsFromStore(store, cfg = DEFAULT_CAPACITY_CFG) {
  if (!store || !store.be || typeof store.be.listTopics !== "function") return [];
  const merged = { ...DEFAULT_CAPACITY_CFG, ...(cfg || {}) };
  const rows = typeof store.topics === "function" ? (store.topics() || []) : (store.be.listTopics() || []);
  // [4.5.55 fix / Issue #2 comment] be.listTopics() 不含 level 字段，必须走 store.levelMap() 取真实档位，
  //   避免 9K–40K 的正常 detail 主题被误判为 main(9K) 超限。
  let lvMap = null;
  try { lvMap = typeof store.levelMap === "function" ? store.levelMap() : null; } catch { lvMap = null; }
  const out = [];
  for (const t of rows) {
    if (!t || !t.id) continue;
    const st = String(t.state || "active");
    if (st !== "active" && st !== "dormant") continue;
    const lv = (lvMap && lvMap.get(t.id)) || t.level || "";
    const tier = classifyTopicTier(t, lv);
    if (tier === "index") continue;
    let chars = typeof t.chars === "number" ? t.chars : null;
    let sentenceCount = typeof t.sentences === "number" ? t.sentences : undefined;
    if (chars == null) {
      let rt = null;
      try { rt = store.readTopic(t.id); } catch { continue; }
      const sents = (rt && Array.isArray(rt.sentences)) ? rt.sentences : [];
      chars = typeof (rt && rt.chars) === "number"
        ? rt.chars
        : sents.reduce((acc, s) => acc + String((s && s.text) || "").length, 0);
      if (sentenceCount == null) sentenceCount = sents.length;
    }
    const limit = tierLimitOf(tier, merged);
    if (chars > limit) {
      out.push({
        id: t.id,
        topicId: t.id,
        name: t.name || t.id,
        chars,
        sentenceCount,
        limit,
        ratio: Number((chars / limit).toFixed(2)),
        tier,
        level: lv || tier,
      });
    }
  }
  out.sort((a, b) => b.ratio - a.ratio);
  return out;
}

function liveCharsOf(rt) {
  if (!rt) return 0;
  if (typeof rt.chars === "number") return rt.chars;
  if (Array.isArray(rt.sentences)) return rt.sentences.reduce((a, s) => a + String((s && s.text) || "").length, 0);
  return 0;
}

export function enforceOverlimitFallbackSplits(store, overTopics, opts = {}) {
  const cfg = { ...DEFAULT_CAPACITY_CFG, ...(opts.cfg || {}) };
  const splits = [];
  const skipped = [];
  const skippedUnsplittable = [];
  const remainingOverlimit = [];
  const list = Array.isArray(overTopics) ? overTopics : [];
  let budget = Math.max(0, Number(cfg.maxAutoSplitsPerRound) || 2);
  const maxPerTopic = Math.max(1, Number(cfg.maxSplitsPerTopicPerRound) || 2);
  let lvMap = null;
  try { lvMap = (store && typeof store.levelMap === "function") ? store.levelMap() : null; } catch { lvMap = null; }

  for (const item of list) {
    const tid = item && (item.topicId || item.id);
    if (!tid) continue;
    const resolvedLevel = item.level || (lvMap && lvMap.get(tid)) || "";
    const tier = item.tier || classifyTopicTier({ name: item.name }, resolvedLevel);
    // index 档（如精确字面量索引 200K）按设计就该大，永不机械分片，也不计入 capacity_incomplete
    if (tier === "index") {
      skipped.push({ id: tid, topicId: tid, name: item.name, reason: "index_tier_exempt" });
      continue;
    }
    const limit = Number(item.limit) || tierLimitOf(tier, cfg);

    // [4.5.55 fix / Issue #2 comment] 始终以活跃层（readTopic/_liveSentences）二次复核：
    //   若调用方传入物理口径脏列表（如已 note-compact 的 T-0560：物理 553K / 活跃 57 字），直接跳过且不计入 remainingOverlimit。
    let rt = null;
    try { rt = store.readTopic(tid); } catch { rt = null; }
    let liveChars = liveCharsOf(rt);
    if (rt && liveChars <= limit) {
      skipped.push({ id: tid, topicId: tid, name: item.name, reason: "already_within_live_limit", liveChars, limit });
      continue;
    }

    const effectiveChars = rt ? liveChars : (Number(item.chars) || 0);
    const ratio = limit > 0 ? effectiveChars / limit : 0;
    const stuck = Number(item.stuckRounds) || 0;
    const needsFallback = (ratio >= cfg.fallbackRatioTrigger) || (stuck >= cfg.fallbackStuckTrigger);

    if (!needsFallback || budget <= 0) {
      remainingOverlimit.push({ ...item, id: tid, topicId: tid, chars: effectiveChars, ratio: Number(ratio.toFixed(2)) });
      continue;
    }

    let topicSplits = 0;
    let failedOrUnsplittable = false;
    const baseName = String(item.name || tid).replace(/·续\d+$/, "");
    const dateTag = new Date().toISOString().slice(0, 10);

    while (liveChars > limit && topicSplits < maxPerTopic && budget > 0) {
      const sents = (rt && Array.isArray(rt.sentences)) ? rt.sentences : [];
      const count = pickSafeSplitCount(sents);
      if (count < 2 || sents.length < cfg.minSentencesForSplit) {
        const sk = { id: tid, topicId: tid, name: item.name, reason: "unsplittable_few_sentences", sentences: sents.length };
        skipped.push(sk);
        skippedUnsplittable.push(sk);
        failedOrUnsplittable = true;
        break;
      }

      const splitName = topicSplits === 0
        ? `${baseName}·分段-${dateTag}`
        : `${baseName}·分段-${dateTag}-${topicSplits + 1}`;
      const beforeChars = liveChars;
      try {
        const res = store.splitTopic(tid, { name: splitName, count, actor: "runtime" });
        budget -= 1;
        topicSplits += 1;
        splits.push({
          fromId: tid,
          fromName: item.name,
          toId: (res && res.newTopicId) || (res && res.created && res.created.id) || (res && res.toId) || "",
          toName: (res && res.newName) || (res && res.created && res.created.name) || splitName,
          movedCount: count,
        });
        try {
          rt = store.readTopic(tid);
          liveChars = liveCharsOf(rt);
        } catch {
          break;
        }
        // 严格进度保护：若拆完字符未净降，立刻退出防死循环
        if (liveChars >= beforeChars) break;
      } catch (e) {
        const sk = { id: tid, topicId: tid, name: item.name, reason: String((e && e.message) || e).slice(0, 80) };
        skipped.push(sk);
        skippedUnsplittable.push(sk);
        failedOrUnsplittable = true;
        break;
      }
    }

    if (liveChars > limit || failedOrUnsplittable) {
      if (liveChars > limit) {
        remainingOverlimit.push({ ...item, id: tid, topicId: tid, chars: liveChars, ratio: Number((liveChars / limit).toFixed(2)) });
      }
    }
  }

  return {
    splits,
    skipped,
    skippedUnsplittable,
    remainingOverlimit,
    verdict: remainingOverlimit.length > 0 ? "capacity_incomplete" : "ok",
  };
}

// ── ④ Dream 写入自动去重取代（本地词面预筛 + ④maintenanceLlm 判定）──
function charBigrams(str) {
  const clean = String(str || "").toLowerCase().replace(/[\s\u3000，。！？、；：,.!?;:()（）\[\]【】"']+/g, "");
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * 本地预筛最可能描述「同一事实」的候选旧句（防误杀 + 省 Token）：
 *   - 跳过短句（<12 字）与纯标题行；
 *   - 仅返回 bigram Jaccard ∈ [0.25, 0.95) 的最高分候选旧句。
 */
// [4.5.56 / Issue #4-A] 模板化索引/清单行识别（如 `- prog_trace.log ← <sid>（2026-11-30）`），
//   此类行模板占比极高，charBigrams 极易将不同文件/不同日期误判为同一事实，必须直接排除。
const TEMPLATED_INDEX_LINE_RE = /^[-*•]\s*.+\s*←\s*[\w<>-]{4,}|^[-*•]\s*T-\d{3,5}\b|^[-*•]\s*\S+\.[a-z0-9]{1,5}\s*[←(（]/i;

export function isTemplatedIndexLine(text) {
  const t = String(text || "").trim();
  if (!t) return true;
  if (TEMPLATED_INDEX_LINE_RE.test(t)) return true;
  // 包含 `←` 指针且带日期括号的格式化索引行
  if (t.includes("←") && /[（(]\d{4}-\d{2}-\d{2}[)）]/.test(t)) return true;
  return false;
}

export function findSupersedeCandidate(liveSentences, newText, { excludeId = null, topicTier = "main" } = {}) {
  // [4.5.56 / Issue #4-C] 索引类主题天然是并列清单，永不触发自动 supersede
  if (topicTier === "index") return null;
  const txt = String(newText || "").trim();
  if (txt.length < 12 || /^#+\s/.test(txt)) return null;
  if (isTemplatedIndexLine(txt)) return null;
  const bgNew = charBigrams(txt);
  if (bgNew.size < 4) return null;
  // 短文本（<30字）收紧相似度下限（0.25 -> 0.45），降低模板词重合导致的误报
  const minSim = txt.length < 30 ? 0.45 : 0.25;
  let best = null;
  let bestSim = 0;
  for (const s of Array.isArray(liveSentences) ? liveSentences : []) {
    if (!s || s.id === excludeId) continue;
    const oldTxt = String(s.text || "").trim();
    if (oldTxt.length < 12 || oldTxt === txt) continue;
    if (isTemplatedIndexLine(oldTxt)) continue;
    const sim = jaccard(bgNew, charBigrams(oldTxt));
    if (sim >= minSim && sim < 0.95 && sim > bestSim) {
      bestSim = sim;
      best = { id: s.id, text: oldTxt, sim: Number(sim.toFixed(3)) };
    }
  }
  return best;
}

/**
 * 对 Dream 新写入的句子列表执行可选 ④maintenanceLlm 自动取代判定：
 *   - 索引类主题（tier === "index"）一律跳过，防误杀精确字面量索引/清单；
 *   - 模板化索引行直接跳过；
 *   - 支持 dryRun=true（仅写 sentence.supersede.dryrun 审计，不实际隐藏旧句）；
 *   - 未启用 / 无凭据 / 失败 / 超时 ⇒ 静默跳过（零开销、行为不变，满足 C4）。
 */
/**
 * [4.5.56] 为 judgeFactSupersedeViaHost 组装分层参考上下文（硬上限 5000 字）：
 *   - 小主题（全活句 <= 3500 字）：直接给完整主题正文并标注 [目标旧句]；
 *   - 大主题：按优先级分层拼装 ①主题身份卡(<=200) → ②旧句邻域(最近标题+前后2句, <=1600)
 *     → ③同主题次相似句(<=1000) → ④近期尾部句(剩余预算)，总长严格 <= maxChars。
 */
export function buildSupersedeContext(topicMeta, liveSentences, {
  oldSentenceId = null,
  excludeId = null,
  newText = "",
  maxChars = DEFAULT_CAPACITY_CFG.supersedeContextMaxChars,
  fullTopicThreshold = DEFAULT_CAPACITY_CFG.supersedeFullTopicThreshold,
} = {}) {
  const cap = Math.max(500, Number(maxChars) || 5000);
  const fullLim = Math.max(500, Number(fullTopicThreshold) || 3500);
  const live = Array.isArray(liveSentences) ? liveSentences : [];
  const name = String((topicMeta && topicMeta.name) || "").trim() || "(未命名)";
  const tier = String((topicMeta && topicMeta.tier) || "main");
  const triggers = Array.isArray(topicMeta && topicMeta.triggers) && topicMeta.triggers.length
    ? topicMeta.triggers.slice(0, 6).join("、")
    : "";
  const header = `主题：${name}（档位：${tier}，活句数：${live.length}${triggers ? "，触发词：" + triggers : ""}）`.slice(0, 200);

  const fmtLine = (s) => {
    const tag = s && s.id === oldSentenceId ? "[目标旧句] " : "";
    return `${tag}${String((s && s.text) || "").trim()}`;
  };

  // 快路径：小主题直接给全文（零拼接失真）
  const filtered = live.filter((s) => s && s.id !== excludeId);
  const fullBody = filtered.map(fmtLine).join("\n");
  if (fullBody.length <= fullLim && (header.length + fullBody.length + 24) <= cap) {
    return `${header}\n[主题全文]\n${fullBody}`.slice(0, cap);
  }

  // 大主题：分层配额拼装
  const parts = [header];
  let used = header.length;
  const seenIds = new Set();
  if (excludeId != null) seenIds.add(excludeId);

  const appendSection = (title, lines, sectionBudget) => {
    const clean = lines.filter(Boolean);
    if (!clean.length) return;
    const avail = Math.min(sectionBudget, cap - used - title.length - 4);
    if (avail < 40) return;
    let body = "";
    for (const ln of clean) {
      const piece = (body ? "\n" : "") + ln;
      if (body.length + piece.length > avail) {
        if (!body) body = ln.slice(0, avail);
        break;
      }
      body += piece;
    }
    if (!body) return;
    const block = `\n${title}\n${body}`;
    parts.push(block);
    used += block.length;
  };

  // Layer 3: 旧句局部邻域（最近上方标题 + 前2句 + 目标旧句 + 后2句，<= 1600 字）
  const targetIdx = filtered.findIndex((s) => s.id === oldSentenceId);
  if (targetIdx >= 0) {
    const nbrLines = [];
    for (let i = targetIdx - 1; i >= 0; i--) {
      const tx = String(filtered[i].text || "").trim();
      if (/^#+\s/.test(tx)) {
        nbrLines.push(tx.slice(0, 160));
        seenIds.add(filtered[i].id);
        break;
      }
    }
    const lo = Math.max(0, targetIdx - 2);
    const hi = Math.min(filtered.length - 1, targetIdx + 2);
    for (let i = lo; i <= hi; i++) {
      const s = filtered[i];
      if (!seenIds.has(s.id)) {
        nbrLines.push(fmtLine(s).slice(0, 360));
        seenIds.add(s.id);
      }
    }
    appendSection("[旧句相邻上下文]", nbrLines, 1600);
  }

  // Layer 4a: 同主题次相似活句（帮模型识别是否存在并列同类项，<= 1000 字）
  const bgNew = charBigrams(String(newText || "").trim());
  if (bgNew.size >= 4) {
    const scored = [];
    for (const s of filtered) {
      if (seenIds.has(s.id)) continue;
      const tx = String(s.text || "").trim();
      if (tx.length < 10) continue;
      const sim = jaccard(bgNew, charBigrams(tx));
      if (sim >= 0.15) scored.push({ s, sim });
    }
    scored.sort((a, b) => b.sim - a.sim);
    const simLines = [];
    for (const item of scored.slice(0, 3)) {
      simLines.push(String(item.s.text || "").trim().slice(0, 320));
      seenIds.add(item.s.id);
    }
    appendSection("[同主题相似条目参考]", simLines, 1000);
  }

  // Layer 4b: 近期尾部活句（剩余预算补齐）
  const tailLines = [];
  for (let i = Math.max(0, filtered.length - 3); i < filtered.length; i++) {
    const s = filtered[i];
    if (!seenIds.has(s.id)) {
      tailLines.push(String(s.text || "").trim().slice(0, 360));
      seenIds.add(s.id);
    }
  }
  appendSection("[主题近期末尾记录]", tailLines, Math.max(0, cap - used));

  return parts.join("").slice(0, cap);
}

export async function runDreamAutoSupersede(store, addedEntries, { maintCfg, deps, cfg = DEFAULT_CAPACITY_CFG, dryRun = false } = {}) {
  if (!maintCfg || maintCfg.enabled !== true || !Array.isArray(addedEntries) || !addedEntries.length) {
    return { checked: 0, superseded: 0, skippedIndex: 0, dryRunHits: 0, items: [] };
  }
  const effCfg = {
    ...maintCfg,
    timeoutMs: Math.min(Number(maintCfg.timeoutMs) || cfg.supersedeTimeoutMs, cfg.supersedeTimeoutMs),
  };
  let lvMap = null;
  try { lvMap = (store && typeof store.levelMap === "function") ? store.levelMap() : null; } catch { lvMap = null; }

  let checked = 0;
  let superseded = 0;
  let skippedIndex = 0;
  let dryRunHits = 0;
  const items = [];
  const limit = Math.max(1, Number(cfg.supersedeMaxChecksPerPatch) || 3);

  for (const entry of addedEntries) {
    if (checked >= limit) break;
    if (!entry || !entry.topicId || !entry.sentenceId || !entry.text) continue;
    let rt = null;
    try { rt = store.readTopic(entry.topicId); } catch { rt = null; }
    const topicObj = (store && store.be && typeof store.be.getTopicById === "function")
      ? store.be.getTopicById(entry.topicId)
      : { id: entry.topicId, name: (rt && rt.name) || "" };
    const lv = (lvMap && lvMap.get(entry.topicId)) || "";
    const topicTier = classifyTopicTier(topicObj || { name: (rt && rt.name) || "" }, lv);
    if (topicTier === "index") {
      skippedIndex += 1;
      continue;
    }

    const live = (rt && Array.isArray(rt.sentences)) ? rt.sentences : [];
    const cand = findSupersedeCandidate(live, entry.text, { excludeId: entry.sentenceId, topicTier });
    if (!cand) continue;
    checked += 1;
    let guard = null;
    try {
      const supContext = buildSupersedeContext(
        { name: (topicObj && topicObj.name) || (rt && rt.name) || "", tier: topicTier, triggers: (topicObj && topicObj.triggers) || (rt && rt.triggers) || [] },
        live,
        { oldSentenceId: cand.id, excludeId: entry.sentenceId, newText: entry.text, maxChars: cfg.supersedeContextMaxChars, fullTopicThreshold: cfg.supersedeFullTopicThreshold },
      );
      guard = await cloudLlm.judgeFactSupersedeViaHost(deps, effCfg, { oldText: cand.text, newText: entry.text, context: supContext });
    } catch { guard = null; }
    if (guard && guard.via === "host" && guard.shouldSupersede === true) {
      if (dryRun) {
        dryRunHits += 1;
        if (typeof store._audit === "function") {
          try {
            store._audit("sentence.supersede.dryrun", {
              at: store.nowMs(), topicId: entry.topicId, sentenceId: entry.sentenceId,
              oldText: cand.text, newText: entry.text, actor: "dream",
              detail: { oldSentenceId: cand.id, reason: guard.reason || "", sim: cand.sim, dryRun: true },
            });
          } catch { /* non-fatal */ }
        }
        items.push({ topicId: entry.topicId, oldId: cand.id, newId: entry.sentenceId, reason: guard.reason || "", dryRun: true });
        continue;
      }
      try {
        if (store.be && typeof store.be.setSentenceSupersedes === "function") {
          store.be.setSentenceSupersedes(entry.sentenceId, cand.id);
        }
        const rawList = typeof store._jsonMeta === "function" ? store._jsonMeta("supersedes.index", []) : [];
        const nextList = Array.isArray(rawList) ? rawList.slice() : [];
        nextList.push({ oldId: cand.id, newId: entry.sentenceId, topicId: entry.topicId, at: store.nowMs(), reason: "dream-auto:" + (guard.reason || "") });
        if (typeof store._setJsonMeta === "function") store._setJsonMeta("supersedes.index", nextList);
        if (typeof store._audit === "function") {
          store._audit("sentence.supersede", {
            at: store.nowMs(), topicId: entry.topicId, sentenceId: entry.sentenceId,
            oldText: cand.text, newText: entry.text, actor: "dream",
            detail: { oldSentenceId: cand.id, reason: guard.reason || "", auto: true, sim: cand.sim },
          });
        }
        superseded += 1;
        items.push({ topicId: entry.topicId, oldId: cand.id, newId: entry.sentenceId, reason: guard.reason || "" });
      } catch { /* non-fatal */ }
    }
  }
  return { checked, superseded, skippedIndex, dryRunHits, items };
}

// ── ④-b [4.5.56 / Issue #3-C] 代码侧权威审计统计（替代模型自报失真数字 + 强制呈现 split 行）──
export function summarizeDreamRoundAudit(store, sinceMs) {
  const db = store && store.be && store.be.db;
  if (!db || typeof db.prepare !== "function") return null;
  const since = Math.max(0, Number(sinceMs) || 0);
  try {
    const rows = db.prepare("SELECT op, topic_id, detail FROM audit WHERE at >= ? ORDER BY id ASC").all(since);
    const splits = [];
    const touchedTopics = new Set();
    const rejectedNames = new Set();
    let sentencesAdded = 0;
    let sentencesReplaced = 0;
    let sentencesDeleted = 0;
    let sentencesSuperseded = 0;

    for (const r of rows) {
      const op = String(r.op || "");
      let detail = null;
      if (r.detail) { try { detail = JSON.parse(r.detail); } catch { detail = null; } }
      if (op === "topic.split") {
        splits.push({
          sourceId: (detail && detail.sourceId) || r.topic_id || "",
          newTopicId: (detail && detail.newTopicId) || "",
          moved: Number((detail && detail.moved) || 0),
          name: (detail && detail.name) || "",
        });
        if (r.topic_id) touchedTopics.add(r.topic_id);
      } else if (op === "sentence.append") {
        sentencesAdded += 1;
        if (r.topic_id) touchedTopics.add(r.topic_id);
      } else if (op === "sentence.replace") {
        sentencesReplaced += 1;
        if (r.topic_id) touchedTopics.add(r.topic_id);
      } else if (op === "sentence.delete") {
        sentencesDeleted += 1;
        if (r.topic_id) touchedTopics.add(r.topic_id);
      } else if (op === "sentence.supersede") {
        sentencesSuperseded += 1;
        if (r.topic_id) touchedTopics.add(r.topic_id);
      } else if (op === "create.reject") {
        const nm = detail && detail.name ? String(detail.name).trim() : "";
        if (nm) rejectedNames.add(nm);
      }
    }
    return {
      newTopicsBySplit: splits.length,
      splits,
      touchedTopics: touchedTopics.size,
      sentencesAdded,
      sentencesReplaced,
      sentencesDeleted,
      sentencesSuperseded,
      rejectedNames: Array.from(rejectedNames),
    };
  } catch {
    return null;
  }
}

export function formatDreamAuditSummary(summary) {
  if (!summary || typeof summary !== "object") return "";
  const base = `审计权威统计：新建子主题 ${summary.newTopicsBySplit}（splitTopic）· 涉及主题 ${summary.touchedTopics} · 写入句子 ${summary.sentencesAdded} · 替换 ${summary.sentencesReplaced} · 删除 ${summary.sentencesDeleted}`
    + (summary.sentencesSuperseded > 0 ? ` · 自动取代 ${summary.sentencesSuperseded}` : "");
  if (!Array.isArray(summary.splits) || !summary.splits.length) return base;
  const splitLines = summary.splits.map((x) => `split ${x.sourceId} → ${x.newTopicId}（移走 ${x.moved} 句）`).join("；");
  return `${base}；${splitLines}`;
}

export function recentCreateRejectNames(store, { days = 7, limit = 5, nowMs = Date.now() } = {}) {
  const db = store && store.be && store.be.db;
  if (!db || typeof db.prepare !== "function") return [];
  const since = nowMs - Math.max(1, Number(days) || 7) * 86400 * 1000;
  try {
    const rows = db.prepare("SELECT detail FROM audit WHERE op='create.reject' AND at >= ? ORDER BY id DESC LIMIT 40").all(since);
    const seen = new Set();
    for (const r of rows) {
      if (!r || !r.detail) continue;
      try {
        const d = JSON.parse(r.detail);
        const nm = d && d.name ? String(d.name).trim() : "";
        if (nm) seen.add(nm);
        if (seen.size >= limit) break;
      } catch { /* ignore */ }
    }
    return Array.from(seen);
  } catch {
    return [];
  }
}

// ── ⑤ [Issue #2 F] global.md 条目真实频次校准（基于 topics.last_hit_at 与活句提及次数）──
function extractEntryKeywords(line) {
  const txt = String(line || "").replace(/^\s*[-*•★]+\s*/, "").trim();
  const kws = new Set();
  for (const m of txt.matchAll(/「([^」]{2,20})」/g)) kws.add(m[1].trim());
  for (const m of txt.matchAll(/`([^`]{2,28})`/g)) kws.add(m[1].trim());
  for (const m of txt.matchAll(/\*\*([^*]{2,20})\*\*/g)) kws.add(m[1].trim());
  if (kws.size === 0) {
    const head = txt.split(/[：:（(，,。—-]/)[0].trim();
    if (head.length >= 2) kws.add(head.slice(0, 16));
  }
  return Array.from(kws).filter((k) => k.length >= 2).slice(0, 4);
}

/**
 * 审计 global.md 各条目的库内真实提及频次与近 7/30 天命中情况（只读，绝不自动删用户规则）：
 *   - 标出「位于含『高频』标题下，但库内提及 < lowMentionThreshold 且近期零命中」的条目；
 *   - 建议改诚实标签（如「必守 · 违反代价高」）或按需降级到 knowledge/。
 */
export function auditGlobalFrequency(globalText, store, opts = {}) {
  const lowMentionThreshold = Math.max(1, Number(opts.lowMentionThreshold) || 5);
  const nowMs = Number(opts.nowMs) || Date.now();
  const cut7d = nowMs - 7 * 86400 * 1000;
  const cut30d = nowMs - 30 * 86400 * 1000;

  const lines = String(globalText || "").split(/\r?\n/);
  let curHeading = "";
  const entries = [];
  for (const raw of lines) {
    const hm = /^##+\s+(.+)$/.exec(raw.trim());
    if (hm) { curHeading = hm[1].trim(); continue; }
    if (!/^\s*(?:[-*•]|★)\s+\S/.test(raw)) continue;
    const text = raw.trim();
    if (text.length < 6) continue;
    entries.push({
      heading: curHeading,
      underHighFreqHeading: /高频/.test(curHeading),
      text,
      keywords: extractEntryKeywords(text),
      mentionCount: 0,
      hitTopics7d: 0,
      hitTopics30d: 0,
    });
  }

  const topics = (store && store.be && typeof store.be.listTopics === "function") ? (store.be.listTopics() || []) : [];
  const topicBuckets = { hit7d: 0, hit30d: 0, older: 0, never: 0 };
  const corpus = [];
  for (const t of topics) {
    if (!t || !t.id) continue;
    const lh = Number(t.lastHitAt || t.last_hit_at || 0);
    if (!lh) topicBuckets.never += 1;
    else if (lh >= cut7d) topicBuckets.hit7d += 1;
    else if (lh >= cut30d) topicBuckets.hit30d += 1;
    else topicBuckets.older += 1;

    let sents = [];
    try {
      const rt = store.readTopic(t.id);
      sents = (rt && Array.isArray(rt.sentences)) ? rt.sentences : [];
    } catch { sents = []; }
    corpus.push({ topic: t, lastHitAt: lh, sents });
  }

  for (const e of entries) {
    if (!e.keywords.length) continue;
    const kwsLower = e.keywords.map((k) => k.toLowerCase());
    for (const item of corpus) {
      let topicMatched = false;
      const tNameLower = String(item.topic.name || "").toLowerCase();
      if (kwsLower.some((k) => tNameLower.includes(k))) topicMatched = true;
      for (const s of item.sents) {
        const stLower = String((s && s.text) || "").toLowerCase();
        if (kwsLower.some((k) => stLower.includes(k))) {
          e.mentionCount += 1;
          topicMatched = true;
        }
      }
      if (topicMatched) {
        if (item.lastHitAt >= cut7d) e.hitTopics7d += 1;
        else if (item.lastHitAt >= cut30d) e.hitTopics30d += 1;
      }
    }
  }

  const mislabeledHighFreq = entries.filter(
    (e) => e.underHighFreqHeading && e.mentionCount < lowMentionThreshold && e.hitTopics7d === 0
  );

  return {
    totalEntries: entries.length,
    topicBuckets,
    entries,
    mislabeledHighFreq,
    suggestedHeading: "必守 · 违反代价高",
  };
}

export function renderGlobalFrequencyHint(audit) {
  if (!audit || !Array.isArray(audit.mislabeledHighFreq) || !audit.mislabeledHighFreq.length) return "";
  const sample = audit.mislabeledHighFreq.slice(0, 4).map((e) => {
    const label = (e.keywords && e.keywords[0]) || e.text.slice(0, 18);
    return `「${label}」(库内提及 ${e.mentionCount} 句/7天命中 ${e.hitTopics7d})`;
  }).join("、");
  return `- [global.md 频次校准] 标为「高频」但库内实测低频的条目有 ${audit.mislabeledHighFreq.length} 条：${sample}。若属违反代价极高的硬规则，请改节标题为「${audit.suggestedHeading}」；若属已过时细节，可下沉至对应主题并留指针（严禁无故删规则）。\n`;
}
