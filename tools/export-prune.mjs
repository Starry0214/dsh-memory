#!/usr/bin/env node
// export-prune.mjs —— `_export/` 保留清理的**人工入口**（dsh-memory 4.5.30 空间优化）
//
// 为什么需要它（审计 A · N3）：C1 的自动清理挂在 `topicDbAutoExport` 之后，首次上线会在后台
//   一次性删掉几百 MB，用户无法预览。此脚本让同一份实现可以**先 dry-run 再执行**。
//
// 用法：
//   node tools/export-prune.mjs --dry-run                     # 只列出将删什么、能省多少（默认行为）
//   node tools/export-prune.mjs --apply                       # 真删
//   node tools/export-prune.mjs --apply --keep-days 90 --keep-per-day 1
//   node tools/export-prune.mjs --apply --memory-root "C:\Users\X\.dsh\memory"
//
// 判据（与插件内 `topicDbExportPrune` **同一份实现**，本脚本只做参数整形与输出）：
//   · 只处理 `_export/<真实日期>/memory-export-HHMMSS-mmm.md`
//   · 每个日目录只留最新 keepPerDay 份（默认 1）；超龄日（> keepDays 个日目录，默认 60）只清文件
//   · **永不删目录、永不碰 .manifest.json、永不碰任何非导出命名的文件**
// 安全：--apply 前必须显式传；任何异常只报告不中断。
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const has = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };

const apply = has("--apply");
const keepDays = opt("--keep-days", null);
const keepPerDay = opt("--keep-per-day", null);
const memRoot = opt("--memory-root", process.env.DSH_MEMORY_ROOT || path.join(process.env.USERPROFILE || process.env.HOME || ".", ".dsh", "memory"));
// 插件在**模块加载期**求值 MEMORY_ROOT ⇒ 必须先设 env 再 import
process.env.DSH_MEMORY_ROOT = memRoot;
if (!process.env.DSH_HOME) process.env.DSH_HOME = path.dirname(memRoot);
if (!process.env.MEMTOPIC_DB) process.env.MEMTOPIC_DB = path.join(memRoot, ".memtopic", "mem.db");

const here = path.dirname(fileURLToPath(import.meta.url));
const indexPath = path.join(here, "..", "index.js");

let prune;
try {
  const mod = await import(pathToFileURL(indexPath).href);
  prune = mod.__topicdbExportPrune;
} catch (e) {
  console.error("✗ 无法加载插件实现：" + ((e && e.message) || e));
  process.exit(1);
}
if (typeof prune !== "function") { console.error("✗ 该插件版本未导出 __topicdbExportPrune（需 ≥ 4.5.30）"); process.exit(1); }

const opts = { dryRun: !apply };
if (keepDays != null) opts.keepDays = keepDays;
if (keepPerDay != null) opts.keepPerDay = keepPerDay;

const t0 = Date.now();
const r = prune(opts);
const mb = (n) => (Number(n || 0) / 1024 / 1024).toFixed(1);

console.log("记忆库根：" + memRoot);
console.log("模式：" + (r.dryRun ? "DRY-RUN（不落盘）" : "APPLY（真删）"));
console.log("结果：" + (r.ok ? "ok" : "失败") + (r.skipped ? "（skipped=" + r.skipped + "）" : ""));
console.log("日目录数：" + r.days + "   保留导出：" + r.keptFiles + " 份");
console.log("处理条目：" + (r.removed || []).length + " 份   可释放/已释放：" + mb(r.bytesFreed) + " MB");
if ((r.errors || []).length) {
  console.log("错误 " + r.errors.length + " 条（前 10）：");
  r.errors.slice(0, 10).forEach((x) => console.log("  ! " + x));
}
if (!apply && (r.removed || []).length) {
  console.log("\n将清理（前 20 条）：");
  r.removed.slice(0, 20).forEach((x) => console.log("  - " + x));
  if (r.removed.length > 20) console.log("  … 其余 " + (r.removed.length - 20) + " 条");
  console.log("\n确认无误后加 --apply 执行。");
}
console.log("耗时 " + (Date.now() - t0) + " ms");
process.exit(r.ok ? 0 : 2);
