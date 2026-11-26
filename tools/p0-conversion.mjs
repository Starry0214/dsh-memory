// p0-conversion.mjs —— 4.5.24 P0「检索积极性」转化率复核（快照 / 报告 双模式）
//
// 背景：4.5.24 P0 上线（2026-11-13 15:36）后要在 ~3 天回看「提醒是否真的变成了检索行为」。
//   指标口径（全部来自 `.monitor.json` 的**累计计数器**做差分，不依赖 2000 条事件环是否滚掉）：
//     · RT 覆盖率   = ΔrecallReminder / Δturns        （旧基线 ≈0.06~0.08，目标 ≥0.50）
//     · 检索转化率  = ΔmemorySearch  / ΔrecallReminder（旧基线 ≈0.06，目标 ≥0.15）
//     · 检索密度    = ΔmemorySearch  / Δturns          （旧基线：主会话 0.194 / 全量 0.376，目标 ≥0.30）
//     · A 类命中率  = Δhints.A       / Δturns          （旧 8.4% 且多为误配；P0-d 后应下降且更相关）
//
// 用法：
//   node tools/p0-conversion.mjs --snapshot [--baseline <json>]   # 记基线（部署后立刻跑一次）
//   node tools/p0-conversion.mjs [--baseline <json>] [--out <md>] # 出复核报告（计划任务里跑）
//
// 纪律：只读 `.monitor.json`，不写库、不改插件状态；报告落 docs/，纯文本输出便于计划任务捕获。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const DS_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const MEM = process.env.DSH_MEMORY_ROOT || path.join(DS_HOME, "memory");
const MONITOR = path.join(MEM, ".monitor.json");

const argv = process.argv.slice(2);
const argOf = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const MODE_SNAPSHOT = argv.includes("--snapshot");
const BASELINE = argOf("--baseline") || path.join(ROOT, "docs", "p0-baseline.json");

function readMonitor() {
  const raw = fs.readFileSync(MONITOR, "utf8");
  return JSON.parse(raw);
}
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const pad = (s, n) => { s = String(s); return s + " ".repeat(Math.max(0, n - [...s].length)); };
const pct = (v) => (Number.isFinite(v) ? (v * 100).toFixed(1) + "%" : "n/a");
const fix = (v, d = 3) => (Number.isFinite(v) ? v.toFixed(d) : "n/a");

/** 宿主进程启动时间（毫秒；拿不到返回 0）。用于判定「插件文件改过但没重启 ⇒ 跑的还是旧代码」 */
function hostStartMs() {
  try {
    const out = execFileSync("powershell", ["-NoProfile", "-Command",
      "(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Sort-Object StartTime | Select-Object -First 1).StartTime.ToUniversalTime().ToString('o')"],
      { encoding: "utf8", timeout: 20000, windowsHide: true });
    const t = Date.parse(String(out || "").trim());
    return Number.isFinite(t) ? t : 0;
  } catch (e) { return 0; }
}

/** 插件版本（.monitor.json 的 version 字段是 monitor 结构版本=1，不是插件版本 ⇒ 必须单独读 version.txt） */
function pluginVersion() {
  const cands = [
    path.join(DS_HOME, "profiles", "node_modules", "dsh-memory", "version.txt"),
    path.join(ROOT, "version.txt"),
  ];
  for (const p of cands) { try { const v = fs.readFileSync(p, "utf8").trim(); if (v) return v; } catch (e) { /* 下一个 */ } }
  return "";
}

/** 从 .monitor.json 抽一组可差分的累计量 */
function snapOf(j) {
  const totals = (j.cost && j.cost.totals) || {};
  const sessions = {};
  for (const [sid, v] of Object.entries((j.p3 && j.p3.sessions) || {})) {
    sessions[sid] = { turn: num(v && v.turn), lastActivityAt: num(v && v.lastActivityAt) };
  }
  const byDomain = {};
  for (const [k, v] of Object.entries(j.byDomain || {})) byDomain[k] = num(v);
  return {
    at: new Date().toISOString(),
    version: pluginVersion(),
    recallReminder: num(totals.recallReminder && totals.recallReminder.n),
    memorySearch: num(totals.memorySearch && totals.memorySearch.n),
    hintA: num((j.hints && j.hints.A)),
    queries: num(j.queries),
    turnsTotal: Object.values(sessions).reduce((a, s) => a + s.turn, 0),
    sessions,
    byDomain,
  };
}

function main() {
  if (!fs.existsSync(MONITOR)) {
    console.error("[P0] 找不到 .monitor.json：" + MONITOR);
    process.exit(2);
  }
  const cur = snapOf(readMonitor());

  if (MODE_SNAPSHOT) {
    fs.mkdirSync(path.dirname(BASELINE), { recursive: true });
    fs.writeFileSync(BASELINE, JSON.stringify(cur, null, 2), "utf8");
    console.log("[P0] 基线已记录：" + BASELINE);
    console.log("[P0] at=" + cur.at + " version=" + cur.version
      + " recallReminder=" + cur.recallReminder + " memorySearch=" + cur.memorySearch
      + " hintA=" + cur.hintA + " turnsTotal=" + cur.turnsTotal + " sessions=" + Object.keys(cur.sessions).length);
    return;
  }

  if (!fs.existsSync(BASELINE)) {
    console.error("[P0] 找不到基线：" + BASELINE + "（先跑 --snapshot）");
    process.exit(2);
  }
  const base = JSON.parse(fs.readFileSync(BASELINE, "utf8"));

  // ── 差分 ──
  const dRec = cur.recallReminder - num(base.recallReminder);
  const dSearch = cur.memorySearch - num(base.memorySearch);
  const dHintA = cur.hintA - num(base.hintA);
  let dTurns = 0, dNewSessions = 0, dPruned = 0;
  for (const [sid, s] of Object.entries(cur.sessions)) {
    const b = (base.sessions || {})[sid];
    if (!b) { dTurns += s.turn; dNewSessions += 1; continue; }
    dTurns += Math.max(0, s.turn - num(b.turn));
  }
  for (const sid of Object.keys(base.sessions || {})) if (!cur.sessions[sid]) dPruned += 1;

  const cov = dTurns > 0 ? dRec / dTurns : NaN;         // RT 覆盖率
  const conv = dRec > 0 ? dSearch / dRec : NaN;         // 检索转化率
  const dens = dTurns > 0 ? dSearch / dTurns : NaN;     // 检索密度
  const hintRate = dTurns > 0 ? dHintA / dTurns : NaN;  // A 类命中率

  // byDomain 增量 Top5
  const domDelta = Object.entries(cur.byDomain)
    .map(([k, v]) => [k, v - num((base.byDomain || {})[k])])
    .filter(([, d]) => d > 0).sort((a, b) => b[1] - a[1]).slice(0, 5);

  const TARGET = { cov: 0.5, conv: 0.15, dens: 0.3 };
  const verdict = (v, t) => (Number.isFinite(v) ? (v >= t ? "✅ 达标" : "⚠️ 未达标") : "n/a");

  // ── 生效性自检：插件文件是否在宿主启动之后被改过（改过但没重启 ⇒ 跑的还是旧代码，指标不能当新版本成绩）──
  const liveIdx = path.join(DS_HOME, "profiles", "node_modules", "dsh-memory", "index.js");
  let liveMtime = 0;
  try { liveMtime = fs.statSync(liveIdx).mtimeMs; } catch (e) { liveMtime = 0; }
  const hostStart = hostStartMs();
  const stale = !!(liveMtime && hostStart && liveMtime > hostStart + 60000);
  const liveInfo = "version.txt=" + cur.version
    + (liveMtime ? " · index.js 改动于 " + new Date(liveMtime).toLocaleString("zh-CN", { hour12: false }) : "")
    + (hostStart ? " · 宿主启动于 " + new Date(hostStart).toLocaleString("zh-CN", { hour12: false }) : " · 宿主启动时间未知");

  const lines = [];
  lines.push("# 4.5.24 P0 转化率复核（" + new Date().toISOString().slice(0, 10) + "）");
  lines.push("");
  lines.push("> 基线 " + base.at + "（版本 " + base.version + "）→ 现在 " + cur.at + "（版本 " + cur.version + "）");
  lines.push("> 运行态：" + liveInfo);
  if (stale) lines.push("> 🚨 **插件文件在宿主启动之后被改过 ⇒ 运行中的仍是旧代码**，下面的数字不能当新版本成绩（先重启再复核）。");
  lines.push("> 口径：全部用 `.monitor.json` 累计计数器差分，不受 2000 条事件环滚动影响。");
  lines.push("");
  lines.push("## 1. 关键指标");
  lines.push("");
  lines.push("| 指标 | 增量 | 计算 | 值 | 旧基线 | 目标 | 判定 |");
  lines.push("|---|---|---|---|---|---|---|");
  lines.push("| RT 覆盖率 | ΔrecallReminder=" + dRec + " / Δturns=" + dTurns + " | ΔRT/Δ回合 | **" + pct(cov) + "** | 6~8% | ≥50% | " + verdict(cov, TARGET.cov) + " |");
  lines.push("| 检索转化率 | ΔmemorySearch=" + dSearch + " / ΔRT=" + dRec + " | Δ检索/Δ提醒 | **" + pct(conv) + "** | 6.0% | ≥15% | " + verdict(conv, TARGET.conv) + " |");
  lines.push("| 检索密度 | ΔmemorySearch=" + dSearch + " / Δturns=" + dTurns + " | Δ检索/Δ回合 | **" + fix(dens) + "** | 0.194（主）/0.376（全） | ≥0.30 | " + verdict(dens, TARGET.dens) + " |");
  lines.push("| A 类命中率 | ΔhintA=" + dHintA + " / Δturns=" + dTurns + " | ΔA/Δ回合 | **" + pct(hintRate) + "** | 8.4%（误配为主） | 下降且更相关 | 人工抽检 |");
  lines.push("");
  lines.push("## 2. 样本量");
  lines.push("");
  lines.push("- 回合增量 Δturns = " + dTurns + "（新增会话 " + dNewSessions + " 个；基线里已消失的会话 " + dPruned + " 个）");
  if (dPruned > 0) {
    lines.push("  - ⚠️ **p3.sessions 有上限淘汰（实测 501→500）**：消失会话在窗口内新增的回合**无法观测** ⇒ Δturns 偏低 ⇒ **覆盖率/密度会被高估**。dPruned 占比越大，越要打折看 §1。");
  }
  lines.push("- 会话总数：" + Object.keys(cur.sessions).length);
  lines.push("- 累计：recallReminder=" + cur.recallReminder + " / memorySearch=" + cur.memorySearch + " / hintA=" + cur.hintA);
  lines.push("");
  lines.push("## 3. A 类命中领域增量 Top5（人工抽检相关性）");
  lines.push("");
  if (domDelta.length === 0) lines.push("- （窗口内无 A 类命中）");
  else for (const [k, d] of domDelta) lines.push("- " + k + "：+" + d);
  lines.push("");
  lines.push("## 4. 结论与下一步");
  lines.push("");
  const okAll = Number.isFinite(cov) && cov >= TARGET.cov && Number.isFinite(conv) && conv >= TARGET.conv;
  if (okAll) {
    lines.push("- 三条主指标达标 ⇒ P0 有效，可考虑 P1（step>1 条件触发 / 子代理只读提醒）。");
  } else if (!Number.isFinite(cov) || dTurns < 30) {
    lines.push("- **样本不足**（Δturns=" + dTurns + "）⇒ 结论不成立，延长观察窗口 3 天再判。");
  } else {
    lines.push("- 有指标未达标 ⇒ 先看 §1 哪条最弱：覆盖率低=提醒没发；转化低=文案/位置不对；密度低=场景本身不需要查（要看 §2 样本构成）。");
  }
  lines.push("- 若 ΔrecallReminder/Δturns 远低于 0.5：确认 4.5.24 是否真重启生效（`version.txt`=4.5.24 + monitor 里 `recall inject … kind=RT turn=1`）。");
  lines.push("");

  const md = lines.join("\n");
  const outArg = argOf("--out");
  const outPath = outArg || path.join(ROOT, "docs", "P0转化率复核-" + new Date().toISOString().slice(0, 10) + ".md");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, md, "utf8");

  // 控制台摘要（计划任务/VBS 会抓这段）
  console.log("=== 4.5.24 P0 转化率复核 ===");
  console.log("RT 覆盖率  " + pct(cov) + "  " + verdict(cov, TARGET.cov) + "  (ΔRT " + dRec + " / Δ回合 " + dTurns + ")");
  console.log("检索转化率 " + pct(conv) + "  " + verdict(conv, TARGET.conv) + "  (Δ检索 " + dSearch + " / ΔRT " + dRec + ")");
  console.log("检索密度   " + fix(dens) + "  " + verdict(dens, TARGET.dens) + "  (旧主会话 0.194 / 全量 0.376)");
  console.log("A 类命中率 " + pct(hintRate) + "  (ΔhintA " + dHintA + ")");
  console.log("运行态     " + liveInfo + (stale ? "  🚨 未重启，跑的是旧代码" : "  ✅ 已加载当前文件"));
  console.log("报告：" + outPath);
}

main();
