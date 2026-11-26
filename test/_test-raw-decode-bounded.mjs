// _test-raw-decode-bounded.mjs —— v4.5.20 有界解码门（治 100MB 会话整份解码致 host 3.28GB OOM）
//
// 跑法：node test/_test-raw-decode-bounded.mjs [index.js 路径]
//
// 覆盖（转交件 §3 a–g）：
//   a 100KB 无 user 回合            ⇒ sessionHasRealUserTurn = false
//   b 100KB 含 turn/start           ⇒ true
//   c 大文件，turn/start 在尾部窗口  ⇒ true
//   d 大文件，turn/start 在头部窗口  ⇒ true
//   e 大文件，turn/start 在中间      ⇒ null（未知，不是 false）
//   f 大文件有界解码 RSS 增量 < 80MB
//   g 大文件 decodeSessionLog ⇒ partial:true 且 okFrames>0
//
// 夹具设计要点：
//   - 载荷用**确定性 PRNG**（LCG）生成、且保证不含 zstd magic（0x28B52FFD）——否则随机数据里的
//     伪 magic 会被 scanZstdFrames 当帧起点，decompressFrameAt 可能触发超大分配（实测 ERR_MEMORY_ALLOCATION_FAILED）。
//   - 压缩率低（PRNG 字节近似随机）⇒ 文件大小≈原始大小，能稳定越过 8MB 阈值。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(process.argv[2] || path.join(here, "..", "index.js"));
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

let pass = 0;
const fails = [];
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("PASS  " + name + (detail ? "  — " + detail : "")); }
  else { fails.push(name); console.log("FAIL  " + name + (detail ? "  — " + detail : "")); }
}

const mod = await import(pathToFileURL(PLUGIN).href);
const { sessionHasRealUserTurn, decodeSessionLog } = mod;
ok(typeof sessionHasRealUserTurn === "function", "前置：sessionHasRealUserTurn 已导出");
ok(typeof decodeSessionLog === "function", "前置：decodeSessionLog 已导出");

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-bounded-decode-"));
let seed = 0x12345678;
function prngBytes(n) {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    b[i] = (seed >>> 16) & 0xff;
  }
  return b;
}
function frameOf(obj) {
  const line = JSON.stringify(obj) + "\n";
  let f = zlib.zstdCompressSync(Buffer.from(line, "utf8"));
  // 载荷/帧内不得含伪 magic（否则会被当帧起点）
  let guard = 0;
  while (f.indexOf(MAGIC, 4) >= 0 && guard++ < 5) f = zlib.zstdCompressSync(Buffer.from(line, "utf8"));
  return f;
}
let seq = 0;
const padObj = () => ({ type: "assistant/message", seq: seq++, data: { text: prngBytes(8000).toString("base64") } });
const turnObj = () => ({ type: "turn/start", seq: seq++, data: { turn: 1 } });
const userObj = () => ({ type: "user/message", seq: seq++, data: { source: { kind: "user" }, text: "hi" } });

// 生成日志：targetPos = "head" | "tail" | "middle" | "none"
function makeLog(name, totalRawBytes, targetPos, targetObj) {
  const frames = [];
  let raw = 0;
  const padFrame = () => frameOf(padObj());
  let padCache = null;
  const getPad = () => { if (!padCache) padCache = padFrame(); return padCache; };
  const midAt = 2.5 * 1024 * 1024;   // 12MB 文件：头窗口 1MB、尾窗口 8MB（从 4MB 起）⇒ 2.5MB 在两端窗口外
  let placed = false;
  while (raw < totalRawBytes) {
    if (!placed && targetPos === "head" && frames.length === 0) { frames.push(frameOf(targetObj)); raw += targetObj.text ? 0 : 0; placed = true; continue; }
    if (!placed && targetPos === "middle" && raw >= midAt) { frames.push(frameOf(targetObj)); placed = true; continue; }
    if (!placed && targetPos === "tail" && raw >= totalRawBytes - 64 * 1024) { frames.push(frameOf(targetObj)); placed = true; continue; }
    const f = getPad();
    frames.push(f);
    raw += 8200;
  }
  if (!placed && targetPos !== "none") frames.push(frameOf(targetObj));
  const fp = path.join(TMP, name + ".zstd");
  fs.writeFileSync(fp, Buffer.concat(frames));
  return { fp, size: fs.statSync(fp).size, frames: frames.length };
}

const a = makeLog("a_100k_nouser", 100 * 1024, "none", turnObj());
ok(a.size <= 8 * 1024 * 1024, "夹具 a 体积 ≤8MB（走整份分支）", a.size + "B");
ok(sessionHasRealUserTurn(a.fp) === false, "a 100KB 无 user 回合 ⇒ false", String(sessionHasRealUserTurn(a.fp)));

const b = makeLog("b_100k_turn", 100 * 1024, "middle", turnObj());
ok(sessionHasRealUserTurn(b.fp) === true, "b 100KB 含 turn/start ⇒ true", String(sessionHasRealUserTurn(b.fp)));

const big = 12 * 1024 * 1024;
const c = makeLog("c_12m_tail", big, "tail", turnObj());
ok(c.size > 8 * 1024 * 1024, "夹具 c 体积 >8MB（走窗口分支）", c.size + "B");
ok(sessionHasRealUserTurn(c.fp) === true, "c 大文件，turn/start 在尾部 ⇒ true", String(sessionHasRealUserTurn(c.fp)));

const d = makeLog("d_12m_head", big, "head", turnObj());
ok(sessionHasRealUserTurn(d.fp) === true, "d 大文件，turn/start 在头部 ⇒ true", String(sessionHasRealUserTurn(d.fp)));

const e = makeLog("e_12m_mid", big, "middle", turnObj());
ok(sessionHasRealUserTurn(e.fp) === null, "e 大文件，turn/start 在中间（两端窗口外）⇒ null 未知", String(sessionHasRealUserTurn(e.fp)));

// f/g：有界解码行为 + RSS 增量
const t0 = process.memoryUsage().rss;
const r = decodeSessionLog(c.fp);
const deltaMB = (process.memoryUsage().rss - t0) / (1024 * 1024);
ok(r && r.partial === true, "g 大文件 decodeSessionLog ⇒ partial:true", JSON.stringify({ frames: r && r.frames, okFrames: r && r.okFrames, partial: r && r.partial }));
ok(r && r.okFrames > 0, "g2 大文件尾部窗口仍有可解帧（okFrames>0）", String(r && r.okFrames));
ok(deltaMB < 80, "f 大文件有界解码 RSS 增量 < 80MB", "delta=" + deltaMB.toFixed(1) + "MB");

// 回归：小文件整份解码语义不变
const small = makeLog("small", 50 * 1024, "middle", turnObj());
const rs = decodeSessionLog(small.fp);
ok(rs && rs.partial === false && rs.okFrames > 0 && rs.text.includes('"type":"turn/start"'), "回归 小文件整份解码（partial:false 且文本含 turn/start）", JSON.stringify({ okFrames: rs.okFrames, partial: rs.partial }));

try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) { }
console.log("\n" + (fails.length === 0 ? "全部通过 " + pass + "/" + pass : pass + " PASS / " + fails.length + " FAIL"));
if (fails.length) console.log("FAIL 清单：\n- " + fails.join("\n- "));
setTimeout(() => process.exit(fails.length ? 1 : 0), 150);
