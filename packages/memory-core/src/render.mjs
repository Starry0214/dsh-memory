/**
 * Single-source rendering & line-decoration stripping (aligned with DSH v5.0.2).
 * Every read renderer and every verbatim-matching write entry MUST use this module.
 */

export const CONFLICT_MARK_RE =
  /作废|已失效|不再成立|被推翻|推翻|证伪|改判|更正|订正|旧结论|已过时|废弃|不再适用|老结论|先前判断有误|原判断|误判已纠正|已被取代|改版|已迁移|已切换|现改用|新接口|新版(?:接口|方案|API|协议)/i;

export function dayStrLocal(d = new Date()) {
  const dt = d instanceof Date ? d : new Date(d);
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, "0");
  const day = String(dt.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatSentenceTimeTag(s, supCounts) {
  let tag = "";
  const ts = Number((s && (s.updatedAt || s.createdAt)) || 0);
  if (ts > 0 && Number.isFinite(ts)) {
    try {
      tag += `[${dayStrLocal(new Date(ts))}] `;
    } catch {}
  }
  const nSup = supCounts && s && s.id != null ? supCounts.get(Number(s.id)) || 0 : 0;
  if (nSup > 0) {
    tag += nSup > 1 ? `（取代旧版×${nSup}） ` : "（取代旧版） ";
  }
  return tag;
}

export function formatTopicDateTag(t, hs) {
  let ts = 0;
  if (Array.isArray(hs)) {
    for (const h of hs) {
      const hts = Number((h && (h.updatedAt || h.createdAt)) || 0);
      if (hts > ts) ts = hts;
    }
  }
  if (!ts) ts = Number((t && t.updatedAt) || 0);
  if (ts > 0 && Number.isFinite(ts)) {
    try {
      return ` · 更新 ${dayStrLocal(new Date(ts))}`;
    } catch {}
  }
  return "";
}

/**
 * Strip all memory_read / memory_search rendering decorations so verbatim copy-paste
 * from read/search output always matches the raw sentence text in SQLite.
 *
 * Strips:
 * - trailing `⟪src⟫`
 * - leading `- ` (when followed by `[#id]`, `[YYYY-MM-DD]`, `[已取代旧版...]`, or `（取代旧版...）`)
 * - leading `[#id]`, `[YYYY-MM-DD]`, `（取代旧版...）`, `[已取代旧版...]` in any order
 */
export function stripMemoryLineDecorations(raw) {
  let s = String(raw == null ? "" : raw).trim();
  s = s.replace(/\s*⟪[^⟫]*⟫\s*$/, "").trim();
  s = s.replace(/^\s*-\s+(?=\[(?:#|\d{4}-\d{2}-\d{2}|已取代旧版)|（取代旧版)/, "");
  for (let i = 0; i < 4; i++) {
    const next = s
      .replace(/^\[#[^\]]+\]\s*/, "")
      .replace(/^\[\d{4}-\d{2}-\d{2}\]\s*/, "")
      .replace(/^(?:（取代旧版(?:×\d+)?）|\[已取代旧版(?:×\d+)?\])\s*/, "");
    if (next === s) break;
    s = next;
  }
  return s.trim();
}

export const READ_TOPIC_BUDGET_CHARS = 20000;

export function topicDbSupersedeMap(store) {
  const counts = new Map();
  const byTopicSuperseded = new Map();
  try {
    const raw = store && typeof store._jsonMeta === "function" ? store._jsonMeta("supersedes.index", []) : [];
    if (Array.isArray(raw)) {
      for (const rec of raw) {
        if (!rec || rec.newId == null) continue;
        const nid = Number(rec.newId);
        counts.set(nid, (counts.get(nid) || 0) + 1);
        if (rec.topicId) {
          const tid = String(rec.topicId);
          byTopicSuperseded.set(tid, (byTopicSuperseded.get(tid) || 0) + 1);
        }
      }
    }
  } catch {
    // ignore missing supersedes.index
  }
  return { counts, byTopicSuperseded };
}

export function collectSupersedeCounts(store, topicId) {
  const fromMeta = topicDbSupersedeMap(store).counts;
  if (fromMeta.size > 0 || !store || typeof store.listSupersedesForTopic !== "function") {
    return fromMeta;
  }
  const counts = new Map();
  try {
    const rows = store.listSupersedesForTopic(topicId) || [];
    for (const r of rows) {
      const sid = Number(r.newSentenceId ?? r.new_sentence_id ?? r.sentenceId ?? r.id);
      if (Number.isFinite(sid) && sid > 0) {
        counts.set(sid, (counts.get(sid) || 0) + 1);
      }
    }
  } catch {
    // ignore if backend doesn't support supersede table
  }
  return counts;
}

export function renderSentenceLine(s, { showIds = false, supCounts = null, maxSrcChars = 0 } = {}) {
  const idTag = showIds && s && s.id != null ? `[#${s.id}] ` : "";
  const timeTag = formatSentenceTimeTag(s, supCounts);
  const rawSrc = s && s.src ? String(s.src) : "";
  const shownSrc = maxSrcChars > 0 ? rawSrc.slice(0, maxSrcChars) : rawSrc;
  const srcTag = shownSrc ? ` ⟪${shownSrc}⟫` : "";
  return `- ${idTag}${timeTag}${String((s && s.text) || "")}${srcTag}`;
}

/**
 * [5.0.1] memory_read 三层降级渲染（与 DSH 5.0.1 一致）：
 * ① 全量：header + 全部句子 <= budget ⇒ 原文返回
 * ② 分句填充：按整句累加到 budget 为止，尾部给出 offset=Y 续读把手
 * ③ 单句超长：offset 所指那句本身超 budget ⇒ 截断该句并显式标注
 */
export function renderBudgetedTopic({ header, rows, totalSent, start, budget }) {
  const from = Math.max(0, Math.min(Math.floor(Number(start) || 0), totalSent));
  const page = rows.slice(from);
  const cap = Math.max(200, Math.floor(Number(budget) || READ_TOPIC_BUDGET_CHARS));
  if (from === 0) {
    let allLen = header.length;
    for (const line of page) allLen += line.length + 1;
    if (allLen <= cap) return header + (page.length ? "\n" + page.join("\n") : "");
  }
  let text = header + (from > 0 ? `\n  [续读] 从第 ${from + 1} 句起` : "");
  let used = text.length;
  let shown = 0;
  for (const line of page) {
    const cost = line.length + 1;
    if (used + cost > cap) break;
    text += "\n" + line;
    used += cost;
    shown += 1;
  }
  if (shown === 0 && page.length > 0) {
    const room = Math.max(120, cap - used - 160);
    text += "\n" + page[0].slice(0, room) + "…（该句超长已截断）";
    shown = 1;
  }
  const rest = totalSent - from - shown;
  if (rest > 0) {
    text +=
      `\n[注：已显示第 ${from + 1}~${from + shown} 句（共 ${totalSent} 句），其余 ${rest} 句未显示；` +
      `续读传 offset=${from + shown}（每次上限 ${cap} 字）；查具体内容用 memory_search]`;
  }
  return text;
}
