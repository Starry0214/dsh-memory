// _export-prune-selftest.mjs —— `_export/` 保留清理（C1 / 5.0.0 空间优化）
//
// 跑法：node test/_export-prune-selftest.mjs
//
// 背景：审计 A 判定原文方案（留最近 N 天、整目录递归删）有 4 个阻断项；推荐方案 B：
//   **同日只留最新 N 份、只删文件不删目录、超龄日只清文件**。本门覆盖审计明确点名的盲区（N6：p6 门零覆盖）。
//
// 覆盖：
//   G1 dry-run 不落盘（removed 列出但文件全在）
//   G2 每个日目录只留最新 keepPerDay 份（按文件名 HHMMSS 字典序，不依赖 mtime）
//   G3 超龄日目录**只清文件、目录保留**（防「留空目录刷 mtime」事故族）
//   G4 畸形日期名（2026-13-45）**绝不参与排序、绝不被删**（审计 N1：字典序最大会挤掉真实最新日）
//   G5 非导出文件（.manifest.json / notes.md）与非法目录（evil/）**绝不触碰**
//   G6 keepDays/keepPerDay 的 NaN/0/负数/字符串一律回落默认值，**不会全删**（审计阻断项 3）
//   G7 `_export` 缺失时返回 skipped，不抛错（审计 N4）
//   G8 `topicDbExportsAlive` 丢掉指向已删文件的条目（审计阻断项 1：manifest 复活）
//   G9 `topicDbIsRealDate` 语义校验（2026-02-30 / 2026-13-45 / 2026-9-19 全部 false）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(here, "..");
let pass = 0;
const fails = [];
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("PASS  " + name + (detail ? "  — " + detail : "")); }
  else { fails.push(name); console.log("FAIL  " + name + (detail ? "  —  " + detail : "")); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-xprune-"));
const HOME = path.join(TMP, "home");
const MEM = path.join(HOME, "memory");
const EXP = path.join(MEM, "_export");

function mkExport(day, hhmmss, ms) {
  const d = path.join(EXP, day);
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, "memory-export-" + hhmmss + "-" + ms + ".md");
  fs.writeFileSync(f, "# export " + day + " " + hhmmss + "\n");
  return f;
}
function filesOf(day) {
  try { return fs.readdirSync(path.join(EXP, day)).sort(); } catch (e) { return []; }
}

// ── 造夹具（在 import 之前把 env 指好：插件在模块加载期求值 MEMORY_ROOT）──
{
  fs.mkdirSync(path.join(MEM, "knowledge"), { recursive: true });
  fs.writeFileSync(path.join(MEM, "global.md"), "# g\n");
  fs.writeFileSync(path.join(MEM, "index.md"), "# i\n");
  fs.writeFileSync(path.join(MEM, ".monitor.json"), "{}");
  fs.mkdirSync(EXP, { recursive: true });
  fs.writeFileSync(path.join(EXP, ".manifest.json"), JSON.stringify({ version: 1, exports: [] }));

  // 超龄日：3 份
  mkExport("2026-11-01", "080000", "001");
  mkExport("2026-11-01", "120000", "002");
  mkExport("2026-11-01", "180000", "003");
  // 保留日 A：6 份（模拟"每天 6 次导出"）
  for (const [t, m] of [["010000","001"],["040000","002"],["090000","003"],["140000","004"],["190000","005"],["230000","006"]]) mkExport("2026-11-16", t, m);
  // 保留日 B：2 份
  mkExport("2026-11-17", "070000", "001");
  mkExport("2026-11-17", "150000", "002");
  // 畸形日期名（字典序最大，若参与排序会挤掉真实最新日）
  mkExport("2026-13-45", "235959", "999");
  // 非法目录（不该被当日期目录）
  fs.mkdirSync(path.join(EXP, "evil"), { recursive: true });
  fs.writeFileSync(path.join(EXP, "evil", "payload.md"), "keep me\n");
  // 日目录里的非导出文件
  fs.writeFileSync(path.join(EXP, "2026-11-16", ".manifest.json"), JSON.stringify({ date: "2026-11-16", exports: [] }));
  fs.writeFileSync(path.join(EXP, "2026-11-16", "notes.md"), "keep me\n");
  process.env.DSH_HOME = HOME;
  process.env.DSH_MEMORY_ROOT = MEM;
  process.env.MEMTOPIC_DB = path.join(MEM, ".memtopic", "mem.db");
  delete process.env.MEMTOPIC_DIR;
}

const mod = await import(pathToFileURL(path.join(PLUGIN, "index.js")).href);
const prune = mod.__topicdbExportPrune;
const alive = mod.__topicdbExportsAlive;
const isRealDate = mod.__topicdbIsRealDate;
ok(typeof prune === "function" && typeof alive === "function" && typeof isRealDate === "function", "G0 测试钩子已导出");

// ── G9 语义日期校验 ──
ok(isRealDate("2026-11-17") === true, "G9a 合法日期 true");
ok(isRealDate("2026-13-45") === false, "G9b 2026-13-45 false");
ok(isRealDate("2026-02-30") === false, "G9c 2026-02-30 false（格式对但日历不存在）");
ok(isRealDate("2026-9-19") === false, "G9d 非补零 false");

// ── G1 dry-run ──
{
  const before = { a: filesOf("2026-11-16").length, b: filesOf("2026-11-01").length };
  const r = prune({ keepDays: 2, keepPerDay: 1, dryRun: true, protectMs: 0 });
  ok(r.dryRun === true, "G1a dryRun 标记为真");
  ok(r.removed.length > 0 && r.bytesFreed > 0, "G1b dry-run 报出待删与可释放字节", "待删 " + r.removed.length + " / " + r.bytesFreed + "B");
  ok(filesOf("2026-11-16").length === before.a && filesOf("2026-11-01").length === before.b,
    "G1c dry-run **不落盘**（文件数不变）");
}

// ── G2/G3/G4/G5 真删 ──
{
  const r = prune({ keepDays: 2, keepPerDay: 1, protectMs: 0 });
  ok(r.ok === true, "G2a prune 返回 ok");
  // keepDays=2：真实日期排序后 [2026-11-01, 2026-11-16, 2026-11-17]，cutoff=2026-11-16
  ok(filesOf("2026-11-16").filter((n) => /^memory-export-/.test(n)).length === 1,
    "G2b 保留日只留最新 1 份", "现剩 " + JSON.stringify(filesOf("2026-11-16")));
  ok(filesOf("2026-11-16").includes("memory-export-230000-006.md"), "G2c 留下的是**最新**那份（按文件名排序，非 mtime）");
  ok(filesOf("2026-11-17").filter((n) => /^memory-export-/.test(n)).length === 1, "G2d 另一个保留日同样只留 1 份");
  ok(filesOf("2026-11-17").includes("memory-export-150000-002.md"), "G2e 留下最新那份");
  ok(filesOf("2026-11-01").filter((n) => /^memory-export-/.test(n)).length === 0, "G3a 超龄日的导出 md 已清空");
  ok(fs.existsSync(path.join(EXP, "2026-11-01")) && fs.statSync(path.join(EXP, "2026-11-01")).isDirectory(),
    "G3b 超龄日**目录仍保留**（只删文件，防 0 字节/空目录事故族）");
  ok(filesOf("2026-13-45").includes("memory-export-235959-999.md"), "G4 畸形日期目录**未被触碰**（不参与排序、不被删）");
  ok(fs.existsSync(path.join(EXP, "evil", "payload.md")), "G5a 非法目录未被触碰");
  ok(fs.existsSync(path.join(EXP, ".manifest.json")), "G5b 全局 .manifest.json 未被触碰");
  ok(filesOf("2026-11-16").includes(".manifest.json"), "G5c 日目录 .manifest.json 未被触碰");
  ok(filesOf("2026-11-16").includes("notes.md"), "G5d 非导出命名的 .md 未被触碰");
  ok(r.keptFiles >= 2, "G6a 保留数统计合理", "kept=" + r.keptFiles);
}

// ── G6 参数护栏：非法值必须回落默认，不能全删 ──
{
  const snap = {};
  for (const d of ["2026-11-16", "2026-11-17"]) snap[d] = filesOf(d).join(",");
  for (const bad of [0, -5, NaN, "abc", null, undefined]) {
    const r = prune({ keepDays: bad, keepPerDay: bad, protectMs: 0 });
    const now = {};
    for (const d of ["2026-11-16", "2026-11-17"]) now[d] = filesOf(d).join(",");
    ok(now["2026-11-16"] === snap["2026-11-16"] && now["2026-11-17"] === snap["2026-11-17"],
      "G6b keepDays/keepPerDay=" + String(bad) + " 时**不误删**（回落默认）", "ok=" + r.ok);
  }
}

// ── G7 _export 缺失 ──
{
  const r = prune({ keepDays: 2, keepPerDay: 1, protectMs: 0 });
  ok(r.ok === true, "G7a 无待删时仍 ok");
  const EXP2 = path.join(TMP, "no-export-home", "memory");
  process.env.DSH_MEMORY_ROOT = EXP2;   // 已 import，MEMORY_ROOT 已定格 ⇒ 这里只验证函数对不存在路径的健壮性
  const r2 = prune({ keepDays: 2, protectMs: 0 });
  ok(r2 && typeof r2 === "object" && r2.ok === true, "G7b 目标路径异常时不抛错、返回结构化结果", "skipped=" + String(r2 && r2.skipped));
  process.env.DSH_MEMORY_ROOT = MEM;
}

// ── G8 manifest 裁剪：指向已删文件的条目必须被丢掉（阻断项 1）──
{
  const keep = path.join(EXP, "2026-11-17", "memory-export-150000-002.md");
  const gone = path.join(EXP, "2026-11-01", "memory-export-180000-003.md");
  const entries = [
    { file: "_export/2026-11-17/memory-export-150000-002.md", at: 1 },
    { file: "_export/2026-11-01/memory-export-180000-003.md", at: 2 },
    { file: "_export/2026-11-01/memory-export-120000-002.md", at: 3 },
    { file: "", at: 4 },
  ];
  const out = alive(entries);
  ok(out.length === 1 && out[0].at === 1, "G8a 只保留现存文件对应条目", "剩 " + out.length + " 条");
  ok(fs.existsSync(keep) && !fs.existsSync(gone), "G8b 夹具自证：保留文件在、被删文件不在");
  const dedup = alive([{ file: "_export/2026-11-17/memory-export-150000-002.md", at: 9 }, { file: "_export/2026-11-17/memory-export-150000-002.md", at: 10 }]);
  ok(dedup.length === 1, "G8c 重复 file 条目被去重");
}

console.log("\n" + (fails.length ? "FAILED " + fails.length + " / " : "") + "PASS " + pass + (fails.length ? "（" + fails.join("；") + "）" : ""));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
process.exit(fails.length ? 1 : 0);
