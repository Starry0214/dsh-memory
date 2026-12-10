import { isNoteTopicName, isNotePointerText, TOPIC_STATE_LABEL } from "./guards.mjs";
import * as p25Topics from "./p25-topics.mjs";
import {
  formatSentenceTimeTag,
  formatTopicDateTag,
  topicDbSupersedeMap,
  dayStrLocal,
} from "./render.mjs";

export const TOPICDB_SEARCH_BUDGET = 4000;
export const TOPICDB_SEARCH_BUDGET_BRIEF = 1400;
export const TOPICDB_REGISTRY_MAX_CHARS = 1500;

const HIT_DEDUPE_MS = 60 * 60 * 1000;
const HIT_LAST = new Map();

const _ZH_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;
const _CJK_RUN_RE = /[\u4e00-\u9fff]{4,}/;
const _ZH_STOP_WORDS = new Set([
  "的", "了", "和", "是", "在", "有", "我", "你", "他", "她", "它", "们",
  "这", "那", "吗", "呢", "吧", "啊", "把", "被", "给", "对", "与", "及", "或", "等", "个", "中", "上", "下",
]);

export function topicDbRawTokens(q) {
  const s = String(q || "").toLowerCase();
  const parts = s.split(/[\s,，、;；:：|/\\()（）\[\]【】"']+/).filter(Boolean);
  const out = new Set(parts);
  if (s.trim().length >= 2 && !out.size) out.add(s.trim());
  return [...out].filter((x) => x.length >= 1);
}

export function topicDbTokens(q) {
  const s = String(q || "").toLowerCase();
  const parts = s.split(/[\s,，、;；:：|/\\()（）\[\]【】"']+/).filter(Boolean);
  const out = new Set(parts);
  if (_ZH_SEGMENTER) {
    for (const part of parts) {
      if (!_CJK_RUN_RE.test(part)) continue;
      for (const seg of _ZH_SEGMENTER.segment(part)) {
        if (!seg.isWordLike) continue;
        const w = String(seg.segment || "").trim();
        if (w.length >= 2 && !_ZH_STOP_WORDS.has(w)) out.add(w);
      }
    }
  }
  if (s.trim().length >= 2 && !out.size) out.add(s.trim());
  return [...out].filter((x) => x.length >= 1);
}

export function mergeSemanticRrf(scored, semList, liveTopics, { k = 60 } = {}) {
  if (!Array.isArray(semList) || !semList.length) return scored;
  const byId = new Map();
  scored.forEach((entry, idx) => byId.set(entry.topic.id, { entry, rrf: 1 / (k + idx + 1) }));
  const liveById = new Map((Array.isArray(liveTopics) ? liveTopics : []).map((t) => [t.id, t]));
  semList.forEach((sh, idx) => {
    const tid = sh && (sh.topicId || sh.id);
    if (!tid) return;
    const add = 1 / (k + idx + 1);
    const cur = byId.get(tid);
    if (cur) cur.rrf += add;
    else if (liveById.has(tid)) byId.set(tid, { entry: { topic: liveById.get(tid), score: 0, hits: [] }, rrf: add });
  });
  return [...byId.values()]
    .sort((a, b) => b.rrf - a.rrf || b.entry.score - a.entry.score)
    .map((m) => ({ ...m.entry, score: Math.round(m.rrf * 10000) / 100 }));
}

export function topicDbTriggers(t) {
  if (Array.isArray(t && t.effectiveTriggers)) {
    return t.effectiveTriggers.map((x) => String(x)).filter(Boolean);
  }
  const list = Array.isArray(t && t.activeTriggers)
    ? t.activeTriggers
    : Array.isArray(t && t.triggers)
      ? t.triggers
      : [];
  return list.map((x) => String(x)).filter(Boolean);
}

export function topicDbAllTriggers(t) {
  const list = Array.isArray(t && t.activeTriggers)
    ? t.activeTriggers
    : Array.isArray(t && t.triggers)
      ? t.triggers
      : [];
  return list.map((x) => String(x)).filter(Boolean);
}

export function topicDbGenericTriggers(t) {
  return Array.isArray(t && t.genericTriggers)
    ? t.genericTriggers.map((x) => String(x)).filter(Boolean)
    : [];
}

export function topicDbGenericTag(t, { sep = " " } = {}) {
  const g = topicDbGenericTriggers(t);
  return g.length ? `${sep}[泛化已忽略: ${g.join(", ")}]` : "";
}

export function topicDbLevelMap(store, rows) {
  const explicit = new Map();
  let be = null;
  try {
    be = store && store.be ? store.be : null;
  } catch {
    be = null;
  }
  if (be && typeof be.listMeta === "function") {
    try {
      for (const m of be.listMeta()) {
        if (m && typeof m.key === "string" && m.key.startsWith("level:") && m.value) {
          explicit.set(m.key.slice(6), String(m.value));
        }
      }
    } catch {
      // fallback below
    }
  }
  if (!explicit.size && be && typeof be.getMeta === "function") {
    for (const t of rows) {
      try {
        const v = be.getMeta("level:" + t.id);
        if (v) explicit.set(t.id, String(v));
      } catch {
        // ignore
      }
    }
  }

  const byId = new Map(rows.map((t) => [t.id, t]));
  const hasChild = new Set(rows.filter((t) => t.parentId).map((t) => t.parentId));
  const memo = new Map();

  const lvOf = (id, seen) => {
    if (memo.has(id)) return memo.get(id);
    const ex = explicit.get(id);
    if (ex) {
      memo.set(id, ex);
      return ex;
    }
    const t = byId.get(id);
    if (!t) return "detail";
    const s = seen || new Set();
    if (s.has(id)) {
      memo.set(id, "detail");
      return "detail";
    }
    s.add(id);
    let lv = "detail";
    if (t.parentId) {
      const pl = lvOf(t.parentId, s);
      lv = pl === "domain" ? "project" : "detail";
    } else {
      lv = hasChild.has(id) ? "project" : "detail";
    }
    memo.set(id, lv);
    return lv;
  };

  const map = new Map();
  for (const t of rows) map.set(t.id, lvOf(t.id));
  return map;
}

export function topicDbHierarchy(store, rows, levelMap) {
  const lv = levelMap || topicDbLevelMap(store, rows);
  const live = rows.filter((t) => t.state !== "archived" && !t.mergedInto);
  const levelOfRow = (t) => lv.get(t.id) || "detail";
  const pickIdName = (t) => ({ id: t.id, name: t.name, state: t.state || null });

  const domains = live.filter((t) => levelOfRow(t) === "domain").sort((a, b) => (a.id < b.id ? -1 : 1));
  const projectsAll = live.filter((t) => levelOfRow(t) === "project");
  const detailsAll = live.filter((t) => levelOfRow(t) === "detail" && t.parentId);

  const isSystemTopic = (t) => {
    const nm = String((t && t.name) || "");
    if (isNoteTopicName(nm)) return true;
    return p25Topics.isSessionTopicName(nm);
  };

  const detailNoParent = live.filter((t) => levelOfRow(t) === "detail" && !t.parentId);
  const systemAll = detailNoParent.filter(isSystemTopic);
  const noteAll = systemAll.filter((t) => isNoteTopicName(String((t && t.name) || "")));
  const unmappedAll = detailNoParent.filter((t) => !isSystemTopic(t));

  const TOPICDB_HIER_DETAIL_CAP = 50;
  const TOPICDB_HIER_UNMAPPED_CAP = 50;

  const domainsOut = domains.map((d) => {
    const projs = projectsAll.filter((p) => p.parentId === d.id);
    const direct = detailsAll.filter((x) => x.parentId === d.id);
    return {
      ...pickIdName(d),
      projectCount: projs.length,
      detailCount: projs.reduce((n, p) => n + detailsAll.filter((x) => x.parentId === p.id).length, 0) + direct.length,
      projects: projs.map((p) => {
        const ds = detailsAll.filter((x) => x.parentId === p.id);
        return {
          ...pickIdName(p),
          detailCount: ds.length,
          details: ds.slice(0, TOPICDB_HIER_DETAIL_CAP).map(pickIdName),
        };
      }),
      directDetailCount: direct.length,
      directDetails: direct.slice(0, TOPICDB_HIER_DETAIL_CAP).map(pickIdName),
    };
  });

  const domainIds = new Set(domains.map((d) => d.id));
  const directAll = detailsAll.filter((x) => domainIds.has(x.parentId)).length;

  return {
    main: { domains: domains.length, projects: projectsAll.length, total: domains.length + projectsAll.length },
    details: detailsAll.length,
    unmapped: unmappedAll.length,
    systemTopics: systemAll.length,
    noteTopics: noteAll.length,
    checkpointTopics: systemAll.length - noteAll.length,
    sentences: rows.reduce((s, t) => s + Number(t.sentences || 0), 0),
    physicalSentences: rows.reduce((s, t) => s + Number(t.physicalSentences == null ? t.sentences : t.physicalSentences || 0), 0),
    archived: rows.filter((t) => t.state === "archived").length,
    merged: rows.filter((t) => t.mergedInto).length,
    counts: {
      domains: domains.length,
      projects: projectsAll.length,
      directDetails: directAll,
      details: detailsAll.length,
      unmapped: unmappedAll.length,
      system: systemAll.length,
      notes: noteAll.length,
    },
    domains: domainsOut,
    unmappedItems: unmappedAll.slice(0, TOPICDB_HIER_UNMAPPED_CAP).map(pickIdName),
  };
}

export function noteUnrefinedCount(sentences) {
  if (!Array.isArray(sentences) || !sentences.length) return 0;
  let lastPtr = -1;
  for (let i = sentences.length - 1; i >= 0; i--) {
    const txt = String((sentences[i] && sentences[i].text) || "");
    if (isNotePointerText(txt)) {
      lastPtr = i;
      break;
    }
  }
  return sentences.length - 1 - lastPtr;
}

export function noteUnrefinedStats(store, rowsOpt) {
  const out = { topics: 0, sentences: 0, total: 0, items: [] };
  try {
    if (!store) return out;
    const rows = Array.isArray(rowsOpt) ? rowsOpt : store.topics() || [];
    for (const t of rows) {
      if (!t || !isNoteTopicName(t.name) || String(t.state || "") === "archived") continue;
      let sents = [];
      try {
        sents = store.readTopic(t.id).sentences || [];
      } catch {
        continue;
      }
      const n = noteUnrefinedCount(sents);
      if (n > 0) {
        out.topics += 1;
        out.sentences += n;
        out.items.push({ id: String(t.id), name: String(t.name), count: n });
      }
    }
    out.total = out.items.length;
    out.items.sort((a, b) => b.count - a.count || String(a.id).localeCompare(String(b.id)));
    out.items = out.items.slice(0, 20);
  } catch {
    // ignore
  }
  return out;
}

export function markTopicHits(store, list, runWrite = (fn) => fn()) {
  try {
    if (!store || typeof store.markHit !== "function" || !Array.isArray(list) || !list.length) return 0;
    const now = Date.now();
    if (HIT_LAST.size > 2000) HIT_LAST.clear();
    let n = 0;
    for (const h of list) {
      const t = (h && h.topic) || h || {};
      const id = t && t.id;
      if (!id) continue;
      const local = HIT_LAST.get(id);
      if (local != null && now - local < HIT_DEDUPE_MS) continue;
      const last = t.lastHitAt != null ? Number(t.lastHitAt) : null;
      if (last != null && now - last < HIT_DEDUPE_MS) {
        HIT_LAST.set(id, last);
        continue;
      }
      try {
        runWrite(() => store.markHit(id, { actor: "runtime" }));
        HIT_LAST.set(id, now);
        n += 1;
      } catch {
        // ignore non-critical hit renewal error
      }
    }
    return n;
  } catch {
    return 0;
  }
}

export function topicDbSearchTopics(store, q, { maxTopics = 10, runWrite, semanticHits = null, nowMs = null } = {}) {
  const tokens = topicDbTokens(q);
  const rawExactSet = new Set(topicDbRawTokens(q));
  if (!tokens.length) return { hits: [], conflicts: [] };
  const all = store.topics();

  let bulkRows = null;
  let mergeIds = null;
  try {
    if (typeof store.searchSentencesByTokens === "function") bulkRows = store.searchSentencesByTokens(tokens);
    if (typeof store.mergeViewTopicIds === "function") mergeIds = store.mergeViewTopicIds();
  } catch {
    bulkRows = null;
    mergeIds = null;
  }

  const BM25_K1 = 1.2;
  const BM25_B = 0.75;
  const HEAD_WEIGHT_NAME = 3;
  const HEAD_WEIGHT_TRIGGER = 1;
  const NOTE_TOPIC_SEARCH_PENALTY = 0.6;
  const SEARCH_SCORE_FLOOR = 0.15;

  const live = [];
  const dfMap = new Map();

  for (const t of all) {
    if (t.state === "archived") continue;
    const nameHead = [t.name, ...(t.aliases || [])].join(" ").toLowerCase();
    const trigHead = topicDbTriggers(t).join(" ").toLowerCase();
    const nameHits = tokens.filter((tk) => nameHead.includes(tk));
    const trigHits = tokens.filter((tk) => !nameHead.includes(tk) && trigHead.includes(tk));
    const headHits = nameHits.concat(trigHits);

    let rows;
    if (t.sentences > 0) {
      if (mergeIds && mergeIds.has(t.id)) rows = store.readTopic(t.id).sentences;
      else if (bulkRows) rows = bulkRows.get(t.id) || [];
      else rows = store.readTopic(t.id).sentences;
    } else {
      rows = [];
    }

    const rowHits = [];
    const seen = new Set(headHits);
    for (const r of rows) {
      const low = String(r.text).toLowerCase();
      const hit = tokens.filter((tk) => low.includes(tk));
      if (!hit.length) continue;
      rowHits.push({
        id: r.id,
        text: r.text,
        src: r.src || "",
        createdAt: Number(r.createdAt) || 0,
        updatedAt: Number(r.updatedAt) || 0,
        ord: Number(r.ord) || 0,
        hit,
      });
      for (const tk of hit) seen.add(tk);
    }
    for (const tk of seen) dfMap.set(tk, (dfMap.get(tk) || 0) + 1);
    live.push({ t, nameHits, trigHits, rowHits, dl: Math.max(1, Number(t.chars) || 0) });
  }

  const N = live.length || 1;
  const avgdl = live.length ? live.reduce((a, x) => a + x.dl, 0) / live.length : 1;
  const idfOf = (tk) => {
    const df = dfMap.get(tk) || 0;
    if (!df) return 0;
    const base = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    return tokens.length > rawExactSet.size && rawExactSet.has(tk) ? base * 1.35 : base;
  };

  const refNow = Number.isFinite(nowMs) ? nowMs : Date.now();
  const scored = [];
  for (const item of live) {
    const norm = BM25_K1 * (1 - BM25_B + BM25_B * (item.dl / (avgdl || 1)));
    const tfMap = new Map();
    for (const x of item.rowHits) for (const tk of x.hit) tfMap.set(tk, (tfMap.get(tk) || 0) + 1);

    let score = 0;
    for (const [tk, tf] of tfMap) score += idfOf(tk) * ((tf * (BM25_K1 + 1)) / (tf + norm));
    for (const tk of item.nameHits) score += HEAD_WEIGHT_NAME * idfOf(tk);
    for (const tk of item.trigHits) score += HEAD_WEIGHT_TRIGGER * idfOf(tk);

    if (score > 0) {
      const freshTs = Number(item.t.updatedAt) || 0;
      if (freshTs > 0 && refNow >= freshTs) {
        const ageDays = (refNow - freshTs) / 86400000;
        const decay = Math.exp(-Math.LN2 * (ageDays / 90));
        score *= 0.88 + 0.24 * decay;
      }
    }
    if (score > 0 && isNoteTopicName(item.t.name)) score *= NOTE_TOPIC_SEARCH_PENALTY;
    if (score > 0) {
      const rankedRows =
        item.rowHits.length > 1
          ? item.rowHits.slice().sort((a, b) => {
              let sa = 0;
              let sb = 0;
              for (const tk of a.hit) sa += idfOf(tk);
              for (const tk of b.hit) sb += idfOf(tk);
              return sb - sa || b.updatedAt - a.updatedAt || b.ord - a.ord;
            })
          : item.rowHits;
      const top3Rows = rankedRows.slice(0, 3);
      const hitsArr = top3Rows.map((x) => ({ text: x.text, src: x.src }));
      Object.defineProperty(hitsArr, "_hitsMeta", {
        value: top3Rows.map((x) => ({
          id: x.id,
          createdAt: x.createdAt || 0,
          updatedAt: x.updatedAt || 0,
        })),
        enumerable: false,
        configurable: true,
      });
      scored.push({
        topic: item.t,
        score: Math.round(score * 100) / 100,
        hits: hitsArr,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || (b.topic.updatedAt || 0) - (a.topic.updatedAt || 0));
  const merged =
    Array.isArray(semanticHits) && semanticHits.length
      ? mergeSemanticRrf(scored, semanticHits, live.map((x) => x.t))
      : scored;
  const topScore = merged.length ? merged[0].score : 0;
  const cutoff = topScore > 0 ? topScore * SEARCH_SCORE_FLOOR : 0;
  const hits = merged.filter((x, i) => i === 0 || x.score >= cutoff).slice(0, maxTopics);

  let conflicts = [];
  try {
    const conf = store.queryTriggerConflicts();
    conflicts = (conf.conflicts || []).filter((c) =>
      tokens.some((tk) => String(c.trigger).toLowerCase().includes(tk) || c.norm.includes(tk))
    );
  } catch {
    conflicts = [];
  }

  if (runWrite) {
    markTopicHits(store, hits, runWrite);
  }
  return { hits, conflicts };
}

export function renderCloudInboxHitsBlock(extraInboxHits) {
  if (!Array.isArray(extraInboxHits) || !extraInboxHits.length) return "";
  const lines = extraInboxHits.slice(0, 8).map((item) => {
    const dt = item.createdAt ? `[${dayStrLocal(item.createdAt)}] ` : "";
    const src = item.client ? `[cloud:${item.client}] ` : "[cloud] ";
    const text = String(item.content || item.text || "").trim();
    const shown = text.length > 200 ? text.slice(0, 200) + "…" : text;
    return `  - ${dt}${src}${shown}`;
  });
  return `【云端待同步笔记（origin=cloud，${extraInboxHits.length} 条命中）】\n` + lines.join("\n");
}

export function topicDbRenderSearch(
  store,
  q,
  {
    budget,
    brief = true,
    runWrite,
    semanticHits = null,
    extraInboxHits = [],
    precomputed = null,
    noticeLine = "",
    nullOnZeroHits = false,
  } = {}
) {
  const effectiveBudget = budget || (brief ? TOPICDB_SEARCH_BUDGET_BRIEF : TOPICDB_SEARCH_BUDGET);
  const { hits, conflicts } = precomputed || topicDbSearchTopics(store, q, { maxTopics: 10, runWrite, semanticHits });
  const inboxBlock = renderCloudInboxHitsBlock(extraInboxHits);
  if (!hits.length && !conflicts.length && !inboxBlock) {
    if (nullOnZeroHits) return null;
    return (
      `未找到匹配「${q}」的主题。0 结果不代表从未记录过，请按此升级：\n` +
      `1. 换更少更独特的词（1-3 个罕见词：ID、函数名、文号、精确术语），去掉泛词。\n` +
      `2. 用 memory_topics 看结构 / memory_read 直读对应主题。\n` +
      `3. 要逐字原文（精确命令、用户原话、完整路径/ID）→ 用 session_search 检索原始会话日志。\n` +
      `4. 仍无结果 ⇒ 放宽范围（本会话笔记 → 项目主题 → 全局/跨项目），或确认确实没记过再问用户。`
    );
  }
  if (!hits.length && !conflicts.length && inboxBlock) {
    return `${noticeLine ? noticeLine + "\n\n" : ""}主库镜像未命中「${q}」，但命中了云端待同步笔记：\n\n${inboxBlock}`;
  }

  const headLine =
    (noticeLine ? `${noticeLine}\n` : "") +
    `检索命中 ${hits.length} 个主题（主题账本；按相关度排序，同主题多块已合并）：\n\n`;
  const conflictBlock = conflicts.length
    ? "【冲突·未自动择一】" +
      conflicts
        .map((c) => `trigger「${c.trigger}」同时归属 ${c.topics.map((x) => `${x.id}「${x.name}」`).join(" / ")}`)
        .join("；")
    : "";

  const topicHeadOf = (t, score, hsMeta) => {
    const trig = topicDbTriggers(t);
    return (
      `【主题】topic:${t.id} @ ${TOPIC_STATE_LABEL[t.state] || t.state}「${t.name}」` +
      (trig.length ? ` triggers:${trig.slice(0, 6).join("/")}` : "") +
      topicDbGenericTag(t) +
      `（${t.sentences} 句 / ${t.chars} 字${t.aliases && t.aliases.length ? ` / 别名 ${t.aliases.length}` : ""}${formatTopicDateTag(t, hsMeta)}，相关度 ${score}）`
    );
  };

  const supCounts = topicDbSupersedeMap(store).counts;
  const hitLineOf = (x, meta, lineCap) => {
    const txt = String(x.text == null ? "" : x.text);
    const shown = lineCap > 0 && txt.length > lineCap ? txt.slice(0, lineCap) + "…" : txt;
    const timeTag = formatSentenceTimeTag(meta || x, supCounts);
    return `  - ${timeTag}${shown}${x.src ? ` ⟪${String(x.src).slice(0, 40)}⟫` : ""}`;
  };

  if (!brief) {
    const blocks = [];
    if (inboxBlock) blocks.push(inboxBlock);
    if (conflictBlock) blocks.push(conflictBlock);
    for (const { topic: t, score, hits: hs } of hits) {
      const metaList = (hs && hs._hitsMeta) || [];
      const body = hs.length
        ? hs.map((x, idx) => hitLineOf(x, metaList[idx], 0)).join("\n")
        : "  - （主题名/triggers 命中，无正文行摘录）";
      blocks.push(`${topicHeadOf(t, score, metaList)}\n${body}`);
    }
    let out = headLine + blocks.join("\n\n");
    if (out.length > effectiveBudget) {
      out = out.slice(0, effectiveBudget) + "\n\n[注：主题块超预算已截断，用 memory_read 读具体主题]";
    }
    return out;
  }

  const BRIEF_LINE_CAP = 160;
  const briefTip = "（brief：每主题首条命中行（≤160 字）；更多行传 detail:true，全文用 memory_read）";
  let out =
    headLine +
    (inboxBlock ? inboxBlock + "\n\n" : "") +
    (conflictBlock ? conflictBlock + "\n\n" : "");
  let used = out.length + briefTip.length + 2;
  const fullBlocks = [];
  const restTopics = [];
  const briefHeadOf = (t, score, hsMeta) => {
    const stLbl = TOPIC_STATE_LABEL[t.state] || t.state;
    return `[${t.id}] ${t.name}（${stLbl} · ${t.sentences} 句${formatTopicDateTag(t, hsMeta)} · 相关度 ${score}）`;
  };

  for (const { topic: t, score, hits: hs } of hits) {
    const metaList = (hs && hs._hitsMeta) || [];
    const body = hs.length
      ? hitLineOf(hs[0], metaList[0], BRIEF_LINE_CAP)
      : "  - （主题名/triggers 命中，无正文行摘录）";
    const block = `${briefHeadOf(t, score, metaList)}\n${body}`;
    if (used + block.length + 2 <= effectiveBudget) {
      fullBlocks.push(block);
      used += block.length + 2;
    } else {
      restTopics.push(`- topic:${t.id}「${String(t.name).slice(0, 18)}」相关度 ${score}`);
    }
  }

  out += fullBlocks.join("\n\n");
  if (restTopics.length) {
    out +=
      (fullBlocks.length ? "\n\n" : "") +
      `其余 ${restTopics.length} 个命中主题（被预算截断未展开；用 memory_read 直读）：\n` +
      restTopics.join("\n");
  }
  out += "\n\n" + briefTip;
  const hardCap = effectiveBudget + 600;
  if (out.length > hardCap) out = out.slice(0, hardCap) + "\n[注：输出超预算已硬截断]";
  return out;
}

/**
 * Async search pipeline supporting ② Cloud Rerank and ③ Zero-hit Query Rewrite.
 * Falls back cleanly to sync BM25(+Semantic RRF) whenever enhancers are disabled or fail.
 */
export async function topicDbRenderSearchAsync(
  store,
  q,
  {
    budget,
    brief = true,
    runWrite,
    semanticHits = null,
    rerankHits = null,
    rerankQuery = null,
    zeroHitExpand = null,
    extraInboxHits = [],
    nullOnZeroHits = false,
  } = {}
) {
  const maxFetch = typeof rerankHits === "function" ? 15 : 10;
  let result = topicDbSearchTopics(store, q, { maxTopics: maxFetch, runWrite, semanticHits });
  let noticeLine = "";

  // ③ Zero-hit query rewrite
  if (!result.hits.length && typeof zeroHitExpand === "function") {
    try {
      const expanded = await zeroHitExpand(q);
      if (Array.isArray(expanded) && expanded.length) {
        const rewrittenQ = expanded.join(" ");
        const retry = topicDbSearchTopics(store, rewrittenQ, { maxTopics: maxFetch, runWrite, semanticHits: null });
        if (retry.hits.length) {
          result = retry;
          noticeLine = `（原词「${q}」0 命中，已自动改写为「${rewrittenQ}」重搜）`;
        }
      }
    } catch {
      // fail-open
    }
  }

  // ② Cloud rerank
  let rerankApplied = false;
  if (result.hits.length >= 2 && typeof rerankHits === "function") {
    try {
      const reranked = await rerankHits(rerankQuery || q, result.hits);
      if (Array.isArray(reranked) && reranked.length) {
        rerankApplied = reranked !== result.hits;
        result = { ...result, hits: reranked.slice(0, 10) };
      }
    } catch {
      // fail-open
    }
  } else if (result.hits.length > 10) {
    result = { ...result, hits: result.hits.slice(0, 10) };
  }

  // 增强生效状态（让调用方/用户一眼看出向量、重排是否真的参与）
  const semN = Array.isArray(semanticHits) ? semanticHits.length : 0;
  const statusLine =
    `[增强] 向量=${semN ? `参与(${semN}主题)` : "未参与"} 重排=${rerankApplied ? "已执行" : "未执行"}`;
  noticeLine = noticeLine ? `${noticeLine}\n${statusLine}` : statusLine;

  return topicDbRenderSearch(store, q, {
    budget,
    brief,
    runWrite: null, // hits already marked above
    semanticHits,
    extraInboxHits,
    precomputed: result,
    noticeLine,
    nullOnZeroHits,
  });
}

export function topicDbRegistrySlice(store, { maxChars = TOPICDB_REGISTRY_MAX_CHARS, limit = 12 } = {}) {
  const all = store
    .topics()
    .filter((t) => t.state === "active" || t.state === "draft" || t.state === "needs_review" || t.state === "dormant");
  if (!all.length) return null;
  all.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || (a.id < b.id ? -1 : 1));
  const lines = [];
  for (const t of all) {
    if (lines.length >= limit) break;
    const trig = topicDbTriggers(t);
    const line =
      `- ${t.id} @ ${TOPIC_STATE_LABEL[t.state] || t.state}「${String(t.name).slice(0, 14)}」` +
      (trig.length ? ` trig:${trig.slice(0, 3).join("/")}` : "") +
      ` · ${t.sentences} 句`;
    lines.push(line);
  }
  let out = "【dsh-memory · 主题注册表】（ID/状态/名字/triggers；正文用 memory_read，检索用 memory_search）\n" + lines.join("\n");
  if (out.length > maxChars) out = out.slice(0, maxChars) + "\n- …（剩余主题用 memory_topics 查看）";
  return out;
}

export function latestCheckpointSlice(
  store,
  cwd,
  { currentSid8 = "", maxChars = 3200, projKey = "", projAliases = [] } = {}
) {
  try {
    const rows = store.topics() || [];
    const wsKey = p25Topics.normalizeWorkspace(cwd || "");
    const wantLine = wsKey ? p25Topics.lineName(wsKey) : "";
    const lineTopic = wantLine ? rows.find((t) => t && String(t.name || "") === wantLine) : null;

    let candidates = [];
    if (lineTopic) {
      candidates = rows.filter((t) => {
        if (!t || t.state === "archived") return false;
        if (String(t.parentId || "") !== String(lineTopic.id)) return false;
        const p = p25Topics.parseSessionTopicName(String(t.name || ""));
        return p && (!currentSid8 || p.sid8 !== currentSid8);
      });
    }
    if (!candidates.length) {
      candidates = rows.filter((t) => {
        if (!t || t.state === "archived") return false;
        const p = p25Topics.parseSessionTopicName(String(t.name || ""));
        return p && (!currentSid8 || p.sid8 !== currentSid8);
      });
    }

    if (candidates.length) {
      candidates.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      for (const pick of candidates) {
        let sents = [];
        try {
          const rt = store.readTopic(pick.id);
          sents = (rt && rt.sentences) || [];
        } catch {
          sents = [];
        }
        if (!sents.length) continue;
        let text = String(sents[sents.length - 1].text || "").trim();
        if (!text) continue;
        if (text.length > maxChars) text = text.slice(0, maxChars) + "\n[注：检查点超注入预算已截断]";
        return `【最近检查点（${pick.name}）】\n${text}`;
      }
    }

    // Fall back to D8 daily date topics under 会话检查点 (last 7 days, newest sentence first)
    const legacyLine = rows.find(
      (t) => t && (t.name === p25Topics.LEGACY_LINE_NAME || t.name === "会话检查点")
    );
    if (legacyLine) {
      const now = new Date();
      for (let i = 0; i < 7; i++) {
        const d = new Date(now);
        d.setDate(now.getDate() - i);
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const day = `${y}-${m}-${dd}`;

        const dayTopic = rows.find((t) => {
          if (!t || t.state === "archived") return false;
          if (String(t.parentId || "") !== String(legacyLine.id)) return false;
          const nm = String(t.name || "").trim();
          return nm === day || nm.startsWith(day);
        });

        if (!dayTopic) continue;

        let sents = [];
        try {
          const rt = store.readTopic(dayTopic.id);
          sents = (rt && rt.sentences) || [];
        } catch {
          sents = [];
        }

        let validTexts = sents
          .map((s) => String(s && s.text != null ? s.text : s).trim())
          .filter(Boolean);
        if (projKey) {
          const words = [String(projKey), ...(Array.isArray(projAliases) ? projAliases : [])]
            .map((w) => String(w || "").trim().toLowerCase())
            .filter((w) => w.length >= 2);
          if (words.length) {
            validTexts = validTexts.filter((s) => words.some((w) => s.toLowerCase().includes(w)));
          }
        }
        if (!validTexts.length) continue;

        // newest sentence first
        const reversed = validTexts.reverse();
        let text = reversed.join("\n\n");
        if (text.length > maxChars) {
          text = text.slice(0, maxChars) + "\n[注：检查点超注入预算已截断]";
        }
        return `【最近检查点（${dayTopic.name}）】\n${text}`;
      }
    }

    return null;
  } catch {
    return null;
  }
}
