// _test-undeposit-db.mjs —— 4.5.16 未沉淀清单换源（DB 版）+ 账本 v2 口径门
//
// 跑法：node test/_test-undeposit-db.mjs [index.js 路径]
//
// 覆盖（对应 CRA 审计 A 的阻塞护栏 G1/G2/G3/G8 + 审计 B 的 F1/F2/F3）：
//   A 静态接线：DB 版函数/常量/调用点/兼容导出/冻结门 memtopic 断言
//   B 行为（假 store）：主题口径分类（G8 鉴别）、窗口硬规则（G14）、降级（G1/G9/G10）、cap 截断
//   C 账本 v2：v1 兼容、aged 口径 B、出账四前置/双条件（G2/G3/G7）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(process.argv[2] || path.join(here, "..", "index.js"));
const src = fs.readFileSync(PLUGIN, "utf8");
const memStoreSrc = fs.readFileSync(path.join(path.dirname(PLUGIN), "memtopic", "src", "memory-store.mjs"), "utf8");
const gatePath = path.join(path.dirname(PLUGIN), "_gate-freeze-sync.mjs");
const gateSrc = fs.existsSync(gatePath) ? fs.readFileSync(gatePath, "utf8") : "";   // 交付 zip 不含门 ⇒ 跳过而非崩

let pass = 0;
const fails = [];
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("PASS  " + name + (detail ? "  — " + detail : "")); }
  else { fails.push(name); console.log("FAIL  " + name + (detail ? "  — " + detail : "")); }
}

// ═══ A 静态接线 ═══
ok(/function scanUndepositedDb\(store, opts\)/.test(src), "A1 DB 版扫描函数存在（模块级，带 store 参数）");
ok(/function depositEntryOf\(v\)/.test(src), "A2 账本归一化单源 depositEntryOf 存在");
ok(!/\(next\[b\] \|\| 0\) - \(next\[a\] \|\| 0\)/.test(src) && !/now - \(prev\[k\] \|\| 0\)/.test(src),
  "A3 旧算式已删（对象相减 = NaN 的两处，G3）");
ok(/allSentences\(\)\s*\{/.test(memStoreSrc) && /_liveSentencesByTopic\(\)\.values\(\)/.test(memStoreSrc),
  "A4 memtopic 公开只读 allSentences() = _liveSentencesByTopic 薄包装（G12）");
ok(/scanUndepositedDb\(stNow/.test(src) && /depositWatchUpdate\(dw\.items,/.test(src),
  "A5 调用点：store 当场读 + 新账本入口（G1）");
ok(/export \{ scanUndeposited, updateDepositWatch \}/.test(src) && /export \{ scanUndepositedDb, depositWatchUpdate, isRawTopicName \}/.test(src),
  "A6 兼容导出未变（旧行逐字保留）+ 新符号另起 export（G15）");
ok(/const DEPOSIT_OUT_N = 3;/.test(src) && /const DEPOSIT_OUT_MS = 7 \* 86400000;/.test(src) && /const DEPOSIT_LEDGER_CAP = 2000;/.test(src),
  "A7 出账双条件常量（n>=3 / 距 lastSeen>=7 天，G7）");
ok(/allowOutAccount === true && o\.scanOk === true/.test(src), "A8 出账四前置（G2）");
ok(src.indexOf("^sessions\\/(?:archive\\/)?(\\d{4})-(\\d{2})-(\\d{2})") >= 0, "A9 窗口硬规则：sessions 取 src 内 ISO 日期（G14）");
ok(/RAW_TOPIC_NAME_RES = \[[^\]]*子代理对话摘要[^\]]*日摘要明细/.test(src) || (/RAW_TOPIC_NAME_RES/.test(src) && /子代理对话摘要/.test(src) && /日摘要明细/.test(src)),
  "A10 主题口径 raw 名单含 子代理对话摘要/日摘要明细（G8）");
ok(!gateSrc || (/memtopic/.test(gateSrc) && /memory-store\.mjs/.test(gateSrc)), "A11 冻结门新增 memtopic 一致性断言（G13；交付 zip 无门则跳过）");

// ═══ 载入插件（临时记忆库）═══
const base = path.join(os.tmpdir(), "dsh-undep-db-" + Date.now());
const home = path.join(base, "home");
const mem = path.join(home, "memory");
for (const d of ["sessions", "sessions/archive", "projects", "tools", "knowledge"]) fs.mkdirSync(path.join(mem, d), { recursive: true });
fs.writeFileSync(path.join(home, "AGENTS.md"), "# 协议");
fs.writeFileSync(path.join(mem, "global.md"), "# 全局记忆\n");
fs.writeFileSync(path.join(mem, "index.md"), "# 记忆索引\n");
process.env.DSH_HOME = home;
process.env.DSH_MEMORY_ROOT = mem;

const mod = await import(pathToFileURL(PLUGIN).href + "?t=" + Date.now());
const has = (n) => typeof mod[n] === "function";
ok(has("scanUndepositedDb") && has("depositWatchUpdate") && has("isRawTopicName"), "B0 具名导出齐备（可直测）");

// 假 store：topics() + allSentences() + 可选 transactionDepth
const NOW = Date.now();
const DAY = 86400000;
const iso = (ms) => { const d = new Date(ms); return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); };
// [4.5.33 2026-11-25] 原 fixture 把日期**写死成 2026-11-11**，而扫描窗口是 Date.now()-14d ⇒ 过了 11-11+14 天
//   边界（2026-11-25 起）B1/B1b/B10/B11 开始假红（源码没变、纯粹是测试自腐）。改为"相对今天 3 天前"。
const RECENT_ISO = iso(NOW - 3 * DAY);
const mkStore = (topics, rows, extra) => Object.assign({ topics: () => topics, allSentences: () => rows }, extra || {});
const T = (id, name) => ({ id, name });
const R = (topicId, text, srcv, createdAt) => ({ topicId, text, src: srcv, createdAt: createdAt == null ? NOW : createdAt });
const litsOf = (r) => ((r && r.items) || []).map((x) => x.lit);

if (has("scanUndepositedDb")) {
  // B1 基本：raw 主题内唯一字面量 → 报未沉淀
  {
    const topics = [T("t1", RECENT_ISO), T("t2", "MEMORY-某项目")];
    const rows = [R("t1", "- 复现用 C:\\probe\\undep-unique-777.txt", ("sessions/" + RECENT_ISO + ".md")), R("t2", "- 无关内容 xxxxxx", "knowledge/MEMORY-x.md")];
    const r = mod.scanUndepositedDb(mkStore(topics, rows), { days: 14 });
    ok(r.ok === true && r.source === "db" && litsOf(r).some((l) => l.indexOf("undep-unique-777") >= 0), "B1 DB 版命中 raw 主题内唯一字面量", JSON.stringify(litsOf(r)));
    ok(r.rawSentences === 1 && Number.isFinite(r.ms), "B1b 报告带 rawSentences 与 ms（G4）");
  }
  // B2 ★G8 鉴别：已沉淀主题里 src=sessions/ 的字面量 **不得** 报未沉淀（按 src 分类会误报）
  {
    const topics = [T("t1", RECENT_ISO), T("t2", "MEMORY-某项目")];
    const rows = [R("t1", "- 见 C:\\probe\\dup-888.txt", ("sessions/" + RECENT_ISO + ".md")), R("t2", "- 已沉淀 C:\\probe\\dup-888.txt", ("sessions/" + RECENT_ISO + ".md"))];
    const r = mod.scanUndepositedDb(mkStore(topics, rows), { days: 14 });
    ok(r.ok === true && !litsOf(r).some((l) => l.indexOf("dup-888") >= 0), "B2 G8：按主题口径判已沉淀（src=sessions/ 的已沉淀主题不误报）", JSON.stringify(litsOf(r)));
  }
  // B3 窗口：src 内日期过老 ⇒ 排除（禁 created_at 兜底）
  {
    const topics = [T("t1", RECENT_ISO)];
    const rows = [R("t1", "- 老档 C:\\probe\\old-666.txt", "sessions/2026-09-01.md", NOW)];
    const r = mod.scanUndepositedDb(mkStore(topics, rows), { days: 14 });
    ok(r.ok === true && !litsOf(r).some((l) => l.indexOf("old-666") >= 0) && r.rawSentences === 0, "B3 窗口按 src 日期判（旧档即使 created_at 新也不入）", JSON.stringify(r).slice(0, 120));
  }
  // B4 note: 用 created_at
  {
    const topics = [T("t1", "笔记·ws/abc")];
    const rows = [R("t1", "- 笔记 C:\\probe\\note-new-555.txt", "note:abc", NOW - DAY), R("t1", "- 旧笔记 C:\\probe\\note-old-444.txt", "note:abc", NOW - 30 * DAY)];
    const r = mod.scanUndepositedDb(mkStore(topics, rows), { days: 14 });
    const ls = litsOf(r);
    ok(r.ok === true && ls.some((l) => l.indexOf("note-new-555") >= 0) && !ls.some((l) => l.indexOf("note-old-444") >= 0), "B4 note: 用 created_at 判窗口", JSON.stringify(ls));
  }
  // B5 无 ISO 日期的 sessions src（真实反例：sessions/漏网补档-20260925.md）⇒ 排除
  {
    const topics = [T("t1", "日摘要明细")];
    const rows = [R("t1", "- 补档 C:\\probe\\loud-333.txt", "sessions/漏网补档-20260925.md", NOW)];
    const r = mod.scanUndepositedDb(mkStore(topics, rows), { days: 14 });
    ok(r.ok === true && !litsOf(r).some((l) => l.indexOf("loud-333") >= 0), "B5 无 ISO 日期 src 被排除（G14 反例）");
  }
  // B6 空 src ⇒ 用句子 created_at
  {
    const topics = [T("t1", "子代理对话摘要")];
    const rows = [R("t1", "- 摘要 C:\\probe\\empty-222.txt", "", NOW - DAY)];
    const r = mod.scanUndepositedDb(mkStore(topics, rows), { days: 14 });
    ok(r.ok === true && litsOf(r).some((l) => l.indexOf("empty-222") >= 0), "B6 空 src 用 created_at（运行时写入）", JSON.stringify(litsOf(r)));
  }
  // B7/B8/B9 降级三态
  {
    const topics = [T("t1", RECENT_ISO)];
    const rows = [R("t1", "- x C:\\probe\\deg-111.txt", ("sessions/" + RECENT_ISO + ".md"))];
    const r1 = mod.scanUndepositedDb(mkStore(topics, rows, { transactionDepth: () => 1 }), { days: 14 });
    ok(r1.ok === false && r1.why === "tx-depth", "B7 txDepth≠0 ⇒ 降级（G9）");
    const many = []; for (let i = 0; i < 20001; i++) many.push(T("x" + i, "其它"));
    const r2 = mod.scanUndepositedDb(mkStore(many, rows), { days: 14 });
    ok(r2.ok === false && r2.why === "too-many-topics", "B8 topics>20000 ⇒ 降级（G10）");
    const r3 = mod.scanUndepositedDb({ topics: () => topics }, { days: 14 });
    ok(r3.ok === false && r3.why === "store-unavailable", "B9 无 allSentences ⇒ 降级（G1，部署不同步不静默）");
  }
  // B10 cap 截断标记
  {
    const topics = [T("t1", RECENT_ISO)];
    const rows = [R("t1", "- a C:\\probe\\cap-1.txt\n- b C:\\probe\\cap-2.txt\n- c C:\\probe\\cap-3.txt", ("sessions/" + RECENT_ISO + ".md"))];
    const r = mod.scanUndepositedDb(mkStore(topics, rows), { days: 14, cap: 2 });
    ok(r.ok === true && r.items.length === 2 && r.truncated === true, "B10 cap 截断诚实标注（G11）");
  }
  // B11 已沉淀侧超 8MB ⇒ 降级（G5）
  {
    const topics = [T("t1", RECENT_ISO), T("t2", "MEMORY-big")];
    const rows = [R("t1", "- x C:\\probe\\big-999.txt", ("sessions/" + RECENT_ISO + ".md")), R("t2", "y".repeat(8 * 1024 * 1024 + 16), "knowledge/MEMORY-big.md")];
    const r = mod.scanUndepositedDb(mkStore(topics, rows), { days: 14 });
    ok(r.ok === false && r.why === "dep-too-large", "B11 已沉淀侧 >8MB ⇒ 降级（G5）");
  }
}

// ═══ C 账本 v2 ═══
const LEDGER = path.join(mem, ".deposit-watch.json");
const writeLedger = (items) => fs.writeFileSync(LEDGER, JSON.stringify({ at: NOW, items: items }, null, 2), "utf8");
const readLedger = () => JSON.parse(fs.readFileSync(LEDGER, "utf8")).items;

if (has("depositWatchUpdate")) {
  // C1 v1 遗留 + 单参调用：永不出账、条目不减
  {
    writeLedger({ "legacy-lit-1": NOW - 40 * DAY, "legacy-lit-2": NOW - 50 * DAY });
    for (let i = 0; i < 4; i++) mod.updateDepositWatch([]);
    const lg = readLedger();
    ok(Object.keys(lg).length === 2, "C1 v1 遗留条目单参 4 轮不出账（G15①兼容）");
  }
  // C2 fresh + aged 口径 B
  {
    writeLedger({ "aged-lit": { f: NOW - 30 * DAY, s: NOW - 30 * DAY, n: 0 } });
    const r = mod.depositWatchUpdate([{ lit: "aged-lit" }, { lit: "brand-new-lit" }], { scanOk: true, truncated: false, rawSentences: 5, storeReady: true, allowOutAccount: true });
    ok(r.fresh === 1, "C2a fresh 只算账本里没有的（brand-new-lit）", "fresh=" + r.fresh);
    ok(r.aged === 1, "C2b aged 口径 B：只算本轮 items 中 firstSeen>21 天（G3）", "aged=" + r.aged);
    ok(readLedger()["aged-lit"].n === 0 && readLedger()["aged-lit"].s > NOW - 1000, "C2c 出现的条目 lastSeen 刷新、n 归零");
  }
  // C3 出账双条件：n=2 + 距 lastSeen 8 天 ⇒ 删除
  {
    writeLedger({ "out-lit": { f: NOW - 30 * DAY, s: NOW - 8 * DAY, n: 2 } });
    mod.depositWatchUpdate([], { scanOk: true, truncated: false, rawSentences: 5, storeReady: true, allowOutAccount: true });
    ok(!readLedger()["out-lit"], "C3 出账：n>=3 且距 lastSeen>=7 天 ⇒ 删除（G7）");
  }
  // C4 出账四前置：truncated 轮不推进
  {
    writeLedger({ "keep-lit": { f: NOW - 30 * DAY, s: NOW - 8 * DAY, n: 2 } });
    mod.depositWatchUpdate([], { scanOk: true, truncated: true, rawSentences: 5, storeReady: true, allowOutAccount: true });
    ok(!!readLedger()["keep-lit"], "C4 truncated 轮不出账（G2）");
    mod.depositWatchUpdate([], { scanOk: true, truncated: false, rawSentences: 0, storeReady: true, allowOutAccount: true });
    ok(!!readLedger()["keep-lit"], "C5 rawSentences=0（无观测）不出账（G2）");
  }
  // C6 刚见过的条目：n 到 3 也不出账（7 天条件未满足）
  {
    writeLedger({ "recent-lit": { f: NOW - 30 * DAY, s: NOW - 1000, n: 2 } });
    mod.depositWatchUpdate([], { scanOk: true, truncated: false, rawSentences: 5, storeReady: true, allowOutAccount: true });
    ok(!!readLedger()["recent-lit"], "C6 距 lastSeen<7 天不出账（防手动连发误删，G7）");
  }
  // C7 软上限裁剪用归一化比较器（不再对象相减 = NaN）
  {
    const big = {};
    for (let i = 0; i < 2100; i++) big["cap-lit-" + i] = { f: NOW - (2100 - i) * 1000, s: NOW, n: 0 };
    writeLedger(big);
    const r = mod.depositWatchUpdate([], null);
    const keys = Object.keys(readLedger());
    ok(keys.length === 2000, "C7 账本 2000 软上限裁剪生效", "ledger=" + keys.length);
    ok(keys.indexOf("cap-lit-2099") >= 0 && keys.indexOf("cap-lit-0") < 0, "C7b 裁剪保最新 firstSeen（G3 比较器已修）");
  }
  // D1 G2 函数层 storeReady 参与判定（复核 P2-1）
  {
    writeLedger({ "sr-lit": { f: NOW - 30 * DAY, s: NOW - 8 * DAY, n: 2 } });
    mod.depositWatchUpdate([], { scanOk: true, truncated: false, rawSentences: 5, storeReady: false, allowOutAccount: true });
    ok(!!readLedger()["sr-lit"], "D1 storeReady=false ⇒ 不出账（G2 四前置含 storeReady）");
  }
  // D2 空 items 也推进 n（「空 items 也进账本」的行为侧证据）
  {
    writeLedger({ "adv-lit": { f: NOW - 30 * DAY, s: NOW - 8 * DAY, n: 0 } });
    mod.depositWatchUpdate([], { scanOk: true, truncated: false, rawSentences: 5, storeReady: true, allowOutAccount: true });
    const e = readLedger()["adv-lit"];
    ok(!!e && e.n === 1, "D2 空 items 观测轮 n 会推进（出账链路可达）", "n=" + (e || {}).n);
  }
  // D3 待出账项在 2000 裁剪中优先保留（复核 P2-3）
  {
    const big = {};
    for (let i = 0; i < 2100; i++) big["trim-lit-" + i] = { f: NOW - (2100 - i) * 1000, s: NOW - 8 * DAY, n: 0 };
    big["pending-out-lit"] = { f: NOW - 900 * DAY, s: NOW - 8 * DAY, n: 2 };   // 最老但待出账
    writeLedger(big);
    mod.depositWatchUpdate([], null);
    ok(!!readLedger()["pending-out-lit"], "D3 裁剪时待出账项（n>=1）优先保留（P2-3）");
  }
}

console.log("\n结果：" + pass + " PASS / " + fails.length + " FAIL" + (fails.length ? "  ⇒ " + fails.join(" | ") : ""));
process.exit(fails.length ? 1 : 0);
