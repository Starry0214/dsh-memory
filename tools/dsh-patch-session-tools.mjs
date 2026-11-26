#!/usr/bin/env node
/**
 * dsh-patch-session-tools.mjs —— DSH 核心补丁 L1：历史 request/header 的 tools schema 只留工具名
 *
 * 目标（治「100MB 会话恢复后 host 常驻内存过高 / OOM」）：
 *   `@deepseek-ai/dsh-session` 的 `ToolHistoryProjection.apply()` 会把**每条** `request/header` 的
 *   `data.header.tools`（真机 341KB/条 × 287 条 ≈ 80MB 文本，解析成对象后 200–300MB）永久驻留。
 *   补丁：只保留**最近 8 份**完整 schema，更早的历史 header 的 tools 缩成 `[{name}]`。
 *   依据：真机扫描该会话 12 条 `developer/message` 的 `headerSeq` **最大回溯距离 = 0**（只引用紧邻上一份
 *   header），保留 8 份余量充足；被冻结的 baseline 数组赋值失败会被 try/catch 吞掉，不影响正确性。
 *
 * 安全性：
 *   - DSH 桌面 exe 的 fuse `EnableEmbeddedAsarIntegrityValidation = disabled`（实测 2026-11-12）⇒ 可改 asar。
 *   - 默认 **dry-run**；`--apply` 前必须 DSH 已关闭（asar 被占用无法替换）。
 *   - `--apply`：写新 asar 到临时文件 → 用 @electron/asar 重新解析校验（文件数/目标文件内容）→
 *     备份原 asar（`app.asar.bak-slim-<ts>`）→ 原子替换。
 *   - `--revert`：恢复最近一次 `.bak-slim-*`。
 *
 * 用法：
 *   node tools/dsh-patch-session-tools.mjs                 # dry-run（默认）
 *   node tools/dsh-patch-session-tools.mjs --apply         # 应用（自动备份）
 *   node tools/dsh-patch-session-tools.mjs --revert        # 回滚
 *   node tools/dsh-patch-session-tools.mjs --asar <path>   # 指定 asar 路径
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";

const DEFAULT_ASAR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "DeepSeek Harness", "resources", "app.asar");
const args = process.argv.slice(2);
const asarIdx = args.indexOf("--asar");
const ASAR = asarIdx >= 0 ? args[asarIdx + 1] : DEFAULT_ASAR;
const APPLY = args.includes("--apply");
const STAGE = args.includes("--stage");   // 只生成 app.asar.patched（不动原 asar；供「退出 DSH 后 swap」）
const SWAP = args.includes("--swap");     // 备份原 asar → 用 .patched 替换（必须在 DSH 退出后）
const REVERT = args.includes("--revert");
const TARGET_REL = "dsh/node_modules/@deepseek-ai/dsh-session/lib/index.js";
const MARKER = "[dsh-patch L1]";

// ── asar 读写（复刻 @electron/asar 的 pickle 格式）──
function pickleString(str) {
  const b = Buffer.from(str, "utf8");
  const pad = (4 - ((4 + b.length) % 4)) % 4;
  const payloadLen = 4 + b.length + pad;
  const buf = Buffer.alloc(4 + payloadLen);
  buf.writeUInt32LE(payloadLen, 0);
  buf.writeUInt32LE(b.length, 4);
  b.copy(buf, 8);
  return buf;
}
function readAsar(file) {
  const fd = fs.openSync(file, "r");
  try {
    const head = Buffer.alloc(8);
    fs.readSync(fd, head, 0, 8, 0);
    const headerSize = head.readUInt32LE(4);
    const hdrBuf = Buffer.alloc(headerSize);
    fs.readSync(fd, hdrBuf, 0, headerSize, 8);
    // headerBuf = [payloadLen u32][strLen u32][json][pad]
    const strLen = hdrBuf.readUInt32LE(4);
    const json = hdrBuf.subarray(8, 8 + strLen).toString("utf8");
    const header = JSON.parse(json);
    const dataStart = 8 + headerSize;
    const size = fs.statSync(file).size;
    return { header, dataStart, size, headerBufLen: headerSize };
  } finally {
    fs.closeSync(fd);
  }
}
function walkFiles(header) {
  const out = [];
  (function walk(node, prefix) {
    for (const [k, v] of Object.entries(node.files || {})) {
      const rel = prefix ? prefix + "/" + k : k;
      if (v.files) walk(v, rel);
      else out.push({ rel, node: v });
    }
  })(header, "");
  return out;
}
function readEntry(fd, dataStart, node) {
  const b = Buffer.alloc(node.size);
  fs.readSync(fd, b, 0, node.size, dataStart + Number(node.offset));
  return b;
}

// ── 补丁内容 ──
const ANCHOR_FIELD = "\theaders = /* @__PURE__ */ new Map();";
const FIELD_ADD = ANCHOR_FIELD + "\n\t/** [dsh-patch L1] 最近 8 份 header 事件（用于裁剪历史 tools 常驻）。 */\n\t_recentHeaderEvents = [];";
const ANCHOR_SET = "\t\t\tthis.headers.set(event.seq, tools);";
const SET_ADD = ANCHOR_SET + `
			// [dsh-patch L1] 历史 request/header 的 tools schema 只保留工具名（最近 8 份保留完整），
			// 降低大会话恢复后的常驻内存（真机 287×341KB ≈ 80MB 文本 + 对象开销）。详见 tools/dsh-patch-session-tools.mjs
			try {
				const evs = this._recentHeaderEvents;
				evs.push(event);
				if (evs.length > 8) {
					const old = evs.shift();
					const slim = (arr) => Array.isArray(arr) ? arr.map((t) => (t && typeof t === "object" ? { name: t.name } : t)) : arr;
					if (old && old.data && old.data.header && Array.isArray(old.data.header.tools)) { try { old.data.header.tools = slim(old.data.header.tools); } catch (e0) {} }
					try { const cur = this.headers.get(old.seq); if (Array.isArray(cur)) this.headers.set(old.seq, slim(cur)); } catch (e1) {}
				}
			} catch (e2) {}`;

function applyPatch(src) {
  if (src.includes(MARKER)) return { patched: src, changed: false, already: true };
  const n1 = src.split(ANCHOR_FIELD).length - 1;
  const n2 = src.split(ANCHOR_SET).length - 1;
  if (n1 !== 1 || n2 !== 1) throw new Error("补丁锚点不唯一：field=" + n1 + " set=" + n2 + "（DSH 版本可能已变，放弃）");
  let out = src.replace(ANCHOR_FIELD, FIELD_ADD);
  out = out.replace(ANCHOR_SET, SET_ADD);
  return { patched: out, changed: true, already: false };
}

// ── 主流程 ──
if (!fs.existsSync(ASAR)) { console.error("asar 不存在: " + ASAR); process.exit(2); }
const resDir = path.dirname(ASAR);

if (SWAP) {
  const staged = ASAR + ".patched";
  if (!fs.existsSync(staged)) { console.error("未找到 " + staged + "（先运行 --stage）"); process.exit(6); }
  const chk2 = readAsar(staged);
  const chkTarget2 = walkFiles(chk2.header).find((f) => f.rel === TARGET_REL);
  if (!chkTarget2) { console.error("staged asar 无效"); process.exit(7); }
  const bak = path.join(resDir, "app.asar.bak-slim-" + new Date().toISOString().replace(/[:.]/g, "-"));
  fs.copyFileSync(ASAR, bak);
  // [2026-11-12 实测] Windows 下 DSH 运行时 renameSync 覆盖被占用 asar 会 EBUSY；
  //   copyFileSync 覆盖可行（且运行中的实例只是缓存旧 header，重启后生效）。
  fs.copyFileSync(staged, ASAR);
  console.log("✅ 已替换 app.asar（备份 " + bak + "）");
  console.log("   回滚：node tools/dsh-patch-session-tools.mjs --revert");
  process.exit(0);
}

if (REVERT) {
  const baks = fs.readdirSync(resDir).filter((n) => n.startsWith("app.asar.bak-slim-")).sort();
  if (!baks.length) { console.error("没有找到 app.asar.bak-slim-* 备份"); process.exit(3); }
  const bak = path.join(resDir, baks[baks.length - 1]);
  const cur = ASAR + ".revert-tmp-" + Date.now();
  fs.copyFileSync(ASAR, cur);
  fs.copyFileSync(bak, ASAR);
  fs.unlinkSync(cur);
  console.log("✅ 已回滚：" + ASAR + " ← " + bak);
  process.exit(0);
}

const { header, dataStart, size } = readAsar(ASAR);
const files = walkFiles(header);
const target = files.find((f) => f.rel === TARGET_REL);
if (!target) { console.error("asar 内未找到 " + TARGET_REL); process.exit(4); }

const fd = fs.openSync(ASAR, "r");
const origBytes = readEntry(fd, dataStart, target.node);
fs.closeSync(fd);
const src = origBytes.toString("utf8");
console.log("asar: " + ASAR + " (" + (size / 1048576).toFixed(1) + "MB, " + files.length + " files)");
console.log("目标: " + TARGET_REL + " (" + origBytes.length + "B)");
console.log("现有标记: " + (src.includes(MARKER) ? "已打过补丁" : "未打"));

const { patched, changed, already } = applyPatch(src);
console.log("补丁后大小: " + Buffer.byteLength(patched, "utf8") + "B（+" + (Buffer.byteLength(patched, "utf8") - origBytes.length) + "B）");

const dumpIdx = args.indexOf("--dump");
if (dumpIdx >= 0) {
  const out = args[dumpIdx + 1];
  fs.writeFileSync(out, patched, "utf8");
  console.log("已导出补丁后文件: " + out);
  process.exit(0);
}
if (!APPLY && !STAGE) {
  console.log("\n（dry-run：未写盘。确认后加 --apply 或 --stage）");
  process.exit(0);
}
if (already && !changed) { console.log("已是补丁状态，无需重复应用"); process.exit(0); }

// 1) 写临时 asar（保持原 header 顺序与 unpacked 条目；仅替换目标文件内容并重算偏移）
const newHeader = JSON.parse(JSON.stringify(header));
const newTargetNode = walkFiles(newHeader).find((f) => f.rel === TARGET_REL).node;
const newBytes = Buffer.from(patched, "utf8");
const outFd = fs.openSync(ASAR + ".slim-tmp", "w");
try {
  // header 先占位（pickle 长度依赖最终 JSON，先构造 payload 偏移再回填）
  const entries = walkFiles(newHeader);
  let offset = 0;
  for (const e of entries) {
    if (e.node.unpacked) continue;
    e.node.offset = String(offset);
    offset += e.node.size;
  }
  // 目标文件替换：新内容 + 新大小 + 重算 integrity
  newTargetNode.size = newBytes.length;
  newTargetNode.offset = String(entries.find((e) => e.rel === TARGET_REL).node.offset);
  // 重新按顺序计算偏移（目标大小变了，后续文件后移）
  let off2 = 0;
  for (const e of entries) {
    if (e.node.unpacked) continue;
    e.node.offset = String(off2);
    off2 += e.node.size;
  }
  newTargetNode.integrity = {
    algorithm: "SHA256",
    hash: crypto.createHash("sha256").update(newBytes).digest("hex"),
    blockSize: 4194304,
    blocks: [crypto.createHash("sha256").update(newBytes).digest("hex")],
  };
  const headerBuf = pickleString(JSON.stringify(newHeader));
  const sizeBuf = Buffer.alloc(8);
  sizeBuf.writeUInt32LE(4, 0);
  sizeBuf.writeUInt32LE(headerBuf.length, 4);
  fs.writeSync(outFd, sizeBuf);
  fs.writeSync(outFd, headerBuf);
  // payload：按原顺序写（unpacked 跳过）；读源必须用**原始** node（偏移以原 asar 为准）
  const origMap = new Map(files.map((f) => [f.rel, f.node]));
  const srcFd = fs.openSync(ASAR, "r");
  try {
    for (const e of entries) {
      if (e.node.unpacked) continue;
      const content = e.rel === TARGET_REL ? newBytes : readEntry(srcFd, dataStart, origMap.get(e.rel));
      fs.writeSync(outFd, content);
    }
  } finally { fs.closeSync(srcFd); }
} finally { fs.closeSync(outFd); }

// 2) 校验：重新解析临时 asar（文件数 + 目标文件内容）
const chk = readAsar(ASAR + ".slim-tmp");
const chkFiles = walkFiles(chk.header);
const chkTarget = chkFiles.find((f) => f.rel === TARGET_REL);
const cfd = fs.openSync(ASAR + ".slim-tmp", "r");
const chkBytes = readEntry(cfd, chk.dataStart, chkTarget.node);
fs.closeSync(cfd);
const okCount = chkFiles.length === files.length;
const okContent = chkBytes.toString("utf8").includes(MARKER);
console.log("校验：文件数 " + chkFiles.length + (okCount ? " ✓" : " ✗") + "，目标文件含补丁 " + (okContent ? "✓" : "✗") + "，新 asar " + (fs.statSync(ASAR + ".slim-tmp").size / 1048576).toFixed(1) + "MB");
if (!okCount || !okContent) { fs.unlinkSync(ASAR + ".slim-tmp"); console.error("❌ 校验失败，不替换"); process.exit(5); }

// 3) stage 模式：只保留 .patched（供退出 DSH 后 --swap）
if (STAGE) {
  fs.renameSync(ASAR + ".slim-tmp", ASAR + ".patched");
  console.log("✅ 已生成 " + ASAR + ".patched（未替换）");
  console.log("   下一步：退出 DSH → 运行 node tools/dsh-patch-session-tools.mjs --swap → 启动 DSH");
  process.exit(0);
}
// 4) 备份 + 原子替换
const bak = path.join(resDir, "app.asar.bak-slim-" + new Date().toISOString().replace(/[:.]/g, "-"));
fs.copyFileSync(ASAR, bak);
fs.renameSync(ASAR + ".slim-tmp", ASAR);
console.log("✅ 已应用。备份: " + bak);
console.log("   回滚命令: node tools/dsh-patch-session-tools.mjs --revert");
console.log("   下一步：重启 DSH → 打开 100MB 会话 → 观察 main 进程峰值（预期 4,011MB → ~3.2GB）");
