#!/usr/bin/env node
/**
 * dsh-asar-patch.mjs —— DSH 核心补丁管理器（app.asar 内改包，可回滚）
 *
 * 已登记补丁：
 *   L1  session-tools-trim  `dsh/node_modules/@deepseek-ai/dsh-session/lib/index.js`
 *       `ToolHistoryProjection.apply()` 历史 request/header 的 tools 只留工具名（保留最近 8 份完整）
 *       ⇒ 单会话常驻内存 −200~300MB。
 *   L2  subagent-menu-lazy  `dsh/node_modules/@deepseek-ai/dsh-client-ui-subagent/lib/client.js`
 *       `prepareCatalog()` 打开子代理菜单时**不再预读全部子会话投影**（每个子会话 refreshProjections
 *       会全量解码其日志；实测 3×39.3MB seeded 子会话 ⇒ host main 5.4GB）。展开分支时 `prepareLevel`
 *       仍按需刷新。
 *
 * 模式：
 *   node tools/dsh-asar-patch.mjs --list                 列出补丁与状态（只读）
 *   node tools/dsh-asar-patch.mjs                        预演（默认，只读）
 *   node tools/dsh-asar-patch.mjs --apply                直接替换 app.asar（自动备份；运行中可用 copyFileSync）
 *   node tools/dsh-asar-patch.mjs --stage                生成 app.asar.patched（供退出后 swap）
 *   node tools/dsh-asar-patch.mjs --swap                 备份并用 .patched 替换（DSH 退出后）
 *   node tools/dsh-asar-patch.mjs --revert               恢复最近一次 .bak-* 备份
 *   可选：--only L1,L2   --asar <path>
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";

const DEFAULT_ASAR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Programs", "DeepSeek Harness", "resources", "app.asar");
const args = process.argv.slice(2);
const asarIdx = args.indexOf("--asar");
const ASAR = asarIdx >= 0 ? args[asarIdx + 1] : DEFAULT_ASAR;
const onlyIdx = args.indexOf("--only");
const ONLY = onlyIdx >= 0 ? String(args[onlyIdx + 1] || "").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean) : null;
const LIST = args.includes("--list");
const APPLY = args.includes("--apply");
const STAGE = args.includes("--stage");
const SWAP = args.includes("--swap");
const REVERT = args.includes("--revert");

// ── asar 读写（与 @electron/asar 的 pickle 格式一致）──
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
    const head = Buffer.alloc(8); fs.readSync(fd, head, 0, 8, 0);
    const headerSize = head.readUInt32LE(4);
    const hdrBuf = Buffer.alloc(headerSize); fs.readSync(fd, hdrBuf, 0, headerSize, 8);
    const strLen = hdrBuf.readUInt32LE(4);
    const header = JSON.parse(hdrBuf.subarray(8, 8 + strLen).toString("utf8"));
    return { header, dataStart: 8 + headerSize, size: fs.statSync(file).size };
  } finally { fs.closeSync(fd); }
}
function walkFiles(header) {
  const out = [];
  (function walk(node, prefix) {
    for (const [k, v] of Object.entries(node.files || {})) {
      const rel = prefix ? prefix + "/" + k : k;
      if (v.files) walk(v, rel); else out.push({ rel, node: v });
    }
  })(header, "");
  return out;
}
function readEntry(fd, dataStart, node) {
  const b = Buffer.alloc(node.size);
  fs.readSync(fd, b, 0, node.size, dataStart + Number(node.offset));
  return b;
}
function sha256(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }

// ── 补丁登记 ──
const PATCHES = [
  {
    id: "L1",
    target: "dsh/node_modules/@deepseek-ai/dsh-session/lib/index.js",
    marker: "[dsh-patch L1]",
    desc: "历史 request/header 的 tools 只留工具名（保留最近 8 份完整）",
    apply(src) {
      if (src.includes(this.marker)) return src;
      const A1 = "\theaders = /* @__PURE__ */ new Map();";
      const A2 = "\t\t\tthis.headers.set(event.seq, tools);";
      if (src.split(A1).length - 1 !== 1 || src.split(A2).length - 1 !== 1) throw new Error("L1 锚点不唯一（DSH 版本可能已变）");
      let out = src.replace(A1, A1 + "\n\t/** [dsh-patch L1] 最近 8 份 header 事件（用于裁剪历史 tools 常驻）。 */\n\t_recentHeaderEvents = [];");
      out = out.replace(A2, A2 + `
			// [dsh-patch L1] 历史 request/header 的 tools schema 只保留工具名（最近 8 份保留完整），
			// 降低大会话恢复后的常驻内存（真机 287×341KB ≈ 80MB 文本 + 对象开销）。详见 tools/dsh-asar-patch.mjs
			try {
				const evs = this._recentHeaderEvents;
				evs.push(event);
				if (evs.length > 8) {
					const old = evs.shift();
					const slim = (arr) => Array.isArray(arr) ? arr.map((t) => (t && typeof t === "object" ? { name: t.name } : t)) : arr;
					if (old && old.data && old.data.header && Array.isArray(old.data.header.tools)) { try { old.data.header.tools = slim(old.data.header.tools); } catch (e0) {} }
					try { const cur = this.headers.get(old.seq); if (Array.isArray(cur)) this.headers.set(old.seq, slim(cur)); } catch (e1) {}
				}
			} catch (e2) {}`);
      return out;
    },
  },
  {
    id: "L2",
    target: "dsh/node_modules/@deepseek-ai/dsh-client-ui-subagent/lib/client.js",
    marker: "[dsh-patch L2]",
    desc: "打开子代理菜单不再预读全部子会话投影（展开时按需刷新）",
    apply(src) {
      if (src.includes(this.marker)) return src;
      const anchor = "for(const entry of parent.values.subagentCatalog??[]){if(entry.mode===`external`)continue;const state=ctx.sessions.list.getSnapshot();if(state.byId[entry.id]?.formatStatus===`migration-required`||state.projectionsBySession[entry.id]?.state===`migration-required`||state.projectionsBySession[entry.id]?.state===`error`)continue;await ctx.sessions.refreshProjections(entry.id)}";
      if (src.split(anchor).length - 1 !== 1) throw new Error("L2 锚点不唯一（DSH 版本可能已变）");
      return src.replace(anchor, "/* [dsh-patch L2] 打开子代理菜单不再预读全部子会话投影（每个子会话 refreshProjections 都要全量解码其日志；实测 3×39.3MB seeded 子会话 ⇒ host main 5.4GB）。展开分支时 prepareLevel 会按需刷新。 */");
    },
  },
];

if (!fs.existsSync(ASAR)) { console.error("asar 不存在: " + ASAR); process.exit(2); }
const resDir = path.dirname(ASAR);
const active = PATCHES.filter((p) => !ONLY || ONLY.includes(p.id));

// ── revert ──
if (REVERT) {
  const baks = fs.readdirSync(resDir).filter((n) => /^app\.asar\.bak-(slim|asar)-/.test(n)).sort();
  if (!baks.length) { console.error("没有找到 app.asar.bak-* 备份"); process.exit(3); }
  const bak = path.join(resDir, baks[baks.length - 1]);
  fs.copyFileSync(bak, ASAR);
  console.log("✅ 已回滚：" + ASAR + " ← " + bak);
  process.exit(0);
}

// ── swap ──
if (SWAP) {
  const staged = ASAR + ".patched";
  if (!fs.existsSync(staged)) { console.error("未找到 " + staged + "（先 --stage）"); process.exit(6); }
  readAsar(staged);   // 结构校验
  const bak = path.join(resDir, "app.asar.bak-asar-" + new Date().toISOString().replace(/[:.]/g, "-"));
  fs.copyFileSync(ASAR, bak);
  fs.copyFileSync(staged, ASAR);
  console.log("✅ 已替换 app.asar（备份 " + bak + "）");
  process.exit(0);
}

// ── 读取现状 ──
const { header, dataStart } = readAsar(ASAR);
const files = walkFiles(header);
const fd = fs.openSync(ASAR, "r");
const state = active.map((p) => {
  const f = files.find((x) => x.rel === p.target);
  if (!f) return { p, ok: false, why: "asar 内无目标文件" };
  const bytes = readEntry(fd, dataStart, f.node);
  const src = bytes.toString("utf8");
  return { p, f, src, bytes, patched: src.includes(p.marker) };
});
fs.closeSync(fd);

if (LIST) {
  for (const s of state) console.log("[" + s.p.id + "] " + (s.patched ? "已打补丁" : s.ok === false ? "目标缺失" : "未打") + "  " + s.p.target + "\n      " + s.p.desc);
  process.exit(0);
}

// ── 应用（内存中构造新 asar 内容）──
const newFiles = new Map();   // rel -> Buffer
let pending = 0;
for (const s of state) {
  if (s.ok === false) { console.error("❌ [" + s.p.id + "] " + s.why); process.exit(4); }
  if (s.patched) { console.log("[" + s.p.id + "] 已打补丁，跳过"); continue; }
  const out = s.p.apply(s.src);
  const outBytes = Buffer.from(out, "utf8");
  newFiles.set(s.p.target, outBytes);
  pending++;
  console.log("[" + s.p.id + "] " + s.p.target + "  " + s.bytes.length + "B → " + outBytes.length + "B");
}
if (!pending) { console.log("没有待应用的补丁"); process.exit(0); }
if (!APPLY && !STAGE) { console.log("\n（预演：未写盘。确认后加 --apply 或 --stage）"); process.exit(0); }

// 重建 asar：替换目标文件内容，其余文件按原顺序重算偏移（unpacked 保持不动）
const newHeader = JSON.parse(JSON.stringify(header));
const entries = walkFiles(newHeader);
const origMap = new Map(files.map((f) => [f.rel, f.node]));
const changed = new Map();
for (const [rel, bytes] of newFiles) {
  const e = entries.find((x) => x.rel === rel);
  e.node.size = bytes.length;
  e.node.integrity = { algorithm: "SHA256", hash: sha256(bytes), blockSize: 4194304, blocks: [sha256(bytes)] };
  changed.set(rel, bytes);
}
let off = 0;
for (const e of entries) { if (e.node.unpacked) continue; e.node.offset = String(off); off += e.node.size; }
const headerBuf = pickleString(JSON.stringify(newHeader));
const sizeBuf = Buffer.alloc(8);
sizeBuf.writeUInt32LE(4, 0); sizeBuf.writeUInt32LE(headerBuf.length, 4);
const tmp = ASAR + ".patch-tmp-" + Date.now();
const outFd = fs.openSync(tmp, "w");
try {
  fs.writeSync(outFd, sizeBuf);
  fs.writeSync(outFd, headerBuf);
  const srcFd = fs.openSync(ASAR, "r");
  try {
    for (const e of entries) {
      if (e.node.unpacked) continue;
      const bytes = changed.get(e.rel) || readEntry(srcFd, dataStart, origMap.get(e.rel));
      fs.writeSync(outFd, bytes);
    }
  } finally { fs.closeSync(srcFd); }
} finally { fs.closeSync(outFd); }

// 校验：重新解析 + 目标文件含 marker
const chk = readAsar(tmp);
const chkFiles = walkFiles(chk.header);
const cfd = fs.openSync(tmp, "r");
let okAll = chkFiles.length === files.length;
for (const [rel, bytes] of newFiles) {
  const e = chkFiles.find((x) => x.rel === rel);
  const got = readEntry(cfd, chk.dataStart, e.node);
  if (!got.equals(bytes)) { okAll = false; console.error("校验失败：" + rel + " 内容不一致"); }
}
fs.closeSync(cfd);
console.log("校验：文件数 " + chkFiles.length + "（" + (okAll ? "✓" : "✗") + "），新 asar " + (fs.statSync(tmp).size / 1048576).toFixed(1) + "MB");
if (!okAll) { fs.unlinkSync(tmp); console.error("❌ 校验失败，不替换"); process.exit(5); }

if (STAGE) {
  fs.renameSync(tmp, ASAR + ".patched");
  console.log("✅ 已生成 " + ASAR + ".patched（未替换）");
  process.exit(0);
}
const bak = path.join(resDir, "app.asar.bak-asar-" + new Date().toISOString().replace(/[:.]/g, "-"));
fs.copyFileSync(ASAR, bak);
fs.copyFileSync(tmp, ASAR);
fs.unlinkSync(tmp);
console.log("✅ 已应用。备份：" + bak);
console.log("   回滚：node tools/dsh-asar-patch.mjs --revert");
