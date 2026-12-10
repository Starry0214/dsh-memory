import fs from "node:fs";
import path from "node:path";
import { openMemoryStore } from "./store.mjs";
import { createLocalStandardAuth } from "./auth.mjs";
import { buildBootstrapPayload } from "./bootstrap.mjs";
import {
  READ_TOPIC_BUDGET_CHARS,
  stripMemoryLineDecorations,
  topicDbSupersedeMap,
  renderSentenceLine,
  renderBudgetedTopic,
  formatTopicDateTag,
} from "./render.mjs";
import * as p25Topics from "./p25-topics.mjs";
import * as pendingInstructions from "./pending-instructions.mjs";
import {
  TOPIC_STATE_LABEL,
  INDEX_TOPIC_NAME_RE,
  isNoteTopicName,
  isNotePointerText,
  isDailyMemoryTopic,
  isDailyMemoryTopicName,
  isRenameProtectedTopicName,
  p25SessionTopicWriteGuard,
  stripSrcTag,
  tierLimitForTopic,
  portablePath,
} from "./guards.mjs";
import {
  topicDbTriggers,
  topicDbAllTriggers,
  topicDbGenericTag,
  topicDbLevelMap,
  topicDbHierarchy,
  noteUnrefinedStats,
  markTopicHits,
  topicDbRenderSearch,
  topicDbRenderSearchAsync,
  TOPICDB_SEARCH_BUDGET,
  TOPICDB_SEARCH_BUDGET_BRIEF,
} from "./search.mjs";

const STABLE_FILE_BUDGETS = Object.freeze({
  "global.md": 3000,
  "index.md": 2000,
});

const MEM_PTR_RE =
  /(?:See|see|参见|详见|参考|见|→)[^\n]{0,10}?((?:knowledge|projects|tools|sessions)\/[^\s)）(（,，;；、"'`<>《》*|{}]+?\.md)/g;
const MEM_PTR_DESC_RE =
  /未落盘|未成功|待补|尚未|未建立|未生成|暂缺|不存在|缺失|已移入|已轮转|已归档|已删除/;

function memPointerTargetExists(memoryRoot, rel) {
  try {
    return fs.existsSync(path.join(memoryRoot, rel));
  } catch {
    return false;
  }
}

function memPointerArchived(memoryRoot, rel) {
  const m = /^sessions\/([^/]+\.md)$/.exec(rel);
  if (!m) return false;
  try {
    return fs.existsSync(path.join(memoryRoot, "sessions", "archive", m[1]));
  } catch {
    return false;
  }
}

function memPointerHits(text) {
  const out = [];
  const s = String(text || "");
  if (!s) return out;
  for (const m of s.matchAll(MEM_PTR_RE)) {
    const ls = s.lastIndexOf("\n", m.index) + 1;
    let le = s.indexOf("\n", m.index);
    if (le < 0) le = s.length;
    out.push({ rel: m[1], desc: MEM_PTR_DESC_RE.test(s.slice(ls, le)) });
  }
  return out;
}

function topicNormName(s) {
  try {
    return String(s == null ? "" : s)
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[\s_\-·・,，.。:：/\\()（）\[\]【】]/g, "");
  } catch {
    return String(s == null ? "" : s).toLowerCase();
  }
}

function topicLev(a, b) {
  const A = String(a == null ? "" : a);
  const B = String(b == null ? "" : b);
  if (A === B) return 0;
  const m = A.length;
  const n = B.length;
  if (!m) return n;
  if (!n) return m;
  let prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (A.charCodeAt(i - 1) === B.charCodeAt(j - 1) ? 0 : 1)
      );
    }
    prev = cur;
  }
  return prev[n];
}

const TOPIC_HEALTH_TTL_MS = 5 * 60 * 1000;
const TOPIC_HEALTH_CACHE = new Map();

function topicHealthMetrics(rows, opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const list = Array.isArray(rows) ? rows : [];
  let maxUpd = 0;
  for (const t of list) maxUpd = Math.max(maxUpd, Number((t && (t.updatedAt || t.updated_at)) || 0));
  const dbKey = String(opts.dbPath || "");
  const sig = `${dbKey}:${list.length}:${maxUpd}`;
  const cached = TOPIC_HEALTH_CACHE.get(dbKey);
  if (cached && cached.sig === sig && now - cached.at < TOPIC_HEALTH_TTL_MS) {
    return { ...cached.data, cached: true };
  }
  if (TOPIC_HEALTH_CACHE.size > 32) TOPIC_HEALTH_CACHE.clear();

  const active = list.filter((t) => t && String(t.state || "") === "active" && !t.mergedInto);
  const isSys = (t) =>
    isNoteTopicName(String((t && t.name) || "")) || p25Topics.isSessionTopicName(String((t && t.name) || ""));
  const isIdx = (t) => INDEX_TOPIC_NAME_RE.test(String((t && t.name) || ""));

  const trigMap = new Map();
  for (const t of active) {
    const trigs = Array.isArray(t.activeTriggers) ? t.activeTriggers : Array.isArray(t.triggers) ? t.triggers : [];
    for (const tr of new Set(trigs.map((x) => topicNormName(x)).filter(Boolean))) {
      if (!trigMap.has(tr)) trigMap.set(tr, new Set());
      trigMap.get(tr).add(String(t.id));
    }
  }
  let dupTriggers = 0;
  for (const set of trigMap.values()) if (set.size >= 2) dupTriggers += 1;

  const fragments = active.filter((t) => !isSys(t) && !isIdx(t) && Number(t.sentences || 0) < 3).length;

  const hasChild = new Set(list.filter((t) => t && t.parentId).map((t) => String(t.parentId)));
  const orphans =
    opts.orphans != null
      ? Number(opts.orphans)
      : list.filter((t) => t && String(t.state || "") === "active" && !t.parentId && !hasChild.has(String(t.id)) && !isSys(t) && !isIdx(t)).length;

  const oversized = active.filter((t) => !isIdx(t) && Number(t.chars || 0) > 40000).length;

  const cand = active.filter((t) => !isSys(t) && !isIdx(t));
  const byTrig = new Map();
  for (const t of cand) {
    const trigs = Array.isArray(t.activeTriggers) ? t.activeTriggers : Array.isArray(t.triggers) ? t.triggers : [];
    for (const tr of new Set(trigs.map((x) => topicNormName(x)).filter(Boolean))) {
      if (!byTrig.has(tr)) byTrig.set(tr, []);
      byTrig.get(tr).push(String(t.id));
    }
  }
  const byId = new Map(cand.map((t) => [String(t.id), t]));
  const pairShared = new Map();
  for (const ids of byTrig.values()) {
    if (ids.length < 2 || ids.length > 200) continue;
    for (let i = 0; i < ids.length; i++) {
      for (let j = i + 1; j < ids.length; j++) {
        const a = ids[i] < ids[j] ? ids[i] : ids[j];
        const b = ids[i] < ids[j] ? ids[j] : ids[i];
        const k = `${a}|${b}`;
        pairShared.set(k, (pairShared.get(k) || 0) + 1);
      }
    }
  }
  let nearDupPairs = 0;
  for (const [k, shared] of pairShared) {
    if (shared < 2) continue;
    const [a, b] = k.split("|");
    const ta = byId.get(a);
    const tb = byId.get(b);
    if (!ta || !tb) continue;
    const na = topicNormName(ta.name);
    const nb = topicNormName(tb.name);
    let nameRelated = false;
    if (na && nb) {
      if (na === nb) nameRelated = true;
      else if (Math.min(na.length, nb.length) >= 4 && (na.includes(nb) || nb.includes(na))) nameRelated = true;
      else if (Math.min(na.length, nb.length) >= 4 && topicLev(na, nb) <= 2) nameRelated = true;
    }
    if (nameRelated || shared >= 3) nearDupPairs += 1;
  }

  const data = { dupTriggers, fragments, orphans, nearDupPairs, oversized, at: now, cached: false };
  TOPIC_HEALTH_CACHE.set(dbKey, { at: now, sig, data });
  return data;
}

function topicHealthLineText(m) {
  const x = m || {};
  const n = (v) => Number(v || 0);
  if (!n(x.dupTriggers) && !n(x.fragments) && !n(x.nearDupPairs) && !n(x.oversized) && !n(x.orphans)) {
    return "主题卫生：良好";
  }
  return (
    `主题卫生：重复 trigger ${n(x.dupTriggers)} · 碎片 ${n(x.fragments)} · 近重复 ${n(x.nearDupPairs)} 对 · 超限 ${n(x.oversized)}` +
    (n(x.orphans) ? ` · 未归类 ${n(x.orphans)}` : "")
  );
}

function jsonText(obj, isError = false) {
  return { text: JSON.stringify(obj), isError };
}

function plainText(text, isError = false) {
  return { text: String(text == null ? "" : text), isError };
}

function errPayload(err) {
  if (!err) return { ok: false, code: "UNKNOWN", message: "unknown error" };
  return {
    ok: false,
    code: err.code || "ERR",
    message: err.message || String(err),
    ...(err.detail !== undefined ? { detail: err.detail } : {}),
  };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

function resolveStableFileRel(rawFile) {
  const rel = portablePath(rawFile).trim().replace(/^\.\//, "");
  if (rel === "global.md" || rel === "index.md") return rel;
  return null;
}

function simulateStablePatch(existing, patch) {
  const act = String(patch.action || "");
  if (act === "edit") {
    const oldStr = String(patch.old_string == null ? "" : patch.old_string);
    const newStr = String(patch.new_string == null ? "" : patch.new_string);
    if (!oldStr) return { ok: false, code: "BAD_ARG", message: "edit requires non-empty old_string" };
    const parts = existing.split(oldStr);
    if (parts.length === 1) return { ok: false, code: "TEXT_MISMATCH", message: "old_string not found in file" };
    if (parts.length > 2) return { ok: false, code: "TEXT_NOT_UNIQUE", message: `old_string matched ${parts.length - 1} times` };
    return { ok: true, next: parts[0] + newStr + parts[1] };
  }
  if (act === "append") {
    const content = String(patch.content == null ? "" : patch.content);
    if (!content.trim()) return { ok: false, code: "BAD_ARG", message: "append requires non-empty content" };
    const sep = existing && !existing.endsWith("\n") ? "\n" : "";
    return { ok: true, next: existing + sep + content };
  }
  if (act === "replace") {
    const content = String(patch.content == null ? "" : patch.content);
    if (!content.trim()) return { ok: false, code: "BAD_ARG", message: "replace requires non-empty content" };
    const shrinkRatio = existing.length > 0 ? (existing.length - content.length) / existing.length : 0;
    if (shrinkRatio > 0.3 && patch.full_rewrite !== true) {
      return {
        ok: false,
        code: "SHRINK_GUARD",
        message: `replace shrinks file from ${existing.length} to ${content.length} chars (>30%); pass full_rewrite:true to confirm.`,
      };
    }
    return { ok: true, next: content };
  }
  if (act === "delete") {
    const content = String(patch.content == null ? "" : patch.content);
    if (!content) return { ok: false, code: "BAD_ARG", message: "delete requires content" };
    const parts = existing.split(content);
    if (parts.length === 1) return { ok: false, code: "TEXT_MISMATCH", message: "delete target not found" };
    if (parts.length > 2) return { ok: false, code: "TEXT_NOT_UNIQUE", message: `delete target matched ${parts.length - 1} times` };
    return { ok: true, next: parts[0] + parts[1] };
  }
  return { ok: false, code: "BAD_OP", message: `Unsupported action: ${act}` };
}

export function resolveIdsWithDriftGuard(store, topicId, rawIds, sents, dstLiveSet) {
  const uniq = [
    ...new Set(
      (rawIds || [])
        .map((x) => String(x == null ? "" : x).trim().replace(/^#/, ""))
        .filter(Boolean)
    ),
  ];
  if (!uniq.length) return { ok: false, code: "BAD_ARG", message: "sentence_ids 不能为空" };
  const liveSet = new Set((sents || []).map((s) => String(s.id)));
  const dstSet = dstLiveSet instanceof Set ? dstLiveSet : new Set();
  const validIds = [];
  const missing = [];
  const alreadyInTarget = [];
  for (const id of uniq) {
    if (liveSet.has(id)) validIds.push(id);
    else if (dstSet.has(id)) alreadyInTarget.push(id);
    else missing.push(id);
  }
  if (!missing.length) {
    return { ok: true, validIds, skippedDriftedIds: [], alreadyInTarget };
  }
  let deletedSet = new Set();
  try {
    const rawDel = store && typeof store._metaGet === "function" ? store._metaGet("deleted.index") : null;
    const arr = rawDel ? JSON.parse(rawDel) : [];
    deletedSet = new Set(
      (Array.isArray(arr) ? arr : [])
        .filter((e) => e && String(e.topicId) === String(topicId))
        .map((e) => String(e.sentenceId))
    );
  } catch {
    deletedSet = new Set();
  }
  const unknownIds = missing.filter((id) => !deletedSet.has(id));
  const driftRatio = missing.length / uniq.length;
  if (unknownIds.length > 0 || driftRatio > 0.2 || validIds.length === 0) {
    return {
      ok: false,
      code: "SENTENCE_NOT_FOUND",
      message: unknownIds.length
        ? `包含 ${unknownIds.length} 个不存在的 sentence_id（${unknownIds.slice(0, 5).join(",")}），请重新 memory_read 核对行首 [#id]`
        : `目标主题并发变更过大（${missing.length}/${uniq.length} 句已删），请重新 memory_read 后再拆`,
      unknownIds,
      driftRatio: Number(driftRatio.toFixed(2)),
    };
  }
  return { ok: true, validIds, skippedDriftedIds: missing, alreadyInTarget };
}

/**
 * Single-source DB topic patch executor (shared by memory_dream_patch and DSH applyDreamPatchesToDb).
 * Implements Issue #8 exact whole-sentence edit + dedup-delete-old + s#<id> hint with zero half-writes.
 */
export function applyDbTopicPatchOp({
  store,
  topicId,
  topicRefLabel = "",
  patch,
  actor = "runtime",
  src = null,
  memErrorClass = Error,
  allowLineDiffReplace = false,
  checkAppendQuota = null,
  onAppendEntry = null,
  onUndo = null,
}) {
  const p = patch && typeof patch === "object" ? patch : {};
  const act = String(p.action || "");
  const label = topicRefLabel || String(topicId);
  const appendSrc = src || label;
  const rt = store.readTopic(topicId);
  const liveSents = (rt && Array.isArray(rt.sentences) ? rt.sentences : []).slice();
  const live = liveSents.map((s) => String((s && s.text) || ""));

  const mkErr = (code, msg) => {
    if (memErrorClass && memErrorClass !== Error) {
      const e = new memErrorClass(code, msg);
      if (!e.code) e.code = code;
      return e;
    }
    return Object.assign(new Error(msg), { code });
  };

  if (act === "append") {
    const payload = String(p.content || "").trim();
    if (!payload) return { ok: true, skipped: `${label}(append空)`, added: 0, replaced: 0, deleted: 0 };
    if (live.indexOf(payload) >= 0) {
      return { ok: true, skipped: `${label}(append内容已存在)`, added: 0, replaced: 0, deleted: 0 };
    }
    if (typeof checkAppendQuota === "function") {
      const curChars = live.reduce((acc, x) => acc + String(x || "").length, 0);
      const qchk = checkAppendQuota({ topicId, currentChars: curChars, addChars: payload.length });
      if (qchk && qchk.ok === false) {
        throw mkErr(qchk.code || "APPEND_QUOTA_EXCEEDED", qchk.message || "APPEND_QUOTA_EXCEEDED");
      }
    }
    const r = store.appendSentence({ topic: topicId, text: payload, src: appendSrc, actor });
    if (typeof onUndo === "function") {
      onUndo(() => {
        try {
          store.deleteSentence(topicId, { sentenceId: r.sentenceId }, { actor });
        } catch { /* best-effort rollback */ }
      });
    }
    if (typeof onAppendEntry === "function") {
      onAppendEntry({ topicId, sentenceId: r.sentenceId, text: payload });
    }
    return {
      ok: true,
      applied: `${label}(append)`,
      added: 1,
      replaced: 0,
      deleted: 0,
      sentenceId: r.sentenceId,
    };
  }

  if (act === "edit") {
    const oldStr = stripMemoryLineDecorations(p.old_string);
    const newStr = String(p.new_string == null ? "" : p.new_string).trim();
    if (!oldStr) {
      throw mkErr("BAD_ARG", "edit 需要 old_string");
    }
    const matched = liveSents.filter((s) => String((s && s.text) || "") === oldStr);
    if (matched.length === 1) {
      if (!newStr) {
        store.deleteSentence(topicId, { text: oldStr }, { actor, reason: p.reason || "dream-edit-empty" });
        if (typeof onUndo === "function") {
          onUndo(() => {
            try {
              store.appendSentence({ topic: topicId, text: oldStr, src: appendSrc, actor });
            } catch { /* best-effort rollback */ }
          });
        }
        return {
          ok: true,
          applied: `${label}(edit→delete)`,
          added: 0,
          replaced: 0,
          deleted: 1,
          sentenceId: matched[0].id,
        };
      }
      if (oldStr === newStr) {
        return { ok: true, skipped: `${label}(edit内容无变化)`, added: 0, replaced: 0, deleted: 0 };
      }
      if (live.includes(newStr)) {
        store.deleteSentence(topicId, { text: oldStr }, { actor, reason: p.reason || "dream-edit-dedup" });
        if (typeof onUndo === "function") {
          onUndo(() => {
            try {
              store.appendSentence({ topic: topicId, text: oldStr, src: appendSrc, actor });
            } catch { /* best-effort rollback */ }
          });
        }
        return {
          ok: true,
          applied: `${label}(edit→dedup-delete-old)`,
          added: 0,
          replaced: 0,
          deleted: 1,
          sentenceId: matched[0].id,
        };
      }
      const r = store.replaceSentence({ topic: topicId, oldText: oldStr, newText: newStr, actor });
      if (typeof onUndo === "function") {
        onUndo(() => {
          try {
            store.replaceSentence({ topic: topicId, oldText: newStr, newText: oldStr, actor });
          } catch { /* best-effort rollback */ }
        });
      }
      return {
        ok: true,
        applied: `${label}(edit→replaceSentence)`,
        added: 0,
        replaced: 1,
        deleted: 0,
        sentenceId: (r && r.sentenceId) || matched[0].id,
      };
    }
    if (matched.length === 0) {
      const subHits = oldStr ? liveSents.filter((s) => String((s && s.text) || "").includes(oldStr)) : [];
      const hint =
        subHits.length === 1
          ? `；检测到该文本仅为 s#${subHits[0].id}（${String(subHits[0].text || "").length}字）的子串片段，请 memory_read 后传整句`
          : "";
      const cands = pickSentenceCandidates(liveSents, oldStr, 3);
      const candHint = cands.length
        ? `；候选句：${cands.map((s) => `[#${s.id}] ${String(s.text || "").replace(/\s+/g, " ").slice(0, 40)}`).join(" | ")}（可改传 oldSentenceId；memory_read 传 ids:true 可见全部 [#id]）`
        : "";
      throw mkErr("SENTENCE_NOT_FOUND", `edit 目标句不在主题正文内（需传整句，零改动已拒写）${hint}${candHint}`);
    }
    throw mkErr("TEXT_NOT_UNIQUE", `edit 目标句在主题内不唯一（whole=${matched.length}），请用 memory_forget({topic, sentenceId}) 精确处理`);
  }

  if (act === "delete") {
    const text = stripMemoryLineDecorations(p.content);
    if (!text) return { ok: true, skipped: `${label}(delete空)`, added: 0, replaced: 0, deleted: 0 };
    const r = store.deleteSentence(topicId, { text }, { actor, reason: p.reason || null });
    if (typeof onUndo === "function") {
      onUndo(() => {
        try {
          store.appendSentence({ topic: topicId, text, src: appendSrc, actor });
        } catch { /* best-effort rollback */ }
      });
    }
    return {
      ok: true,
      applied: `${label}(delete)`,
      added: 0,
      replaced: 0,
      deleted: 1,
      sentenceId: r && r.id,
    };
  }

  if (act === "replace") {
    const oldStr = stripMemoryLineDecorations(p.old_string);
    const content = String(p.content == null ? "" : p.content);
    if (oldStr) {
      const r = store.replaceSentence({ topic: topicId, oldText: oldStr, newText: content, actor });
      if (typeof onUndo === "function") {
        onUndo(() => {
          try {
            store.replaceSentence({ topic: topicId, oldText: content, newText: oldStr, actor });
          } catch { /* best-effort rollback */ }
        });
      }
      return {
        ok: true,
        applied: `${label}(replace)`,
        added: 0,
        replaced: 1,
        deleted: 0,
        sentenceId: r && r.sentenceId,
      };
    }
    if (!allowLineDiffReplace) {
      throw mkErr("BAD_ARG", "主题库 replace 需要 old_string 指定被替换句子");
    }
    const next = content
      .split("\n")
      .map((x) => x.trim())
      .filter((x) => x);
    const nextSet = new Set(next);
    const oldSet = new Set(live);
    const toDelete = live.filter((x) => !nextSet.has(x));
    const toAdd = next.filter((x) => !oldSet.has(x));
    for (const x of toDelete) {
      store.deleteSentence(topicId, { text: x }, { actor });
      if (typeof onUndo === "function") {
        onUndo(() => {
          try {
            store.appendSentence({ topic: topicId, text: x, src: appendSrc, actor });
          } catch { /* best-effort rollback */ }
        });
      }
    }
    for (const x of toAdd) {
      const r = store.appendSentence({ topic: topicId, text: x, src: appendSrc, actor });
      if (typeof onUndo === "function") {
        onUndo(() => {
          try {
            store.deleteSentence(topicId, { sentenceId: r.sentenceId }, { actor });
          } catch { /* best-effort rollback */ }
        });
      }
    }
    return {
      ok: true,
      applied: `${label}(replace 逐句 diff −${toDelete.length}/+${toAdd.length})`,
      added: toAdd.length,
      replaced: 0,
      deleted: toDelete.length,
    };
  }

  return { ok: true, skipped: `${label}(未知 action)`, added: 0, replaced: 0, deleted: 0 };
}

/**
 * 在存活句中按字符 bigram 重合度挑最相近的 N 句（NOT_FOUND 时给候选 [#id]）。
 * @param {Array<{id:number,text:string}>} sents 存活句
 * @param {string} query 调用方给的（可能抄错的）原文
 * @param {number} n 最多返回几条
 * @returns {Array<{id:number,text:string}>} 候选句（得分 > 0，降序）
 */
export function pickSentenceCandidates(sents, query, n = 3) {
  const q = String(query || "").replace(/\s+/g, "");
  if (!q || !Array.isArray(sents)) return [];
  const grams = (s) => {
    const out = new Set();
    const t = String(s || "").replace(/\s+/g, "");
    if (t.length < 2) {
      if (t) out.add(t);
      return out;
    }
    for (let i = 0; i < t.length - 1; i++) out.add(t.slice(i, i + 2));
    return out;
  };
  const qg = grams(q);
  const scored = [];
  for (const s of sents) {
    if (!s || s.id == null) continue;
    const sg = grams(s.text);
    let hit = 0;
    for (const g of qg) if (sg.has(g)) hit++;
    if (hit === 0) continue;
    scored.push({ s, score: hit / Math.sqrt(qg.size * Math.max(1, sg.size)) });
  }
  scored.sort((x, y) => y.score - x.score);
  return scored.slice(0, n).map((x) => x.s);
}

export function resolveOldSentenceText(store, topic, oldSentenceId, oldText) {
  try {
    if (typeof oldText === "string" && oldText.trim()) return stripMemoryLineDecorations(oldText);
    if (oldSentenceId == null) return "";
    if (store && typeof store.readTopic === "function") {
      const rt = store.readTopic(topic);
      const live = rt && Array.isArray(rt.sentences) ? rt.sentences : [];
      const hit = live.find((r) => r && r.id === Number(oldSentenceId));
      if (hit) return String(hit.text || "");
    }
    return "";
  } catch {
    return "";
  }
}

export const TOOL_DEFINITIONS = [
  {
    name: "memory_bootstrap",
    description:
      "获取跨会话稳定层记忆（global.md + index.md + 最近主题注册表切片）。适合云端节点或不支持 SessionStart Hook 的 Agent 在会话首轮调用。",
    inputSchema: {
      type: "object",
      properties: {
        includeRegistry: { type: "boolean", description: "是否附带最近主题注册表切片，默认 true" },
        maxRegistryChars: { type: "number", description: "注册表切片字符预算，默认 1500" },
      },
    },
  },
  {
    name: "memory_search",
    description:
      "搜索共享全局记忆库（~/.dsh/memory/.memtopic/mem.db）以召回持久知识。使用纪律：① 命中即信；② 要精确字面量而摘录只有大意时，用 session_search 回原始会话捞逐字原文，不要从摘要反推；③ 0 命中逐级升级：换更稀有词 → memory_topics/memory_read → session_search → 放宽范围。默认 brief 档（省 token）；需要更多行传 detail:true。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "主题关键词（1-3 个最具体稀有词）" },
        detail: { type: "boolean", description: "false/缺省=brief；true=全量命中行" },
      },
      required: ["query"],
    },
  },
  {
    name: "memory_read",
    description:
      "按主题读取正文（返回该主题句子 + 状态/triggers 元信息）。" +
      "【预算】单次正文上限 20000 字（≈12K tokens；尾部提示行另计，实测峰值 ~20100 字），不可调——防大主题撑爆上下文；" +
      "超出时按整句填充并给出「其余 N 句未显示」，用 offset 续读（每次仍受同一预算约束）。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "主题 ID（T-0001）或名字/别名" },
        offset: {
          type: "number",
          description: "句子起始偏移（默认 0）。仅在返回提示「其余 N 句未显示」时用于续读下一页",
        },
        ids: {
          type: "boolean",
          description:
            "传 true 时每行行首显示 [#id]（普通会话默认不显示）。需要用 memory_correct/memory_forget 的 oldSentenceId 精确指句时使用，避免抄写原文出错",
        },
      },
      required: ["topic"],
    },
  },
  {
    name: "memory_topics",
    description:
      "列出主题账本清单：默认三级层级视图（域 → 项目线 → 明细折叠 → 未归类 + 会话笔记待提炼统计）；传入 like 或 state 时返回平铺分页列表。",
    inputSchema: {
      type: "object",
      properties: {
        like: { type: "string", description: "模糊过滤关键词（按名称/别名/triggers 匹配）" },
        state: { type: "string", description: "按状态过滤：draft|active|dormant|archived|needs_review" },
        offset: { type: "number", description: "分页起点（默认 0）" },
        limit: { type: "number", description: "返回条数（默认 50，最大 200）" },
      },
    },
  },
  {
    name: "memory_export",
    description: "将主题账本导出为 Markdown（默认返回 ≤20000 字符文本；也可写到记忆库安全导出路径）。",
    inputSchema: {
      type: "object",
      properties: {
        out: { type: "string", description: "可选：输出文件绝对路径（禁止写入 .memtopic 或导出视图目录）" },
      },
    },
  },
  {
    name: "memory_size_preview",
    description: "提交前 dry-run 预览 global.md / index.md 修改后的字符数与预算；对已入主题库层返回 topicdb 引导提示。",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "记忆库相对路径（global.md | index.md）" },
        action: { type: "string", enum: ["replace", "append", "edit"], description: "预览动作" },
        content: { type: "string", description: "拟写入内容（replace/append 必填）" },
        old_string: { type: "string", description: "edit 原文" },
        new_string: { type: "string", description: "edit 替换文本" },
      },
      required: ["file", "action"],
    },
  },
  {
    name: "memory_onboard",
    description: "记忆库只读体检工具：action=status 查基础状态；action=selfcheck 跑 7 项完整自检。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", description: "status（默认）| selfcheck" },
      },
    },
  },
  {
    name: "session_search",
    description:
      "检索原始会话日志（同时覆盖 AGY transcript.jsonl 与 DSH session-search 历史）。仅在 memory_search 无足够字面量时使用。",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词（search 模式必填）" },
        action: { type: "string", enum: ["search", "show", "list"], description: "默认 search" },
        source: { type: "string", enum: ["all", "agy", "dsh", "logs", "units"], description: "默认 all" },
        sid: { type: "string", description: "按会话 ID 前缀过滤（show 必填）" },
        step: { type: "number", description: "AGY show 模式步号" },
        frame: { type: "number", description: "DSH show 模式帧号" },
        since: { type: "string", description: "起始日期 YYYY-MM-DD" },
        until: { type: "string", description: "结束日期 YYYY-MM-DD" },
        limit: { type: "number", description: "最多返回条数（默认 15）" },
        cs: { type: "boolean", description: "区分大小写" },
        re: { type: "boolean", description: "按正则表达式匹配" },
      },
    },
  },
  {
    name: "memory_note",
    description:
      "【会话笔记·默认动作】只要「三个月后可能还有用」就记一笔，**不要先判断值不值得**——" +
      "这是唯一的会话级暂存区（append-only，永不覆盖、不进上下文）。" +
      "**必记五类（遇到就记，不要挑）**：① 用户原话/口径（verbatim 逐字，不要改写）② 未解问题（发现了但本轮不处理）" +
      "③ 跨项目观察（「X 项目也这么干过」）④ 给未来自己的上下文（几周后才重要）⑤ 精确字面量（端口/路径/命令/ID/文号）。" +
      "**不记**：任务内的普通进展、临时变量名、可从代码/日志直接查到的东西。" +
      "**宁可多记**：同内容重复追加会被自动跳过（不报错）——去重是工具的活，不是你的负担。" +
      "dream 整合时会读本会话笔记并提炼进长期记忆库；提炼完成后由插件**收敛**（旧句压缩成一条指针行，笔记正文仍 append-only，你不需要也不要自己标 marker）。" +
      "【待 dream 执行指令语法】主会话如需排队让 dream 后台执行长期库改动（如改口径/去重/拆主题），请以 `@dream: 对 T-xxxx 执行…` 或 `【待 dream 执行·T-xxxx】…` 开头写入（仅主会话入队持久化并要求 dream 回执，普通子代理/引用句不触发）。" +
      "【子代理/队友】普通子代理与队友可写（笔记落各自会话的笔记主题）；插件自己 spawn 的子代理会被拒（SUBAGENT_SKIP）；值得沉淀的发现请同时写进最终报告，由主会话决定是否记。" +
      "【写入边界】主会话唯一写入口就是本工具；memory_write / memory_dream_patch 等长期库写入仅 Dream 租约可用，普通会话会被拒。",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "一句话笔记（≤2000 字，精确字面量逐字保存）" },
        kind: {
          type: "string",
          enum: ["quote", "question", "observation", "future", "literal"],
          description: "可选分类：quote=引文/口径 question=未解问题 observation=跨项目观察 future=给未来自己 literal=精确字面量",
        },
        _ctx: { type: "string", description: "由宿主 PreToolUse 注入的授权票据，勿手动伪造" },
      },
      required: ["text"],
    },
  },
  {
    name: "memory_write",
    description:
      "【仅 Dream 租约可用】写长期主题正文（append/replace）。普通会话调用一律返回 WRITE_DREAM_ONLY，请改用 memory_note。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "主题 ID 或名字/别名" },
        op: { type: "string", enum: ["append", "replace"], description: "append | replace" },
        text: { type: "string", description: "新句子" },
        old_text: { type: "string", description: "replace 必填：逐字匹配的原文" },
        confirm: { type: "boolean", description: "可选二次确认标志" },
        _ctx: { type: "string", description: "由宿主 PreToolUse 注入的授权票据，勿手动伪造" },
      },
      required: ["topic", "op", "text"],
    },
  },
  {
    name: "memory_dream_patch",
    description:
      "【仅 Dream 租约可用】批量提交记忆库补丁（支持 topic 寻址或人工稳定层 global.md/index.md）。裸导出视图 file（projects|knowledge|sessions|tools/*.md 且无 topic）整批拒绝。",
    inputSchema: {
      type: "object",
      properties: {
        patches: {
          type: "array",
          items: {
            type: "object",
            properties: {
              file: { type: "string" },
              topic: { type: "string" },
              action: { type: "string", enum: ["edit", "replace", "append", "delete"] },
              content: { type: "string" },
              old_string: { type: "string" },
              new_string: { type: "string" },
              full_rewrite: { type: "boolean" },
              reason: { type: "string" },
            },
            required: ["action"],
          },
        },
        allowDangling: { type: "boolean" },
        _ctx: { type: "string", description: "由宿主 PreToolUse 注入的授权票据，勿手动伪造" },
      },
      required: ["patches"],
    },
  },
  {
    name: "memory_split_topic",
    description:
      "【仅 Dream 租约可用】按语义把超限主题的指定句子拆到新主题（每轮上限 2 次；禁止拆系统/日记忆/归档/域主题）。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "源主题 ID 或名字" },
        name: { type: "string", description: "新主题名" },
        sentence_ids: {
          type: "array",
          items: { type: "string" },
          description: "优先使用：从 memory_read 行首 [#id] 取到的句子 ID 列表",
        },
        sentence_texts: { type: "array", items: { type: "string" }, description: "备选：逐字句子数组（可含 ⟪src⟫ 后缀）" },
        reason: { type: "string" },
        _ctx: { type: "string", description: "由宿主 PreToolUse 注入的授权票据，勿手动伪造" },
      },
      required: ["topic", "name"],
    },
  },
  {
    name: "memory_move_sentences",
    description:
      "【仅 Dream 租约可用】把源主题的指定句子原子迁移到已存在的目标主题（不新建主题）。传 memory_read 行首 [#id] 的 sentence_ids。",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "源主题 ID（如 T-0390）" },
        target: { type: "string", description: "已存在的目标主题 ID（如 T-0010），不能是笔记/检查点/日记忆/域节点" },
        sentence_ids: {
          type: "array",
          items: { type: "string" },
          description: "要迁移的句子 ID 列表（取自 memory_read 行首的 [#id]）",
        },
        reason: { type: "string", description: "一句话说明为什么下沉（审计留痕）" },
        _ctx: { type: "string", description: "由宿主 PreToolUse 注入的授权票据，勿手动伪造" },
      },
      required: ["source", "target", "sentence_ids"],
    },
  },
  {
    name: "memory_correct",
    description:
      "用新结论取代主题中已过时或错误的旧句（旧句在检索中自动隐藏，但物理行与审计链完整保留）。适合用户明确纠错或配置/方案变更时即时更新。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "主题 ID（如 T-0123）或主题名" },
        oldSentenceId: { type: "number", description: "可选：要取代的旧句 ID（与 oldText 二选一）" },
        oldText: { type: "string", description: "可选：要取代的旧句精确原文（与 oldSentenceId 二选一）" },
        newText: { type: "string", description: "新的正确结论文本" },
        reason: { type: "string", description: "可选：更正原因" },
        force: { type: "boolean", description: "可选：强制取代（与 DSH schema 保持兼容）" },
        _ctx: { type: "string", description: "由宿主 PreToolUse 注入的授权票据，勿手动伪造" },
      },
      required: ["topic", "newText"],
    },
  },
  {
    name: "memory_forget",
    description: "显式作废/遗忘主题中某条过时或不再需要记住的句子（写入行级墓碑并留审计记录，检索不再出现）。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "主题 ID（如 T-0123）或主题名" },
        sentenceId: { type: "number", description: "可选：要作废的句子 ID" },
        text: { type: "string", description: "可选：要作废的句子原文" },
        reason: { type: "string", description: "可选：遗忘/作废原因" },
        _ctx: { type: "string", description: "由宿主 PreToolUse 注入的授权票据，勿手动伪造" },
      },
      required: ["topic"],
    },
  },
  {
    name: "memory_review_topic",
    description:
      "【仅 Dream 租约可用】裁决 state=needs_review 待审主题：keep 转 active；merge 合并进目标主题（每轮上限 6 次）。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "待审主题 ID 或名字" },
        verdict: { type: "string", enum: ["keep", "merge"], description: "keep | merge" },
        into: { type: "string", description: "verdict=merge 必填目标主题" },
        note: { type: "string" },
        _ctx: { type: "string", description: "由宿主 PreToolUse 注入的授权票据，勿手动伪造" },
      },
      required: ["topic", "verdict"],
    },
  },
  {
    name: "memory_rename_topic",
    description:
      "【仅 Dream 租约可用】重命名主题（每轮上限 3 次；禁止重命名笔记/P2.5/日记忆/索引/归档主题；旧名入 aliases）。",
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "主题 ID 或名字/别名" },
        new_name: { type: "string", description: "新主题名" },
        reason: { type: "string" },
        _ctx: { type: "string", description: "由宿主 PreToolUse 注入的授权票据，勿手动伪造" },
      },
      required: ["topic", "new_name"],
    },
  },
];

function normalizeSearchQuery(rawArgs) {
  let q = "";
  try {
    if (typeof rawArgs === "string") {
      q = rawArgs;
    } else if (rawArgs && typeof rawArgs === "object") {
      let v = rawArgs.query;
      if (Array.isArray(v)) v = v.join(" ");
      else if (v && typeof v === "object") v = v.query || Object.values(v)[0];
      if (typeof v !== "string") {
        for (const k of Object.keys(rawArgs)) {
          if (k === "detail" || k === "conversationId" || k === "_convId") continue;
          const cand = rawArgs[k];
          if (typeof cand === "string" && cand.trim()) {
            v = cand;
            break;
          }
          if (Array.isArray(cand) && cand.every((x) => typeof x === "string")) {
            v = cand.join(" ");
            break;
          }
        }
      }
      q = typeof v === "string" ? v : String(v ?? "");
    }
  } catch {
    q = "";
  }
  return q.trim();
}

export function createMemoryCore(deps = {}) {
  const {
    dbPath = process.env.MEMTOPIC_DB || "",
    memtopicDir = process.env.MEMTOPIC_DIR || "",
    memoryRoot = process.env.DSH_MEMORY_ROOT || "",
    mode = "local",
    readonly = mode === "cloud",
    memoryTopicDbEnabled = true,
    createIfMissing = false,
    storeContext = null,
    stableBundle = null,
    getStableBundle = null,
    authAdapter = createLocalStandardAuth(),
    semanticProvider = null,
    rerankProvider = null,
    zeroHitRewriteProvider = null,
    cloudInboxSearcher = null,
    cloudSink = null,
    sessionSearchProvider = null,
    fallbackSearch = null,
    sizePreviewHandler = null,
    onboardHandler = null,
    factSupersedeJudge = null,
    scheduleExport = null,
    dreamPatchHandler = null,
    isDreamActive = null,
    quotaHooks = null,
    onMetric = () => {},
    onFollowup = () => {},
    onHitRenew = () => {},
    getMetricsSummary = () => "metrics=disabled",
    getDreamStatus = () => ({ leaseActive: false, lock: { exists: false } }),
    log = () => {},
  } = deps;

  let ctxCache = storeContext || null;
  const ownsStore = !storeContext;

  async function ensureStore() {
    if (ctxCache) return ctxCache;
    ctxCache = await openMemoryStore({
      dbPath,
      memtopicDir,
      readonly,
      createIfMissing,
    });
    return ctxCache;
  }

  function swapStoreContext(nextCtx) {
    const prev = ctxCache;
    ctxCache = nextCtx;
    return prev;
  }

  function close() {
    if (ctxCache && ownsStore) {
      try {
        ctxCache.close();
      } catch {
        // ignore
      }
      ctxCache = null;
    }
  }

  function checkQuota(convId, kind, meta = null) {
    if (quotaHooks && typeof quotaHooks.check === "function") {
      return quotaHooks.check(convId, kind, meta);
    }
    return { ok: true };
  }

  function consumeQuota(convId, kind, meta = null) {
    if (quotaHooks && typeof quotaHooks.consume === "function") {
      return quotaHooks.consume(convId, kind, meta);
    }
    return { ok: true, used: 0, limit: 999 };
  }

  async function resolveDreamActive(callCtx, args) {
    if (typeof isDreamActive === "function") {
      try {
        return Boolean(await isDreamActive({ callCtx, args }));
      } catch {
        return false;
      }
    }
    return Boolean(callCtx && callCtx.role === "dream");
  }

  async function callTool(rawName, rawArgs = {}, callCtx = {}) {
    const name = String(rawName || "").trim();
    const a = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    const effectiveAuthAdapter = (callCtx && callCtx.authAdapter) || authAdapter;
    const effectiveStableBundle =
      (callCtx && callCtx.stableBundle) ||
      (typeof getStableBundle === "function" ? getStableBundle() : stableBundle);

    try {
      // ── READ-ONLY TOOLS ─────────────────────────────────────────────────
      if (name === "memory_bootstrap") {
        const ctx = await ensureStore();
        const payload = buildBootstrapPayload({
          store: ctx.store,
          memoryRoot,
          stableBundle: effectiveStableBundle,
          includeRegistry: a.includeRegistry !== false,
          maxRegistryChars: Number(a.maxRegistryChars) || undefined,
        });
        onMetric("bootstrap", { chars: payload.text.length });
        return plainText(payload.text);
      }

      if (name === "memory_search") {
        const q = normalizeSearchQuery(rawArgs);
        if (!q) return plainText("用法：memory_search({ query })。请提供 1-3 个具体关键词。");
        const t0 = Date.now();
        const explicitDetail =
          a.detail === true || (a.query && typeof a.query === "object" && a.query.detail === true);
        const convId = String(
          a.conversationId || a._convId || (callCtx && callCtx.conversationId) || ""
        ).trim();
        const dreamActive = await resolveDreamActive(callCtx, a);
        const detail = Boolean(explicitDetail || dreamActive);

        if (!memoryTopicDbEnabled && typeof fallbackSearch === "function") {
          const outText = String((await fallbackSearch({ query: q, rawArgs, detail, callCtx })) || "");
          const miss = /未命中|没有找到|未找到匹配|0 命中|无匹配|no match/i.test(outText) ? 1 : 0;
          onMetric("search", {
            calls: 1,
            miss,
            durMs: Date.now() - t0,
            chars: outText.length,
            brief: !detail,
          });
          onFollowup(p25Topics.sid8Of(convId), "search");
          return plainText(outText);
        }

        let ctx = null;
        try {
          ctx = await ensureStore();
        } catch (err) {
          if (typeof fallbackSearch === "function") {
            const outText = String((await fallbackSearch({ query: q, rawArgs, detail, callCtx })) || "");
            const miss = /未命中|没有找到|未找到匹配|0 命中|无匹配|no match/i.test(outText) ? 1 : 0;
            onMetric("search", { calls: 1, miss, durMs: Date.now() - t0, chars: outText.length, brief: !detail });
            onFollowup(p25Topics.sid8Of(convId), "search");
            return plainText(outText);
          }
          throw err;
        }

        const semanticQ = String(a.semanticQuery || "").trim() || q;
        let semanticHits = null;
        if (typeof semanticProvider === "function") {
          try {
            semanticHits = await semanticProvider(ctx, semanticQ);
          } catch {
            semanticHits = null;
          }
        }

        let extraInboxHits = [];
        if (typeof cloudInboxSearcher === "function") {
          try {
            const hits = await cloudInboxSearcher(q);
            if (Array.isArray(hits)) extraInboxHits = hits;
          } catch {
            extraInboxHits = [];
          }
        }

        const useAsyncEnhance =
          typeof rerankProvider === "function" || typeof zeroHitRewriteProvider === "function";
        const useFallback = typeof fallbackSearch === "function";
        let rendered = useAsyncEnhance
          ? await topicDbRenderSearchAsync(ctx.store, q, {
              brief: !detail,
              budget: detail ? TOPICDB_SEARCH_BUDGET : TOPICDB_SEARCH_BUDGET_BRIEF,
              runWrite: ctx.readonly || ctx.schemaMismatch ? null : ctx.runWrite,
              semanticHits,
              rerankHits: rerankProvider,
              rerankQuery: semanticQ,
              zeroHitExpand: zeroHitRewriteProvider,
              extraInboxHits,
              nullOnZeroHits: useFallback,
            })
          : topicDbRenderSearch(ctx.store, q, {
              brief: !detail,
              budget: detail ? TOPICDB_SEARCH_BUDGET : TOPICDB_SEARCH_BUDGET_BRIEF,
              runWrite: ctx.readonly || ctx.schemaMismatch ? null : ctx.runWrite,
              semanticHits,
              extraInboxHits,
              nullOnZeroHits: useFallback,
            });
        if (rendered == null && useFallback) {
          rendered = await fallbackSearch({ query: q, rawArgs, detail, callCtx });
        }
        const outText = String(rendered || "");
        const miss = /未命中|没有找到|未找到匹配|0 命中|无匹配|no match/i.test(outText) ? 1 : 0;
        onMetric("search", {
          calls: 1,
          miss,
          durMs: Date.now() - t0,
          chars: outText.length,
          brief: !detail,
        });
        onFollowup(p25Topics.sid8Of(convId), "search");
        return plainText(outText);
      }

      if (name === "memory_read") {
        const ref = String(a.topic || "").trim();
        if (!ref) return jsonText({ ok: false, code: "EMPTY_NAME", message: "topic 不能为空" });
        const ctx = await ensureStore();
        const t = ctx.store.readTopic(ref);
        if (!ctx.readonly && !ctx.schemaMismatch && t && t.id) {
          const renewed = markTopicHits(ctx.store, [t], ctx.runWrite);
          if (renewed) onHitRenew("read", renewed);
        }
        const budget = READ_TOPIC_BUDGET_CHARS;
        const startAt = Math.max(0, Math.floor(Number(a.offset) || 0));
        const active = Array.isArray(t.triggers) ? t.triggers.map(String) : [];
        let gen = [];
        try {
          const g = ctx.store.genericTriggers();
          const genNorms = new Set(((g && g.generic) || []).map((x) => String(x.norm || ctx.normalizeName(x.trigger))));
          gen = active.filter((x) => genNorms.has(ctx.normalizeName(x)));
        } catch {
          gen = [];
        }
        const eff = active.filter((x) => !gen.includes(x));
        const showSentenceId = a.ids === true || (await resolveDreamActive(callCtx, a));
        const supMap = topicDbSupersedeMap(ctx.store);
        const supCounts = supMap.counts;
        const supInTopic = supMap.byTopicSuperseded.get(String(t.id)) || 0;
        const supTopicTag = supInTopic > 0 ? ` · 含 ${supInTopic} 条旧句已被取代` : "";
        const dateTag = formatTopicDateTag(t, t.sentences);
        const header =
          `topic:${t.id} @ ${TOPIC_STATE_LABEL[t.state] || t.state}「${t.name}」（${t.sentences.length} 句 / ${t.chars} 字${dateTag}${supTopicTag}）` +
          `\n  triggers: ${eff.length ? eff.join("/") : "-"}` +
          `\n  generic(ignored): ${gen.length ? gen.join("/") : "-"}` +
          (showSentenceId
            ? "\n  [寻址] 行首 [#id] 可直接传给 memory_split_topic / memory_move_sentences 的 sentence_ids，或 memory_correct/memory_forget 的 oldSentenceId/sentenceId（**不要抄写原文**）"
            : "");
        const rows = t.sentences.map((s) => renderSentenceLine(s, { showIds: showSentenceId, supCounts, maxSrcChars: 40 }));
        const text = renderBudgetedTopic({
          header,
          rows,
          totalSent: t.sentences.length,
          start: startAt,
          budget,
        });
        onMetric("read", { chars: text.length });
        onFollowup("", "search");
        return plainText(text);
      }

      if (name === "memory_topics") {
        onMetric("topics");
        const ctx = await ensureStore();
        const like = String(a.like || "").trim();
        const state = String(a.state || "").trim();
        const offset = Math.max(0, Number(a.offset || 0) || 0);
        const limit = Math.min(200, Math.max(1, Number(a.limit || 50) || 50));
        const rows = ctx.store.topics();
        const levelMap = topicDbLevelMap(ctx.store, rows);
        const lvOf = (t) => levelMap.get(t.id) || "detail";

        const rowLine = (t) => {
          const p = t.parentId ? `parent=${t.parentId}` : "parent=null";
          return (
            `${t.id} [${lvOf(t)}] ${p}「${t.name}」@ ${TOPIC_STATE_LABEL[t.state] || t.state}` +
            ` · ${t.sentences}句/${t.chars}字` +
            ` · trig:${topicDbTriggers(t).slice(0, 5).join("/") || "-"}` +
            topicDbGenericTag(t) +
            ` · 别名${(t.aliases || []).length}` +
            ` · 更新 ${new Date(t.updatedAt || t.createdAt || 0).toISOString().slice(0, 10)}` +
            (t.mergedInto ? ` · 已合并入 ${t.mergedInto}（只读）` : "") +
            (t.noAutoPromote ? " · 导入豁免" : "")
          );
        };

        if (like || state) {
          let list = rows;
          if (state) list = list.filter((t) => t.state === state);
          if (like) {
            const low = like.toLowerCase();
            list = list.filter((t) =>
              [t.name, ...(t.aliases || []), ...topicDbAllTriggers(t)].join(" ").toLowerCase().includes(low)
            );
          }
          const total = list.length;
          const page = list.slice(offset, offset + limit);
          return plainText(
            `主题清单（平铺）：共 ${total} 个${like ? `（like=${like}）` : ""}${state ? `（state=${state}）` : ""}，本页 ${page.length} 个（offset=${offset}）\n` +
              (page.length ? page.map(rowLine).join("\n") : "（无匹配）")
          );
        }

        const hier = topicDbHierarchy(ctx.store, rows, levelMap);
        const archived = rows.filter((t) => t.state === "archived").length;
        const lines = [
          `主题清单（层级口径）：主主题 ${hier.main.total}（域 ${hier.main.domains} + 项目线 ${hier.main.projects}） · 明细 ${hier.details} · 未归类 ${hier.unmapped} · 归档 ${archived} · 总行 ${rows.length} · 会话笔记 ${hier.noteTopics}（系统主题，无需归类）`,
          "",
          "[域 → 项目线]",
        ];
        for (const d of hier.domains) {
          lines.push(`${d.id} [domain] parent=null「${d.name}」· 项目线 ${d.projectCount} · 明细 ${d.detailCount}`);
          for (const p of d.projects) {
            lines.push(`  └ ${p.id} [project] parent=${d.id}「${p.name}」· 明细 ${p.detailCount}`);
          }
          if (d.directDetailCount) lines.push(`  └ （直挂域的单成员明细）${d.directDetailCount} 条`);
        }
        if (!hier.domains.length) lines.push("（尚无域：库还没落三级结构）");

        lines.push("", "[明细]（折叠：每个项目线最多列 3 条标题+首句，其余用 like 查）");
        let reads = 0;
        const firstSentence = (id) => {
          if (reads >= 40) return "";
          reads += 1;
          try {
            const r = ctx.store.readTopic(id).sentences || [];
            return r.length ? String(r[0].text || "").slice(0, 60) : "";
          } catch {
            return "";
          }
        };
        let detailGroups = 0;
        for (const d of hier.domains) {
          for (const p of d.projects) {
            if (!p.details.length) continue;
            detailGroups += 1;
            const shown = p.details.slice(0, 3).map((x) => {
              const fs1 = firstSentence(x.id);
              return `${x.id}「${x.name}」${fs1 ? `— 首句：${fs1}` : ""}`;
            });
            lines.push(
              `  ${p.id}「${p.name}」明细 ${p.detailCount} 条：${shown.join("；")}` +
                (p.detailCount > shown.length ? `（…另 ${p.detailCount - shown.length} 条）` : "")
            );
          }
        }
        if (!detailGroups) lines.push("  （无已挂父的明细）");

        lines.push("", `[未归类] parent=null 的明细 ${hier.unmapped} 个（不进任何域树；会话笔记/会话检查点等系统主题不计入；用 memory_topics{like} 逐条查）`);
        const umCap = Math.min(limit, 20);
        for (const u of hier.unmappedItems.slice(0, umCap)) {
          const t = rows.find((x) => x.id === u.id);
          lines.push("  " + (t ? rowLine(t) : `${u.id}「${u.name}」`));
        }
        if (hier.unmapped > umCap) lines.push(`  … 另有 ${hier.unmapped - umCap} 条未归类（limit 可调大，最多 20 条/次）`);

        const nu = noteUnrefinedStats(ctx.store, rows);
        lines.push(
          "",
          `[会话笔记] ${hier.noteTopics} 个（系统主题，无需归类） · 待提炼 ${nu.sentences} 句（口径 A：最后一条指针之后的句数；dream 整合时自动提炼+收敛）`
        );
        try {
          const th = topicHealthMetrics(rows, { orphans: hier.unmapped, dbPath: ctx.dbPath || dbPath });
          lines.push(`[主题卫生] ${topicHealthLineText(th)}`);
        } catch {
          // ignore health metric hiccup
        }
        if (nu.items.length) {
          lines.push(
            "  " +
              nu.items
                .slice(0, 5)
                .map((x) => `${x.id}「${String(x.name).replace(/^笔记·/, "")}」${x.count} 句`)
                .join("；") +
              (nu.total > 5 ? `（…另 ${nu.total - 5} 个）` : "")
          );
        }
        return plainText(lines.join("\n"));
      }

      if (name === "memory_export") {
        const ctx = await ensureStore();
        const md = ctx.store.exportMd();
        const outPath = typeof a.out === "string" ? a.out.trim() : "";
        if (outPath) {
          const resolved = path.resolve(outPath);
          if (!memoryRoot) {
            return jsonText({ ok: false, code: "NO_MEMORY_ROOT", message: "当前运行模式未配置本地 memoryRoot，不支持磁盘导出。" });
          }
          const memRootResolved = path.resolve(memoryRoot);
          if (resolved.toLowerCase().startsWith(memRootResolved.toLowerCase())) {
            return jsonText({
              ok: false,
              code: "EXPORT_PATH_PROTECTED",
              message: "禁止把导出写回 ~/.dsh/memory/ 内部目录（以免污染记忆库或触发双写）。请导出到工作区或临时路径。",
            });
          }
          fs.mkdirSync(path.dirname(resolved), { recursive: true });
          fs.writeFileSync(resolved, md, "utf8");
          return jsonText({ ok: true, out: resolved, chars: md.length, topics: ctx.store.topics().length });
        }
        return plainText(
          md.length > 20000
            ? md.slice(0, 20000) + "\n[注：导出超 20000 字已截断；用 out 参数写到外部文件取完整内容]"
            : md
        );
      }

      if (name === "memory_size_preview") {
        if (typeof sizePreviewHandler === "function") {
          const out = await sizePreviewHandler(a, callCtx);
          return typeof out === "string" ? plainText(out) : jsonText(out);
        }
        const rel = resolveStableFileRel(a.file);
        const rawRel = portablePath(a.file || "").trim().replace(/^\.\//, "");
        if (!rel) {
          if (memoryTopicDbEnabled && /^(projects|knowledge|sessions|tools)\//i.test(rawRel)) {
            return jsonText({
              ok: true,
              rel: rawRel,
              action: a.action,
              mode: "topicdb",
              note: "主题库模式下该层由 mem.db 管理，字符预算不适用；请用 memory_read / memory_note。",
            });
          }
          return jsonText({ ok: false, error: `仅允许预览人工稳定层 global.md 或 index.md（收到: ${rawRel}）` });
        }
        const filePath = memoryRoot ? path.join(memoryRoot, rel) : "";
        let existing = "";
        try {
          existing = fs.readFileSync(filePath, "utf8");
        } catch {
          existing = "";
        }
        const sim = simulateStablePatch(existing, a);
        if (!sim.ok) return jsonText({ ok: false, error: sim.message, code: sim.code });
        const budget = STABLE_FILE_BUDGETS[rel];
        return jsonText({
          ok: true,
          rel,
          action: a.action,
          wouldChars: sim.next.length,
          budget,
          overBy: sim.next.length - budget,
          fits: sim.next.length <= budget,
        });
      }

      if (name === "memory_onboard") {
        if (typeof onboardHandler === "function") {
          const out = await onboardHandler(a, callCtx);
          return typeof out === "string" ? plainText(out) : jsonText(out);
        }
        const act = String(a.action || "status").toLowerCase();
        const items = [];
        const add = (n, label, status, detail) => items.push({ n, label, status, detail });

        let ctx = null;
        try {
          ctx = await ensureStore();
          const rows = ctx.backend.listTopics();
          const activeDbPath = (ctx && ctx.dbPath) || dbPath;
          const sz = activeDbPath && fs.existsSync(activeDbPath) ? fs.statSync(activeDbPath).size : 0;
          const bt = ctx.backend.db.prepare("PRAGMA busy_timeout").get();
          const jm = ctx.backend.db.prepare("PRAGMA journal_mode").get();
          add(
            1,
            "共享主题库可用",
            ctx.schemaMismatch ? "WARN" : "PASS",
            `${rows.length} 主题 · ${(sz / 1024 / 1024).toFixed(1)}MB · schema_version=${ctx.schemaVersion ?? "?"} · journal=${jm?.journal_mode || "?"} · busy_timeout=${bt?.timeout ?? "?"}`
          );
        } catch (err) {
          add(1, "共享主题库可用", "FAIL", err.message);
        }

        if (act === "selfcheck" || act === "self-check" || act === "self_check") {
          try {
            if (!ctx) throw new Error("store unavailable");
            const s = topicDbRenderSearch(ctx.store, "global", { brief: true });
            add(2, "memory_search 可检索", s ? "PASS" : "WARN", `查询「global」返回 ${String(s).length} 字`);
          } catch (err) {
            add(2, "memory_search 可检索", "FAIL", err.message);
          }

          try {
            if (!ctx) throw new Error("store unavailable");
            const live = ctx.backend.listTopics().filter((t) => t && t.state !== "archived");
            if (!live.length) add(3, "memory_read 可读", "WARN", "库内无非归档主题");
            else {
              const rt = ctx.store.readTopic(live[0].id);
              add(3, "memory_read 可读", rt.sentences.length > 0 ? "PASS" : "WARN", `${live[0].id}「${live[0].name}」${rt.sentences.length} 句`);
            }
          } catch (err) {
            add(3, "memory_read 可读", "FAIL", err.message);
          }

          try {
            const notes = ctx ? ctx.backend.listTopics().filter((t) => isNoteTopicName(t.name)).length : 0;
            add(4, "memory_note 就绪", ctx && !ctx.schemaMismatch ? "PASS" : "WARN", `现有笔记主题 ${notes} 个（仅只读探测，未真写）`);
          } catch (err) {
            add(4, "memory_note 就绪", "FAIL", err.message);
          }

          const dreamStatus = getDreamStatus() || { leaseActive: false, lock: { exists: false } };
          const leaseActive = Boolean(dreamStatus.leaseActive);
          const lock = dreamStatus.lock || { exists: false };
          add(
            5,
            "Dream 租约与跨进程锁",
            "PASS",
            `leaseActive=${leaseActive} · lock=${lock.exists ? (lock.stale ? "stale" : `active(${lock.lock?.host || "host"})`) : "none"}`
          );

          const bp = buildBootstrapPayload({
            store: ctx ? ctx.store : null,
            memoryRoot,
            stableBundle: effectiveStableBundle,
            includeRegistry: false,
          });
          add(
            6,
            "稳定层内容",
            bp.hasGlobal || bp.hasIndex ? "PASS" : "WARN",
            `global.md=${bp.globalMd.length}字 / index.md=${bp.indexMd.length}字`
          );

          add(
            7,
            "session_search 源",
            "PASS",
            typeof sessionSearchProvider === "function" ? "local-provider-ready" : `disabled (mode=${mode})`
          );
          add(8, "使用频率与转化率统计", "PASS", getMetricsSummary());

          const lines = [`【memory-core 自检（mode=${mode}）】`];
          for (const it of items) lines.push(`${it.n}. ${it.label}：${it.status} — ${it.detail}`);
          return plainText(lines.join("\n"));
        }

        return plainText(
          `memory-core 就绪（mode=${mode}）：${items.map((x) => `${x.label}=${x.status}(${x.detail})`).join(" | ")} · ${getMetricsSummary()}`
        );
      }

      if (name === "session_search") {
        onMetric("sessionSearch");
        onFollowup(p25Topics.sid8Of(a.sid || ""), "search");
        if (typeof sessionSearchProvider !== "function") {
          return plainText(
            `session_search 原始会话日志检索仅在本机宿主可用（当前 mode=${mode} 未挂载本地日志源）。请改用 memory_search / memory_read。`
          );
        }
        return plainText(await sessionSearchProvider(a, callCtx));
      }

      // ── WRITE TOOLS (DELEGATED TO AUTH ADAPTER) ──────────────────────────
      const auth = await effectiveAuthAdapter.authorize({
        toolName: name,
        args: a,
        callCtx,
        mode,
      });
      if (!auth || !auth.allowed) {
        if (name === "memory_note") onMetric("note", { rejected: true });
        return jsonText({
          ok: false,
          code: (auth && auth.code) || "UNAUTHORIZED",
          message: (auth && auth.message) || `工具 ${name} 未获授权`,
        });
      }

      // ── CLOUD INBOX ROUTING (append-only, origin=cloud) ──────────────────
      if (auth.routeToInbox) {
        if (!cloudSink) {
          return jsonText({
            ok: false,
            code: "CLOUD_SINK_UNAVAILABLE",
            message: "云端写入通道（cloudSink）未配置，无法写入 cloud_inbox。",
          });
        }
        if (name === "memory_note") {
          const text = String(a.text || "").trim();
          if (!text) return jsonText({ ok: false, code: "BAD_ARG", message: "text 必填" });
          if (text.length > 2000) {
            return jsonText({
              ok: false,
              code: "TOO_LONG",
              message: `单条 note 上限 2000 字（当前 ${text.length}）`,
            });
          }
          const res = await cloudSink.appendNote({
            text,
            kind: a.kind ? String(a.kind) : "",
            workspace: String(a.workspace || (callCtx && callCtx.workspace) || ""),
            topicHint: String(a.topic_hint || a.topicHint || ""),
            origin: auth.origin || "cloud",
            client: auth.client || "cloud",
            tokenId: auth.tokenId || "",
          });
          onMetric("note", { created: true, cloud: true, chars: text.length });
          return jsonText(res);
        }
        if (name === "memory_correct") {
          const topicRef = String(a.topic || "").trim();
          const newText = String(a.newText || "").trim();
          if (!topicRef || !newText) {
            return jsonText({ ok: false, code: "BAD_ARG", message: "topic 与 newText 必填" });
          }
          const res = await cloudSink.appendProposal({
            op: "correct_proposal",
            topicHint: topicRef,
            targetSentenceId: a.oldSentenceId != null ? Number(a.oldSentenceId) : null,
            content: `[纠错提案 topic:${topicRef}]${a.oldText ? ` 旧：「${stripMemoryLineDecorations(a.oldText)}」→` : ""} 新：「${newText}」${a.reason ? `（原因：${a.reason}）` : ""}`,
            metadata: { oldText: a.oldText ? stripMemoryLineDecorations(a.oldText) : null, newText, reason: a.reason || "" },
            origin: auth.origin || "cloud",
            client: auth.client || "cloud",
            tokenId: auth.tokenId || "",
          });
          return jsonText(res);
        }
        if (name === "memory_forget") {
          const topicRef = String(a.topic || "").trim();
          if (!topicRef) {
            return jsonText({ ok: false, code: "BAD_ARG", message: "topic 必填" });
          }
          const targetText = a.text ? stripMemoryLineDecorations(a.text) : "";
          const res = await cloudSink.appendProposal({
            op: "forget_proposal",
            topicHint: topicRef,
            targetSentenceId: a.sentenceId != null ? Number(a.sentenceId) : null,
            content: `[作废提案 topic:${topicRef}]${a.sentenceId != null ? ` #${a.sentenceId}` : ""}${targetText ? ` 「${targetText}」` : ""}${a.reason ? `（原因：${a.reason}）` : ""}`,
            metadata: { text: targetText, reason: a.reason || "" },
            origin: auth.origin || "cloud",
            client: auth.client || "cloud",
            tokenId: auth.tokenId || "",
          });
          return jsonText(res);
        }
        return jsonText({
          ok: false,
          code: "CLOUD_OP_FORBIDDEN",
          message: `云端模式禁止执行 ${name}`,
        });
      }

      if (name === "memory_dream_patch") {
        if (auth.role !== "dream") {
          return jsonText({
            ok: false,
            code: "DREAM_ONLY",
            message: "memory_dream_patch 仅 Dream 租约会话可用；普通会话请改用 memory_note。",
          });
        }
        const patches = Array.isArray(a.patches) ? a.patches : null;
        if (!patches) return jsonText({ ok: false, mode: "bad-schema", wrote: 0, errors: ["patches 必须是数组"] });
        if (patches.length === 0) return jsonText({ ok: true, mode: "empty", wrote: 0 });
        const effectiveDreamPatchHandler = (callCtx && callCtx.dreamPatchHandler) ?? dreamPatchHandler;
        if (typeof effectiveDreamPatchHandler === "function") {
          const res = await effectiveDreamPatchHandler({
            patches,
            allowDangling: a.allowDangling === true,
            args: a,
            callCtx,
          });
          return typeof res === "string" ? plainText(res) : jsonText(res);
        }
      }

      const ctx = await ensureStore();
      ctx.assertWritable();

      if (name === "memory_note") {
        if (auth.role === "dream") {
          onMetric("note", { rejected: true });
          return jsonText({
            ok: false,
            code: "SUBAGENT_SKIP",
            message: "Dream/插件子代理不写会话笔记：请直接整理进长期主题，或交由主会话决定是否 memory_note。",
          });
        }
        const text = String(a.text || "").trim();
        if (!text) {
          onMetric("note", { rejected: true });
          return jsonText({ ok: false, code: "BAD_ARG", message: "text 必填" });
        }
        if (text.length > 2000) {
          onMetric("note", { rejected: true });
          return jsonText({
            ok: false,
            code: "TOO_LONG",
            message: `单条 note 上限 2000 字（当前 ${text.length}）；请拆条或等 Dream 提炼进正式主题`,
          });
        }
        const rawConvId = auth.convId || (callCtx && callCtx.conversationId) || a.conversationId || "";
        const rawCwd = auth.cwd || (callCtx && callCtx.cwd) || a.cwd || "";
        const sid8 = p25Topics.sid8Of(rawConvId) || (auth.actor === "local-mcp" ? "mcp" : "");
        const wsKey = p25Topics.normalizeWorkspace(rawCwd) || (auth.actor === "local-mcp" ? "local" : "");
        if (!sid8) {
          return jsonText({
            ok: false,
            code: "NO_SESSION",
            message: "拿不到会话 id",
          });
        }
        if (!wsKey) {
          return jsonText({
            ok: false,
            code: "NO_CWD",
            message: "拿不到工作目录（cwd 为空或非法），无法定位本会话笔记",
          });
        }

        const isTopLevel =
          callCtx && callCtx.isTopLevel !== undefined
            ? Boolean(callCtx.isTopLevel)
            : (auth.isTopLevel !== undefined ? Boolean(auth.isTopLevel) : auth.role !== "subagent");
        const noteSrcPrefix =
          (callCtx && typeof callCtx.noteSrcPrefix === "string" && callCtx.noteSrcPrefix) ||
          (auth && typeof auth.noteSrcPrefix === "string" && auth.noteSrcPrefix) ||
          "note:agy:";

        const topicName = `笔记·${wsKey}/${sid8}`;
        const result = ctx.runWrite(() => {
          let t = (ctx.store.topics() || []).find((x) => String(x.name || "") === topicName) || null;
          let created = false;
          if (!t) {
            const r = ctx.store.seedTopic({
              name: topicName,
              triggers: [sid8, wsKey],
              src: `note:${sid8}`,
              actor: "plugin",
            });
            const id = r && (r.id || (r.topic && r.topic.id));
            if (!id) throw new Error("seedTopic did not return id");
            created = r.created === true;
            try {
              ctx.store.setState(id, "active", { actor: "runtime", reason: "session-note" });
            } catch {
              // ignore state promotion hiccup
            }
            t = { id: String(id), name: topicName, state: "active" };
          }

          let cur = [];
          try {
            cur = ctx.store.readTopic(t.id).sentences || [];
          } catch {
            cur = [];
          }
          if (isTopLevel && pendingInstructions.isPendingDreamInstruction(text)) {
            const qPre = pendingInstructions
              .listPendingInstructions(ctx.store)
              .find((r) => r && r.key === pendingInstructions.normalizeInstructionKey(text));
            if (qPre && (qPre.status === "done" || qPre.status === "pending")) {
              return {
                ok: true,
                duplicate: true,
                idempotent: true,
                topicId: String(t.id),
                topicName,
                queuedInstruction: {
                  id: qPre.id,
                  status: qPre.status,
                  targetTopicId: qPre.targetTopicId,
                  receipt: qPre.receipt || null,
                },
                note:
                  qPre.status === "done"
                    ? "该「待 dream 执行」指令此前已执行完成（幂等跳过，不会重复执行）"
                    : "该「待 dream 执行」指令已在待执行队列中（幂等跳过）",
              };
            }
          }
          const dup = cur.find((s) => {
            const tx = String((s && s.text) || "");
            return !isNotePointerText(tx) && tx.trim().endsWith(text);
          });
          if (dup) {
            return {
              ok: true,
              duplicate: true,
              topicId: String(t.id),
              topicName,
              sentenceId: dup.id,
              note: "同内容已存在，未重复追加。可直接复用该句；想找相关旧结论时用 memory_search(\"<关键词>\")",
            };
          }

          let revivedFrom = null;
          if (String(t.state || "") === "archived") {
            const rv = ctx.store.reviveTopic(t.id, { actor: "runtime", reason: "session-note-write" });
            if (!rv || rv.ok === false) {
              return {
                ok: false,
                code: "NOTE_TOPIC_ARCHIVED",
                topicId: String(t.id),
                topicName,
                message: `本会话笔记主题已归档，复活失败，未写入（可 memory_read ${t.id} 读回原文）：${(rv && rv.why) || "unknown"}`,
              };
            }
            revivedFrom = rv.from || "archived";
          }

          const d = new Date();
          const stamp = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
          const safeNoteText = isTopLevel ? text : pendingInstructions.sanitizeSubagentInstructionText(text);
          const body = `[${stamp}]${a.kind ? `(${String(a.kind)}) ` : " "}${safeNoteText}`;
          const noteSrc = `${noteSrcPrefix}${sid8}${isTopLevel ? "" : ":subagent"}`;
          const wr = ctx.store.appendSentence({
            topic: t.id,
            text: body,
            src: noteSrc,
            actor: "runtime",
          });
          let queuedInstruction = null;
          try {
            if (isTopLevel && pendingInstructions.isPendingDreamInstruction(body)) {
              const eq = pendingInstructions.enqueuePendingInstruction(ctx.store, {
                text: body,
                noteTopicId: String(t.id),
                noteSentenceId: wr && wr.sentenceId,
                source: "memory_note",
              });
              if (eq && eq.ok && eq.record) {
                queuedInstruction = {
                  id: eq.record.id,
                  status: eq.record.status,
                  targetTopicId: eq.record.targetTopicId,
                };
              }
            }
          } catch {
            // 入队异常不阻断笔记落盘
          }
          return {
            ok: true,
            topicId: String(t.id),
            topicName,
            sentenceId: wr && wr.sentenceId,
            created,
            chars: body.length,
            total: cur.length + 1,
            queuedInstruction,
            ...(revivedFrom ? { revivedFrom } : {}),
            note: queuedInstruction
              ? `已入队待 dream 执行指令 ${queuedInstruction.id}（持久化队列，不会被 note-compact 静默删除）`
              : "已追加到本会话笔记；dream 整合时会提炼。若这条与既有结论相关，先 memory_search(\"<关键词>\") 查是否已有——避免重复记录或漏掉更早结论",
          };
        });
        if (result && result.ok) {
          onMetric("note", {
            created: Boolean(result.created),
            duplicate: Boolean(result.duplicate),
            chars: Number(result.chars || 0),
            topicId: result.topicId,
            revivedFrom: result.revivedFrom || null,
          });
          onFollowup(sid8, "note");
        } else {
          onMetric("note", { rejected: true });
        }
        return jsonText(result);
      }

      // ── DREAM-ONLY WRITE TOOLS ───────────────────────────────────────────
      if (name === "memory_write") {
        if (auth.role !== "dream") {
          const isNormalSub = auth.kind === "normal";
          onMetric("write_denied", { actor: auth.role, kind: auth.kind || "top" });
          return jsonText({
            ok: false,
            code: "WRITE_DREAM_ONLY",
            op: String(a.op || ""),
            actor: auth.actor || auth.role,
            kind: auth.kind || "top",
            topic: String(a.topic || "").trim(),
            nextAction: isNormalSub ? "report-only" : "use-memory_note",
            message: isNormalSub
              ? "子代理不能写长期库（memory_write 仅 dream 可写）。会话级笔记可用 memory_note 记（普通子代理/队友放行）；值得长期沉淀的发现写进最终报告，由主会话决定是否提炼。"
              : "长期库（主题正文）只由 Dream 维护。请用 memory_note 记会话笔记（append-only，Dream 整合时会提炼进长期库）；精确字面量也先进笔记，Dream 会把它归入「精确字面量索引」。",
          });
        }
        const topic = String(a.topic || "").trim();
        const op = String(a.op || "").trim();
        const text = String(a.text == null ? "" : a.text);
        if (!topic) return jsonText({ ok: false, code: "BAD_ARG", message: "topic 必填" });

        const p25g = p25SessionTopicWriteGuard(ctx.store, topic);
        if (p25g.blocked) {
          return jsonText({ ok: false, code: "P25_SESSION_TOPIC", op, actor: "dream", topic: p25g.topicName, topicId: p25g.topicId, message: p25g.message });
        }
        const d8g = isDailyMemoryTopic(ctx.store, topic);
        if (d8g.readonly) {
          return jsonText({
            ok: false,
            code: "DAILY_MEMORY_READONLY",
            op,
            actor: "dream",
            topic: d8g.topicName || topic,
            topicId: d8g.topicId,
            message: `「${d8g.topicName || topic}」属于日记忆（D8）只读族，Dream 不得直接 memory_write。`,
          });
        }
        try {
          const stW = ctx.store.readTopic(topic);
          if (stW && String(stW.state || "") === "archived") {
            return jsonText({
              ok: false,
              code: "ARCHIVED_READONLY",
              op,
              actor: "dream",
              topic: String(stW.id || topic),
              message: "主题已归档（archived 只读）：memory_read 仍可读回原文，Dream 不得直写。",
            });
          }
          if (stW && isNoteTopicName(String(stW.name || ""))) {
            return jsonText({
              ok: false,
              code: "NOTE_TOPIC_DREAM_FORBIDDEN",
              op,
              actor: "dream",
              topic: String(stW.id || topic),
              message: "笔记主题由 memory_note / 收敛机制维护，Dream 不得直接 memory_write（请提升到长期正式主题）。",
            });
          }
        } catch {
          // let store handle unknown topic
        }

        const writeSrc =
          typeof a.src === "string" && a.src.trim()
            ? a.src.trim()
            : auth?.client === "local-console-dream"
              ? "local-console-dream"
              : null;

        if (op === "append") {
          const r = ctx.runWrite(() =>
            ctx.store.appendSentence({ topic, text, ...(writeSrc ? { src: writeSrc } : {}), actor: "dream" })
          );
          onMetric("write", { ok: true, op, topic: r.topic, store: ctx.store });
          return jsonText({
            ok: true,
            op,
            actor: "dream",
            topic: r.topic,
            sentenceId: r.sentenceId,
            ord: r.ord,
            state: r.state,
            promoted: r.promoted || null,
          });
        }
        if (op === "supersede") {
          const r = ctx.runWrite(() =>
            ctx.store.supersedeSentence({
              topic,
              oldSentenceId: a.oldSentenceId != null ? Number(a.oldSentenceId) : null,
              oldText: typeof a.oldText === "string" ? stripMemoryLineDecorations(a.oldText) : null,
              newText: a.newText || text,
              ...(writeSrc ? { src: writeSrc } : {}),
              reason: typeof a.reason === "string" ? a.reason : "dream-supersede",
              actor: "dream",
            })
          );
          onMetric("write", { ok: true, op, topic: r.topic || topic, store: ctx.store });
          return jsonText({ ok: true, op, actor: "dream", ...r });
        }
        if (op === "replace") {
          const r = ctx.runWrite(() =>
            ctx.store.replaceSentence({
              topic,
              oldText: stripMemoryLineDecorations(a.old_text),
              newText: text,
              actor: "dream",
            })
          );
          onMetric("write", { ok: true, op, topic: r.topic, store: ctx.store });
          return jsonText({
            ok: true,
            op,
            actor: "dream",
            topic: r.topic,
            sentenceId: r.sentenceId,
            oldSha: r.oldSha,
            newSha: r.newSha,
            promoted: r.promoted || null,
          });
        }
        return jsonText({ ok: false, code: "BAD_OP", message: `op 只支持 append|replace，收到 ${op}` });
      }

      if (name === "memory_dream_patch") {
        if (auth.role !== "dream") {
          return jsonText({
            ok: false,
            code: "DREAM_ONLY",
            message: "memory_dream_patch 仅 Dream 租约会话可用；普通会话请改用 memory_note。",
          });
        }
        const patches = Array.isArray(a.patches) ? a.patches : null;
        if (!patches) return jsonText({ ok: false, mode: "bad-schema", wrote: 0, errors: ["patches 必须是数组"] });
        if (patches.length === 0) return jsonText({ ok: true, mode: "empty", wrote: 0 });

        const exportFileRe = /^(projects|knowledge|sessions|tools|_export)\/[^/].*$/i;
        const rows = ctx.store.topics() || [];

        // Atomic fail-first validation pass before ANY mutation
        const plan = [];
        for (let i = 0; i < patches.length; i++) {
          const p = patches[i];
          if (!p || typeof p !== "object") {
            return jsonText({ ok: false, mode: "rejected", error: "BAD_PATCH", wrote: 0, errors: [`patches[${i}] 必须是对象`] });
          }
          const topicRef = typeof p.topic === "string" ? p.topic.trim() : "";
          const fileRel = typeof p.file === "string" ? portablePath(p.file).trim().replace(/^\.\//, "") : "";

          if (!topicRef) {
            if (memoryTopicDbEnabled && fileRel && exportFileRe.test(fileRel)) {
              const msg = `${fileRel} 是导出视图（真源在主题库）；请改用 topic:"<主题名/ID>" 寻址`;
              return jsonText({ ok: false, mode: "rejected", error: "EXPORT_VIEW_READONLY", wrote: 0, rejected: true, message: msg, errors: [`patches[${i}] ${msg}`] });
            }
            const stableRel = resolveStableFileRel(fileRel);
            if (!stableRel) {
              return jsonText({
                ok: false,
                mode: "rejected",
                error: "INVALID_TARGET",
                wrote: 0,
                rejected: true,
                message: `patches[${i}] 必须指定 topic，或指定人工稳定层 global.md / index.md（收到 file=${fileRel}）`,
              });
            }
            plan.push({ kind: "file", rel: stableRel, patch: p, index: i });
            continue;
          }

          // Topic-addressed patch checks
          let resolved = null;
          try {
            resolved = ctx.store.resolveTopic(topicRef, { create: false });
          } catch (err) {
            if (err && err.code && err.code !== "NOT_FOUND") {
              return jsonText({
                ok: false,
                mode: "rejected",
                error: err.code,
                wrote: 0,
                rejected: true,
                message: err.message || String(err),
              });
            }
            resolved = null;
          }
          if (resolved) {
            if (isNoteTopicName(resolved.name)) {
              return jsonText({
                ok: false,
                mode: "rejected",
                error: "NOTE_TOPIC_DREAM_FORBIDDEN",
                wrote: 0,
                rejected: true,
                message: `「${resolved.name}」(${resolved.id}) 是会话笔记主题，Dream 不得改写`,
              });
            }
            const p25g = p25SessionTopicWriteGuard(ctx.store, resolved.id, rows);
            if (p25g.blocked) {
              return jsonText({ ok: false, mode: "rejected", error: "P25_SESSION_TOPIC", wrote: 0, rejected: true, message: p25g.message });
            }
            const d8 = isDailyMemoryTopic(ctx.store, resolved.id, rows);
            if (d8.readonly) {
              return jsonText({
                ok: false,
                mode: "rejected",
                error: "DAILY_MEMORY_READONLY",
                wrote: 0,
                rejected: true,
                message: `「${resolved.name}」属于日记忆（D8）只读族，Dream 不得改写`,
              });
            }
            if (String(resolved.state || "") === "archived") {
              return jsonText({
                ok: false,
                mode: "rejected",
                error: "ARCHIVED_READONLY",
                wrote: 0,
                rejected: true,
                message: `主题「${resolved.name}」(${resolved.id}) 已归档（archived 只读）`,
              });
            }
          } else {
            if (isNoteTopicName(topicRef)) {
              return jsonText({
                ok: false,
                mode: "rejected",
                error: "NOTE_TOPIC_DREAM_FORBIDDEN",
                wrote: 0,
                rejected: true,
                message: `「${topicRef}」属于会话笔记主题命名，Dream 不得创建或改写`,
              });
            }
            if (p25Topics.isSessionTopicName(topicRef)) {
              return jsonText({
                ok: false,
                mode: "rejected",
                error: "P25_SESSION_TOPIC",
                wrote: 0,
                rejected: true,
                message: `「${topicRef}」属于 P2.5 会话检查点主题命名，Dream 不得创建或改写`,
              });
            }
            if (isDailyMemoryTopicName(topicRef)) {
              return jsonText({
                ok: false,
                mode: "rejected",
                error: "DAILY_MEMORY_READONLY",
                wrote: 0,
                rejected: true,
                message: `「${topicRef}」属于日记忆（D8）只读族命名，Dream 不得创建或改写`,
              });
            }
          }
          plan.push({ kind: "topic", topicRef, resolved, patch: p, index: i });
        }

        // Pre-validate stable file patches (fold sequentially per file) + DSH v2.6.4 allowDangling guard
        const fileGroups = new Map();
        for (const item of plan) {
          if (item.kind !== "file") continue;
          if (!fileGroups.has(item.rel)) {
            if (!memoryRoot) {
              return jsonText({ ok: false, code: "NO_MEMORY_ROOT", message: "未配置 memoryRoot，无法写稳定层文件" });
            }
            const full = path.join(memoryRoot, item.rel);
            let preTxt = "";
            try {
              preTxt = fs.readFileSync(full, "utf8");
            } catch {
              preTxt = "";
            }
            fileGroups.set(item.rel, { full, rel: item.rel, preTxt, curTxt: preTxt, items: [] });
          }
          const grp = fileGroups.get(item.rel);
          const sim = simulateStablePatch(grp.curTxt, item.patch);
          if (!sim.ok) {
            return jsonText({ ok: false, mode: "rejected", error: sim.code, wrote: 0, message: sim.message });
          }
          grp.curTxt = sim.next;
          grp.items.push(item.patch);
        }

        const fileWrites = [];
        for (const grp of fileGroups.values()) {
          const budget = STABLE_FILE_BUDGETS[grp.rel];
          if (grp.curTxt.length > budget) {
            return jsonText({
              ok: false,
              mode: "rejected",
              error: "OVER_BUDGET",
              wrote: 0,
              message: `${grp.rel} 写入后 ${grp.curTxt.length} 字超过预算 ${budget}`,
            });
          }
          fileWrites.push({ full: grp.full, rel: grp.rel, preTxt: grp.preTxt, next: grp.curTxt, items: grp.items });
        }

        if (a.allowDangling !== true && fileWrites.length > 0) {
          const batchRels = new Set(fileWrites.map((fw) => fw.rel));
          const newly = new Map();
          for (const fw of fileWrites) {
            const preSet = new Set(memPointerHits(fw.preTxt).map((h) => h.rel));
            for (const p of fw.items) {
              const act = String(p.action || "");
              const addTxt = act === "delete" ? "" : act === "edit" ? String(p.new_string ?? "") : String(p.content ?? "");
              if (!addTxt) continue;
              for (const h of memPointerHits(addTxt)) {
                if (h.desc) continue;
                if (preSet.has(h.rel)) continue;
                if (batchRels.has(h.rel)) continue;
                if (memoryRoot && memPointerTargetExists(memoryRoot, h.rel)) continue;
                if (memoryRoot && memPointerArchived(memoryRoot, h.rel)) continue;
                if (!newly.has(h.rel)) newly.set(h.rel, fw.rel);
              }
            }
          }
          if (newly.size > 0) {
            const errors = [];
            for (const [rel, srcRel] of newly) {
              errors.push(
                `patches 指针指向未落盘文件 ${rel}（${srcRel}）：请确认目标文件已存在（已轮转会话用 sessions/archive/…），确系复述/描述既有指针、非指针意图，可在同批带 allowDangling:true 显式放行`
              );
            }
            return jsonText({
              ok: false,
              mode: "rejected",
              error: "DANGLING_POINTER",
              wrote: 0,
              rejected: true,
              message: errors[0],
              errors,
            });
          }
        }

        const wroteItems = [];
        const topicItems = plan.filter((x) => x.kind === "topic");
        if (topicItems.length) {
          ctx.runWrite(() =>
            ctx.store.runInTransaction(() => {
              for (const item of topicItems) {
                const p = item.patch;
                const act = String(p.action || "");
                let targetRef = item.resolved ? item.resolved.id : item.topicRef;
                if (act === "append" && !item.resolved) {
                  const cr = ctx.store.createTopic({ name: item.topicRef, actor: "dream" });
                  targetRef = cr.id;
                }
                const res = applyDbTopicPatchOp({
                  store: ctx.store,
                  topicId: targetRef,
                  topicRefLabel: item.topicRef,
                  patch: p,
                  actor: "dream",
                  memErrorClass: ctx.memErrorClass || Error,
                });
                if (res.applied) {
                  wroteItems.push({ channel: "db", action: act, topic: targetRef, sentenceId: res.sentenceId });
                }
              }
            })
          );
        }

        for (const fw of fileWrites) {
          fs.mkdirSync(path.dirname(fw.full), { recursive: true });
          const tmp = `${fw.full}.agy.tmp.${process.pid}`;
          fs.writeFileSync(tmp, fw.next, "utf8");
          fs.renameSync(tmp, fw.full);
          wroteItems.push({ channel: "md", file: fw.rel, chars: fw.next.length });
        }

        return jsonText({
          ok: true,
          channel: topicItems.length ? "db" : "md",
          wrote: wroteItems.length,
          items: wroteItems,
        });
      }

      if (name === "memory_split_topic") {
        if (auth.role !== "dream") {
          return jsonText({ ok: false, code: "DREAM_ONLY", message: "memory_split_topic 仅 Dream 租约会话可用" });
        }
        const topicRef = String(a.topic || "").trim();
        const newName = String(a.name || "").trim();
        const rawIds = Array.isArray(a.sentence_ids) ? a.sentence_ids.map((x) => String(x).replace(/^#/, "").trim()).filter(Boolean) : [];
        const hasIds = rawIds.length > 0;
        const texts = Array.isArray(a.sentence_texts) ? a.sentence_texts.map(stripSrcTag).filter((x) => x.trim()) : [];
        const hasTexts = texts.length > 0;
        if (!topicRef || !newName || (!hasIds && !hasTexts)) {
          return jsonText({ ok: false, code: "BAD_ARG", message: "topic / name / sentence_ids(或 sentence_texts) 必填" });
        }
        if (hasIds && hasTexts) {
          return jsonText({ ok: false, code: "BAD_ARG", message: "sentence_ids 与 sentence_texts 二选一，不要同时传入（推荐 sentence_ids：无需抄写原文）" });
        }
        if (hasIds && callCtx && callCtx.splitBySentenceIds === false) {
          return jsonText({ ok: false, code: "FEATURE_DISABLED", message: "splitBySentenceIds 开关已关闭，请改用 sentence_texts（逐字原文）" });
        }

        const rt = ctx.store.readTopic(topicRef);
        const sents = (rt && rt.sentences) || [];
        if (!sents.length) return jsonText({ ok: false, code: "EMPTY_TOPIC", message: "主题没有正文句子" });
        if (String(rt.state || "") === "archived") {
          return jsonText({ ok: false, code: "BAD_STATE", message: "归档主题不能拆分" });
        }
        if (isNoteTopicName(rt.name)) {
          return jsonText({ ok: false, code: "NOTE_TOPIC_DREAM_FORBIDDEN", message: `「${rt.name}」是会话笔记主题，不能作为拆分源` });
        }
        const spG = p25SessionTopicWriteGuard(ctx.store, rt.id);
        if (spG.blocked) return jsonText({ ok: false, code: "P25_SESSION_TOPIC", message: spG.message });
        const spD = isDailyMemoryTopic(ctx.store, rt.id);
        if (spD.readonly) {
          return jsonText({
            ok: false,
            code: "DAILY_MEMORY_READONLY",
            message: `「${rt.name}」属于日记忆（D8）只读族（${spD.how === "parent" ? `父线 ${spD.parent || ""}` : "名字形态"}），按天流水由插件维护，不能作为拆分源`,
          });
        }

        const { level, tier, limit } = tierLimitForTopic(ctx.store, rt);
        if (level === "domain") return jsonText({ ok: false, code: "BAD_TARGET", message: "域节点不能拆分" });
        const total = sents.reduce((n, s) => n + String(s.text || "").length, 0);
        if (total <= limit) {
          return jsonText({
            ok: false,
            code: "NOT_OVERSIZED",
            message: `该主题未超本档上限（${total}/${limit}，tier=${tier}），无需拆分`,
          });
        }

        const quotaPre = checkQuota(auth.convId, "split", { topicId: rt.id, total, limit });
        if (!quotaPre.ok) return jsonText(quotaPre);

        let ids = [];
        let skippedDriftedIds = [];
        if (hasIds) {
          const dr = resolveIdsWithDriftGuard(ctx.store, rt.id, a.sentence_ids, sents);
          if (!dr.ok) return jsonText(dr);
          ids = dr.validIds;
          skippedDriftedIds = dr.skippedDriftedIds || [];
        } else {
          const byText = new Map();
          for (const s of sents) {
            const k = String(s.text || "");
            if (!byText.has(k)) byText.set(k, []);
            byText.get(k).push(s);
          }
          for (const tx of texts) {
            const hit = byText.get(tx);
            if (!hit || !hit.length) {
              return jsonText({ ok: false, code: "TEXT_NOT_FOUND", message: `句子不在主题正文里：${tx.slice(0, 60)}` });
            }
            if (hit.length > 1) {
              return jsonText({ ok: false, code: "TEXT_NOT_UNIQUE", message: `该句出现 ${hit.length} 次，无法唯一定位` });
            }
            ids.push(hit[0].id);
          }
        }
        const idSet = new Set(ids.map(String));
        const movedChars = sents
          .filter((s) => idSet.has(String(s.id)))
          .reduce((n, s) => n + String(s.text || "").length, 0);
        if (sents.length - ids.length < 1) {
          return jsonText({ ok: false, code: "WOULD_EMPTY", message: "至少要在源主题保留 1 句正文" });
        }
        const minMove = Math.max(200, Math.floor(limit * 0.1));
        if (movedChars < minMove) {
          return jsonText({
            ok: false,
            code: "TOO_SMALL",
            message: `移动量 ${movedChars} 字符 < 本档上限 10%（${minMove}）；请改用精简/删除`,
          });
        }
        const maxMove = Math.floor(total * 0.7);
        if (
          (!callCtx || callCtx.overlimitGovV2 !== false) &&
          movedChars > maxMove &&
          total - movedChars < Math.min(2000, Math.floor(limit * 0.25))
        ) {
          return jsonText({
            ok: false,
            code: "TOO_LARGE",
            message: `单次移走 ${movedChars} 字超过总长 70%（${maxMove}），请保留主干分批拆分`,
          });
        }

        const r = ctx.runWrite(() => ctx.store.splitTopic(rt.id, { name: newName, sentenceIds: ids.map(String), actor: "runtime" }));
        if (r && r.ok) {
          const afterChars = Math.max(0, total - movedChars + 55);
          const remainingOverBy = Math.max(0, afterChars - limit);
          const converged = remainingOverBy === 0;
          const qRes = consumeQuota(auth.convId, "split", { topicId: rt.id, afterChars, total, limit });
          const remainingQuota =
            qRes && Number.isFinite(qRes.limit) && Number.isFinite(qRes.used)
              ? Math.max(0, qRes.limit - qRes.used)
              : null;
          onMetric("split", {
            source: rt.id,
            newTopicId: r.newTopicId,
            newName: r.newName,
            moved: r.moved,
            movedChars,
            before: total,
            afterChars,
            remainingOverBy,
            converged,
            store: ctx.store,
          });
          return jsonText({
            ok: true,
            source: rt.id,
            newTopicId: r.newTopicId,
            newName: r.newName,
            moved: r.moved,
            movedChars,
            afterChars,
            limit,
            remainingOverBy,
            converged,
            skippedDriftedIds,
            pointerSentenceId: r.pointerSentenceId,
            note: converged
              ? `源主题已达标（${afterChars}/${limit}），本主题超限治理完成。`
              : `源主题仍超限 ${remainingOverBy} 字（${afterChars}/${limit}），需继续移走至少 ${remainingOverBy} 字${remainingQuota !== null ? `（本轮剩余额度 ${remainingQuota} 次）` : ""}。`,
          });
        }
        return jsonText({ ok: false, code: "SPLIT_FAILED", message: "splitTopic 未返回成功" });
      }

      if (name === "memory_review_topic") {
        if (auth.role !== "dream") {
          return jsonText({ ok: false, code: "DREAM_ONLY", message: "memory_review_topic 仅 Dream 租约会话可用" });
        }
        const quotaPre = checkQuota(auth.convId, "review");
        if (!quotaPre.ok) return jsonText(quotaPre);

        const topicRef = String(a.topic || "").trim();
        const verdict = String(a.verdict || "").trim();
        const note = String(a.note || "").trim();
        if (!topicRef) return jsonText({ ok: false, code: "BAD_ARG", message: "topic 必填" });
        if (verdict !== "keep" && verdict !== "merge") {
          return jsonText({ ok: false, code: "BAD_ARG", message: "verdict 只能是 keep 或 merge" });
        }

        const rt = ctx.store.readTopic(topicRef);
        if (String(rt.state || "") !== "needs_review") {
          return jsonText({ ok: false, code: "BAD_STATE", message: `该主题 state=${rt.state}，不在待审队列` });
        }
        const srcId = String(rt.id);
        const srcName = String(rt.name || "");
        const srcSents = rt.sentences || [];
        const srcChars = srcSents.reduce((n, s) => n + String(s.text || "").length, 0);

        if (verdict === "keep") {
          ctx.runWrite(() =>
            ctx.store.setState(srcId, "active", {
              actor: "runtime",
              reason: "dream-review-keep" + (note ? `: ${note.slice(0, 120)}` : ""),
            })
          );
          consumeQuota(auth.convId, "review");
          onMetric("review", { action: "keep", topic: srcId, srcChars, note, store: ctx.store });
          return jsonText({ ok: true, action: "keep", topic: srcId, name: srcName, chars: srcChars, state: "active", note: note || null });
        }

        const intoRef = String(a.into || "").trim();
        if (!intoRef) return jsonText({ ok: false, code: "BAD_ARG", message: "verdict=merge 时必须给 into" });
        let dst = null;
        try {
          dst = ctx.store.resolveTopic(intoRef, { create: false });
        } catch (err) {
          if (err && err.code === "NOT_FOUND") {
            return jsonText({ ok: false, code: "TARGET_NOT_FOUND", message: `目标主题不存在：${intoRef}` });
          }
          throw err;
        }
        if (!dst) {
          return jsonText({ ok: false, code: "TARGET_NOT_FOUND", message: `目标主题不存在：${intoRef}` });
        }
        const dstId = String(dst.id);
        if (dstId === srcId) return jsonText({ ok: false, code: "BAD_TARGET", message: "into 不能是源主题自己" });
        if (String(dst.state || "") === "archived") {
          return jsonText({ ok: false, code: "BAD_TARGET", message: "目标主题已归档，不能并入" });
        }
        if (isNoteTopicName(dst.name)) {
          return jsonText({ ok: false, code: "NOTE_TOPIC_DREAM_FORBIDDEN", message: "into 不能是会话笔记主题" });
        }
        const rvG = p25SessionTopicWriteGuard(ctx.store, dstId);
        if (rvG.blocked) return jsonText({ ok: false, code: "P25_SESSION_TOPIC", message: rvG.message });
        const rvD = isDailyMemoryTopic(ctx.store, dstId);
        if (rvD.readonly) return jsonText({ ok: false, code: "DAILY_MEMORY_READONLY", message: `into 不能是日记忆（D8）只读族「${dst.name}」` });

        const dt = ctx.store.readTopic(dstId);
        const dstSents = dt.sentences || [];
        const dstChars = dstSents.reduce((n, s) => n + String(s.text || "").length, 0);
        const have = new Set(dstSents.map((s) => String(s.text || "")));
        const fresh = srcSents.map((s) => String(s.text || "")).filter((tx) => tx.trim() && !have.has(tx));
        const addChars = fresh.reduce((n, x) => n + x.length, 0);
        const { limit } = tierLimitForTopic(ctx.store, dst);
        if (dstChars + addChars > limit) {
          return jsonText({
            ok: false,
            code: "MERGE_OVERFLOW",
            message: `目标 ${dstId} 并入后 ${dstChars + addChars} 字符 > 本档上限 ${limit}`,
          });
        }

        const added = ctx.runWrite(() =>
          ctx.store.runInTransaction(() => {
            let cnt = 0;
            for (const tx of fresh) {
              ctx.store.appendSentence({ topic: dstId, text: tx, src: `dream-review-merge:${srcId}`, actor: "runtime" });
              cnt += 1;
            }
            ctx.store.archiveTopic(srcId, {
              actor: "runtime",
              reason: `merged-into ${dstId} (${cnt} 句并入 / ${srcSents.length - cnt} 句目标已存在)${note ? `: ${note.slice(0, 100)}` : ""}`,
              pointer: `已并入 ${dstId}「${dst.name}」`,
            });
            return cnt;
          })
        );
        consumeQuota(auth.convId, "review");
        onMetric("review", {
          action: "merge",
          topic: srcId,
          into: dstId,
          movedSentences: added,
          addChars,
          skippedDuplicate: srcSents.length - added,
          note,
          store: ctx.store,
        });
        return jsonText({
          ok: true,
          action: "merge",
          topic: srcId,
          name: srcName,
          into: dstId,
          intoName: String(dst.name || ""),
          movedSentences: added,
          skippedDuplicate: srcSents.length - added,
          addedChars: addChars,
          srcChars,
          dstCharsAfter: dstChars + addChars,
          state: "archived",
          note: note || null,
        });
      }

      if (name === "memory_rename_topic") {
        if (auth.role !== "dream") {
          return jsonText({ ok: false, code: "DREAM_ONLY", message: "memory_rename_topic 仅 Dream 租约会话可用" });
        }
        if (typeof ctx.store.renameTopic !== "function") {
          return jsonText({ ok: false, code: "UNSUPPORTED", message: "当前 memory-store 不支持 renameTopic（请升级 memtopic）" });
        }
        const quotaPre = checkQuota(auth.convId, "rename");
        if (!quotaPre.ok) return jsonText(quotaPre);

        const topic = String(a.topic || "").trim();
        const newName = String(a.new_name == null ? "" : a.new_name).trim();
        const reason = String(a.reason || "").trim();
        if (!topic || !newName) return jsonText({ ok: false, code: "BAD_ARG", message: "topic / new_name 必填" });

        const st = ctx.store.readTopic(topic);
        if (isRenameProtectedTopicName(st.name) || isRenameProtectedTopicName(newName)) {
          return jsonText({
            ok: false,
            code: "SYSTEM_TOPIC_READONLY",
            topicId: String(st.id || topic),
            message: `系统/结构主题（笔记/P2.5/会话检查点/索引）禁止重命名：${st.name}`,
          });
        }
        if (String(st.state || "") === "archived") {
          return jsonText({ ok: false, code: "ARCHIVED_READONLY", topicId: String(st.id || topic), message: "主题已归档，不能重命名" });
        }

        const r = ctx.runWrite(() => ctx.store.renameTopic(topic, newName, { actor: "runtime", reason: reason || "dream-hygiene" }));
        if (!r || r.ok === false) return jsonText({ ok: false, code: (r && r.code) || "RENAME_FAILED", message: "重命名失败" });
        const qRes = consumeQuota(auth.convId, "rename");
        const effectiveExport = (callCtx && callCtx.scheduleExport) ?? scheduleExport;
        let exportScheduled = false;
        try {
          exportScheduled = typeof effectiveExport === "function" ? effectiveExport("rename") === true : false;
        } catch {
          exportScheduled = false;
        }
        onMetric("rename", { id: r.id, from: r.from, to: r.to, used: qRes.used, limit: qRes.limit });
        return jsonText({
          ok: true,
          id: r.id,
          from: r.from,
          to: r.to,
          aliasesAdded: Number(r.aliasesAdded || 0),
          evicted: r.evicted || null,
          used: qRes.used,
          limit: qRes.limit,
          exportScheduled,
        });
      }

      if (name === "memory_move_sentences") {
        if (auth.role !== "dream") {
          return jsonText({ ok: false, code: "DREAM_ONLY", message: "memory_move_sentences 仅 Dream 租约会话可用" });
        }
        if (typeof ctx.store.moveSentences !== "function") {
          return jsonText({ ok: false, code: "UNAVAILABLE", message: "moveSentences 不可用（memtopic 版本过旧）" });
        }
        const srcRef = String(a.source || "").trim();
        const dstRef = String(a.target || "").trim();
        if (!srcRef || !dstRef) {
          return jsonText({ ok: false, code: "BAD_ARG", message: "source / target 都必填" });
        }
        if (srcRef === dstRef) {
          return jsonText({ ok: false, code: "BAD_ARG", message: "source 与 target 不能相同" });
        }
        const rs = ctx.store.readTopic(srcRef);
        const rd = ctx.store.readTopic(dstRef);
        if (isNoteTopicName(rs.name) || isNoteTopicName(rd.name)) {
          return jsonText({ ok: false, code: "NOTE_TOPIC_DREAM_FORBIDDEN", message: "会话笔记主题不能作为迁移源或目标" });
        }
        if (p25SessionTopicWriteGuard(ctx.store, rs.id).blocked || p25SessionTopicWriteGuard(ctx.store, rd.id).blocked) {
          return jsonText({ ok: false, code: "P25_SESSION_TOPIC", message: "P2.5 会话检查点主题不能作为迁移源或目标" });
        }
        if (isDailyMemoryTopic(ctx.store, rs.id).readonly || isDailyMemoryTopic(ctx.store, rd.id).readonly) {
          return jsonText({ ok: false, code: "DAILY_MEMORY_READONLY", message: "日记忆只读族不能作为迁移源或目标" });
        }
        const srcSents = (rs && rs.sentences) || [];
        if (!srcSents.length) return jsonText({ ok: false, code: "EMPTY_TOPIC", message: "源主题没有正文句子" });
        const dstIdSet = new Set(((rd && rd.sentences) || []).map((s) => String(s.id)));
        const dr = resolveIdsWithDriftGuard(ctx.store, rs.id, a.sentence_ids, srcSents, dstIdSet);
        if (!dr.ok) return jsonText(dr);
        if (!dr.validIds.length) {
          return jsonText({
            ok: true,
            source: rs.id,
            target: rd.id,
            moved: 0,
            movedChars: 0,
            alreadyMoved: true,
            alreadyInTarget: dr.alreadyInTarget || [],
            note: "这些句子此前已全部下沉到该目标主题（幂等命中），本次无需迁移。",
          });
        }
        const r = ctx.runWrite(() =>
          ctx.store.moveSentences(rs.id, rd.id, {
            sentenceIds: dr.validIds.map(String),
            actor: "runtime",
            leavePointer: true,
            reason: String(a.reason || "").slice(0, 120),
          })
        );
        if (r && r.ok) {
          const srcAfterEstimate = Math.max(
            0,
            srcSents.reduce((n, s) => n + String(s.text || "").length, 0) - (r.movedChars || 0) + 55
          );
          onMetric("move", {
            source: rs.id,
            target: rd.id,
            moved: r.moved,
            movedChars: r.movedChars || 0,
            srcAfterEstimate,
            alreadyMoved: !!r.alreadyMoved,
            store: ctx.store,
          });
          return jsonText({
            ok: true,
            source: rs.id,
            target: rd.id,
            moved: r.moved,
            movedChars: r.movedChars || 0,
            alreadyMoved: !!r.alreadyMoved,
            srcAfterEstimate,
            skippedDriftedIds: dr.skippedDriftedIds || [],
            pointerSentenceId: r.pointerSentenceId,
            note: r.alreadyMoved
              ? "该组句子此前已下沉过（幂等命中），本次未重复迁移。"
              : `已下沉 ${r.moved} 句（${r.movedChars || 0} 字）至 ${rd.id}「${rd.name}」；目标保持原状态不变（不唤醒 dormant）。`,
          });
        }
        return jsonText({ ok: false, code: "MOVE_FAILED", message: "moveSentences 未返回成功" });
      }

      if (name === "memory_correct") {
        if (typeof ctx.store.supersedeSentence !== "function") {
          return jsonText({ ok: false, code: "UNAVAILABLE", message: "supersedeSentence 不可用（memtopic 版本过旧）" });
        }
        const topicRef = String(a.topic || "").trim();
        const newText = String(a.newText || "");
        if (!topicRef || !newText.trim()) {
          return jsonText({ ok: false, code: "BAD_ARG", message: "topic 与 newText 必填" });
        }
        const effectiveJudge = (callCtx && callCtx.factSupersedeJudge) ?? factSupersedeJudge;
        let guard = { shouldSupersede: true, reason: "", via: "disabled" };
        let oldTextResolved = "";
        if (typeof effectiveJudge === "function" && a.force !== true) {
          oldTextResolved = resolveOldSentenceText(ctx.store, topicRef, a.oldSentenceId, a.oldText);
          if (oldTextResolved && newText) {
            try {
              const gRes = await effectiveJudge({ oldText: oldTextResolved, newText });
              if (gRes && typeof gRes === "object") guard = gRes;
            } catch {
              guard = { shouldSupersede: true, reason: "", via: "error" };
            }
          }
        }
        if (guard && guard.via === "host" && guard.shouldSupersede === false) {
          return jsonText({
            ok: false,
            code: "NOT_SAME_FACT",
            reason: guard.reason || "",
            hint: "④后台维护模型判定这不是同一事实的更新。若确认要覆盖，请带 force:true 重试。",
            oldText: oldTextResolved,
            newText,
          });
        }
        const r = ctx.runWrite(() =>
          ctx.store.supersedeSentence({
            topic: topicRef,
            oldSentenceId: a.oldSentenceId != null ? Number(a.oldSentenceId) : null,
            oldText: typeof a.oldText === "string" ? stripMemoryLineDecorations(a.oldText) : null,
            newText,
            reason: typeof a.reason === "string" ? a.reason : "user-correct",
            actor: "runtime",
          })
        );
        const effectiveExport = (callCtx && callCtx.scheduleExport) ?? scheduleExport;
        let exportScheduled = false;
        try {
          exportScheduled = typeof effectiveExport === "function" ? effectiveExport("correct") === true : false;
        } catch {
          exportScheduled = false;
        }
        return jsonText({ ok: true, ...r, exportScheduled });
      }

      if (name === "memory_forget") {
        const topicRef = String(a.topic || "").trim();
        if (!topicRef) {
          return jsonText({ ok: false, code: "BAD_ARG", message: "topic 必填" });
        }
        const sel = {};
        if (a.sentenceId != null) sel.sentenceId = Number(a.sentenceId);
        if (typeof a.text === "string" && a.text.trim()) sel.text = stripMemoryLineDecorations(a.text);
        const r = ctx.runWrite(() =>
          ctx.store.deleteSentence(topicRef, sel, {
            actor: "runtime",
            reason: typeof a.reason === "string" ? a.reason : "user-forget",
          })
        );
        const effectiveExport = (callCtx && callCtx.scheduleExport) ?? scheduleExport;
        let exportScheduled = false;
        try {
          exportScheduled = typeof effectiveExport === "function" ? effectiveExport("forget") === true : false;
        } catch {
          exportScheduled = false;
        }
        return jsonText({ ok: true, result: r, exportScheduled });
      }

      return jsonText({ ok: false, code: "UNKNOWN_TOOL", message: `Unknown tool: ${name}` }, true);
    } catch (err) {
      try {
        onMetric("tool_error", { name, err });
      } catch {
        // ignore telemetry hook errors
      }
      log(`tool ${name} error: ${err && err.stack ? err.stack : err}`);
      return jsonText(errPayload(err), false);
    }
  }

  return {
    callTool,
    close,
    ensureStore,
    swapStoreContext,
    toolDefinitions: TOOL_DEFINITIONS,
  };
}

export const createToolExecutor = createMemoryCore;
