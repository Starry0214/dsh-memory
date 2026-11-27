#!/usr/bin/env node
/**
 * [4.5.39 超限治理 V2 · 阶段1] moveSentences 底层方法自测
 *
 * 覆盖：
 *   S1  基本迁移：源→目标，句子数守恒、目标 ord 续接
 *   S2  源至少留 1 句（WOULD_EMPTY）
 *   S3  目标容量前置校验（TARGET_WOULD_OVERFLOW，按目标档位 detail=40000）
 *   S4  幂等：同参数二次调用返回 alreadyMoved，不重复 append 指针句
 *   S5  归档主题拒绝（BAD_STATE）
 *   S6  源=目标拒绝（BAD_ARG）
 *   S7  空 sentenceIds 拒绝（BAD_ARG）
 *   S8  不存在的 sentenceId 拒绝（SENTENCE_NOT_FOUND）
 *   S9  审计留痕 topic.move_sentences（含 moved/movedChars/sourceId/targetId）
 *   S10 指针句内容含目标 ID（可回溯）
 *   S11 leavePointer=false 时不追加指针句
 *   S12 dormant 目标可写，且**不被唤醒**（严守不唤醒原则）
 *   S13 project 容器下沉到已有 detail 子主题（T-0390→T-0010 同构场景）
 *   S14 源主题 parentId / splitTopic 行为不受影响（回归）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const R = { pass: 0, fail: 0 };
const ok = (cond, name, detail) => {
  if (cond) { R.pass++; console.log("PASS  " + name + (detail ? "  — " + detail : "")); }
  else { R.fail++; console.log("FAIL  " + name + (detail ? "  — " + detail : "")); }
};

// ── 建独立临时库 ──
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mvsel-"));
const memDir = path.join(tmpRoot, ".memtopic");
fs.mkdirSync(memDir, { recursive: true });
const dbFile = path.join(memDir, "mem.db");

const { MemoryStore } = await import("../memtopic/src/memory-store.mjs");
const { SqliteBackend } = await import("../memtopic/src/backend-sqlite.mjs");
const store = new MemoryStore(new SqliteBackend(dbFile));
console.log("临时库：" + dbFile + "\n");

const mkTopic = (name, state, level) => {
  const r = store.seedTopic({ name, triggers: [name], src: "t", actor: "plugin" });
  const id = r.id;
  if (state) { try { store.setState(id, state, { actor: "runtime", reason: "t" }); } catch (e) {} }
  if (level) { try { store.setLevel(id, level, { actor: "runtime" }); } catch (e) {} }
  return id;
};
const addSent = (tid, text) => store.appendSentence({ topic: tid, text, actor: "runtime" }).sentenceId;
const liveSents = (tid) => store.readTopic(tid).sentences;
const liveChars = (tid) => liveSents(tid).reduce((n, s) => n + String(s.text || "").length, 0);

// ── S1 基本迁移 ──
const SRC = mkTopic("测试源主题", "active", "detail");
const DST = mkTopic("测试目标主题", "active", "detail");
const ids = [];
for (let i = 0; i < 10; i++) ids.push(addSent(SRC, "源第" + i + "句：内容" + "字".repeat(30)));
addSent(DST, "目标原有句");
const srcBefore = liveSents(SRC).length, dstBefore = liveSents(DST).length;
const r1 = store.moveSentences(SRC, DST, { sentenceIds: ids.slice(0, 4), actor: "runtime" });
ok(r1.ok === true && r1.moved === 4, "S1a 基本迁移成功（moved=4）", "moved=" + r1.moved);
ok(liveSents(SRC).length === srcBefore - 4 + 1, "S1b 源减 4 句 + 1 指针句", srcBefore + "→" + liveSents(SRC).length);
ok(liveSents(DST).length === dstBefore + 4, "S1c 目标加 4 句", dstBefore + "→" + liveSents(DST).length);
const dstOrds = liveSents(DST).map((s) => Number(s.ord));
ok(new Set(dstOrds).size === dstOrds.length, "S1d 目标 ord 无冲突", dstOrds.join(","));

// ── S2 源至少留 1 句 ──
// 取源主题当前所有 live 句（含指针句）一起搬 ⇒ 应命中 WOULD_EMPTY
const allSrcIds = liveSents(SRC).map((s) => String(s.id));
let e2 = null;
try { store.moveSentences(SRC, DST, { sentenceIds: allSrcIds, actor: "runtime" }); } catch (e) { e2 = e; }
ok(e2 && e2.code === "WOULD_EMPTY", "S2 搬空源主题被拒（WOULD_EMPTY）", (e2 && e2.code) || "未抛错");

// ── S3 目标容量前置校验 ──
const BIGDST = mkTopic("容量紧张目标", "active", "detail");
addSent(BIGDST, "x".repeat(39500));
const SRC2 = mkTopic("小源主题", "active", "detail");
const bigIds = [addSent(SRC2, "y".repeat(1000)), addSent(SRC2, "保留句")];
let e3 = null;
try { store.moveSentences(SRC2, BIGDST, { sentenceIds: [bigIds[0]], actor: "runtime" }); } catch (e) { e3 = e; }
ok(e3 && e3.code === "TARGET_WOULD_OVERFLOW", "S3 目标超容量被拒（TARGET_WOULD_OVERFLOW）", e3 && e3.code);

// ── S4 幂等 ──
const r4 = store.moveSentences(SRC, DST, { sentenceIds: ids.slice(0, 4), actor: "runtime" });
ok(r4.ok === true && r4.alreadyMoved === true && r4.moved === 0, "S4 同参二次调用幂等（alreadyMoved）", "moved=" + r4.moved);

// ── S5 归档主题拒绝 ──
const ARCH = mkTopic("归档目标", "active", "detail");
addSent(ARCH, "句");
store.setState(ARCH, "archived", { actor: "runtime", reason: "t" });
let e5 = null;
try { store.moveSentences(SRC, ARCH, { sentenceIds: [liveSents(SRC).filter((s) => s.id !== r1.pointerSentenceId)[0].id], actor: "runtime" }); } catch (e) { e5 = e; }
ok(e5 && e5.code === "BAD_STATE", "S5 归档目标被拒（BAD_STATE）", e5 && e5.code);

// ── S6 源=目标 ──
let e6 = null;
try { store.moveSentences(SRC, SRC, { sentenceIds: ["1"], actor: "runtime" }); } catch (e) { e6 = e; }
ok(e6 && e6.code === "BAD_ARG", "S6 源=目标被拒（BAD_ARG）", e6 && e6.code);

// ── S7 空 ids ──
let e7 = null;
try { store.moveSentences(SRC, DST, { sentenceIds: [], actor: "runtime" }); } catch (e) { e7 = e; }
ok(e7 && e7.code === "BAD_ARG", "S7 空 sentenceIds 被拒（BAD_ARG）", e7 && e7.code);

// ── S8 不存在的 id ──
let e8 = null;
try { store.moveSentences(SRC, DST, { sentenceIds: ["99999"], actor: "runtime" }); } catch (e) { e8 = e; }
ok(e8 && e8.code === "SENTENCE_NOT_FOUND", "S8 不存在 id 被拒（SENTENCE_NOT_FOUND）", e8 && e8.code);

// ── S9 审计留痕 ──
let auditHit = null;
try {
  const rows = store.be.db ? store.be.db.prepare("SELECT * FROM audit WHERE op='topic.move_sentences' ORDER BY id DESC LIMIT 1").get() : null;
  auditHit = rows;
} catch (e) { auditHit = null; }
if (auditHit) {
  const d = JSON.parse(auditHit.detail || "{}");
  ok(d.sourceId === SRC && d.targetId === DST && d.moved === 4 && d.movedChars > 0,
    "S9 审计 topic.move_sentences 含 sourceId/targetId/moved/movedChars",
    "moved=" + d.moved + " chars=" + d.movedChars);
} else {
  ok(false, "S9 审计 topic.move_sentences（未查到记录）");
}

// ── S10 指针句内容 ──
const ptrSent = liveSents(SRC).find((s) => s.id === r1.pointerSentenceId);
ok(ptrSent && String(ptrSent.text).indexOf(DST) >= 0 && String(ptrSent.text).indexOf("已下沉") >= 0,
  "S10 指针句含目标 ID 且可回溯", ptrSent ? String(ptrSent.text).slice(0, 70) : "(无)");

// ── S11 leavePointer=false ──
const LSRC = mkTopic("无指针源", "active", "detail");
const LDST = mkTopic("无指针目标", "active", "detail");
const lid = [addSent(LSRC, "第一句"), addSent(LSRC, "第二句")];
const before11 = liveSents(LSRC).length;
const r11 = store.moveSentences(LSRC, LDST, { sentenceIds: [lid[0]], actor: "runtime", leavePointer: false });
ok(liveSents(LSRC).length === before11 - 1 && r11.pointerSentenceId === null,
  "S11 leavePointer=false 不追加指针句", before11 + "→" + liveSents(LSRC).length);

// ── S12 dormant 目标可写且不被唤醒 ──
const DSRC = mkTopic("下沉源", "active", "detail");
const DDORM = mkTopic("休眠目标", "active", "detail");
addSent(DDORM, "休眠目标原句");
store.setState(DDORM, "dormant", { actor: "runtime", reason: "t" });
const dIds = [addSent(DSRC, "下沉句一"), addSent(DSRC, "下沉句二")];
const r12 = store.moveSentences(DSRC, DDORM, { sentenceIds: [dIds[0]], actor: "runtime" });
const dormState = store.be.getTopicById(DDORM).state;
ok(r12.ok === true && dormState === "dormant", "S12 dormant 目标可写且保持 dormant（不唤醒）", "state=" + dormState);

// ── S13 project 容器下沉到已有 detail 子主题（T-0390 同构）──
const DOM = mkTopic("测试域", "active", "domain");
const PROJ = mkTopic("测试项目线", "active", "project");
try { store.linkParent(PROJ, DOM, { actor: "runtime" }); } catch (e) {}
const CHILD = mkTopic("周报与工作流", "active", "detail");
try { store.linkParent(CHILD, PROJ, { actor: "runtime" }); } catch (e) {}
store.setState(CHILD, "dormant", { actor: "runtime", reason: "t" });
const projIds = [];
for (let i = 0; i < 6; i++) projIds.push(addSent(PROJ, "周报流水第" + i + "条：内容" + "流".repeat(400)));
const projBefore = liveChars(PROJ);
const r13 = store.moveSentences(PROJ, CHILD, { sentenceIds: projIds.slice(0, 5), actor: "runtime" });
const projAfter = liveChars(PROJ), childAfter = liveChars(CHILD);
ok(r13.ok === true && projAfter < projBefore && r13.targetId === CHILD,
  "S13 project 容器下沉到已有 detail 子主题", "proj " + projBefore + "→" + projAfter + " / child=" + childAfter);
ok(store.be.getTopicById(CHILD).state === "dormant", "S13b 子主题下沉后仍 dormant");

// ── S14 splitTopic 行为不受影响（回归）──
const RSS = mkTopic("回归源", "active", "detail");
for (let i = 0; i < 6; i++) addSent(RSS, "回归句" + i + "：" + "回".repeat(60));
store.setState(RSS, "active", { actor: "runtime", reason: "t" });
// 造到超限以便 split 生效（detail 限 40000，改用 predicate 直接调底层）
let splitOk = true;
try {
  const sIds = liveSents(RSS).map((s) => String(s.id)).slice(0, 3);
  store.splitTopic(RSS, { name: "回归源 · 子", sentenceIds: sIds, actor: "runtime" });
} catch (e) { splitOk = false; }
ok(splitOk, "S14 splitTopic 仍可正常工作（回归）");

console.log("\n结果：" + R.pass + " PASS / " + R.fail + " FAIL");
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
process.exit(R.fail === 0 ? 0 : 1);
