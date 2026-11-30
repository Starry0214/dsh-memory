#!/usr/bin/env node
/**
 * tools/dedup-topics.mjs —— [4.5.57 / Issue #5 P1+P2] 记忆库跨主题重复检测、安全墓碑去重、回滚与主题合并建议 CLI
 *
 * 严格遵循活跃口径（store._liveSentences，自动扣除 deleted.index 墓碑与 supersedes_id 已取代句，排除 archived 主题）。
 * 永不执行物理 DELETE FROM sentences：--apply 仅走 store.deleteSentence 写墓碑，并写入统一 batchId 支持 --rollback 一键恢复。
 *
 * 用法：
 *   node tools/dedup-topics.mjs <db路径> --detect [--min-jaccard=0.35] [--format=md|json] [--out=<文件>]
 *   node tools/dedup-topics.mjs <db路径> --dry-run [--scope=all|legacy-conflict|cross-topic] [--min-jaccard=0.35]
 *   node tools/dedup-topics.mjs <db路径> --apply   [--scope=all|legacy-conflict|cross-topic] [--no-backup]
 *   node tools/dedup-topics.mjs <db路径> --rollback <batchId>
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SqliteBackend } from '../memtopic/src/backend-sqlite.mjs';
import { MemoryStore } from '../memtopic/src/memory-store.mjs';

const LINE_PREFIX_RE = /^\s*[-*•]?\s*L\d+\s*[：:]\s*/i;
const CONFLICT_TABLE_NAME_RE = /结论时效表|主题时效链/;
const STATE_RANK = { active: 3, dormant: 2, draft: 1, archived: 0 };

export function stripLinePrefix(text) {
  return String(text || '').replace(LINE_PREFIX_RE, '').trim();
}

export function hasLineCopyPrefix(text) {
  return LINE_PREFIX_RE.test(String(text || ''));
}

export function normalizeStem(text) {
  return stripLinePrefix(text)
    .toLowerCase()
    .replace(/[\s\u3000]+/g, ' ')
    .trim();
}

/**
 * [4.5.57-fix] 判断是否为「纯格式残片」——Markdown 表格分隔线、装饰线等不承载知识的内容。
 *   例：`|---|---|---|`、`-------`、`=======`、`****`、`___`、`| | |`
 *   判据：去掉所有符号/空白类字符后，剩余实义字符不足 2 个。
 */
export function isFormatOnlyFragment(text) {
  const t = String(text == null ? '' : text).trim();
  if (!t) return true;
  // 去掉表格/装饰用符号与空白（含全角）
  const meaningful = t.replace(/[|\-:+=*_~#>\s\u3000.·—–]/g, '');
  return meaningful.length < 2;
}

/**
 * [4.5.58] 深度归一化 —— 用于「信息量保护」判据。
 *   比 normalizeStem 更进一步：去列表符号、折叠全部空白、统一全半角标点与引号。
 *   目的：把「仅排版差异」（空格/标点/列表符/引号风格）视为等价，避免误拦。
 */
export function normalizeDeep(text) {
  return String(text == null ? '' : text)
    .replace(LINE_PREFIX_RE, '')
    .replace(/^[-*•]\s*/, '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[。．\.]/g, '')
    .replace(/[""'']/g, '"')
    .replace(/[：:]/g, ':')
    .replace(/[，,]/g, ',')
    .replace(/[；;]/g, ';')
    .replace(/[（(]/g, '(')
    .replace(/[）)]/g, ')')
    .replace(/[【\[]/g, '[')
    .replace(/[】\]]/g, ']')
    .replace(/[—–－-]/g, '-')
    .toLowerCase()
    .trim();
}

/** Levenshtein 编辑距离（带早停：超过 max 直接返回 max+1） */
function editDistance(a, b, max) {
  const s = String(a || '');
  const t = String(b || '');
  if (s === t) return 0;
  const m = s.length;
  const n = t.length;
  if (!m) return n;
  if (!n) return m;
  if (Math.abs(m - n) > max) return max + 1;
  let prev = new Array(n + 1);
  let cur = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    const tmp = prev; prev = cur; cur = tmp;
  }
  return prev[n];
}

/**
 * [4.5.58 / Issue #5 信息量保护] 判断「删除方」相对「保留方」是否**无独有信息**。
 *
 * 背景：真机实测 181 条候选里只有 64 条（35%）真的可以安全删除；其余 117 条是
 *   「语义相近但内容有差异」——如索引条目不同日期、保留方多出技术参数、
 *   各有一半表述。默认参数下直接删会丢失信息，与「压缩重复、不损失精度」目标冲突。
 *
 * 三种安全判据（满足任一即可删）：
 *   ① 逐字相同（去掉 `- LNNN：` 行号前缀后完全一致）
 *   ② 深度归一化后相同（仅空白/标点/引号/列表符差异）
 *   ③ 保留方是删除方的严格超集（删除方内容被完整包含）
 *   ④ 归一化后编辑距离 ≤ tolerance（默认 3）且保留方不短于删除方
 *      —— 覆盖「多/少一两个字符」这类无信息量差异；若删除方更长则保守拒绝。
 *
 * @returns {{ safe: boolean, reason: string, distance?: number }}
 */
export function isSafeToDrop(dropText, keepText, opts = {}) {
  const tolerance = Number.isFinite(Number(opts.tolerance)) ? Math.max(0, Number(opts.tolerance)) : 3;
  const rawDrop = String(dropText == null ? '' : dropText).trim();
  const rawKeep = String(keepText == null ? '' : keepText).trim();
  // ① 逐字相同
  if (stripLinePrefix(rawDrop) === stripLinePrefix(rawKeep)) {
    return { safe: true, reason: 'exact' };
  }
  const nd = normalizeDeep(rawDrop);
  const nk = normalizeDeep(rawKeep);
  // ② 归一化后相同
  if (nd === nk) return { safe: true, reason: 'normalized' };
  if (!nd || !nk) return { safe: false, reason: 'empty-after-normalize' };
  // ③ 保留方超集
  if (nk.indexOf(nd) >= 0) return { safe: true, reason: 'keep-superset' };
  // 删除方拥有保留方没有的内容 ⇒ 不安全
  if (nd.indexOf(nk) >= 0 && nd.length > nk.length) {
    return { safe: false, reason: 'drop-has-extra' };
  }
  // ④ 极小编辑距离，且删除方不比保留方长（否则删除方可能含独有信息）
  const dist = editDistance(nd, nk, tolerance);
  if (dist <= tolerance) {
    if (nd.length > nk.length) {
      return { safe: false, reason: 'near-but-drop-longer', distance: dist };
    }
    // ⑤ 关键补充：差异片段必须是「排版噪音」才放行。
    //   真机踩坑：「今天修了登录bug」vs「今天修了支付bug」编辑距离仅 2，但语义完全不同；
    //   「（2026-11-29）」vs「（2026-11-30）」距离 1，却是两条不同日期的索引记录。
    //   判据：差异区间里但凡出现**实义字符**（非空白、非标点、非纯装饰符）⇒ 判为实质差异，拒绝删除。
    //   这样「空格/标点/引号/全半角/反引号」这类排版差异仍放行，语义差异一律拦下。
    const diffSeg = extractDiffSegments(nd, nk);
    if (hasMeaningfulChar(diffSeg)) {
      return { safe: false, reason: 'near-but-diff-meaningful', distance: dist, diff: diffSeg.slice(0, 40) };
    }
    return { safe: true, reason: 'near-identical', distance: dist };
  }
  return { safe: false, reason: 'content-differs', distance: dist };
}

/** 差异片段是否含「实义字符」——排除空白与常见排版/装饰标点后仍有内容即为实义 */
function hasMeaningfulChar(seg) {
  const rest = String(seg || '').replace(/[\s\u3000。．\.，,；;：:！!？?、"'`''""（）()\[\]【】{}—–－_~*#>|/\\-]/g, '');
  return rest.length > 0;
}

/**
 * 取两串在「最长公共前缀 + 最长公共后缀」之外的差异片段（拼接两边）。
 * 用于判断极小编辑距离的差异是否出现在**实义内容**（数字/标识符）上。
 */
function extractDiffSegments(a, b) {
  const s = String(a || '');
  const t = String(b || '');
  const n = Math.min(s.length, t.length);
  let p = 0;
  while (p < n && s[p] === t[p]) p++;
  let q = 0;
  while (q < n - p && s[s.length - 1 - q] === t[t.length - 1 - q]) q++;
  const segA = s.slice(p, s.length - q);
  const segB = t.slice(p, t.length - q);
  return segA + segB;
}

function charBigrams(str) {
  const clean = String(str || '').toLowerCase().replace(/[\s\u3000，。！？、；：,.!?;:()（）\[\]【】"'`]+/g, '');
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

function cosineSim(va, vb) {
  if (!Array.isArray(va) || !Array.isArray(vb) || va.length !== vb.length || !va.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < va.length; i++) {
    dot += va[i] * vb[i];
    na += va[i] * va[i];
    nb += vb[i] * vb[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

function pickSurvivor(a, b) {
  // 若其一是带 `- LNNN：` 的结论时效表拷贝，优先保留非拷贝原文方
  const aCopy = a.isLegacyConflictCopy ? 1 : 0;
  const bCopy = b.isLegacyConflictCopy ? 1 : 0;
  if (aCopy !== bCopy) return aCopy < bCopy ? { keep: a, drop: b } : { keep: b, drop: a };

  // 1) 状态优先级：active > dormant > draft
  const ra = STATE_RANK[a.topicState] || 0;
  const rb = STATE_RANK[b.topicState] || 0;
  if (ra !== rb) return ra > rb ? { keep: a, drop: b } : { keep: b, drop: a };

  // 2) 信息量优先：字数更多者保留
  if (a.text.length !== b.text.length) return a.text.length > b.text.length ? { keep: a, drop: b } : { keep: b, drop: a };

  // 3) 更新时间更晚者保留
  if (a.topicUpdatedAt !== b.topicUpdatedAt) return a.topicUpdatedAt > b.topicUpdatedAt ? { keep: a, drop: b } : { keep: b, drop: a };

  // 4) 确定性兜底：topicId 字典序靠前者保留
  return String(a.topicId).localeCompare(String(b.topicId)) <= 0 ? { keep: a, drop: b } : { keep: b, drop: a };
}

/**
 * 装载所有可搜索（非 archived）主题的活跃句（严格走 store._liveSentences）。
 */
export function loadActiveSearchableSentences(store) {
  const topics = store.be.listTopics() || [];
  const topicById = new Map();
  const records = [];
  let searchableTopics = 0;
  let searchableChars = 0;

  for (const t of topics) {
    if (!t || !t.id || String(t.state || '') === 'archived') continue;
    searchableTopics += 1;
    topicById.set(t.id, t);
    const live = typeof store._liveSentences === 'function'
      ? store._liveSentences(t.id)
      : ((store.readTopic(t.id) || {}).sentences || []);
    for (const s of live) {
      const text = String((s && s.text) || '').trim();
      if (!text) continue;
      searchableChars += text.length;
      const stem = normalizeStem(text);
      // [4.5.57-fix] 排除纯符号/表格残片：`|---|---|`、`------`、`===`、`***` 等
      //   这些是 Markdown 表格分隔线与装饰线，跨主题 "完全重复" 但**不承载任何知识**。
      //   实测本库有 108 句此类残片（`|---|---|---|` 31 次等），全部进候选会淹没真正重复项、让报告不可读。
      //   判据：去掉所有符号类字符后若几乎没有实义字符 ⇒ 视为格式残片。
      if (isFormatOnlyFragment(text)) continue;
      records.push({
        topicId: t.id,
        topicName: String(t.name || t.id),
        topicState: String(t.state || 'active'),
        topicUpdatedAt: Number(t.updatedAt || t.updated_at || 0),
        sentenceId: s.id,
        text,
        stem,
        hasLinePrefix: hasLineCopyPrefix(text),
        isLegacyConflictCopy: hasLineCopyPrefix(text) && CONFLICT_TABLE_NAME_RE.test(String(t.name || '')),
        bigrams: stem.length >= 12 ? charBigrams(stem) : null,
      });
    }
  }
  return { searchableTopics, searchableSentences: records.length, searchableChars, topicById, records };
}

/**
 * 核心只读检测（问题 1 结论时效表拷贝 + 问题 2 跨主题完全/高相似重复 + P2 近名主题合并建议）。
 */
export async function detectDuplicates(store, opts = {}) {
  const minJaccard = Number.isFinite(Number(opts.minJaccard)) ? Number(opts.minJaccard) : 0.35;
  const minCos = Number.isFinite(Number(opts.minCos)) ? Number(opts.minCos) : 0.92;
  const minStemLen = Math.max(8, Number(opts.minStemLen) || 12);
  const scope = String(opts.scope || 'all');
  const embedFn = typeof opts.embedFn === 'function' ? opts.embedFn : null;
  // [4.5.58 / 信息量保护] 默认开启（safetyGuard !== false）；tolerance 默认 3
  const safetyGuard = opts.safetyGuard !== false;
  const safetyTolerance = Number.isFinite(Number(opts.safetyTolerance)) ? Math.max(0, Number(opts.safetyTolerance)) : 3;
  const unsafeSkips = [];

  const snap = loadActiveSearchableSentences(store);
  const { records, topicById } = snap;

  // 1) 按归一化条干建立精确索引（同时覆盖问题 1 的 `- LNNN：` 去前缀条干与跨主题逐字相同句）
  const byStem = new Map();
  for (const rec of records) {
    if (rec.stem.length < minStemLen) continue;
    if (!byStem.has(rec.stem)) byStem.set(rec.stem, []);
    byStem.get(rec.stem).push(rec);
  }

  const legacyConflictDrops = [];
  const dropMap = new Map(); // sentenceId -> action record
  const topicPairStats = new Map(); // "T-A|T-B" -> { a, b, count, savedChars }

  const recordPair = (keep, drop, kind, sim) => {
    const key = [keep.topicId, drop.topicId].sort().join('|');
    if (!topicPairStats.has(key)) {
      const [id1, id2] = key.split('|');
      topicPairStats.set(key, {
        topicA: id1,
        nameA: (topicById.get(id1) && topicById.get(id1).name) || id1,
        stateA: (topicById.get(id1) && topicById.get(id1).state) || '',
        topicB: id2,
        nameB: (topicById.get(id2) && topicById.get(id2).name) || id2,
        stateB: (topicById.get(id2) && topicById.get(id2).state) || '',
        dupCount: 0,
        savedChars: 0,
      });
    }
    const st = topicPairStats.get(key);
    st.dupCount += 1;
    st.savedChars += drop.text.length;

    if (!dropMap.has(drop.sentenceId)) {
      // [4.5.58 / 信息量保护] 落地前逐对校验：只有「删除方无独有信息」才允许进 deletedCandidates。
      //   其余仍计入 topicPairStats（P2 合并建议照常输出，交人工判断），但**不进自动删除清单**。
      //   实测生产库：181 条候选里仅 64 条（35%）真的安全，其余 117 条删了会丢信息。
      if (safetyGuard) {
        const verdict = isSafeToDrop(drop.text, keep.text, { tolerance: safetyTolerance });
        if (!verdict.safe) {
          unsafeSkips.push({
            kind,
            sim: Number(sim.toFixed(3)),
            reason: verdict.reason,
            distance: verdict.distance,
            dropTopicId: drop.topicId,
            dropSentenceId: drop.sentenceId,
            dropChars: drop.text.length,
            keepTopicId: keep.topicId,
            keepSentenceId: keep.sentenceId,
            dropPreview: drop.text.slice(0, 80),
            keepPreview: keep.text.slice(0, 80),
          });
          return;
        }
      }
      const entry = {
        kind,
        sim: Number(sim.toFixed(3)),
        dropTopicId: drop.topicId,
        dropTopicName: drop.topicName,
        dropSentenceId: drop.sentenceId,
        dropChars: drop.text.length,
        dropPreview: drop.text.slice(0, 80),
        keepTopicId: keep.topicId,
        keepTopicName: keep.topicName,
        keepSentenceId: keep.sentenceId,
      };
      dropMap.set(drop.sentenceId, entry);
      if (kind === 'legacy-conflict-copy') legacyConflictDrops.push(entry);
    }
  };

  // 处理精确条干匹配组
  for (const group of byStem.values()) {
    const distinctTopics = new Set(group.map((r) => r.topicId));
    if (distinctTopics.size < 2) continue;

    // 选出一个最优保留句（优先非拷贝、active、更长、更新更晚）
    let survivor = group[0];
    for (let i = 1; i < group.length; i++) {
      survivor = pickSurvivor(survivor, group[i]).keep;
    }
    for (const r of group) {
      if (r.sentenceId === survivor.sentenceId || r.topicId === survivor.topicId) continue;
      const isLegacy = r.isLegacyConflictCopy || (r.hasLinePrefix && !survivor.hasLinePrefix);
      if (scope === 'legacy-conflict' && !isLegacy) continue;
      if (scope === 'cross-topic' && isLegacy) continue;
      recordPair(survivor, r, isLegacy ? 'legacy-conflict-copy' : 'exact-cross-topic', 1.0);
    }
  }

  // 2) Bigram 倒排粗筛跨主题高相似句（当 scope !== 'legacy-conflict'）
  const nearPairs = [];
  if (scope !== 'legacy-conflict') {
    const posting = new Map();
    const eligible = records.filter((r) => r.bigrams && r.bigrams.size >= 6 && !dropMap.has(r.sentenceId));
    for (let i = 0; i < eligible.length; i++) {
      for (const bg of eligible[i].bigrams) {
        let arr = posting.get(bg);
        if (!arr) { arr = []; posting.set(bg, arr); }
        if (arr.length < 200) arr.push(i); // 高频 bigram 截断，避免 O(n^2)
      }
    }
    const seenPair = new Set();
    for (let i = 0; i < eligible.length; i++) {
      const a = eligible[i];
      const counts = new Map();
      for (const bg of a.bigrams) {
        const list = posting.get(bg);
        if (!list) continue;
        for (const j of list) {
          if (j <= i) continue;
          counts.set(j, (counts.get(j) || 0) + 1);
        }
      }
      for (const [j, shared] of counts.entries()) {
        const b = eligible[j];
        if (a.topicId === b.topicId) continue;
        if (a.stem === b.stem) continue; // 已在精确条干中处理
        // 最小交集下界剪枝
        const minUnion = Math.max(a.bigrams.size, b.bigrams.size);
        if (shared / minUnion < minJaccard * 0.8) continue;
        const sim = jaccard(a.bigrams, b.bigrams);
        if (sim >= minJaccard) {
          const pk = `${a.sentenceId}:${b.sentenceId}`;
          if (!seenPair.has(pk)) {
            seenPair.add(pk);
            nearPairs.push({ a, b, jaccard: sim });
          }
        }
      }
    }
    nearPairs.sort((x, y) => y.jaccard - x.jaccard);

    // 可选：接入云端 embedding 做余弦二次精判
    if (embedFn && nearPairs.length > 0) {
      const uniqTexts = [];
      const textIdx = new Map();
      for (const p of nearPairs) {
        for (const r of [p.a, p.b]) {
          if (!textIdx.has(r.sentenceId)) {
            textIdx.set(r.sentenceId, uniqTexts.length);
            uniqTexts.push(r.text);
          }
        }
      }
      const vecs = await embedFn(uniqTexts);
      for (const p of nearPairs) {
        const va = vecs[textIdx.get(p.a.sentenceId)];
        const vb = vecs[textIdx.get(p.b.sentenceId)];
        p.cos = cosineSim(va, vb);
        if (p.cos >= minCos) {
          const { keep, drop } = pickSurvivor(p.a, p.b);
          recordPair(keep, drop, 'semantic-cross-topic', p.cos);
        }
      }
    } else {
      // 无外部 embedding 时，高置信 Jaccard (>= max(0.85, minJaccard)) 计入待去重候选，其余仅记录在 nearCandidates 供人工审阅
      const autoJaccardFloor = Math.max(0.85, minJaccard);
      for (const p of nearPairs) {
        if (p.jaccard >= autoJaccardFloor) {
          const { keep, drop } = pickSurvivor(p.a, p.b);
          recordPair(keep, drop, 'near-exact-cross-topic', p.jaccard);
        }
      }
    }
  }

  const drops = Array.from(dropMap.values());
  const totalSavedChars = drops.reduce((acc, d) => acc + d.dropChars, 0);

  // P2: 主题合并建议（重复句 >= 3 的主题对，按重复句数降序）
  const mergeSuggestions = Array.from(topicPairStats.values())
    .filter((p) => p.dupCount >= 3)
    .map((p) => {
      const nameSim = jaccard(charBigrams(p.nameA), charBigrams(p.nameB));
      const keepA = (STATE_RANK[p.stateA] || 0) >= (STATE_RANK[p.stateB] || 0);
      return {
        ...p,
        nameSim: Number(nameSim.toFixed(3)),
        recommendedKeep: keepA ? p.topicA : p.topicB,
        recommendedMergeFrom: keepA ? p.topicB : p.topicA,
      };
    })
    .sort((x, y) => (y.dupCount - x.dupCount) || (y.savedChars - x.savedChars));

  return {
    summary: {
      searchableTopics: snap.searchableTopics,
      searchableSentences: snap.searchableSentences,
      searchableChars: snap.searchableChars,
      legacyConflictCopies: legacyConflictDrops.length,
      legacyConflictChars: legacyConflictDrops.reduce((a, d) => a + d.dropChars, 0),
      totalDropCount: drops.length,
      totalSavedChars,
      savedRatioPct: snap.searchableChars > 0 ? Number(((totalSavedChars / snap.searchableChars) * 100).toFixed(2)) : 0,
      nearPairCount: nearPairs.length,
      mergeSuggestionCount: mergeSuggestions.length,
      // [4.5.58] 信息量保护：被判为「删除方有独有信息」而拦下的条数
      unsafeSkippedCount: unsafeSkips.length,
      unsafeSkippedChars: unsafeSkips.reduce((a, d) => a + d.dropChars, 0),
      safetyGuardEnabled: safetyGuard,
      safetyTolerance,
    },
    drops,
    mergeSuggestions,
    unsafeSkips,
  };
}

/**
 * 安全执行去重（走 store.deleteSentence 写墓碑，绝不物理删行；写入 dedup.batches + audit.detail.batchId 支持一键回滚）。
 */
export function applyDeduplication(store, drops, { batchId = null, actor = 'runtime' } = {}) {
  const list = Array.isArray(drops) ? drops : [];
  const bid = batchId || `dedup-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const applied = [];
  const failed = [];

  for (const d of list) {
    try {
      const res = store.deleteSentence(d.dropTopicId, { sentenceId: d.dropSentenceId, reason: `dedup:${bid}:${d.kind}` }, { actor });
      applied.push({
        topicId: d.dropTopicId,
        sentenceId: d.dropSentenceId,
        removedSha: res && res.removedSha ? res.removedSha : null,
        kind: d.kind,
        chars: d.dropChars,
      });
    } catch (e) {
      failed.push({ topicId: d.dropTopicId, sentenceId: d.dropSentenceId, error: String((e && e.message) || e) });
    }
  }

  if (applied.length > 0 && typeof store._jsonMeta === 'function' && typeof store._setJsonMeta === 'function') {
    const batches = store._jsonMeta('dedup.batches', {});
    const next = (batches && typeof batches === 'object' && !Array.isArray(batches)) ? { ...batches } : {};
    next[bid] = {
      at: store.nowMs(),
      count: applied.length,
      savedChars: applied.reduce((a, x) => a + (x.chars || 0), 0),
      items: applied,
    };
    store._setJsonMeta('dedup.batches', next);
    if (typeof store._audit === 'function') {
      store._audit('dedup.apply', {
        at: store.nowMs(),
        actor,
        detail: { batchId: bid, count: applied.length, savedChars: next[bid].savedChars, failed: failed.length },
      });
    }
  }

  return { ok: true, batchId: bid, appliedCount: applied.length, failedCount: failed.length, applied, failed };
}

/**
 * 按 batchId 一键回滚：清除该批次写入的 deleted.index / deleted.sha:* 墓碑，使原句立即恢复到活跃检索视图。
 */
export function rollbackDeduplication(store, batchId, { actor = 'runtime' } = {}) {
  const bid = String(batchId || '').trim();
  if (!bid) throw new Error('rollback 需要有效的 batchId');
  const batches = typeof store._jsonMeta === 'function' ? store._jsonMeta('dedup.batches', {}) : {};
  const rec = batches && batches[bid];
  if (!rec || !Array.isArray(rec.items)) {
    return { ok: false, error: `未找到批次：${bid}`, restored: 0 };
  }
  const targetIds = new Set(rec.items.map((x) => Number(x.sentenceId)));
  const targetShas = new Set(rec.items.map((x) => x.removedSha).filter(Boolean));

  const idx = typeof store._jsonMeta === 'function' ? store._jsonMeta('deleted.index', []) : [];
  const arr = Array.isArray(idx) ? idx : [];
  const kept = [];
  let restored = 0;
  for (const entry of arr) {
    if (entry && targetIds.has(Number(entry.sentenceId))) {
      restored += 1;
      if (entry.sha) targetShas.add(entry.sha);
    } else {
      kept.push(entry);
    }
  }
  if (typeof store._setJsonMeta === 'function') store._setJsonMeta('deleted.index', kept);

  // 清理 deleted.sha:* 标记（防止旧 sha 墓碑残留）
  const db = store && store.be && store.be.db;
  if (db && typeof db.prepare === 'function') {
    const delStmt = db.prepare('DELETE FROM meta WHERE key = ?');
    for (const sha of targetShas) {
      try { delStmt.run('deleted.sha:' + sha); } catch { /* ignore */ }
    }
  }

  const nextBatches = { ...batches };
  nextBatches[bid] = { ...rec, rolledBackAt: store.nowMs() };
  if (typeof store._setJsonMeta === 'function') store._setJsonMeta('dedup.batches', nextBatches);
  if (typeof store._audit === 'function') {
    store._audit('dedup.rollback', {
      at: store.nowMs(),
      actor,
      detail: { batchId: bid, restored },
    });
  }
  return { ok: true, batchId: bid, restored };
}

export function formatReportMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# 记忆库跨主题重复检测报告（活跃口径）',
    '',
    `- 可搜索活跃规模：${s.searchableTopics} 主题 / ${s.searchableSentences} 句 / ${s.searchableChars.toLocaleString()} 字符`,
    `- 结论时效表 \`- LNNN：\` 拷贝副本：${s.legacyConflictCopies} 句（可省 ${s.legacyConflictChars.toLocaleString()} 字）`,
    `- 合计可去重：${s.totalDropCount} 句 / ${s.totalSavedChars.toLocaleString()} 字（占可搜索 ${s.savedRatioPct}%）`,
    `- P2 建议人工复核合并的主题对：${s.mergeSuggestionCount} 对`,
    ...(s.safetyGuardEnabled
      ? [`- **信息量保护已开启**（编辑距离容差 ${s.safetyTolerance}）：另有 ${s.unsafeSkippedCount} 句 / ${s.unsafeSkippedChars.toLocaleString()} 字因「删除方有独有信息」被拦下，不进自动去重清单`]
      : ['- ⚠️ 信息量保护已**关闭**（`--no-safety`）：可能删除内容有差异的句子']),
    '',
  ];
  if (report.mergeSuggestions.length) {
    lines.push('## P2 主题合并建议（重复句 ≥ 3）', '', '| 重复句 | 可省字数 | 建议保留 | 建议并入 | 名称相似度 |', '|---|---|---|---|---|');
    for (const m of report.mergeSuggestions.slice(0, 20)) {
      const keepName = m.recommendedKeep === m.topicA ? m.nameA : m.nameB;
      const dropName = m.recommendedMergeFrom === m.topicA ? m.nameA : m.nameB;
      lines.push(`| ${m.dupCount} | ${m.savedChars} | ${m.recommendedKeep}「${keepName}」 | ${m.recommendedMergeFrom}「${dropName}」 | ${m.nameSim} |`);
    }
    lines.push('');
  }
  if (report.drops.length) {
    lines.push('## 待去重句子预览（前 25 条）', '', '| 类型 | 相似度 | 拟作废 | 保留原文 | 预览 |', '|---|---|---|---|---|');
    for (const d of report.drops.slice(0, 25)) {
      lines.push(`| ${d.kind} | ${d.sim} | ${d.dropTopicId}#${d.dropSentenceId} (${d.dropChars}字) | ${d.keepTopicId}#${d.keepSentenceId} | ${d.dropPreview.replace(/\|/g, '\\|')} |`);
    }
  }
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const dbPath = args.find((a) => !a.startsWith('-'));
  if (!dbPath || args.includes('--help') || args.includes('-h')) {
    console.log('用法: node tools/dedup-topics.mjs <mem.db路径> [--detect|--dry-run|--apply|--rollback <batchId>] [--scope=all|legacy-conflict|cross-topic] [--min-jaccard=0.35] [--format=md|json] [--out=<path>]');
    process.exit(dbPath ? 0 : 1);
  }
  const flagVal = (prefix, fallback = null) => {
    const hit = args.find((a) => a.startsWith(prefix + '='));
    return hit ? hit.slice(prefix.length + 1) : fallback;
  };
  const isApply = args.includes('--apply');
  const rbIdx = args.indexOf('--rollback');
  const rollbackId = rbIdx >= 0 ? (args[rbIdx + 1] || flagVal('--rollback')) : flagVal('--rollback');
  const scope = flagVal('--scope', 'all');
  const minJaccard = Number(flagVal('--min-jaccard', '0.35'));
  const minCos = Number(flagVal('--min-cos', '0.92'));
  const format = flagVal('--format', 'md');
  const outPath = flagVal('--out', null);
  // [4.5.58 / 信息量保护] 默认开启；`--no-safety` 关闭（不推荐，会退回旧行为）
  const safetyGuard = !args.includes('--no-safety');
  const safetyTolerance = Number(flagVal('--safety-tolerance', '3'));

  const readOnly = !isApply && !rollbackId;
  if (isApply && !args.includes('--no-backup')) {
    const bak = `${dbPath}.bak.${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(dbPath, bak);
    console.log(`[backup] 已备份数据库至 ${bak}`);
  }

  const be = new SqliteBackend(dbPath, { readOnly });
  const store = new MemoryStore(be);
  try {
    if (rollbackId) {
      const res = rollbackDeduplication(store, rollbackId);
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    const report = await detectDuplicates(store, { scope, minJaccard, minCos, safetyGuard, safetyTolerance });
    const text = format === 'json' ? JSON.stringify(report, null, 2) : formatReportMarkdown(report);
    if (outPath) {
      fs.writeFileSync(path.resolve(outPath), text, 'utf8');
      console.log(`已写出报告：${outPath}`);
    } else {
      console.log(text);
    }
    if (isApply) {
      const res = applyDeduplication(store, report.drops);
      console.log(`\n[apply] 完成：batchId=${res.batchId}，已写墓碑 ${res.appliedCount} 句（失败 ${res.failedCount}），可用 --rollback ${res.batchId} 一键恢复。`);
    }
  } finally {
    try { be.close(); } catch {}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
