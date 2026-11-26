#!/usr/bin/env node
/**
 * slim-session-log.mjs —— 会话日志瘦身（一次性离线工具，治「100MB 会话恢复时 host OOM」）
 *
 * 背景（2026-11-12 实测）：
 *   - 会话 session-1b736c53（徕卡）日志 101.76MB；解压后 297.6MB / 99,432 事件。
 *   - 体积 Top：assistant/message 139.9MB(47%)、request/header 79.8MB(26.8%，其中 header.tools 341KB/条 × 284)、
 *     tool/result 24.9MB、tool/call 13.5MB。
 *   - DSH 恢复该会话时把整份日志解码进内存（叠加插件注入）⇒ host main 峰值 4,011MB，
 *     22:34 与 21:02 两次 `FATAL ERROR: CALL_AND_RETRY_LAST ... heap out of memory`（GC 3073.9MB 只回收 0.3MB）。
 *   - 瘦身目标：只删「对回放无意义的大字段」，**保留全部事件与 seq 顺序** ⇒ 会话可正常打开，恢复峰值大幅下降。
 *
 * 处理规则（默认）：
 *   1) `request/header` 的 `data.header.tools`：只保留 `[{name}]`（工具名，回放/展示够用）—— 省 ~80MB。
 *   2) `--strip-reasoning`：`assistant/message` 里的 reasoning 块置空（省更多；默认关闭，避免破坏回放语义）。
 *
 * 用法：
 *   node tools/slim-session-log.mjs <session.v4.jsonl.zstd 路径>                 # 预演（不写盘）
 *   node tools/slim-session-log.mjs <path> --apply                               # 应用（自动备份原文件）
 *   node tools/slim-session-log.mjs <path> --apply --strip-reasoning             # 额外清 reasoning
 *   node tools/slim-session-log.mjs <path> --out <新文件>                        # 写到指定新文件（不动原文件）
 *
 * 安全：
 *   - 默认**预演**；`--apply` 前必须 DSH 已关闭（宿主持有日志 append 句柄，边写边读会损坏）。
 *   - 应用时：写临时文件 → 逐帧回读校验（事件数/seq 集合/类型计数一致）→ 备份原文件 → 原子替换。
 *   - 原文件备份为 `<原名>.bak-oom-<时间戳>`；校验失败则不动原文件。
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const args = process.argv.slice(2);
// 注意：Windows 工作区目录名可能以 "--" 开头（如 `--E-~5DE5...--`）⇒ 不能按前缀判参数
const FLAGS = new Set(["--apply", "--strip-reasoning", "--out"]);
let target = "";
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (FLAGS.has(a)) { if (a === "--out") i++; continue; }
  if (!target) target = a;
}
if (!target) {
  console.error("用法：node tools/slim-session-log.mjs <session.v4.jsonl.zstd> [--apply] [--strip-reasoning] [--out <path>]");
  process.exit(2);
}
const apply = args.includes("--apply");
const stripReasoning = args.includes("--strip-reasoning");
const outIdx = args.indexOf("--out");
const outPath = outIdx >= 0 ? args[outIdx + 1] : "";

function scanFrames(buf) {
  const out = [];
  for (let i = 0; i + 3 < buf.length; i++) {
    if (buf[i] === MAGIC[0] && buf[i + 1] === MAGIC[1] && buf[i + 2] === MAGIC[2] && buf[i + 3] === MAGIC[3]) out.push(i);
  }
  return out;
}
function decodeFile(file) {
  const buf = fs.readFileSync(file);
  const offs = scanFrames(buf);
  const lines = [];
  let okFrames = 0;
  for (let i = 0; i < offs.length; i++) {
    const end = i + 1 < offs.length ? offs[i + 1] : buf.length;
    try {
      const b = zlib.zstdDecompressSync(buf.subarray(offs[i], end));
      okFrames++;
      const s = b.toString("utf8");
      for (const ln of s.split("\n")) if (ln.trim()) lines.push(ln);
    } catch (e) { /* 坏帧跳过 */ }
  }
  return { buf, frames: offs.length, okFrames, lines };
}

const src = decodeFile(target);
console.log("原文件: " + target);
console.log("  大小 " + (fs.statSync(target).size / 1048576).toFixed(2) + "MB, 帧 " + src.frames + ", 可解帧 " + src.okFrames + ", 事件行 " + src.lines.length);

// [修复 2026-11-12] 先扫描被 `developer/message` tool-addition 引用的 headerSeq：
//   这些 header 的 tools 定义**必须保留完整**（description/parameters），否则加载会报
//   `SessionFormatError: ... requires a complete tool definition in headerSeq N`（真机踩到）。
const protectedSeqs = new Set();
{
  const headersSeen = new Map();
  for (const ln of src.lines) {
    let o = null; try { o = JSON.parse(ln); } catch (e) { continue; }
    if (o.type === "request/header") headersSeen.set(o.seq, true);
    else if (o.type === "developer/message") {
      const hs = o.data && o.data.headerSeq;
      if (hs === undefined) continue;
      for (const b of (o.data.message && o.data.message.content) || []) if (b && b.type === "tool-addition") protectedSeqs.add(hs);
    }
  }
  console.log("  受保护 headerSeq（被 tool-addition 引用）=" + protectedSeqs.size);
}
const stats = { headerTools: 0, headerToolsBytes: 0, reasoningBlocks: 0, reasoningBytes: 0, protectedHeaders: 0 };
const outLines = [];
let headerSeen = 0;
const totalHeaders = (() => { let n = 0; for (const ln of src.lines) { try { if (JSON.parse(ln).type === "request/header") n++; } catch (e) {} } return n; })();
for (const ln of src.lines) {
  let o = null;
  try { o = JSON.parse(ln); } catch (e) { outLines.push(ln); continue; }
  try {
    if (o.type === "request/header" && o.data && o.data.header && Array.isArray(o.data.header.tools)) {
      headerSeen += 1;
      const isProtected = protectedSeqs.has(o.seq) || headerSeen > totalHeaders - 8;
      if (isProtected) { stats.protectedHeaders += 1; outLines.push(JSON.stringify(o)); continue; }
      const before = Buffer.byteLength(JSON.stringify(o.data.header.tools), "utf8");
      const slim = o.data.header.tools.map((t) => (t && typeof t === "object" ? { name: t.name } : t));
      o.data.header.tools = slim;
      stats.headerTools += 1;
      stats.headerToolsBytes += Math.max(0, before - Buffer.byteLength(JSON.stringify(slim), "utf8"));
    }
    if (stripReasoning && o.type === "assistant/message") {
      const blocks = (o.data && o.data.message && o.data.message.content) || (o.data && o.data.content) || [];
      for (const b of blocks) {
        if (b && (b.type === "reasoning" || b.type === "reasoning-delta") && b.text) {
          stats.reasoningBytes += Buffer.byteLength(String(b.text), "utf8");
          stats.reasoningBlocks += 1;
          b.text = "";
        }
      }
    }
    outLines.push(JSON.stringify(o));
  } catch (e) { outLines.push(ln); }
}

// 重新压帧（一事件一帧，与宿主格式一致）
const frames = outLines.map((ln) => zlib.zstdCompressSync(Buffer.from(ln + "\n", "utf8")));
const outBuf = Buffer.concat(frames);
console.log("瘦身预演：");
console.log("  request/header 命中 " + stats.headerTools + " 条，tools 省 " + (stats.headerToolsBytes / 1048576).toFixed(2) + "MB");
if (stripReasoning) console.log("  reasoning 块 " + stats.reasoningBlocks + " 个，省 " + (stats.reasoningBytes / 1048576).toFixed(2) + "MB");
console.log("  新文件预计 " + (outBuf.length / 1048576).toFixed(2) + "MB（原 " + (src.buf.length / 1048576).toFixed(2) + "MB）");

// 回读校验：事件数 / seq 集合 / 类型计数
function fingerprint(lines) {
  const seqs = new Set();
  const types = {};
  for (const ln of lines) {
    try { const o = JSON.parse(ln); if (o.seq !== undefined) seqs.add(String(o.seq)); types[o.type] = (types[o.type] || 0) + 1; } catch (e) {}
  }
  return { n: lines.length, seqs, types };
}
const fpOld = fingerprint(src.lines);
const fpNew = fingerprint(outLines);
let seqMismatch = 0;
for (const s of fpOld.seqs) if (!fpNew.seqs.has(s)) seqMismatch++;
const typeMismatch = Object.keys(fpOld.types).filter((t) => fpOld.types[t] !== fpNew.types[t]);
console.log("  校验：事件 " + fpOld.n + "→" + fpNew.n + "，seq 缺失 " + seqMismatch + "，类型计数不一致 " + typeMismatch.length + " 类");
// [修复 2026-11-12] 引用完整性校验：每条 tool-addition 必须仍能找到「定义完整」的工具
{
  const headersFull = new Map();
  let addRefs = 0, missingDef = 0, incomplete = 0;
  for (const ln of outLines) {
    let o = null; try { o = JSON.parse(ln); } catch (e) { continue; }
    if (o.type === "request/header") headersFull.set(o.seq, (o.data.header && o.data.header.tools) || []);
    else if (o.type === "developer/message") {
      const hs = o.data && o.data.headerSeq;
      if (hs === undefined) continue;
      for (const b of (o.data.message && o.data.message.content) || []) {
        if (!b || b.type !== "tool-addition") continue;
        addRefs++;
        const defs = headersFull.get(hs) || [];
        const d = defs.find((t) => t && t.name === b.toolName);
        if (!d) missingDef++;
        else if (typeof d.description !== "string" || !d.parameters) incomplete++;
      }
    }
  }
  console.log("  引用校验：tool-addition=" + addRefs + " 缺定义=" + missingDef + " 定义不完整=" + incomplete);
  if (missingDef > 0 || incomplete > 0) { console.error("❌ 引用完整性校验失败：不写盘（会破坏会话加载）"); process.exit(3); }
}
if (fpOld.n !== fpNew.n || seqMismatch > 0 || typeMismatch.length > 0) {
  console.error("❌ 校验失败：不写盘（避免破坏会话）");
  process.exit(3);
}

if (!apply && !outPath) {
  console.log("\n（预演模式：未写盘。确认无误后加 --apply 或 --out <路径>）");
  process.exit(0);
}

const dest = outPath || target;
const tmp = dest + ".slim-tmp-" + Date.now();
fs.writeFileSync(tmp, outBuf);
// 回读新文件再校验一次
const re = decodeFile(tmp);
const fpRe = fingerprint(re.lines);
if (fpRe.n !== fpOld.n || fpRe.seqs.size !== fpNew.seqs.size) {
  fs.unlinkSync(tmp);
  console.error("❌ 新文件回读校验失败（事件数/seq 不一致）：不替换原文件");
  process.exit(4);
}
if (!outPath) {
  const bak = target + ".bak-oom-" + new Date().toISOString().replace(/[:.]/g, "-");
  fs.copyFileSync(target, bak);
  fs.renameSync(tmp, target);
  console.log("✅ 已替换：" + target + "（备份 " + bak + "，新大小 " + (outBuf.length / 1048576).toFixed(2) + "MB）");
} else {
  fs.renameSync(tmp, outPath);
  console.log("✅ 已写出：" + outPath + "（新大小 " + (outBuf.length / 1048576).toFixed(2) + "MB）");
}
