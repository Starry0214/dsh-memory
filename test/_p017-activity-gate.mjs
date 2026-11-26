// _p017-activity-gate.mjs —— 4.5.17「检索积极性 P0 四条」常驻门（CRA G1/G5/G7 护栏）
//
// 跑法：node test/_p017-activity-gate.mjs [index.js 路径]
//
// 背景：CRA 审计（docs/audit/retrieval-activity-p017_AUDIT_2026-11-12.md）判定阻断，必须项：
//   G1 brief 可发现性：旧 900 预算直接 slice ⇒ 主题块被切半、被截主题不列 ID；现改「每行硬截 160 + 预算 1400 + 尾部其余主题 ID 清单」
//   G2 RT 线索可达性：旧 base md=179 + 最小后缀 7 = 186 > 180 ⇒ 线索永不出现（静态门全绿）；动态门在 _test-recall-reminder H13
//   G5 门版本化：本门放 test/ 下（不受 .gitignore `/_*.mjs` 影响），把探针固化为常驻门
//   G7 detail 归一：{query:{detail:true}} 嵌套形态也要全量（旧实现静默降级 brief）
// 本门只读：纯函数直调 + 源码静态断言；临时 HOME 在 os.tmpdir()，不碰真实 ~/.dsh/memory。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(process.argv[2] || path.join(here, "..", "index.js"));
const SRC = fs.readFileSync(PLUGIN, "utf8");
let pass = 0, fail = 0;
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("PASS  " + name + (detail ? "  — " + detail : "")); }
  else { fail++; console.log("FAIL  " + name + (detail ? "  — " + detail : "")); }
}

// 临时 HOME（import 模块初始化不读真库）
const base = path.join(os.tmpdir(), "dsh-memory-p017gate-" + Date.now());
const home = path.join(base, "home"), mem = path.join(home, "memory");
for (const d of ["knowledge", "sessions", "projects", "tools"]) fs.mkdirSync(path.join(mem, d), { recursive: true });
fs.mkdirSync(path.join(home, "profiles"), { recursive: true });
fs.writeFileSync(path.join(mem, "global.md"), "# g\n");
fs.writeFileSync(path.join(mem, "index.md"), "# i\n");
process.env.DSH_HOME = home.replace(/\\/g, "/");
process.env.DSH_MEMORY_ROOT = mem.replace(/\\/g, "/");

const mod = await import(pathToFileURL(PLUGIN).href + "?t=" + Date.now() + Math.random());
const render = mod.__topicdbRenderSearch;

// ── S 静态接线（G1/G7/子代理全量）──
ok(typeof render === "function", "S1 __topicdbRenderSearch 导出可用（行为断言可直调）", "");
ok(/const TOPICDB_SEARCH_BUDGET_BRIEF = 1400;/.test(SRC), "S2 brief 预算 1400（CRA G1：900 实测可见 ~4.5 主题）", "");
ok(/const BRIEF_LINE_CAP = 160;/.test(SRC), "S3 brief 每行硬截 160 字（G1）", "");
ok(/其余 " \+ restTopics\.length \+ " 个命中主题/.test(SRC), "S4 超预算尾部列「其余 N 个命中主题」清单（G1 可发现性）", "");
ok(/args\.query && typeof args\.query === "object" && args\.query\.detail === true/.test(SRC), "S5 detail 归一：兼容 {query:{detail:true}} 嵌套形态（G7）", "");
ok(/!isTopLevelSession\(_ag\)/.test(SRC) && /!isTopLevelSession\(_tdAg\)/.test(SRC),
  "S6 子代理/插件子代理调用强制全量（CRA 影响面：writer 质量风险）", "");

// ── B brief 可发现性（8 主题 × 300 字命中行；CRA G1 实测场景）──
if (typeof render === "function") {
  const mkTopic = (i) => ({
    id: "T-" + String(i).padStart(4, "0"), name: "测试主题" + i + "（长名字占位）", state: "active",
    sentences: 3, chars: 900, aliases: [], triggers: [], updatedAt: Date.now() - i * 1000,
  });
  const longLine = "这是一条三百字左右的长命中行，包含测试主题关键词，用来模拟真实检索命中句的长度与截断行为。".repeat(8);
  const store = {
    topics: () => Array.from({ length: 8 }, (_, i) => mkTopic(i + 1)),
    readTopic: () => ({ sentences: Array.from({ length: 3 }, () => ({ text: longLine, src: "knowledge/MEMORY-test.md" })) }),
    queryTriggerConflicts: () => ({ conflicts: [] }),
  };
  const ids = (s) => new Set(String(s).match(/T-\d{4}/g) || []);
  const brief = String(render(store, "测试主题", { brief: true, budget: 1400 }));
  const full = String(render(store, "测试主题", { brief: false }));
  ok(ids(brief).size >= 8, "B1 brief 可见主题 ID 数 = 8（含尾部其余清单；旧 900 只 ~4.5）", "ids=" + ids(brief).size);
  ok(brief.length <= 2000, "B2 brief 输出 ≤2000 字（1400 预算 + 清单/提示预留）", "len=" + brief.length);
  ok(brief.length < full.length, "B3 brief 比 detail 短（字节收益成立）", "brief=" + brief.length + " full=" + full.length);
  ok(/其余 \d+ 个命中主题/.test(brief), "B4 超预算时列「其余 N 个命中主题」清单（可发现性不降）", "");
  ok(/brief：每主题首条命中行/.test(brief) && !/输出超预算已硬截断/.test(brief), "B5 brief 提示保留且未触发硬截断", "");
  ok(/…/.test(brief), "B6 长命中行被硬截断（每行 ≤160 字）", "");
  ok(/⟪knowledge\/MEMORY-test\.md⟫/.test(brief), "B7 截断后仍保留 ⟪src⟫ 来源（溯源纪律不回归）", "");
  const fullIds = ids(full);
  ok(fullIds.size <= ids(brief).size, "B8 detail 预算 3600 下可见主题数不多于 brief（brief 可发现性不低于 detail）", "full=" + fullIds.size + " brief=" + ids(brief).size);
}

// ── D detail 路径保持 4.5.16 原行为（每主题全部命中行 ≤3）──
if (typeof render === "function") {
  const mkTopic = (i) => ({
    id: "T-" + String(i).padStart(4, "0"), name: "测试主题" + i, state: "active",
    sentences: 3, chars: 900, aliases: [], triggers: [], updatedAt: Date.now(),
  });
  const line = "包含测试主题关键词的命中行，内容足够长以便区分截断与全量。";
  const store = {
    topics: () => [mkTopic(1)],
    readTopic: () => ({ sentences: [1, 2, 3].map(() => ({ text: line, src: "k/a.md" })) }),
    queryTriggerConflicts: () => ({ conflicts: [] }),
  };
  const d = String(render(store, "测试主题", { brief: false }));
  const b = String(render(store, "测试主题", { brief: true, budget: 1400 }));
  ok((d.match(/包含测试主题关键词的命中行/g) || []).length === 3, "D1 detail 路径保留每主题 3 条命中行（4.5.16 原行为）", "");
  ok((b.match(/包含测试主题关键词的命中行/g) || []).length === 1, "D2 brief 路径每主题 1 条命中行", "");
}

console.log("");
console.log("门结果：FAIL " + fail + " / PASS " + pass);
process.exit(fail ? 1 : 0);
