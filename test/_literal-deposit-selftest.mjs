#!/usr/bin/env node
/**
 * [4.5.43 字面量通道复活] 端到端路径可达性与回归自测
 *
 * 设计纪律（吸取 4.5.39~41 死代码教训）：
 *   绝不只测 writeLiteralsIdempotent 孤立函数；
 *   必须从检查点落盘的真实最外层入口 `topicDbWriteIntentCheckpoint` 进入，
 *   验证字面量从检查点正文抽取 → 护栏过滤 → 写入索引档主题全链路真的可达！
 *
 * 运行方式：
 *   node test/_literal-deposit-selftest.mjs [index.js 路径]
 *   （Node 22+ 自动使用真实 SqliteBackend + MemoryStore；Node <22 自动降级内存桩运行全部行为断言）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(process.argv[2] || path.join(here, "..", "index.js"));
const src = fs.readFileSync(PLUGIN, "utf8");
const SRC_LINES = src.split("\n");

const R = { pass: 0, fail: 0 };
const ok = (c, n, d) => {
  if (c) { R.pass++; console.log("PASS  " + n + (d ? "  — " + d : "")); }
  else { R.fail++; console.log("FAIL  " + n + (d ? "  — " + d : "")); }
};

function extractTopLevel(name, kind) {
  const pre = kind === "const" ? "const " + name + " = " : "function " + name + "(";
  const s = SRC_LINES.findIndex((l) => l.startsWith(pre));
  if (s < 0) return null;
  if (kind === "const") {
    for (let i = s; i < SRC_LINES.length; i++) {
      if (/\];\s*$/.test(SRC_LINES[i]) || /;\s*$/.test(SRC_LINES[i])) {
        if (i === s && /\[$/.test(SRC_LINES[i].trim())) continue;
        return SRC_LINES.slice(s, i + 1).join("\n");
      }
    }
    return null;
  }
  for (let i = s + 1; i < SRC_LINES.length; i++) {
    if (/^\}$/.test(SRC_LINES[i])) return SRC_LINES.slice(s, i + 1).join("\n");
  }
  return null;
}

// ── 第一部分：静态路径可达性断言（确保不是死代码）──
const cpBody = extractTopLevel("topicDbWriteIntentCheckpoint") || "";
const depBody = extractTopLevel("depositCheckpointLiterals") || "";
ok(cpBody.includes("depositCheckpointLiterals("), "S1 静态可达性：topicDbWriteIntentCheckpoint 调用 depositCheckpointLiterals");
ok((cpBody.match(/depositCheckpointLiterals\(/g) || []).length >= 2, "S2 双成功路径（P2.5 + 日期主题）均已接入 depositCheckpointLiterals");
ok(depBody.includes("writeLiteralsIdempotent("), "S3 depositCheckpointLiterals 调用 writeLiteralsIdempotent（复活主链）");
ok(/checkpointLiteralDeposit:\s*true/.test(src) && /typeof cfg\.checkpointLiteralDeposit !== "boolean"/.test(src),
  "S4 特性开关 checkpointLiteralDeposit 已入 DEFAULT_CFG 与 normalizeCfg");

// ── 第二部分：端到端 store 初始化（优先真实 SqliteBackend，Node<22 回落内存桩）──
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "litdep-"));
let store = null;
let backendMode = "sqlite";

try {
  const memDir = path.join(tmpRoot, ".memtopic");
  fs.mkdirSync(memDir, { recursive: true });
  const { MemoryStore } = await import(path.join(path.dirname(PLUGIN), "memtopic/src/memory-store.mjs"));
  const { SqliteBackend } = await import(path.join(path.dirname(PLUGIN), "memtopic/src/backend-sqlite.mjs"));
  store = new MemoryStore(new SqliteBackend(path.join(memDir, "mem.db")));
} catch (e) {
  backendMode = "memory-stub(" + ((e && e.code) || "no-sqlite") + ")";
  // 轻量内存桩：严格复刻 topics / readTopic / seedTopic / appendSentence / setState / linkParent / setLevel / meta
  let seqT = 1, seqS = 1;
  const topics = new Map();
  const sents = new Map();
  const meta = new Map();
  const levels = new Map();
  const parents = new Map();
  store = {
    be: {
      getMeta: (k) => (meta.has(k) ? meta.get(k) : null),
      setMeta: (k, v) => { meta.set(k, String(v)); },
    },
    _metaGet: (k) => (meta.has(k) ? meta.get(k) : null),
    _metaSet: (k, v) => { meta.set(k, String(v)); },
    _mergeParentOf: (id) => parents.get(id) || null,
    topics: () => [...topics.values()].map((t) => ({ ...t, parentId: parents.get(t.id) || null })),
    readTopic: (id) => {
      const t = topics.get(id);
      if (!t) throw new Error("NOT_FOUND:" + id);
      return { ...t, sentences: (sents.get(id) || []).slice() };
    },
    seedTopic: ({ name, triggers = [] }) => {
      for (const t of topics.values()) {
        if (t.name === name) return { ok: true, created: false, id: t.id, name: t.name, state: t.state };
      }
      const id = "T-" + String(seqT++).padStart(4, "0");
      topics.set(id, { id, name, triggers, state: "draft", mergedInto: null });
      sents.set(id, []);
      return { ok: true, created: true, id, name, state: "draft" };
    },
    setState: (id, st) => { const t = topics.get(id); if (t) t.state = st; return { ok: true }; },
    setLevel: (id, lv) => { levels.set(id, lv); return { ok: true }; },
    linkParent: (id, pid) => { parents.set(id, pid); return { ok: true }; },
    appendSentence: ({ topic, text, src }) => {
      const arr = sents.get(topic);
      if (!arr) throw new Error("NOT_FOUND:" + topic);
      const sentenceId = seqS++;
      arr.push({ id: sentenceId, text, src: src || "" });
      return { ok: true, sentenceId };
    },
    _levelMap: levels,
  };
}
console.log("测试后端模式：" + backendMode + "\n");

// 准备基础主题树：D8 域/线 + 索引档 active 卷
const dom = store.seedTopic({ name: "日记忆（按天流水）", triggers: ["日记忆"], src: "init", actor: "plugin" });
store.setLevel(dom.id, "domain", { actor: "runtime" });
store.setState(dom.id, "active", { actor: "runtime", reason: "init" });
const line = store.seedTopic({ name: "会话检查点", triggers: ["会话检查点"], src: "init", actor: "plugin" });
store.linkParent(line.id, dom.id, { actor: "runtime" });
store.setLevel(line.id, "project", { actor: "runtime" });
store.setState(line.id, "active", { actor: "runtime", reason: "init" });
const idxTopic = store.seedTopic({ name: "精确字面量索引（dsh-memory §9.12③）", triggers: ["字面量"], src: "init", actor: "plugin" });
store.setLevel(idxTopic.id, "detail", { actor: "runtime" });
store.setState(idxTopic.id, "active", { actor: "runtime", reason: "init" });

const events = [];
const sandbox = {
  fs,
  MEMORY_ROOT: tmpRoot,
  TOPICDB: { enabled: true, ready: true, store, api: { normalizeName: (s) => String(s || "").trim().toLowerCase() } },
  PLUGIN_CFG: { indexAutoRollover: true, checkpointLiteralDeposit: true },
  LITERALS_MAX_CHARS: 200,
  LITERALS_MAX_PER_SESSION: 20,
  LITERALS_ROTATE_AT: 500,
  INDEX_ROLLOVER_LIMIT: 190000,
  portable: (p) => p,
  createHash: crypto.createHash,
  unitSid: (x) => String(x == null ? "anon" : x).replace(/^session-/, "").slice(0, 12),
  monitorEvent: (k, m) => events.push(k + ":" + m),
  cwarn: () => {},
  writeFileAtomic: (f, c) => fs.writeFileSync(f, c, "utf8"),
  rotateLiteralsIfNeeded: () => null,
  topicDbLevelMap: (st, rows) => {
    const m = new Map();
    if (st._levelMap) { for (const [k, v] of st._levelMap.entries()) m.set(k, v); return m; }
    for (const r of (rows || [])) { try { m.set(r.id, st.levelOf(r.id)); } catch (e) {} }
    return m;
  },
  p25WriteSessionTopic: (st, { sid8 }) => {
    const t = st.seedTopic({ name: "会话检查点·test-" + sid8, triggers: [sid8], src: "p25", actor: "plugin" });
    st.setState(t.id, "active", { actor: "runtime", reason: "p25" });
    const wr = st.appendSentence({ topic: t.id, text: "p25-body", src: "p25", actor: "runtime" });
    return { ok: true, lineId: line.id, lineName: "会话检查点", topicId: t.id, topicName: t.name, sentenceId: wr.sentenceId, created: true, replaced: false, appened: true, wsKey: "test", pruned: 0 };
  },
};

const fnNames = Object.keys(sandbox);
const code = `
  ${extractTopLevel("LIT_RES", "const")}
  ${extractTopLevel("LIT_CMD_START", "const")}
  ${extractTopLevel("LIT_PS_CMD", "const")}
  ${extractTopLevel("isWorthyLiteral")}
  ${extractTopLevel("sanitizeLiterals")}
  ${extractTopLevel("extractCheckpointLiterals")}
  ${extractTopLevel("nextIndexShardName")}
  ${extractTopLevel("topicLiveChars")}
  ${extractTopLevel("rolloverIndexShard")}
  ${extractTopLevel("pickWritableLiteralTopic")}
  ${extractTopLevel("writeLiteralsToDb")}
  ${extractTopLevel("writeLiteralsIdempotent")}
  ${extractTopLevel("depositCheckpointLiterals")}
  ${extractTopLevel("topicDbWriteIntentCheckpoint")}
  return { extractCheckpointLiterals, depositCheckpointLiterals, topicDbWriteIntentCheckpoint };
`;
const G = new Function(...fnNames, code)(...fnNames.map((k) => sandbox[k]));

// ── E2E-1：从真实入口 topicDbWriteIntentCheckpoint（日期主题路径）写入检查点 ──
const sampleSum = [
  "## 本次目标",
  "排查 `E:\\tools\\dsh-memory\\index.js` 与 https://github.com/Starry0214/dsh-memory/issues/42",
  "## 关键结论",
  "依据湘发改法规〔2026〕108号执行；运行 `node test/_literal-deposit-selftest.mjs` 验证。",
  "非法测试：`bad|pipe`、`fake ← 2026`、`<html>tag` 应被护栏丢弃。",
].join("\n");

const r1 = G.topicDbWriteIntentCheckpoint("cid-e2e-0001", "sid12345", sampleSum, "2026-11-27.md", "session-sid12345", "");
ok(r1 && r1.ok === true, "E2E-1a 日期路径检查点落库成功", JSON.stringify(r1));
const idxSents1 = store.readTopic(idxTopic.id).sentences;
ok(idxSents1.length >= 3, "E2E-1b 索引档主题确实收到从检查点抽取的字面量句子", "count=" + idxSents1.length);
ok(idxSents1.some((s) => s.text.includes("〔2026〕108号") && s.text.includes("← sid12345（2026-11-27）")),
  "E2E-1c 写入格式与 import.mjs 逐字一致（- <lit> ← <sid>（YYYY-MM-DD））", idxSents1[0] && idxSents1[0].text);
ok(!idxSents1.some((s) => s.text.includes("bad|pipe") || s.text.includes("<html>")),
  "E2E-1d sanitizeLiterals 护栏生效（未写入含管道符/尖括号的脏数据）");

// ── E2E-2：P2.5 会话主题路径同样触发字面量沉淀 ──
const sampleSum2 = "## 关键结论\n新增产物 `C:\\Work\\report_20261127.xlsx` 与 https://api.example.com/v2/items/9001";
const r2 = G.topicDbWriteIntentCheckpoint("cid-e2e-0002", "sid99999", sampleSum2, "2026-11-27.md", "session-sid99999", "C:\\Work");
ok(r2 && r2.ok === true && r2.p25 === true, "E2E-2a P2.5 路径检查点落库成功");
const idxSents2 = store.readTopic(idxTopic.id).sentences;
ok(idxSents2.length > idxSents1.length && idxSents2.some((s) => s.text.includes("report_20261127.xlsx")),
  "E2E-2b P2.5 路径成功沉淀新字面量到索引档", "before=" + idxSents1.length + " after=" + idxSents2.length);

// ── E2E-3：幂等验证（同 compactionId 或同字面量+同会话 不重复写）──
const r3dup = G.topicDbWriteIntentCheckpoint("cid-e2e-0001", "sid12345", sampleSum, "2026-11-27.md", "session-sid12345", "");
ok(r3dup && r3dup.duplicate === true && store.readTopic(idxTopic.id).sentences.length === idxSents2.length,
  "E2E-3a 重复 compactionId 命中幂等，索引档句数 0 增长");
const r3newCid = G.topicDbWriteIntentCheckpoint("cid-e2e-0003", "sid12345", sampleSum, "2026-11-27.md", "session-sid12345", "");
ok(r3newCid && r3newCid.ok === true && store.readTopic(idxTopic.id).sentences.length === idxSents2.length,
  "E2E-3b 新 compactionId 但同会话+同字面量命中 literal:<sha16> 幂等，0 重复写");

// ── E2E-4：失败隔离（字面量写入异常绝不影响检查点主线）──
const origWrite = sandbox.writeFileAtomic;
sandbox.TOPICDB.ready = true;
// 模拟没有索引卷 + md 写入抛异常
const brokenStore = { ...store, topics: () => store.topics().filter((t) => t.id !== idxTopic.id) };
sandbox.TOPICDB.store = brokenStore;
sandbox.writeFileAtomic = () => { throw new Error("DISK_READONLY"); };
const G2 = new Function(...fnNames, code)(...fnNames.map((k) => sandbox[k]));
const r4 = G2.topicDbWriteIntentCheckpoint("cid-e2e-0004", "sid77777", sampleSum, "2026-11-27.md", "session-sid77777", "C:\\Work");
ok(r4 && r4.ok === true, "E2E-4 字面量写库与 md 双双失败时，检查点主线仍返回 ok:true（完全隔离）");

// ── E2E-5：一键回滚开关（checkpointLiteralDeposit=false）──
sandbox.TOPICDB.store = store;
sandbox.writeFileAtomic = origWrite;
sandbox.PLUGIN_CFG.checkpointLiteralDeposit = false;
const G3 = new Function(...fnNames, code)(...fnNames.map((k) => sandbox[k]));
const cntBeforeOff = store.readTopic(idxTopic.id).sentences.length;
const r5 = G3.topicDbWriteIntentCheckpoint("cid-e2e-0005", "sid55555", "## 关键结论\nhttps://off-switch.example.com/20261127", "2026-11-27.md", "session-sid55555", "C:\\Work");
ok(r5 && r5.ok === true && store.readTopic(idxTopic.id).sentences.length === cntBeforeOff,
  "E2E-5 开关 checkpointLiteralDeposit=false 时检查点照常落盘且字面量 0 写入");

// 清理临时目录
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}

console.log(`\n汇总：PASS ${R.pass} / FAIL ${R.fail}`);
if (R.fail > 0) process.exit(1);
