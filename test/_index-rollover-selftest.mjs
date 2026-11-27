#!/usr/bin/env node
/**
 * [4.5.39 超限治理 V2 · 阶段3] 索引档封卷 自测
 *
 * 用真实 MemoryStore + 临时库端到端验证（不是 mock）：
 *   R1  索引卷达 190K 软阈值 ⇒ 封旧卷 dormant + 开新 active 卷
 *   R2  旧卷字数**不增加**（绝不在旧卷 append 指针句，T-0474 只剩 45 字）
 *   R3  新卷名"明细 N"递增
 *   R4  双身份：seedTopic=plugin / setState=runtime（缺陷1+2）
 *   R5  新卷建完是 active（缺陷3：不激活会无限建卷）
 *   R6  二次调用顺 nextShard 链命中新卷（不重复建卷）
 *   R7  撞 dormant 同名卷 ⇒ 递增重试不复用（缺陷4）
 *   R8  开关关 ⇒ 回退旧行为（不封卷，写第一个非 archived 卷）
 *   R9  批量写入中途跨阈值 ⇒ 原地封卷切换
 *   R10 卷链 meta：index.nextShard / index.prevShard
 *   R11 无索引卷 ⇒ 返回 no-literal-topic（不新建，保持原契约）
 *   R12 幂等：同一条字面量不重复写
 *   R13 全 dormant 无 active ⇒ 以编号最大 dormant 为基座开新活卷
 *   R14 审计留痕：topic.state 迁移可见（封卷动作可回溯）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(process.argv[2] || path.join(here, "..", "index.js"));
const src = fs.readFileSync(PLUGIN, "utf8");

const R = { pass: 0, fail: 0 };
const ok = (c, n, d) => {
  if (c) { R.pass++; console.log("PASS  " + n + (d ? "  — " + d : "")); }
  else { R.fail++; console.log("FAIL  " + n + (d ? "  — " + d : "")); }
};

const SRC_LINES = src.split("\n");
function extractTopLevel(name, kind) {
  const pre = kind === "const" ? "const " + name + " = " : "function " + name + "(";
  const s = SRC_LINES.findIndex((l) => l.startsWith(pre));
  if (s < 0) return null;
  let e = -1;
  for (let i = s + 1; i < SRC_LINES.length; i++) {
    if (/^\}$/.test(SRC_LINES[i]) || (kind === "const" && /;$/.test(SRC_LINES[i]) && i === s)) { e = i; break; }
  }
  if (e < 0) return null;
  return SRC_LINES.slice(s, e + 1).join("\n");
}

// ── 端到端：真实 store + 临时库 ──
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rollsel-"));
const memDir = path.join(tmpRoot, ".memtopic");
fs.mkdirSync(memDir, { recursive: true });
const { MemoryStore } = await import("../memtopic/src/memory-store.mjs");
const { SqliteBackend } = await import("../memtopic/src/backend-sqlite.mjs");
const store = new MemoryStore(new SqliteBackend(path.join(memDir, "mem.db")));
console.log("临时库：" + path.join(memDir, "mem.db") + "\n");

const sandbox = {
  TOPICDB: { enabled: true, ready: true, store },
  PLUGIN_CFG: { indexAutoRollover: true },
  INDEX_ROLLOVER_LIMIT: 190000,
  monitorEvent: () => {},
  sanitizeLiterals: (arr) => (arr || []).map((x) => String(x == null ? "" : x).trim()).filter(Boolean),
  unitSid: (x) => String(x == null ? "anon" : x).slice(0, 8),
  createHash: (await import("node:crypto")).createHash,
};
let G = null;
const rebuild = () => {
  const names = Object.keys(sandbox);
  const body = `
    ${extractTopLevel("nextIndexShardName")}
    ${extractTopLevel("topicLiveChars")}
    ${extractTopLevel("rolloverIndexShard")}
    ${extractTopLevel("pickWritableLiteralTopic")}
    ${extractTopLevel("writeLiteralsToDb")}
    return { nextIndexShardName, topicLiveChars, rolloverIndexShard, pickWritableLiteralTopic, writeLiteralsToDb };
  `;
  G = new Function(...names, body)(...names.map((k) => sandbox[k]));
};
rebuild();

const mkIdx = (name, sents) => {
  const r = store.seedTopic({ name, triggers: [name], src: "t", actor: "plugin" });
  const id = r.id;
  try { store.setState(id, "active", { actor: "runtime", reason: "t" }); } catch (e) {}
  try { store.setLevel(id, "detail", { actor: "runtime" }); } catch (e) {}
  for (const s of sents) store.appendSentence({ topic: id, text: s, actor: "runtime" });
  return id;
};
const liveChars = (id) => {
  try { return store.readTopic(id).sentences.reduce((n, s) => n + String(s.text || "").length, 0); } catch (e) { return 0; }
};
const stateOf = (id) => store.be.getTopicById(id).state;
const metaGet = (k) => store.be.getMeta(k) || null;

// ── R1/R2/R3/R4/R5：达阈值封卷 ──
// 造一个 199955 字的索引卷（模拟 T-0474），每句 55 字
const BIG = "精确字面量索引（dsh-memory §9. · 明细 1）";
const bigSents = [];
let tot = 0;
while (tot < 190500) { const s = "- LIT-" + bigSents.length + " " + "x".repeat(45); bigSents.push(s); tot += s.length; }
const idx1 = mkIdx(BIG, bigSents);
const before1 = liveChars(idx1);
const r1 = G.pickWritableLiteralTopic(store, store.topics());
ok(r1 && r1.topic && r1.topic.id !== idx1, "R1 达阈值 ⇒ 切到新卷（不是原卷）", "old=" + idx1 + " picked=" + (r1 && r1.topic.id));
ok(liveChars(idx1) === before1, "R2 旧卷字数不增加（绝不在旧卷 append 指针句）", before1 + "→" + liveChars(idx1));
ok(stateOf(idx1) === "dormant", "R2b 旧卷已封存为 dormant", stateOf(idx1));
const newId1 = r1 && r1.topic && r1.topic.id;
ok(newId1 && stateOf(newId1) === "active", "R5 新卷是 active（缺陷3：不激活会无限建卷）", newId1 + " state=" + (newId1 && stateOf(newId1)));
const nm = newId1 ? store.be.getTopicById(newId1).name : "";
ok(/明细\s*2/.test(nm), "R3 新卷名「明细 2」递增", nm);

// R4 双身份：审计里 seed + state 迁移都在
let auditSeen = { seed: false, stateActive: false };
try {
  const rows = store.be.db.prepare("SELECT op, topic_id, new_text, actor FROM audit WHERE topic_id=? ORDER BY id").all(newId1);
  auditSeen.seed = rows.some((x) => x.op === "topic.seed");
  auditSeen.stateActive = rows.some((x) => x.op === "topic.state" && String(x.new_text) === "active");
} catch (e) {}
ok(auditSeen.stateActive, "R4 新卷有 topic.state → active 审计（双身份 setState=runtime）", JSON.stringify(auditSeen));

// ── R10 卷链 meta ──
ok(metaGet("index.nextShard:" + idx1) === newId1, "R10a index.nextShard 指向新卷", String(metaGet("index.nextShard:" + idx1)));
ok(metaGet("index.prevShard:" + newId1) === idx1, "R10b index.prevShard 指向旧卷", String(metaGet("index.prevShard:" + newId1)));

// ── R6 二次调用顺链命中新卷（不重复建卷）──
const cntBefore = store.topics().filter((t) => /字面量/.test(t.name)).length;
const r6 = G.pickWritableLiteralTopic(store, store.topics());
const cntAfter = store.topics().filter((t) => /字面量/.test(t.name)).length;
ok(r6 && r6.topic.id === newId1 && cntAfter === cntBefore, "R6 二次调用命中新卷且不重复建卷", "picked=" + (r6 && r6.topic.id) + " 卷数 " + cntBefore + "→" + cntAfter);

// ── R12 幂等 ──
const w1 = G.writeLiteralsToDb("/tmp", [{ literal: "GUID-abc-123", sid: "aaaa1111", date: "2026-11-27" }]);
const w2 = G.writeLiteralsToDb("/tmp", [{ literal: "GUID-abc-123", sid: "aaaa1111", date: "2026-11-27" }]);
ok(w1.ok && w1.wrote === 1 && w2.ok && w2.wrote === 0, "R12 同字面量幂等（第二次 wrote=0）", "w1=" + w1.wrote + " w2=" + w2.wrote);

// ── R8 开关关 ⇒ 回退旧行为 ──
sandbox.PLUGIN_CFG.indexAutoRollover = false;
rebuild();
const r8 = G.pickWritableLiteralTopic(store, store.topics());
const firstNonArchived = store.topics().find((t) => /字面量/.test(t.name) && t.state !== "archived");
ok(r8 && r8.topic.id === firstNonArchived.id, "R8 开关关 ⇒ 选第一个非 archived 卷（旧行为）", "picked=" + (r8 && r8.topic.id) + " expect=" + firstNonArchived.id);
sandbox.PLUGIN_CFG.indexAutoRollover = true;
rebuild();

// ── R11 无索引卷 ⇒ no-literal-topic ──
const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), "rollsel2-"));
fs.mkdirSync(path.join(tmp2, ".memtopic"), { recursive: true });
const store2 = new MemoryStore(new SqliteBackend(path.join(tmp2, ".memtopic", "mem.db")));
sandbox.TOPICDB = { enabled: true, ready: true, store: store2 };
rebuild();
const w11 = G.writeLiteralsToDb("/tmp", [{ literal: "X", sid: "s", date: "2026-11-27" }]);
ok(w11.ok === false && w11.why === "no-literal-topic", "R11 无索引卷 ⇒ no-literal-topic（不新建，保持原契约）", w11.why);

// ── 小工具：在指定 store 上建索引卷 ──
const mkIdxOn = (st, name, sents) => {
  const r = st.seedTopic({ name, triggers: [name], src: "t", actor: "plugin" });
  const id = r.id;
  try { st.setState(id, "active", { actor: "runtime", reason: "t" }); } catch (e) {}
  try { st.setLevel(id, "detail", { actor: "runtime" }); } catch (e) {}
  for (const s of sents) st.appendSentence({ topic: id, text: s, actor: "runtime" });
  return id;
};
const stateOf2 = (st, id) => { try { return st.be.getTopicById(id).state; } catch (e) { return "?"; } };

// ── R13 全 dormant 无 active ⇒ 开新活卷 ──
const D1 = mkIdxOn(store2, "精确字面量索引（测试 · 明细 1）", ["- a " + "y".repeat(50)]);
store2.setState(D1, "dormant", { actor: "runtime", reason: "t" });
const r13 = G.pickWritableLiteralTopic(store2, store2.topics());
ok(r13 && r13.topic && r13.topic.id !== D1 && stateOf2(store2, r13.topic.id) === "active",
  "R13 全 dormant ⇒ 开新活卷（不唤醒旧卷）",
  "old=" + D1 + " new=" + (r13 && r13.topic.id) + " newState=" + (r13 && stateOf2(store2, r13.topic.id)));

// ── R7 撞 dormant 同名 ⇒ 递增重试 ──
const COLLIDE = mkIdxOn(store2, "精确字面量索引（撞名测试 · 明细 1）", ["- base " + "z".repeat(40)]);
const C2 = mkIdxOn(store2, "精确字面量索引（撞名测试 · 明细 2）", ["- c2 " + "z".repeat(40)]);
store2.setState(C2, "dormant", { actor: "runtime", reason: "t" });
const rr7 = G.rolloverIndexShard(store2, store2.be.getTopicById(COLLIDE));
const nm7 = rr7.ok ? store2.be.getTopicById(rr7.id).name : "";
ok(rr7.ok && String(rr7.id) !== String(C2) && /明细\s*3/.test(nm7), "R7 撞 dormant 同名卷 ⇒ 递增到明细3（不复用 dormant）", "new=" + (rr7 && rr7.id) + " name=" + nm7);

// ── R9 批量中途跨阈值 ──
// 造一个刚好 189,900 字的卷，再批量写 10 条（每条约 60 字）⇒ 中途必触发封卷
const tmp3 = fs.mkdtempSync(path.join(os.tmpdir(), "rollsel3-"));
fs.mkdirSync(path.join(tmp3, ".memtopic"), { recursive: true });
const store3 = new MemoryStore(new SqliteBackend(path.join(tmp3, ".memtopic", "mem.db")));
sandbox.TOPICDB = { enabled: true, ready: true, store: store3 };
rebuild();
const nearSents = [];
let t3tot = 0;
while (t3tot < 189700) { const s = "- n" + nearSents.length + " " + "q".repeat(43); nearSents.push(s); t3tot += s.length; }
const NEAR = mkIdxOn(store3, "精确字面量索引（批量测试 · 明细 1）", nearSents);
const batch = Array.from({ length: 10 }, (_, i) => ({ literal: "BATCH-" + i + "-" + "b".repeat(40), sid: "bbbb" + i, date: "2026-11-27" }));
const w9 = G.writeLiteralsToDb("/tmp", batch);
ok(w9.ok && w9.rollovers >= 1, "R9 批量中途跨阈值 ⇒ 原地封卷切换", "rollovers=" + w9.rollovers + " wrote=" + w9.wrote);
ok(stateOf2(store3, NEAR) === "dormant", "R9b 原卷已封存", stateOf2(store3, NEAR));

// ── R14 封卷动作可审计 ──
let sawSeal = false;
try {
  const rows = store3.be.db.prepare("SELECT op, topic_id, new_text, detail FROM audit WHERE op='topic.state'").all();
  sawSeal = rows.some((x) => String(x.topic_id) === String(NEAR) && String(x.new_text) === "dormant");
} catch (e) {}
ok(sawSeal, "R14 封卷动作有 topic.state 审计（可回溯）");

console.log("\n结果：" + R.pass + " PASS / " + R.fail + " FAIL");
for (const d of [tmpRoot, tmp2, tmp3]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) {} }
process.exit(R.fail === 0 ? 0 : 1);
