#!/usr/bin/env node
/**
 * [4.5.44 修 ★dream 误判] doneOk / 写入轨迹 / 报告措辞 自测
 *
 * 缺陷（真机 2026-11-27 23:14 实证）：
 *   - 10 条 append + 1 条 delete 全部成功落库（audit 有记录）
 *   - 但同批另有 conflict ⇒ dbReturn.ok=false ⇒ `if (r.ok && r.wrote>0)` 门未进
 *   ⇒ LAST_DREAM_WROTE_AT 不更新 ⇒ settleDream doneOk=false
 *   ⇒ ①10 个笔记主题全部 compact-skip（笔记收敛被整批跳过）
 *     ②置 lastFailAt 2h 重试
 *     ③overlimit-track written=0（4.5.41 熔断拿不到真实写入数据）
 *     ④报告说「未通过 memory_dream_patch 写入任何文件」——与事实相反
 *
 * 本测试用**源码静态断言**验证四条修复，不依赖跑完整 dream。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUG = path.resolve(here, "..");
const src = fs.readFileSync(path.join(PLUG, "index.js"), "utf8");
const R = { pass: 0, fail: 0 };
const ok = (c, n, d) => { if (c) { R.pass++; console.log("PASS  " + n + (d ? "  — " + d : "")); } else { R.fail++; console.log("FAIL  " + n + (d ? "  — " + d : "")); } };

// ── A. LAST_DREAM_WROTE_AT 更新门：必须只看 wrote>0，不能带 ok ──
const a1 = /if \(Number\(r && r\.wrote\) > 0\) LAST_DREAM_WROTE_AT = Date\.now\(\);/.test(src);
ok(a1, "A1 LAST_DREAM_WROTE_AT 更新门只看 wrote>0（不带 r.ok）");
const a1bad = /^\s*if \(r\.ok && r\.wrote > 0\) LAST_DREAM_WROTE_AT/m.test(src);
ok(!a1bad, "A2 旧的 `r.ok && r.wrote>0` 门已移除（只查代码行，不算注释）");

// ── B. 写入轨迹采集门：同样只看 wrote>0 ──
const b1 = /if \(r && Number\(r\.wrote\) > 0\) \{/.test(src);
ok(b1, "B1 轨迹采集门只看 wrote>0（不带 r.ok）");
const b1bad = /if \(r && r\.ok && r\.wrote > 0\) \{/.test(src);
ok(!b1bad, "B2 旧的 `r && r.ok && r.wrote>0` 采集门已移除");

// ── C. topicIds 兜底解析（applied 标签正则）──
const c1 = /const _m = \/\^topic:\(T-\\d\+\)\/\.exec\(String\(_a\)\)/.test(src);
ok(c1, "C1 有 applied 标签兜底解析 `topic:(T-\\d+)`");
const c2 = /if \(!DREAM_ROUND_WRITTEN\.size\) \{/.test(src);
ok(c2, "C2 兜底仅在 topicIds 为空时触发（不覆盖已有值）");

// ── D. wroteTopics 快照：必须在 DREAM_ROUND_WRITTEN.clear() **之前** ──
const iSnap = src.indexOf("const _wroteTopicsSnap");
const iClr = src.indexOf("DREAM_ROUND_WRITTEN.clear()");
ok(iSnap > 0 && iClr > 0 && iSnap < iClr, "D1 _wroteTopicsSnap 快照在 clear() 之前", "snap@" + iSnap + " clr@" + iClr);
const d2 = /wroteTopics: _wroteTopicsSnap/.test(src);
ok(d2, "D2 patch 下发时携带 wroteTopics");

// ── E. 报告措辞分档（stopped:incomplete）──
const e1 = /dream 整合部分落盘（已写 " \+ _w \+ " 处/.test(src);
ok(e1, "E1 stopped:incomplete 有「部分落盘」分支");
const e2 = /dream 整合未落盘（未通过 memory_dream_patch 写入任何内容）/.test(src);
ok(e2, "E2 「真零落盘」措辞已改为「任何内容」而非「任何文件」");
const e3 = /_w > 0\)\s*\n?\s*\?/.test(src) || /const _w = Number\(\(patch && patch\.wroteTopics\)/.test(src);
ok(e3, "E3 措辞按 wroteTopics 分档");

// ── F. cwarn 措辞分档 ──
const f1 = /本次整合部分落盘（已写 " \+ _wroteTopicsSnap/.test(src);
ok(f1, "F1 cwarn 有「部分落盘」分支");
const f2 = /本次整合未通过 memory_dream_patch 落盘任何内容/.test(src);
ok(f2, "F2 cwarn 真零落盘措辞已改「任何内容」");

// ── G. 语义一致性：ok 仍保留严格语义（不改成部分成功）──
const g1 = /ok: conflicts\.length === 0/.test(src);
ok(g1, "G1 dbReturn.ok 仍是严格语义（未把部分成功伪装成全成功）");

// ── H. 回归：split/review 的既有 LAST_DREAM_WROTE_AT 未被破坏 ──
const h1 = (src.match(/LAST_DREAM_WROTE_AT = Date\.now\(\)/g) || []).length;
ok(h1 >= 5, "H1 split/review/patch 多处仍各自设时间戳", "共 " + h1 + " 处");

console.log("\n结果：" + R.pass + " PASS / " + R.fail + " FAIL");
process.exit(R.fail === 0 ? 0 : 1);
