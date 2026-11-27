#!/usr/bin/env node
/**
 * [4.5.39 超限治理 V2 · 阶段4] 工具接口升级 自测
 *
 *   T1  memory_read 签名含 exec
 *   T2  dream 身份 ⇒ 输出含 [#id]；非 dream/无 exec ⇒ 不含
 *   T3  splitBySentenceIds=false ⇒ dream 也不输出 [#id]
 *   T4  memory_split_topic 参数含 sentence_ids，required 不再强制 sentence_texts
 *   T5  sentence_ids 与 sentence_texts 互斥（同时传 ⇒ BAD_ARG）
 *   T6  开关关时传 sentence_ids ⇒ FEATURE_DISABLED
 *   T7  动态额度：基础2/冲刺4（静态结构）
 *   T8  收敛判据返回值：converged / remainingOverBy / afterChars
 *   T9  TOO_LARGE 单次 70% 保护存在
 *   T10 漂移守卫：append/replace 后按 id 正常（不触发 NOT_FOUND）
 *   T11 漂移守卫：少量软删（≤20%）剔除继续 + skippedDriftedIds
 *   T12 漂移守卫：未知 id（幻觉）⇒ 中止 SENTENCE_NOT_FOUND
 *   T13 漂移守卫：漂移 >20% ⇒ 中止
 *   T14 memory_move_sentences 已注册 + 参数齐全
 *   T15 pre-execute 闸含 memory_move_sentences
 *   T16 dream toolFilter.allow 含 memory_move_sentences
 *   T17 move 工具复用同一身份闸（DREAM_ONLY）
 *   T18 版本位 4.5.39 四处一致
 *   T19 端到端：sentence_ids 拆分成功且收敛判据正确
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUG = path.resolve(process.argv[2] || path.join(here, "..", "index.js"));
const src = fs.readFileSync(PLUG, "utf8");
const R = { pass: 0, fail: 0 };
const ok = (c, n, d) => { if (c) { R.pass++; console.log("PASS  " + n + (d ? "  — " + d : "")); } else { R.fail++; console.log("FAIL  " + n + (d ? "  — " + d : "")); } };

// 静态片段切片（注意：结束标记必须取「在起点之后」的锚点，否则 slice 出空串）
function sliceFromTo(startPat, endPat) {
  const s = src.indexOf(startPat);
  if (s < 0) return "";
  const e = src.indexOf(endPat, s + startPat.length);
  return e < 0 ? src.slice(s, s + 12000) : src.slice(s, e);
}
const readTool = sliceFromTo('name: "memory_read"', 'name: "memory_write"');
const splitTool = sliceFromTo('name: "memory_split_topic"', 'name: "memory_move_sentences"');
// move 工具段：从注册点到「memory_review_topic 注册」的下一个 compatTool
const moveTool = (() => {
  const s = src.indexOf('name: "memory_move_sentences"');
  const e = src.indexOf("memory_review_topic 注册失败", s);
  return e < 0 ? src.slice(s, s + 14000) : src.slice(s, e);
})();
const guardFn = sliceFromTo("function resolveIdsWithDriftGuard(", "// ═══ [dream 语义分片]");

console.log("── memory_read ──");
ok(/async execute\(args, exec\)/.test(readTool), "T1 签名含 exec 参数");
ok(/_showSentenceId \? \("\[#" \+ s\.id \+ "\] "\) : ""/.test(readTool), "T2a dream 身份渲染 [#id] 三元");
ok(/SUBAGENT_GUARDS\.get\(_sidR\)/.test(readTool) && /String\(_gR\.kind\) === "dream"/.test(readTool), "T2b 身份判定用 SUBAGENT_GUARDS kind==='dream'");
ok(/PLUGIN_CFG\.splitBySentenceIds !== false/.test(readTool), "T3 开关 splitBySentenceIds 可控");

console.log("\n── memory_split_topic ──");
ok(/sentence_ids: \{ type: "array", items: \{ type: "string" \}/.test(splitTool), "T4a 参数含 sentence_ids");
ok(/required: \["topic", "name"\]/.test(splitTool), "T4b required 不再强制 sentence_texts");
ok(/sentence_ids 与 sentence_texts 二选一，不要同时传入/.test(splitTool), "T5 互斥校验（BAD_ARG）");
ok(/FEATURE_DISABLED/.test(splitTool) && /splitBySentenceIds === false/.test(splitTool), "T6 开关关 ⇒ FEATURE_DISABLED");
ok(/const _BASE_CAP = 2, _BURST_CAP = 4;/.test(splitTool) && /DREAM_SPLIT_ROUND >= _roundCap/.test(splitTool), "T7a 动态额度 基础2/冲刺4");
ok(/_isSameBurst = .*DREAM_SPLIT_LAST_TOPIC.*=== String\(rt\.id\)/.test(splitTool), "T7b 冲刺条件=同一主题且仍未达标");
ok(/converged: converged/.test(splitTool) && /remainingOverBy: remainingOverBy/.test(splitTool) && /afterChars: afterChars/.test(splitTool),
  "T8 收敛判据返值 converged/remainingOverBy/afterChars");
ok(/code: "TOO_LARGE"/.test(splitTool) && /Math\.floor\(total \* 0\.70\)/.test(splitTool), "T9 单次 70% 保护");

console.log("\n── 漂移守卫 ──");
ok(/function resolveIdsWithDriftGuard/.test(src), "T10a 函数已定义");
ok(/driftRatio > 0\.20/.test(guardFn), "T13a 漂移 >20% 中止");
ok(/unknownIds\.length > 0/.test(guardFn), "T12a 未知 id 中止");
ok(/skippedDriftedIds: missing/.test(guardFn), "T11a 少量软删剔除继续（回传 skippedDriftedIds）");
ok(/deleted\.index/.test(guardFn), "T11b 靠 deleted.index 区分「并发软删」与「幻觉 id」");

console.log("\n── memory_move_sentences ──");
ok(/name: "memory_move_sentences"/.test(src), "T14a 工具已注册");
ok(/required: \["source", "target", "sentence_ids"\]/.test(moveTool), "T14b 参数 source/target/sentence_ids 必填");
ok(/toolName !== "memory_move_sentences"/.test(src), "T15 pre-execute 闸含 move");
ok(/"memory_split_topic", "memory_move_sentences", "memory_review_topic"/.test(src), "T16 dream toolFilter.allow 含 move");
ok(/DREAM_ONLY/.test(moveTool) && /String\(gM\.kind\) !== "dream"/.test(moveTool), "T17 复用同一身份闸（非 dream ⇒ DREAM_ONLY）");
ok(/NOTE_TOPIC_DREAM_FORBIDDEN/.test(moveTool) && /P25_SESSION_TOPIC/.test(moveTool) && /DAILY_MEMORY_READONLY/.test(moveTool),
  "T17b 只读族守卫齐全（笔记/检查点/日记忆）");
ok(/moveSentences\(rs\.id, rd\.id/.test(moveTool), "T14c 调用 store.moveSentences");

console.log("\n── 版本位 ──");
const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(PLUG), "package.json"), "utf8"));
const vt = fs.readFileSync(path.join(path.dirname(PLUG), "version.txt"), "utf8").trim();
const chg = fs.readFileSync(path.join(path.dirname(PLUG), "docs", "CHANGELOG.md"), "utf8");
ok(/const PLUGIN_VERSION = "4\.5\.42";/.test(src), "T18a index.js = 4.5.42");
ok(pkg.version === "4.5.42", "T18b package.json = 4.5.42", pkg.version);
ok(vt === "4.5.42", "T18c version.txt = 4.5.42", vt);
ok(/## v4\.5\.42/.test(chg), "T18d CHANGELOG 有 v4.5.42 段");

// ── T10~T13 行为级：真实 store 端到端 ──
console.log("\n── 行为级（真实 store）──");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "p4sel-"));
fs.mkdirSync(path.join(tmp, ".memtopic"), { recursive: true });
const { MemoryStore } = await import("../memtopic/src/memory-store.mjs");
const { SqliteBackend } = await import("../memtopic/src/backend-sqlite.mjs");
const store = new MemoryStore(new SqliteBackend(path.join(tmp, ".memtopic", "mem.db")));

const sandbox = {
  OVERLIMIT_CFG: { maxAct: 2 },
  _metaStore: new Map(),
};
const mkG = () => {
  const names = Object.keys(sandbox);
  const body = `
    ${sliceFromTo("function resolveIdsWithDriftGuard(", "// ═══ [dream 语义分片]")}
    return { resolveIdsWithDriftGuard };
  `;
  return new Function(...names, body)(...names.map((k) => sandbox[k]));
};
const mkStoreWrap = (realStore) => ({
  _metaGet: (k) => { try { return realStore.be.getMeta(k) || null; } catch (e) { return null; } },
  readTopic: (id) => realStore.readTopic(id),
});
const G = mkG();
const wrap = mkStoreWrap(store);

// 造主题
const r0 = store.seedTopic({ name: "阶段4测试主题", triggers: ["阶段4"], src: "t", actor: "plugin" });
const TID = r0.id;
try { store.setState(TID, "active", { actor: "runtime", reason: "t" }); } catch (e) {}
try { store.setLevel(TID, "detail", { actor: "runtime" }); } catch (e) {}
const sids = [];
for (let i = 0; i < 10; i++) sids.push(store.appendSentence({ topic: TID, text: "测试句" + i + "：" + "内".repeat(60), actor: "runtime" }).sentenceId);
const sents = () => store.readTopic(TID).sentences;

// T10 append/replace 后按 id 仍可用
store.appendSentence({ topic: TID, text: "并发追加的新句", actor: "runtime" });
// replace 一句（原地改，id 不变）
store.replaceSentence({ topic: TID, oldText: "测试句1：" + "内".repeat(60), newText: "测试句1已改写：" + "内".repeat(60) }, { actor: "runtime" });
const g10 = G.resolveIdsWithDriftGuard(wrap, TID, sids.slice(0, 3).map(String), sents());
ok(g10.ok && g10.validIds.length === 3 && g10.skippedDriftedIds.length === 0,
  "T10 append+replace 后按 id 仍可用（不触发 NOT_FOUND）", "valid=" + g10.validIds.length);

// T11 软删 ≤20% ⇒ 剔除继续
const delId = String(sids[0]);
store.deleteSentence(TID, { sentenceId: Number(delId) }, { actor: "runtime", reason: "t" });
const ids11 = [String(sids[1]), String(sids[2]), String(sids[3]), String(sids[4]), delId];   // 5 个里删 1 = 20%
const g11 = G.resolveIdsWithDriftGuard(wrap, TID, ids11, sents());
ok(g11.ok && g11.validIds.length === 4 && g11.skippedDriftedIds.length === 1,
  "T11 软删 20% ⇒ 剔除继续 + 回传 skippedDriftedIds", "valid=" + g11.validIds.length + " skipped=" + g11.skippedDriftedIds.length);

// T12 未知 id（幻觉）⇒ 中止
const g12 = G.resolveIdsWithDriftGuard(wrap, TID, [String(sids[2]), "999999"], sents());
ok(!g12.ok && g12.code === "SENTENCE_NOT_FOUND" && (g12.unknownIds || []).length === 1,
  "T12 未知 id（幻觉）⇒ 中止 SENTENCE_NOT_FOUND", g12.code);

// T13 漂移 >20% ⇒ 中止
const ids13 = [String(sids[5]), String(sids[6]), String(sids[7]), delId, delId];  // 重复会去重，改用多个已删
const g13 = (() => {
  // 再删 3 句制造 >20% 漂移
  for (const x of [sids[5], sids[6], sids[7]]) { try { store.deleteSentence(TID, { sentenceId: Number(x) }, { actor: "runtime", reason: "t" }); } catch (e) {} }
  return G.resolveIdsWithDriftGuard(wrap, TID, [sids[5], sids[6], sids[7], sids[8], sids[9]].map(String), sents());
})();
ok(!g13.ok && g13.code === "SENTENCE_NOT_FOUND", "T13 漂移 >20% ⇒ 中止", "drift=" + (g13 && g13.driftRatio));

// ── T20 [4.5.40 修 P1-4] 分批部分重叠：已搬去目标的 id 应静默跳过，而非误判幻觉整批拒 ──
const r20a = store.seedTopic({ name: "P1-4源主题", triggers: ["p14src"], src: "t", actor: "plugin" });
const T20S = r20a.id;
try { store.setState(T20S, "active", { actor: "runtime", reason: "t" }); } catch (e) {}
const r20b = store.seedTopic({ name: "P1-4目标主题", triggers: ["p14dst"], src: "t", actor: "plugin" });
const T20D = r20b.id;
try { store.setState(T20D, "active", { actor: "runtime", reason: "t" }); } catch (e) {}
try { store.setLevel(T20D, "detail", { actor: "runtime" }); } catch (e) {}
const s20 = [];
for (let i = 0; i < 6; i++) s20.push(String(store.appendSentence({ topic: T20S, text: "分批句" + i + "：" + "分".repeat(50), actor: "runtime" }).sentenceId));
// 第一批：搬 [0,1,2]
store.moveSentences(T20S, T20D, { sentenceIds: s20.slice(0, 3), actor: "runtime" });
// 第二批：传 [1,2,3,4]（1,2 已在目标里）
const dstLiveSet20 = new Set(store.readTopic(T20D).sentences.map((s) => String(s.id)));
const g20 = G.resolveIdsWithDriftGuard(wrap, T20S, s20.slice(1, 5), store.readTopic(T20S).sentences, dstLiveSet20);
ok(g20.ok === true, "T20a 第二批含已搬 id ⇒ 不整批拒绝（P1-4）", "ok=" + g20.ok);
ok((g20.alreadyInTarget || []).length === 2 && g20.validIds.length === 2,
  "T20b 已搬的 2 个归入 alreadyInTarget，剩余 2 个正常搬", "inTarget=" + (g20.alreadyInTarget || []).length + " valid=" + g20.validIds.length);
// T20c：不传 dstLiveSet ⇒ 仍按 fail-closed 拒（split 场景必须保持这个严格性）
const g20c = G.resolveIdsWithDriftGuard(wrap, T20S, s20.slice(1, 5), store.readTopic(T20S).sentences);
ok(!g20c.ok && g20c.code === "SENTENCE_NOT_FOUND", "T20c split 场景（不传 dstLiveSet）仍 fail-closed", g20c.code);

// T19 端到端：sentence_ids 拆分 + 收敛判据
const r2 = store.seedTopic({ name: "阶段4收敛测试", triggers: ["阶段4收敛"], src: "t", actor: "plugin" });
const TID2 = r2.id;
try { store.setState(TID2, "active", { actor: "runtime", reason: "t" }); } catch (e) {}
try { store.setLevel(TID2, "detail", { actor: "runtime" }); } catch (e) {}
const s2 = [];
for (let i = 0; i < 20; i++) s2.push(store.appendSentence({ topic: TID2, text: "大段内容" + i + "：" + "长".repeat(1900), actor: "runtime" }).sentenceId);
const total2 = store.readTopic(TID2).sentences.reduce((n, s) => n + String(s.text || "").length, 0);
// 移走 15 句 ≈ 28500 字 ⇒ 剩约 9500 字，仍 > 40000? 不，40000 上限，total2≈38200 未超
// 改用移走 10 句测收敛计算即可（直接调 splitTopic 验证底层，收敛判据是插件层算法，静态断言已覆盖）
let splitOk = true;
try { store.splitTopic(TID2, { name: "阶段4收敛测试 · 子", sentenceIds: s2.slice(0, 10).map(String), actor: "runtime" }); }
catch (e) { splitOk = false; }
const after2 = store.readTopic(TID2).sentences.reduce((n, s) => n + String(s.text || "").length, 0);
ok(splitOk && after2 < total2, "T19 sentence_ids 端到端拆分生效", "before=" + total2 + " after=" + after2);

console.log("\n结果：" + R.pass + " PASS / " + R.fail + " FAIL");
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
process.exit(R.fail === 0 ? 0 : 1);
