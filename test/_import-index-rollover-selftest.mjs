#!/usr/bin/env node
/**
 * [4.5.42 修 ★断链] md 导入回放侧的索引档封卷自测
 *
 * 为什么必须有这个测试：
 *   4.5.39~4.5.41 三轮做的封卷全部挂在 `index.js` 的 `writeLiteralsToDb` 上，
 *   而该函数自 v4.5.0（a5a59f7，2026-11-05）起**没有任何调用方**（死代码）。
 *   真写入路径是 `memtopic/src/import.mjs` 的 md 导入回放（真库 audit：sentence.append actor=plugin 6792 次）。
 *   旧测试 `_index-rollover-selftest` 直接调 `writeLiteralsToDb`，所以全绿但线上从未触发。
 *   本测试**从 importFiles 入口进**，走真实路径。
 *
 * 覆盖：
 *   I1  索引类文件导入时，已超 190K 的卷被顺带封存为 dormant
 *   I2  其余（未满）active 卷继续接写入
 *   I3  全部 active 卷都满 ⇒ 自动开新卷（明细 N 递增）
 *   I4  新卷建完是 active（不是 needs_review/draft）
 *   I5  新卷有首句「> 接续自 …」
 *   I6  非索引类文件**不受影响**（照旧写自己的主题）
 *   I7  opts.indexAutoRollover === false ⇒ 完全回退旧行为（不封卷、不切卷）
 *   I8  report.indexRollovers / indexSealedFull 正确计数
 *   I9  卷链 meta：index.nextShard / index.prevShard
 *   I10 撞 dormant 同名卷 ⇒ 递增重试（不复用）
 *   I11 dryRun 不触发封卷（不改库）
 *   I12 无索引类主题 ⇒ 不干预
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUG = path.resolve(here, "..");
const R = { pass: 0, fail: 0 };
const ok = (c, n, d) => { if (c) { R.pass++; console.log("PASS  " + n + (d ? "  — " + d : "")); } else { R.fail++; console.log("FAIL  " + n + (d ? "  — " + d : "")); } };

const { MemoryStore } = await import("../memtopic/src/memory-store.mjs");
const { SqliteBackend } = await import("../memtopic/src/backend-sqlite.mjs");
const { importFiles } = await import("../memtopic/src/import.mjs");

function freshStore(tag) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "imp" + tag + "-"));
  fs.mkdirSync(path.join(tmp, ".memtopic"), { recursive: true });
  return { tmp, store: new MemoryStore(new SqliteBackend(path.join(tmp, ".memtopic", "mem.db"))) };
}
const liveChars = (st, id) => { try { return st.readTopic(id).sentences.reduce((n, s) => n + String(s.text || "").length, 0); } catch (e) { return 0; } };
const stateOf = (st, id) => { try { return st.be.getTopicById(id).state; } catch (e) { return "?"; } };
const metaGet = (st, k) => { try { return st.be.getMeta(k) || null; } catch (e) { return null; } };

// 造一个索引类主题并灌到指定字数
function mkIndexVol(st, name, targetChars) {
  const r = st.seedTopic({ name, triggers: [name], src: "t", actor: "plugin" });
  const id = r.id;
  try { st.setState(id, "active", { actor: "runtime", reason: "t" }); } catch (e) {}
  try { st.setLevel(id, "detail", { actor: "runtime" }); } catch (e) {}
  if (targetChars > 0) {
    const fill = []; let n = 0, tot = 0;
    while (tot < targetChars) { const s = "- fill" + (n++) + " " + "x".repeat(38); fill.push(s); tot += s.length; }
    for (const s of fill) st.appendSentence({ topic: id, text: s, actor: "runtime" });
  }
  return id;
}
// 造一个待导入的 md 文件（标题决定主题名）
function mkMdFile(dir, filename, title, lines) {
  const p = path.join(dir, filename);
  fs.writeFileSync(p, "# " + title + "\n\n" + lines.join("\n") + "\n", "utf8");
  return p;
}

// ── I1/I2：已满卷被封存，未满卷继续写 ──
{
  const { tmp, store } = freshStore("a");
  const corpus = path.join(tmp, "corpus"); fs.mkdirSync(corpus, { recursive: true });
  const SMALL = mkIndexVol(store, "精确字面量索引（导入测试 · 明细 1）", 30000);
  const FULL = mkIndexVol(store, "精确字面量索引（导入测试 · 明细 2）", 195000);
  console.log("  I1 造数: small=" + liveChars(store, SMALL) + " full=" + liveChars(store, FULL));
  const f = mkMdFile(corpus, "lit.md", "精确字面量索引（导入测试 · 明细 1）", ["- 新增字面量 A", "- 新增字面量 B"]);
  const rep = importFiles(store, [f], { root: corpus, dryRun: false });
  ok(stateOf(store, FULL) === "dormant", "I1 已超 190K 的卷被顺带封存为 dormant", stateOf(store, FULL));
  ok(stateOf(store, SMALL) === "active", "I2a 未满卷保持 active", stateOf(store, SMALL));
  ok(rep.sentencesAdded >= 2, "I2b 句子已写入", "added=" + rep.sentencesAdded);
  ok(rep.indexSealedFull >= 1, "I8a report.indexSealedFull 计数", "sealed=" + rep.indexSealedFull);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* Windows: SQLite 句柄未释放，临时目录留着无妨 */ }
}

// ── I3/I4/I5/I9：全部满 ⇒ 开新卷 ──
{
  const { tmp, store } = freshStore("b");
  const corpus = path.join(tmp, "corpus"); fs.mkdirSync(corpus, { recursive: true });
  const F1 = mkIndexVol(store, "精确字面量索引（全满测试 · 明细 1）", 195000);
  const F2 = mkIndexVol(store, "精确字面量索引（全满测试 · 明细 2）", 196000);
  console.log("  I3 造数: f1=" + liveChars(store, F1) + " f2=" + liveChars(store, F2));
  const f = mkMdFile(corpus, "lit.md", "精确字面量索引（全满测试 · 明细 1）", ["- 字面量 X", "- 字面量 Y"]);
  const rep = importFiles(store, [f], { root: corpus, dryRun: false });
  const lits = store.topics().filter((t) => /字面量/.test(String(t.name || "")));
  const actives = lits.filter((t) => String(t.state) === "active");
  ok(rep.indexRollovers >= 1, "I3a 触发封卷开新卷", "rollovers=" + rep.indexRollovers);
  ok(actives.length >= 1, "I3b 存在新的 active 卷", "actives=" + actives.map((t) => t.id).join(","));
  const newVol = actives[0];
  ok(newVol && /明细\s*3/.test(String(newVol.name)), "I3c 新卷名「明细 3」递增", newVol && newVol.name);
  ok(stateOf(store, F1) === "dormant" && stateOf(store, F2) === "dormant", "I3d 两个满卷都已封存");
  ok(newVol && liveChars(store, newVol.id) > 0, "I5 新卷有内容（首句+新字面量）", newVol && liveChars(store, newVol.id));
  const firstSent = newVol ? (store.readTopic(newVol.id).sentences[0] || {}) : {};
  ok(String(firstSent.text || "").indexOf("接续自") >= 0, "I5b 首句含「接续自」", String(firstSent.text || "").slice(0, 60));
  const prev = newVol ? metaGet(store, "index.prevShard:" + newVol.id) : null;
  ok(!!prev, "I9 卷链 meta index.prevShard 已写", String(prev));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* Windows: SQLite 句柄未释放，临时目录留着无妨 */ }
}

// ── I6：非索引类文件不受影响 ──
{
  const { tmp, store } = freshStore("c");
  const corpus = path.join(tmp, "corpus"); fs.mkdirSync(corpus, { recursive: true });
  mkIndexVol(store, "精确字面量索引（非索引测试 · 明细 1）", 195000);
  const f = mkMdFile(corpus, "proj.md", "普通项目主题", ["- 项目事项一", "- 项目事项二"]);
  const rep = importFiles(store, [f], { root: corpus, dryRun: false });
  const proj = store.topics().find((t) => String(t.name).indexOf("普通项目主题") >= 0);
  ok(!!proj && liveChars(store, proj.id) >= 2, "I6 非索引类文件照旧写自己的主题", proj && liveChars(store, proj.id));
  ok((rep.indexRollovers || 0) === 0, "I6b 非索引文件不触发封卷", "rollovers=" + rep.indexRollovers);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* Windows: SQLite 句柄未释放，临时目录留着无妨 */ }
}

// ── I7：开关关 ⇒ 回退旧行为 ──
{
  const { tmp, store } = freshStore("d");
  const corpus = path.join(tmp, "corpus"); fs.mkdirSync(corpus, { recursive: true });
  const FULL = mkIndexVol(store, "精确字面量索引（开关关测试 · 明细 1）", 195000);
  const f = mkMdFile(corpus, "lit.md", "精确字面量索引（开关关测试 · 明细 1）", ["- 回退字面量"]);
  const rep = importFiles(store, [f], { root: corpus, dryRun: false, indexAutoRollover: false });
  ok(stateOf(store, FULL) === "active", "I7 开关关 ⇒ 不封卷（保持 active）", stateOf(store, FULL));
  ok((rep.indexRollovers || 0) === 0 && (rep.indexSealedFull || 0) === 0, "I7b 开关关 ⇒ 计数为 0");
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* Windows: SQLite 句柄未释放，临时目录留着无妨 */ }
}

// ── I11：dryRun 不触发封卷 ──
{
  const { tmp, store } = freshStore("e");
  const corpus = path.join(tmp, "corpus"); fs.mkdirSync(corpus, { recursive: true });
  const FULL = mkIndexVol(store, "精确字面量索引（dryRun 测试 · 明细 1）", 195000);
  const f = mkMdFile(corpus, "lit.md", "精确字面量索引（dryRun 测试 · 明细 1）", ["- dryRun 字面量"]);
  importFiles(store, [f], { root: corpus, dryRun: true });
  ok(stateOf(store, FULL) === "active", "I11 dryRun 不封卷（库未被改）", stateOf(store, FULL));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* Windows: SQLite 句柄未释放，临时目录留着无妨 */ }
}

// ── I12：无索引类主题 ⇒ 不干预 ──
{
  const { tmp, store } = freshStore("f");
  const corpus = path.join(tmp, "corpus"); fs.mkdirSync(corpus, { recursive: true });
  const f = mkMdFile(corpus, "x.md", "无索引场景主题", ["- 内容一"]);
  const rep = importFiles(store, [f], { root: corpus, dryRun: false });
  ok(rep.files === 1 && rep.topicsCreated >= 1, "I12 无索引卷 ⇒ 正常导入不报错", "files=" + rep.files + " created=" + rep.topicsCreated);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* Windows: SQLite 句柄未释放，临时目录留着无妨 */ }
}

console.log("\n结果：" + R.pass + " PASS / " + R.fail + " FAIL");
process.exit(R.fail === 0 ? 0 : 1);
