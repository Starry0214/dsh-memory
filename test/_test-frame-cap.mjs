// _test-frame-cap.mjs —— 帧解压闸值 + 超限帧可观测（4.5.31）
//
// 跑法：node test/_test-frame-cap.mjs
//
// 为什么有这道门（2026-11-17 事故教训）：
//   `tools/session-search.mjs` 5.2.0 给解压加了 `maxOutputLength: 64MB`，而 seeded fork 的**合法**单帧可达
//   260.4MB ⇒ 该帧被静默丢成 null，48 个 sid 内容蒸发（约 1.76GB）。同族缺陷在本文件历史上也真实发生过：
//   4.5.20 的 `catch { return null }` 把"超限"和"损坏"**吞成同一个 null**，任何超限都不可观测。
//
// 本门锁两件事：
//   ① 闸值本身是**有意义的**（不是拍脑袋）：实测 ≤8MB 日志全文件解码路径的最大合法帧 = 27.63MB ⇒ 64MB 有 2.3x 余量；
//      53 个 >64MB 的帧全部位于 >8MB 日志**头部**，而那条路径只解尾部 8MB 窗口 ⇒ 现行闸零丢失。
//   ② **万一将来有帧超限，必须可观测**（计数 + 明确告警），不能再静默丢帧。
//
// 覆盖：
//   G1 闸值常量 = 64MB（改动必须同步改本门的期望与 README 的实测依据）
//   G2 60MB 帧可正常解出（远高于实测最大 27.63MB，仍在上限内）
//   G3 **负例对照**：70MB 帧必须返回 null 且 `oversize` 计数 +1（证明"超限"被看见，而不是静默丢）
//   G4 损坏帧返回 null 且计入 `corrupt`（与"超限"区分开）
//   G5 `decodeFramesIn` 正确回报本次的 `oversizeFrames` 增量
//   G6 `frameDecodeStatReset` 清零全部计数
//   G7 `maxSeenBytes` 单调记录最大成功帧
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(here, "..");
let pass = 0;
const fails = [];
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("PASS  " + name + (detail ? "  —  " + detail : "")); }
  else { fails.push(name); console.log("FAIL  " + name + (detail ? "  —  " + detail : "")); }
}

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-framecap-"));
const MEM = path.join(TMP, "memory");
fs.mkdirSync(path.join(MEM, "knowledge"), { recursive: true });
fs.writeFileSync(path.join(MEM, "global.md"), "# g\n");
fs.writeFileSync(path.join(MEM, "index.md"), "# i\n");
fs.writeFileSync(path.join(MEM, ".monitor.json"), "{}");
process.env.DSH_HOME = TMP;
process.env.DSH_MEMORY_ROOT = MEM;
process.env.MEMTOPIC_DB = path.join(MEM, ".memtopic", "mem.db");
delete process.env.MEMTOPIC_DIR;

const mod = await import(pathToFileURL(path.join(PLUGIN, "index.js")).href);
const decompress = mod.decompressFrameAt;
const stats = mod.__frameDecodeStats;
const resetStats = mod.__frameDecodeStatReset;
const decodeFramesIn = mod.__decodeFramesIn;
const CAP = mod.__maxFrameDecodedBytes;
ok(typeof decompress === "function" && typeof resetStats === "function" && typeof decodeFramesIn === "function",
  "G0 测试钩子已导出");

// ── G1 闸值 ──
ok(CAP === 64 * 1024 * 1024, "G1 闸值 = 64MB（实测依据：全文件解码路径最大合法帧 27.63MB，余量 2.3x）", String(CAP));

// 造帧：一段高压缩率的重复文本，解压后正好 targetMB
function frameOfSize(targetMB) {
  const n = Math.round(targetMB * 1024 * 1024);
  const body = Buffer.alloc(n, 0x61);         // 'a' × n，压缩率极高
  return zlib.zstdCompressSync(body);
}

// ── G2 60MB 帧（高于实测最大，仍在上限内）──
{
  resetStats();
  const f = frameOfSize(60);
  const out = decompress(f, 0, f.length);
  ok(!!out && out.length === 60 * 1024 * 1024, "G2 60MB 帧正常解出", out ? (out.length / 1048576).toFixed(1) + "MB" : "null");
  ok(stats.ok === 1 && stats.oversize === 0, "G2b 计数 ok=1 / oversize=0", JSON.stringify({ ok: stats.ok, oversize: stats.oversize }));
  ok(stats.maxSeenBytes === 60 * 1024 * 1024, "G7 maxSeenBytes 记录最大成功帧", String(stats.maxSeenBytes));
}

// ── G3 负例对照：70MB 帧必须被判超限且**计数可见** ──
{
  resetStats();
  const f = frameOfSize(70);
  const out = decompress(f, 0, f.length);
  ok(out === null, "G3a 70MB 帧返回 null（超过 64MB 闸）");
  ok(stats.oversize === 1, "G3b 负例：超限帧被**计数**（不是静默丢弃）", "oversize=" + stats.oversize);
  ok(stats.corrupt === 0, "G3c 超限不计入 corrupt（两类失败必须可区分）", "corrupt=" + stats.corrupt);
  ok(stats.lastOversizeAt > 0, "G3d 记录超限时间戳（可追溯）");
  ok((stats.oversizeSamples || []).length === 1, "G3e 保留超限样本（offset/上限）", JSON.stringify(stats.oversizeSamples[0] || null));
}

// ── G4 损坏帧 → corrupt，不污染 oversize ──
{
  resetStats();
  const bad = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02, 0x03, 0xde, 0xad, 0xbe, 0xef]);
  const out = decompress(bad, 0, bad.length);
  ok(out === null, "G4a 损坏帧返回 null");
  ok(stats.corrupt === 1 && stats.oversize === 0, "G4b 计入 corrupt 而非 oversize", JSON.stringify({ corrupt: stats.corrupt, oversize: stats.oversize }));
}

// ── G5 decodeFramesIn 回报 oversizeFrames 增量 ──
{
  resetStats();
  const good = frameOfSize(1);
  const over = frameOfSize(70);
  const good2 = frameOfSize(1);
  const buf = Buffer.concat([good, over, good2]);
  const r = decodeFramesIn(buf, false);
  ok(r.frames === 3, "G5a 扫描到 3 帧", String(r.frames));
  ok(r.okFrames === 2, "G5b 2 帧解出（超限帧被跳过）", String(r.okFrames));
  ok(r.oversizeFrames === 1, "G5c **本次**超限帧数被回报给调用方", "oversizeFrames=" + r.oversizeFrames);
}

// ── G6 reset 清零 ──
{
  resetStats();
  ok(stats.ok === 0 && stats.oversize === 0 && stats.corrupt === 0 && stats.maxSeenBytes === 0
    && stats.lastOversizeAt === 0 && (stats.oversizeSamples || []).length === 0, "G6 reset 清零全部计数");
}

// ── G8 自定义上限参数生效（探测路径可传更小闸）──
{
  resetStats();
  const f = frameOfSize(2);
  const out = decompress(f, 0, f.length, 1024 * 1024);   // 1MB 闸
  ok(out === null && stats.oversize === 1, "G8 显式传入更小上限时同样被正确判超限并计数");
}

console.log("\n" + (fails.length ? "FAILED " + fails.length + " / " : "") + "PASS " + pass + (fails.length ? "（" + fails.join("；") + "）" : ""));
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
process.exit(fails.length ? 1 : 0);
