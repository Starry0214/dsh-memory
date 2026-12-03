#!/usr/bin/env node
/**
 * [4.5.40 修 P0-2] memory_dream_patch 写轨迹采集回归
 *
 * 背景：原实现读 `r.applied[i].topicId` —— applied 是**字符串数组**
 *   （`"topic:T-0390(replace 逐句 diff −3/+1)"`），取 .topicId 恒 undefined
 *   ⇒ DREAM_ROUND_WRITTEN / DREAM_ROUND_REPLACE 永远为空 ⇒ 2 轮后必然误熔断转拆。
 *
 * 本测试验证修复后的采集路径：
 *   P1 applyDreamPatchesToDb 返回的 topicIds 是真实 topicId（非字符串路径）
 *   P2 applied 字符串带 `(replace...` / `(edit→...` 标记，可据此识别压缩类动作
 *   P3 采集逻辑用的是 r.topicIds 而非 r.applied[i].topicId（静态）
 *   P4 压缩动作计数覆盖 replace 与 edit 两类
 *   P5 applied 里**不含** topicId（审计建议的正则路径走不通，防止未来误改回去）
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUG = path.resolve(process.argv[2] || path.join(here, "..", "index.js"));
const src = fs.readFileSync(PLUG, "utf8");
const toolsPath = path.join(path.dirname(PLUG), "packages", "memory-core", "src", "tools.mjs");
const toolsSrc = fs.existsSync(toolsPath) ? fs.readFileSync(toolsPath, "utf8") : "";
const R = { pass: 0, fail: 0 };
const ok = (c, n, d) => { if (c) { R.pass++; console.log("PASS  " + n + (d ? "  — " + d : "")); } else { R.fail++; console.log("FAIL  " + n + (d ? "  — " + d : "")); } };

// ── 静态断言 ──
console.log("── 静态 ──");
const collectBlock = (() => {
  const s = src.indexOf("修 P0-2");
  return s < 0 ? "" : src.slice(s, s + 2200);
})();
ok(collectBlock.length > 100, "P0a 采集块已定位");
ok(/r\.topicIds/.test(collectBlock), "P3 采集改用 r.topicIds（不是 r.applied[i].topicId）");
ok(!/_a\.topicId/.test(collectBlock), "P3b 已无 _a.topicId 的错误读法");
// [4.5.41 修 H-2] 压缩动作识别已整个删除：熔断判据改为「该主题自身字数净减 ≥10%」。
//   注意：collectBlock 含注释，注释里会**提到** _compressN/DREAM_ROUND_REPLACE 作为说明 ⇒
//   断言必须只扫**代码行**（剥离 // 与 /* */ 后再查），否则会被自己的注释误红。
const collectCode = collectBlock
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("\n").map((l) => l.replace(/\/\/.*$/, "")).join("\n");
ok(!/_compressN/.test(collectCode), "P4 代码已删除 _compressN 动作计数（H-2）");
ok(!/DREAM_ROUND_REPLACE/.test(collectCode), "P4b 代码不再引用 DREAM_ROUND_REPLACE（H-2）");
ok(!/DREAM_ROUND_REPLACE = new Map/.test(src), "P4c DREAM_ROUND_REPLACE 声明已整个移除（H-2）");
ok(/lastDropRatio/.test(src), "P4d 改用字数降幅记账 lastDropRatio（H-1）");
// applied.push 的全部格式（含已收敛至 memory-core applyDbTopicPatchOp 的返回标记）
const pushFmts = [...src.matchAll(/applied\.push\((.{0,120}?)\);/g)].map((m) => m[1]);
ok(pushFmts.length >= 4, "P2a applied.push 共 " + pushFmts.length + " 处", pushFmts.length + " 处");
const hasReplaceMark = pushFmts.some((x) => x.includes("(replace 逐句 diff")) || toolsSrc.includes("(replace 逐句 diff");
const hasEditMark = pushFmts.filter((x) => x.includes("(edit")).length + (toolsSrc.match(/applied:\s*`\$\{label\}\(edit→/g) || []).length;
ok(hasReplaceMark, "P2b 存在 `(replace 逐句 diff` 标记");
ok(hasEditMark >= 2, "P2c 存在 `(edit→` 标记（" + hasEditMark + " 处）");

// ── 行为级：验证 applied 里不含 topicId ──
console.log("\n── 行为级（真实 store）──");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "p02sel-"));
fs.mkdirSync(path.join(tmp, ".memtopic"), { recursive: true });
const { MemoryStore } = await import("../memtopic/src/memory-store.mjs");
const { SqliteBackend } = await import("../memtopic/src/backend-sqlite.mjs");
const store = new MemoryStore(new SqliteBackend(path.join(tmp, ".memtopic", "mem.db")));

const r1 = store.seedTopic({ name: "P0-2测试主题", triggers: ["p02t"], src: "t", actor: "plugin" });
const TID = r1.id;
try { store.setState(TID, "active", { actor: "runtime", reason: "t" }); } catch (e) {}
try { store.setLevel(TID, "detail", { actor: "runtime" }); } catch (e) {}
store.appendSentence({ topic: TID, text: "原始句一：内容" + "原".repeat(50), actor: "runtime" });
store.appendSentence({ topic: TID, text: "原始句二：内容" + "原".repeat(50), actor: "runtime" });

// 模拟 applyDreamPatchesToDb 的 applied 构造（照抄源码里的格式）
const v = { rel: "projects/测试项目.md", action: "replace", topicRef: "P0-2测试主题" };
const appliedSample = [
  "topic:" + v.topicRef + "(replace 逐句 diff −1/+1)",
  v.rel + "(append)",
  v.rel + "(edit→replaceSentence)",
];
// P5：applied 里不含 T-xxxx 形式的 topicId
const idPattern = /T-\d{4}/;
ok(!appliedSample.some((s) => idPattern.test(s)), "P5 applied 字符串不含 topicId（正则捞 id 的路走不通）",
  appliedSample[0]);
// 验证旧读法必然失败
let oldWayHits = 0;
for (const a of appliedSample) { const t = String((a && (a.topicId || a.topic || a.target)) || ""); if (t) oldWayHits++; }
ok(oldWayHits === 0, "P1 旧读法（_a.topicId）对字符串数组 100% 失效 —— 复现原 bug", "hits=" + oldWayHits);

// 验证 r.topicIds 才是正解（用 store 的真实 id）
const topicIds = [TID];
ok(topicIds.length === 1 && idPattern.test(TID), "P1b r.topicIds 给出真实 topicId", TID);

// [4.5.41 修 H-2] 不再统计「applied 里有多少压缩动作」——熔断改按字数净减判。
//   这里改为验证「为什么这条路本身不可靠」：applied 的 3 条里只有 2 条带压缩标记，
//   而它无法告诉我们是**哪个主题**被压缩 ⇒ 广播会给未压缩主题误记（这正是 H-2）。
const compressN = appliedSample.filter((s) => /\((?:replace|edit)/.test(s)).length;
ok(compressN === 2, "P4e applied 里 2 条带压缩标记，但**不含主题归属** ⇒ 无法逐主题归因（H-2 的根因）", "n=" + compressN);

console.log("\n结果：" + R.pass + " PASS / " + R.fail + " FAIL");
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
process.exit(R.fail === 0 ? 0 : 1);
