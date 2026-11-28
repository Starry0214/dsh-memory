/**
 * src/search-helpers.js —— 独立拆出的纯函数检索切词、RRF 融合与 Dream 前置去重模块
 * 无任何宿主/IO 依赖，可直接被 index.js、tools/eval-search.mjs 与单元测试共用。
 */
const _ZH_SEGMENTER = (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function")
  ? new Intl.Segmenter("zh-CN", { granularity: "word" })
  : null;
const _CJK_RUN_RE = /[\u4e00-\u9fff]{4,}/;
const _ZH_STOP_WORDS = new Set(["的", "了", "和", "是", "在", "有", "我", "你", "他", "她", "它", "们", "这", "那", "吗", "呢", "吧", "啊", "把", "被", "给", "对", "与", "及", "或", "等", "个", "中", "上", "下"]);
const DREAM_TRIVIAL_NOTE_RE = /^((好的|收到|谢谢|多谢|感谢|明白|ok|done|继续|好|行|嗯|知道了)[。！!?.，,\s]*){1,3}$/i;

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

function charBigrams(str) {
  const clean = String(str || "").toLowerCase().replace(/[\s\u3000，。！？、；：,.!?;:()（）\[\]【】"']+/g, "");
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
}

function jaccardSim(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

export function dreamDedupeNoteLines(sentences, { jaccardThreshold = 0.82 } = {}) {
  const ss = Array.isArray(sentences) ? sentences : [];
  const seen = new Set();
  const kept = [];
  for (const item of ss) {
    const raw = String((item && typeof item === "object") ? (item.text ?? "") : (item ?? "")).trim();
    if (!raw || raw.length < 4 || DREAM_TRIVIAL_NOTE_RE.test(raw)) continue;
    const key = raw.toLowerCase().replace(/[\s\u3000]+/g, " ");
    if (seen.has(key)) continue;
    const bg = charBigrams(raw);
    let mergedIdx = -1;
    if (bg.size >= 4) {
      for (let i = 0; i < kept.length; i++) {
        const sim = jaccardSim(bg, kept[i].bigrams);
        let inter = 0; for (const x of bg) if (kept[i].bigrams.has(x)) inter += 1;
        const contain = inter / Math.min(bg.size, kept[i].bigrams.size);
        if (sim >= jaccardThreshold || contain >= 0.90) { mergedIdx = i; break; }
      }
    }
    seen.add(key);
    if (mergedIdx >= 0) {
      if (raw.length > kept[mergedIdx].raw.length) kept[mergedIdx] = { item, raw, bigrams: bg };
    } else {
      kept.push({ item, raw, bigrams: bg });
    }
  }
  return kept.map((k) => k.item);
}

export function dreamShouldSkipZeroDeltaNote(unrefSentences) {
  return dreamDedupeNoteLines(unrefSentences).length === 0;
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
