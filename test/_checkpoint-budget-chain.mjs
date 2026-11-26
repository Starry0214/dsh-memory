#!/usr/bin/env node
/**
 * _checkpoint-budget-chain.mjs —— [4.5.37] 检查点预算链自洽门（CRA G1/G2/G3/G4）
 *
 * 为什么需要这个门（`docs/audit/检查点预算提升_AUDIT_20261125.md` §7）：
 *   本次改动要同时改 **7 处数字**（8 个分节 cap + 总预算 + 注入槽 + R2 总收口 + 增量基线 + prompt 文案）。
 *   漏改任何一处的**事故形态都不一样**，而且都不在同一处代码里：
 *     · 漏改 ①/②  → 白提（模型按旧 cap 写）
 *     · 漏改 ③    → R2 截尾，注入头点名"以本段为准"的未决问题被切掉
 *     · 漏改 ④    → **R1 整份检查点消失**（整句让位 ⇒ 退化成「0 命中」通知，提示语还误报成"项目隔离"）
 *     · 漏改 ⑥    → 增量基线被 head 截断 ⇒ 检查点跨轮自我膨胀/内容抖动
 *     · ② 余量不足 → 删节循环复活（v4.5.34 整节蒸发老 bug）+ 指针丢失（连丢了什么都不留痕）
 *   既有测试只断言各自领域的字面量，**没有一条能把 7 处联立起来**——这就是本门存在的唯一理由。
 *
 * 四组断言：
 *   G1 单一真源：prompt 的分节预算/删序必须由常量拼接，不得再有手写 cap 串
 *   G2 算术自洽：5 条等式（E1 上界≤总预算 / E2 指针余量 / E3 R2 总收口 / E4 槽≥总预算 / E5 ⑥=槽）
 *   G3 观测面契约：monitor 的 normalize 行格式不变（否则 _checkpoint-trim-stats.mjs 会静默失配 = 假绿）
 *   G4 饱和态端到端：8 节各 cap+300 ⇒ 仍在总预算内、指针非空、无空壳
 *
 * 跑法：node test/_checkpoint-budget-chain.mjs [index.js 路径]
 * 只读：纯 import + 纯函数；不写盘、不碰真实记忆库。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const TARGET = process.argv[2] || path.join(here, "..", "index.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-budget-"));
process.env.DSH_HOME = tmp;
process.env.DSH_MEMORY_ROOT = path.join(tmp, "memory-only");

const SRC = fs.readFileSync(TARGET, "utf8");
// 负例断言必须在**剥掉行注释**的源码上做，否则会误命中历史说明性注释（真踩过）
const SRC_NOCOMMENT = SRC.replace(/^[ \t]*\/\/.*$/gm, "");

let pass = 0;
const fails = [];
const ok = (cond, name, detail) => {
  if (cond) { pass++; console.log("PASS  " + name + (detail ? "  —  " + detail : "")); }
  else { fails.push(name + (detail ? "  —  " + detail : "")); console.log("FAIL  " + name + (detail ? "  —  " + detail : "")); }
};

const mod = await import(pathToFileURL(TARGET).href);
const S8 = mod.__intentSections8;
const TB = Number(mod.__intentTotalBudget);
const SLOT = Number(mod.__intentInjectSlot);
const DEL = mod.__intentDeleteOrder;
const R2T = Number(mod.__r2TotalDefault);
const N = mod.__normalizeCheckpoint;
const CAPSUM = S8.reduce((a, s) => a + (Number(s.cap) || 0), 0);

// R2 其余三槽从源码解析（它们只在 apply 后挂到 hooks 上，静态解析更省事也更早失败）
const mSeg = SRC.match(/POST_COMPACT_REHYDRATE_BUDGET = Object\.freeze\(\{\s*checkpoint:\s*INTENT_INJECT_SLOT,\s*project:\s*(\d+),\s*profile:\s*(\d+),\s*note:\s*(\d+)/);
const PJ = mSeg ? Number(mSeg[1]) : NaN;
const PF = mSeg ? Number(mSeg[2]) : NaN;
const NT = mSeg ? Number(mSeg[3]) : NaN;

const TITLES = S8.map((s) => s.name);

// ═══ G1 单一真源 ═══
ok(Array.isArray(S8) && S8.length === 8, "G1-0 前置：读到 8 节定义", "n=" + (S8 ? S8.length : "null"));
ok(SRC.includes('INTENT_SECTIONS_8.map((s) => s.name + "≤" + s.cap + "字").join("；")'),
  "G1-1 prompt 分节预算由 INTENT_SECTIONS_8 拼接生成（单一真源）");
ok(SRC.includes("INTENT_DELETE_ORDER.join(\"→\")"),
  "G1-2 prompt 删序由 INTENT_DELETE_ORDER 拼接生成（单一真源）");
ok(SRC.includes("\"总预算\" + INTENT_TOTAL_BUDGET") || /\+ INTENT_TOTAL_BUDGET \+/.test(SRC),
  "G1-3 prompt 总预算引用 INTENT_TOTAL_BUDGET（不写死）");
// 负例：旧手写串必须彻底消失（这是"修一半留一半"的判据）
ok(!/本次目标≤\d+字；当前状态≤\d+字；下一步行动≤\d+字；关键结论≤\d+字/.test(SRC_NOCOMMENT),
  "G1-4 代码里已无手写的 8 节 cap 串（负例）");
// F5：删序文案不得再与 INTENT_DELETE_ORDER 相反
const oldDel = ["未决问题", "任务与待办", "错误与修复", "文件与代码"].join("→");
ok(!SRC_NOCOMMENT.includes(oldDel),
  "G1-5 代码里已无与 INTENT_DELETE_ORDER 相反的手写删序文案（F5 负例）", "old=" + oldDel);

// ═══ G2 算术自洽（5 条等式；唯一能拦住"只改了一半"的）═══
ok(CAPSUM + 82 <= TB, "G2-E1 Σcap+82 ≤ 总预算（否则删节循环复活）", "Σcap=" + CAPSUM + " +82=" + (CAPSUM + 82) + " TB=" + TB);
ok(TB - (CAPSUM + 82) >= 90, "G2-E2 总预算余量 ≥ 90（指针上限 88 + 2；否则 8 节填满时指针丢失、G8 留痕失效）", "余=" + (TB - (CAPSUM + 82)));
ok(Number.isFinite(SLOT) && SLOT >= TB, "G2-E4 注入槽 ≥ 总预算（否则 R1 整份检查点消失，不是截断）", "slot=" + SLOT + " TB=" + TB);
// E3 装配头：[4.5.38 修正] 225 → **375**。225 是 4.5.15 时代 Path B（verifyBeforeAct=false）旧值；
//   4.5.17+ 生产走 Path A（_ownCp），装配头实测 362~375（总头 163 + 四段段头 84/32/17/60 + 接缝 6 + 余量）。
//   回溯指针实测 55~66（`index.js` 的 `[完整检查点 N 字…memory_read T-xxxx]` 模板），取 66。
//   按旧 225 算的 8600 会在「四段满载+指针」时到 8623~8640 > 8600 ⇒ 误砍 profile 段（CRA P1-1）。
const R2_HEAD = 375, R2_PTR = 66;
ok(Number.isFinite(R2T) && R2T >= SLOT + R2_PTR + PJ + PF + NT + R2_HEAD + 8,
  "G2-E3 R2 总收口 ≥ 槽+指针66+三槽+装头375+8（四段不被砍）",
  "r2=" + R2T + " need=" + (SLOT + R2_PTR + PJ + PF + NT + R2_HEAD + 8));
ok(SRC.includes("body.slice(0, INTENT_INJECT_SLOT)"),
  "G2-E5 增量基线 = INTENT_INJECT_SLOT（E5：⑥ ≥ ②，否则基线 head 截断 ⇒ 跨轮自我膨胀）");
ok(Number.isFinite(PJ) && Number.isFinite(PF) && Number.isFinite(NT), "G2-0 前置：解析到 R2 其余三槽", "project=" + PJ + " profile=" + PF + " note=" + NT);

// ═══ G3 观测面契约 ═══
//   monitor 的 normalize 行是长期统计脚本的唯一数据源；改格式会让统计静默变成 n=0（假绿）
const mLine = SRC.match(/"normalize " \+[^;]*?trimmed=/);
ok(!!mLine || /trimmed=\$\{|trimmed=" \+/.test(SRC), "G3-1 monitor 发出 trimmed= 字段（裁剪留痕）");
ok(/empty-body=/.test(SRC), "G3-2 monitor 发出 empty-body= 字段（空壳一票否决项）");
// 与统计脚本的正则对齐（脚本在仓库根，不在插件目录）
const statPath = path.join(here, "..", "..", "_checkpoint-trim-stats.mjs");
let statOk = true, statDetail = "skip(脚本不在)";
if (fs.existsSync(statPath)) {
  const statSrc = fs.readFileSync(statPath, "utf8");
  const reM = statSrc.match(/\^normalize\\s\+\(\\S\+\)\\s\+\(\\d\+\)→\(\\d\+\)\\s\+trimmed=\(\\d\+\)/);
  const sample = "normalize abcd1234 2283→1311 trimmed=972(关键结论-415/当前状态-306) empty-body= pointer=84";
  const re = /^normalize\s+(\S+)\s+(\d+)→(\d+)\s+trimmed=(\d+)/;
  statOk = !!reM && re.test(sample);
  statDetail = "脚本正则=" + (reM ? "有" : "缺") + " 样本=" + (re.test(sample) ? "匹配" : "不匹配");
}
ok(statOk, "G3-3 统计脚本 _checkpoint-trim-stats.mjs 的 normalize 正则仍能匹配真实行（防静默失配）", statDetail);

// ═══ G4 饱和态端到端 ═══
//   8 节各写 cap+300（模型 cap 驱动的极端态）⇒ 必须仍：总长≤预算、指针非空、residual=false、无空壳
const sat = TITLES.map((n) => {
  const cap = CAPSUM && Number((S8.find((s) => s.name === n) || {}).cap) || 200;
  return "## " + n + "\n" + "S".repeat(cap + 300);
}).join("\n\n");
const nSat = N(sat, { sections: S8, totalBudget: TB, deleteOrder: DEL, sid8: "budget01" });
ok(nSat.chars <= TB, "G4-1 饱和态归一后总长 ≤ 总预算", "chars=" + nSat.chars + " TB=" + TB);
ok(typeof nSat.pointer === "string" && nSat.pointer.length > 0, "G4-2 饱和态仍保住裁剪指针（E2 的端到端验证）", "ptr.len=" + (nSat.pointer || "").length);
ok(nSat.residual === false || nSat.residual === undefined, "G4-3 residual=false（指针放得下，未被截）", "residual=" + nSat.residual);
ok(Array.isArray(nSat.trimmedSections) && nSat.trimmedSections.length === 8, "G4-4 8 节都被裁（cap 生效）", JSON.stringify(nSat.trimmedSections));
ok(Array.isArray(nSat.emptiedSections) && nSat.emptiedSections.length === 0, "G4-5 [4.5.36 硬约束] 无空壳节", JSON.stringify(nSat.emptiedSections));
ok(TITLES.every((n) => nSat.text.includes("## " + n)), "G4-6 8 节标题全在（结构不破）");

// ═══ G5 E0：上游不腰斩（4.5.38 新增，CRA 20261126 P2-1）═══
//   `compactOnce` 在 `validateMdStructure` **之前 942 行**执行输出截断。若上限 <= ②，
//   模型写出的合法长检查点会被砍掉尾节 ⇒ 缺节 ⇒ **整份丢弃**（不是截断）。这是 4.5.38 最危险的暗坑。
const mMaxOut = SRC.match(/const INTENT_MAX_OUT_CHARS = (\d+);/);
const MAXOUT = mMaxOut ? Number(mMaxOut[1]) : NaN;
ok(Number.isFinite(MAXOUT), "G5-0 前置：解析到 INTENT_MAX_OUT_CHARS", "val=" + MAXOUT);
ok(MAXOUT >= TB + 1000, "G5-E0 检查点输出上限 ≥ ②+1000（否则合法长检查点在结构校验前被腰斩）", "maxOut=" + MAXOUT + " need>=" + (TB + 1000));
// 增量基线两条路径都要用 INTENT_INJECT_SLOT（内存缓存 + 库回落）。原 4.5.37 只改了内存缓存，
// 库回落 :18278 留着 slice(0,2000) ⇒ 重启/FIFO 淘汰后自我膨胀复发（CRA 20261126 P0-2）。
const _e5Refs = (SRC_NOCOMMENT.match(/slice\(0, INTENT_INJECT_SLOT\)/g) || []).length;
ok(_e5Refs >= 2, "G5-E5b 增量基线**两条路径**都用 INTENT_INJECT_SLOT（内存 + 库回落）", "refs=" + _e5Refs);
// 只查**检查点基线相关**的残留（全库还有 2 处与检查点无关的 slice(0,2000)：粘贴噪声 / build 输出，不该误报）
const _p4cBody = (SRC_NOCOMMENT.match(/function p4cLastCheckpoint[\s\S]{0,1200}/) || [""])[0];
ok(!/slice\(0,\s*2000\)/.test(_p4cBody), "G5-E5c p4cLastCheckpoint 内无 slice(0,2000) 残留（库回落漏改的判据）",
  "found=" + (/slice\(0,\s*2000\)/.test(_p4cBody) ? "YES" : "no"));
ok(/maxOutChars:\s*INTENT_MAX_OUT_CHARS/.test(SRC),
  "G5-E0b 检查点调用点显式传 maxOutChars（不靠 tag 前缀隐式分支）");
// 观测幸存者偏差：monitorEvent 不得再被裁剪门控包住（否则只记录被裁的尾部样本 ⇒ before p50 虚高 ⇒ 误判 cap 驱动）
const _monIdx = SRC.indexOf('monitorEvent("intent", "normalize "');
const _ifIdx = SRC.lastIndexOf("if (norm.dropped.length", _monIdx);
ok(_monIdx > 0 && (_ifIdx < 0 || _monIdx < _ifIdx), "G5-OBS monitorEvent(normalize) 在裁剪门控**之外**（消除幸存者偏差）", "monIdx=" + _monIdx + " ifIdx=" + _ifIdx);
ok(/tier=2 mode=/.test(SRC), "G5-OBSb normalize 事件带 tier/mode 标记（跨版本切片 + 剥离增量模式混杂）");

// ═══ 汇总 ═══
console.log("");
console.log(`预算链自洽门（4.5.38 第2档）: PASS ${pass} / FAIL ${fails.length}`);
if (fails.length) {
  console.log("FAIL 清单：");
  for (const f of fails) console.log("  - " + f);
  process.exit(1);
}
console.log("全部通过 " + pass + "/" + pass);
