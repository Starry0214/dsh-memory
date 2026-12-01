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

export function collectSupersedeCounts(store, topicId) {
  const counts = new Map();
  if (!store || typeof store.listSupersedesForTopic !== "function") {
    return counts;
  }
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

export function renderSentenceLine(s, { showIds = false, supCounts = null } = {}) {
  const idTag = showIds && s && s.id != null ? `[#${s.id}] ` : "";
  const timeTag = formatSentenceTimeTag(s, supCounts);
  const srcTag = s && s.src ? ` ⟪${s.src}⟫` : "";
  return `- ${idTag}${timeTag}${String((s && s.text) || "")}${srcTag}`;
}
