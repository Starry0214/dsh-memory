// 离线回放评估：A 类提醒「现状表(active-only)」vs「放宽表(active 或近14天命中过的 dormant)」
// 只读：读主题库(sqlite readonly) + 会话日志(有界尾部解码)；不写任何文件、不改线上代码。
// 输出：两版表各自在最近真实用户消息上的命中次数、多出来的命中样本（供人工判相关性）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { genericTriggersOf, normalizeName, DEFAULT_GOVERNANCE } from "../memtopic/src/governance.mjs";
import { decodeSessionLog, __isEnglishTriggerAdmissible } from "../index.js";

const DAY = 86400000;
const now = Date.now();
const DB = path.join(os.homedir(), ".dsh", "memory", ".memtopic", "mem.db");

// ── 与 index.js 逐字同源的谓词 ──
const isSystemishTopicName = (n) => {
  const s = String(n == null ? "" : n).trim();
  if (!s) return true;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return true;
  if (/^(笔记·|会话摘要|会话检查点|精确字面量索引|漏网会话补档|会话主题|日记忆)/.test(s)) return true;
  if (/工作区/.test(s)) return true;
  return false;
};
const isJunkHintTrigger = (s) => {
  const t = String(s == null ? "" : s).trim();
  if (t.length < 2) return true;
  if (/\.md$/i.test(t)) return true;
  if (/index\.md/i.test(t)) return true;
  if (/\.trash|trash-\d|merged\//i.test(t)) return true;
  if (/[\\]/.test(t)) return true;
  if (t.length > 20) return true;
  return false;
};
const isWeakHintTrigger = (s) => {
  const t = String(s == null ? "" : s).trim();
  const han = (t.match(/[\u4e00-\u9fff]/g) || []).length;
  if (han >= 3) return false;
  if (han >= 1) return true;
  const lat = (t.match(/[A-Za-z0-9]/g) || []).length;
  return lat < 4;
};
function splitKw(kw) {
  const lower = kw.toLowerCase();
  const hanGrams = [];
  for (const m of lower.matchAll(/[\p{Script=Han}]+/gu)) {
    const chars = [...m[0]];
    if (chars.length === 1) { hanGrams.push(m[0]); continue; }
    for (let i = 0; i < chars.length - 1; i++) hanGrams.push(chars[i] + chars[i + 1]);
  }
  const lats = [];
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_+\-.]{2,}/gu)) lats.push(m[0]);
  return { hanGrams, lats };
}
function matchHints(table, userText) {
  if (!userText) return [];
  const textLower = userText.toLowerCase();
  const textGrams = new Set();
  for (const m of textLower.matchAll(/[\p{Script=Han}]+/gu)) {
    const chars = [...m[0]];
    for (let i = 0; i < chars.length - 1; i++) {
      if (textGrams.size >= 5000) break;
      textGrams.add(chars[i] + chars[i + 1]);
    }
  }
  const hits = [];
  for (const row of table) {
    let hit = false, hitParts = [];
    for (const kw of row.kws) {
      if (kw.hanGrams.length === 0 && (!kw.lats || kw.lats.length === 0)) continue;
      let hanHit = kw.hanGrams.length === 0;
      if (!hanHit) {
        let c = 0;
        for (const g of kw.hanGrams) if (textGrams.has(g)) c++;
        hanHit = c >= Math.max(1, Math.ceil(kw.hanGrams.length * 0.5));
      }
      if (!hanHit) continue;
      let latHit = true;
      for (const t of kw.lats) if (!textLower.includes(t)) { latHit = false; break; }
      if (latHit) { hit = true; if (kw.part) hitParts.push(kw.part); break; }
    }
    if (hit) { hits.push({ name: row.name, parts: hitParts.slice(0, 2) }); if (hits.length >= 3) break; }
  }
  return hits;
}
function stripPastedNoise(text) {
  try {
    if (!text) return "";
    const keep = [];
    for (const ln of String(text).split(/\r?\n/)) {
      const tabs = (ln.match(/\t/g) || []).length;
      if (tabs >= 2 || /查询词.*距今|^\s*\|/.test(ln)) continue;
      keep.push(ln);
    }
    let out = keep.join("\n").trim();
    if (out.length > 800) {
      const asks = keep.filter((l) => /[？?]|怎么|为什么|如何|能不能|是否|要不要|有没有|吗/.test(l));
      out = (asks.join("\n") + "\n" + out.slice(-600)).slice(-1200);
    }
    return out;
  } catch (e) { return String(text || ""); }
}

// ── 建表 ──
const db = new DatabaseSync(DB, { readOnly: true });
const topics = db.prepare("select id,name,state,triggers,last_hit_at from topics").all();
const parseTrigs = (r) => { try { const t = JSON.parse(r.triggers || "[]"); return Array.isArray(t) ? t.map(String).filter((s) => s.trim().length >= 2) : []; } catch (e) { return []; } };
const nonArch = topics.filter((r) => r.state !== "archived");
const gen = genericTriggersOf(nonArch.map((r) => ({ id: r.id, triggers: parseTrigs(r) })), DEFAULT_GOVERNANCE);
const effTriggers = (r) => parseTrigs(r).filter((x) => !gen.norms.has(normalizeName(x)));
function buildTable(pred) {
  const out = [];
  for (const r of topics) {
    if (r.state === "archived") continue;
    if (!pred(r)) continue;
    if (isSystemishTopicName(r.name)) continue;
    const trigs = effTriggers(r).filter((s) => !isJunkHintTrigger(s) && !isWeakHintTrigger(s) && __isEnglishTriggerAdmissible(s));
    if (!trigs.length) continue;
    const kws = [];
    for (const part of trigs) { const k = splitKw(part); if (k.hanGrams.length || k.lats.length) kws.push({ part, hanGrams: k.hanGrams, lats: k.lats }); }
    if (kws.length) out.push({ name: r.name, kws });
  }
  return out;
}
const TABLE_A = buildTable((r) => r.state === "active");
const TABLE_B = buildTable((r) => r.state === "active" || (r.state === "dormant" && Number(r.last_hit_at) > 0 && now - Number(r.last_hit_at) < 14 * DAY));
console.log("表A(现状 active-only) = " + TABLE_A.length + " 主题；表B(放宽 14 天) = " + TABLE_B.length + " 主题");

// ── 收集最近真实用户消息（近 7 天、最多 40 个会话、尾部有界解码）──
const SESS = path.join(os.homedir(), ".dsh", "sessions");
const files = [];
(function walk(d) {
  let ents = [];
  try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name === "session.v4.jsonl.zstd") {
      try { const st = fs.statSync(p); if (now - st.mtimeMs < 7 * DAY) files.push({ p, mtime: st.mtimeMs, size: st.size }); } catch (e2) {}
    }
  }
})(SESS);
files.sort((a, b) => b.mtime - a.mtime);
const use = files.slice(0, 40);
console.log("候选会话(近7天) = " + files.length + "，本次解码 " + use.length + " 个");
const msgs = [];
for (const f of use) {
  let r = null;
  try { r = decodeSessionLog(f.p); } catch (e) { continue; }
  if (!r || !r.text) continue;
  const sid8 = path.basename(path.dirname(f.p)).replace(/^session-/, "").slice(0, 8);
  for (const ln of r.text.split("\n")) {
    if (!ln.trim()) continue;
    let e = null; try { e = JSON.parse(ln); } catch (e2) { continue; }
    if (!e || e.type !== "user/message") continue;
    const d = e.data || {};
    if (!(d.source && d.source.kind === "user")) continue;
    const c = (d.message && d.message.content) || d.content || [];
    const raw = (Array.isArray(c) ? c : []).map((b) => (b && (b.text || b.content)) || "").join("\n");
    if (!raw || raw.indexOf("<system-reminder>") >= 0 || raw.indexOf("【dsh-memory") >= 0) continue;
    const txt = stripPastedNoise(raw).slice(0, 2000);
    if (!txt.trim()) continue;
    msgs.push({ sid8, ts: e.ts || 0, text: txt });
  }
}
// 去重（同文本只算一次）
const seen = new Set(); const uniq = [];
for (const m of msgs) { const k = m.sid8 + "|" + m.text.slice(0, 120); if (seen.has(k)) continue; seen.add(k); uniq.push(m); }
console.log("真实用户消息 = " + msgs.length + " 条（去重后 " + uniq.length + "）");

// ── 回放 ──
let aHits = 0, bHits = 0, bOnly = 0, aMsg = 0, bMsg = 0;
const samples = [];
for (const m of uniq) {
  const ha = matchHints(TABLE_A, m.text);
  const hb = matchHints(TABLE_B, m.text);
  if (ha.length) { aHits += ha.length; aMsg++; }
  if (hb.length) { bHits += hb.length; bMsg++; }
  const namesA = new Set(ha.map((x) => x.name));
  const extra = hb.filter((x) => !namesA.has(x.name));
  if (extra.length) {
    bOnly += extra.length;
    samples.push({ msg: m.text.replace(/\s+/g, " ").slice(0, 70), extra: extra.map((x) => x.name + (x.parts && x.parts.length ? "[" + x.parts.join("|") + "]" : "")) });
  }
}
console.log("");
console.log("=== 回放结果（" + uniq.length + " 条真实消息）===");
console.log("表A(现状): 命中 " + aHits + " 次 / 涉及 " + aMsg + " 条消息（" + (aMsg / uniq.length * 100).toFixed(1) + "%）");
console.log("表B(放宽): 命中 " + bHits + " 次 / 涉及 " + bMsg + " 条消息（" + (bMsg / uniq.length * 100).toFixed(1) + "%）");
console.log("放宽后多出: " + bOnly + " 次命中（" + (bOnly / uniq.length * 100).toFixed(1) + " 次/100 条消息）");
console.log("");
console.log("=== 命中触发方式拆解（纯英文 token vs 中文 bigram）===");
const isAsciiPart = (p) => /^[\x20-\x7e]+$/.test(String(p || ""));
function breakdown(label, table) {
  let ascii = 0, han = 0, total = 0;
  const asciiParts = {};
  for (const m of uniq) {
    for (const h of matchHints(table, m.text)) {
      total++;
      const parts = (h.parts && h.parts.length) ? h.parts : [""];
      if (parts.every((p) => isAsciiPart(p))) { ascii++; for (const p of parts) asciiParts[p] = (asciiParts[p] || 0) + 1; }
      else han++;
    }
  }
  const top = Object.entries(asciiParts).sort((a, b) => b[1] - a[1]).slice(0, 12);
  console.log(label + ": 命中 " + total + " 次 → 纯英文 token 触发 " + ascii + " 次（" + (total ? (ascii / total * 100).toFixed(0) : 0) + "%）、中文触发 " + han + " 次");
  console.log("  英文触发词 Top: " + top.map(([k, v]) => k + "×" + v).join("  "));
}
breakdown("表A(现状)", TABLE_A);
breakdown("表B(放宽)", TABLE_B);

console.log("");
console.log("=== 表A（现状）命中样本（人工判相关性，最多 20 条）===");
let shown = 0;
for (const m of uniq) {
  const ha = matchHints(TABLE_A, m.text);
  if (!ha.length) continue;
  console.log(" · 消息: " + m.text.replace(/\s+/g, " ").slice(0, 70) + "\n   命中主题: " + ha.map((x) => x.name + (x.parts && x.parts.length ? "[" + x.parts.join("|") + "]" : "")).join(" ; "));
  if (++shown >= 20) break;
}
console.log("");
console.log("=== 多出来的命中样本（人工判相关性，最多 20 条）===");
for (const s of samples.slice(0, 20)) console.log(" · 消息: " + s.msg + "\n   多出主题: " + s.extra.join(" ; "));

