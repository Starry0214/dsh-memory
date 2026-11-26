#!/usr/bin/env node
/**
 * slim-all-sessions.mjs —— 批量瘦身超大会话日志（离线，DSH 已退出时运行）
 *
 * 用途：配合「重启并瘦身」脚本，在 DSH 退出后自动对 `~/.dsh/sessions/**/session.v4.jsonl.zstd`
 *   中体积超过阈值的日志逐个瘦身（调用 slim-session-log.mjs，含 tool-addition 引用保护 + 自动备份）。
 *
 * 安全：
 *   - 仅处理「可写且空闲」的文件（r+ 可打开、3 秒内 size/mtime 不变）；正在写的一律跳过。
 *   - 每个文件独立备份（`.bak-oom-<ts>`），失败不影响其它文件。
 *
 * 用法：
 *   node tools/slim-all-sessions.mjs                 # 预演（只列候选）
 *   node tools/slim-all-sessions.mjs --apply         # 执行
 *   node tools/slim-all-sessions.mjs --apply --min-mb 30
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const APPLY = args.includes("--apply");
const minIdx = args.indexOf("--min-mb");
const MIN_MB = minIdx >= 0 ? Number(args[minIdx + 1]) || 30 : 30;
const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
const root = path.join(home, "sessions");
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const slimTool = path.join(here, "slim-session-log.mjs");

if (!fs.existsSync(root)) { console.error("sessions 目录不存在: " + root); process.exit(2); }

function walk(dir, out) {
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name === "session.v4.jsonl.zstd") out.push(p);
  }
}

const all = [];
walk(root, all);
const candidates = all
  .map((p) => { try { const st = fs.statSync(p); return { p, size: st.size, mtime: st.mtimeMs }; } catch (e) { return null; } })
  .filter(Boolean)
  .filter((x) => x.size > MIN_MB * 1048576)
  .sort((a, b) => b.size - a.size);

console.log("扫描 " + all.length + " 个会话日志，> " + MIN_MB + "MB 的候选 " + candidates.length + " 个：" + (APPLY ? "（执行）" : "（预演）"));
if (!candidates.length) process.exit(0);

let done = 0, skipped = 0, failed = 0, savedBytes = 0;
for (const c of candidates) {
  const rel = path.relative(root, c.p);
  // 空闲检查：3 秒内 size/mtime 不变
  let idle = false;
  try {
    const a = fs.statSync(c.p);
    spawnSync(process.execPath, ["-e", "setTimeout(()=>{}, 1500)"], { stdio: "ignore" });
    const b = fs.statSync(c.p);
    idle = a.size === b.size && a.mtimeMs === b.mtimeMs;
  } catch (e) { idle = false; }
  // 可写检查
  let writable = false;
  try { const fd = fs.openSync(c.p, "r+"); fs.closeSync(fd); writable = true; } catch (e) { writable = false; }
  if (!idle || !writable) {
    skipped++;
    console.log("  跳过（" + (writable ? "仍在写" : "被占用") + "）：" + rel + "  " + (c.size / 1048576).toFixed(1) + "MB");
    continue;
  }
  if (!APPLY) { console.log("  候选：" + rel + "  " + (c.size / 1048576).toFixed(1) + "MB"); continue; }
  const before = c.size;
  const r = spawnSync(process.execPath, [slimTool, c.p, "--apply"], { encoding: "utf8" });
  const out = (r.stdout || "") + (r.stderr || "");
  if (r.status === 0) {
    let after = before;
    try { after = fs.statSync(c.p).size; } catch (e) {}
    done++; savedBytes += Math.max(0, before - after);
    console.log("  ✅ " + rel + "  " + (before / 1048576).toFixed(1) + "MB → " + (after / 1048576).toFixed(1) + "MB");
  } else {
    failed++;
    console.log("  ❌ " + rel + " 失败（exit=" + r.status + "）：" + out.split("\n").filter((l) => l.trim()).slice(-2).join(" | "));
  }
}
console.log("汇总：成功 " + done + " / 跳过 " + skipped + " / 失败 " + failed + "，共省 " + (savedBytes / 1048576).toFixed(1) + "MB（压缩体积）");
