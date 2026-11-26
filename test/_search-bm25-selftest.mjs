// _search-bm25-selftest.mjs —— 4.5.32（2026-11-24）检索打分改 BM25 + head 拆两字段 + 超限拆分点建议
//
// 跑法：node test/_search-bm25-selftest.mjs
//
// 背景（用户问题清单 P3，2026-11-24 真机实测）：
//   query「kbguid 新平台 接口 匿名检索」全库 129 个主题命中，T-0282（正文里明明有 kbguid/新平台/接口）
//   只得 7 分排第 14，被 top-8 硬截断 ⇒「记忆写进去了，但搜不到 = 等于没记」。
//   根因：旧公式是**平权计数**（head 每 token +3、正文每命中一行 +该行 token 数），没有 IDF、
//   没有长度归一 —— 47K 字大主题里「接口」出现 28 行（28 分）压过 2.7K 字主题里的稀有词「kbguid」（1 分）。
// 依据（MiMo-Code 对照，packages/opencode/src/memory/service.ts + fts-query.ts）：
//   MiMo 不维护关键词表，直接用 FTS5 bm25()（IDF + tf 饱和 + 文档长度归一），再叠加
//   「相对分数地板 0.15×top」去噪、limit 10。本门锁住同等的四条性质。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(here, "..");
let pass = 0;
const fails = [];
function ok(cond, name, detail) {
  if (cond) { pass++; console.log("PASS  " + name + (detail ? "  — " + detail : "")); }
  else { fails.push(name); console.log("FAIL  " + name + (detail ? "  —  " + detail : "")); }
}

const mod = await import(pathToFileURL(path.join(PLUGIN, "index.js")).href);
const msMod = await import(pathToFileURL(path.join(PLUGIN, "memtopic", "src", "memory-store.mjs")).href);
const bsMod = await import(pathToFileURL(path.join(PLUGIN, "memtopic", "src", "backend-sqlite.mjs")).href);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-bm25-selftest-"));

function openDb(file) {
  const be = new bsMod.SqliteBackend(file);
  return { be, store: new msMod.MemoryStore(be) };
}
function mk(store, name, trigs, sentences) {
  const r = store.seedTopic({ name, triggers: trigs, src: "test:" + name, actor: "plugin" });
  const id = r.id || (r.topic && r.topic.id);
  try { store.setState(id, "active", { actor: "runtime", reason: "t" }); } catch (e) { }
  for (const s of sentences) store.appendSentence({ topic: id, text: s, src: "test/" + name, actor: "runtime" });
  return id;
}

// ── 语料：稀有词 vs 泛词 / 长主题 vs 短主题 ────────────────────────────
const fxFile = path.join(TMP, "bm25.db");
{
  const { be, store } = openDb(fxFile);
  // 「接口」在 5 个主题里都有（df=5，泛词）；「kbguid」只有 1 个主题有（df=1，稀有词）
  mk(store, "BM25-大主题", [], Array.from({ length: 20 }, (_, i) => "接口调用说明第" + (i + 1) + "条：这是占位正文用于拉长文档长度" + "填充".repeat(20)));
  mk(store, "BM25-泛词甲", [], ["接口一", "无关内容"]);
  mk(store, "BM25-泛词乙", [], ["接口二", "无关内容"]);
  mk(store, "BM25-泛词丙", [], ["接口三", "无关内容"]);
  mk(store, "BM25-泛词丁", [], ["接口四", "无关内容"]);
  mk(store, "BM25-稀有词", [], ["kbguid 是新平台知识库的唯一标识"]);
  // 长度归一对照：两个主题各命中 1 行「排他词」，短的那个应排前面
  mk(store, "BM25-短主题", [], ["排他词只出现在这一句里"]);
  mk(store, "BM25-长主题", [], ["排他词只出现在这一句里"].concat(Array.from({ length: 12 }, (_, i) => "与目标词无关的第" + i + "段填充" + "很长".repeat(40))));
  be.close();
}

// ── A. BM25 打分性质 ────────────────────────────────────────────────
{
  const { be, store } = openDb(fxFile);
  const run = (q, n) => mod.__topicdbSearchTopics(store, q, { maxTopics: n == null ? 10 : n });

  const r1 = run("kbguid 接口");
  const first = r1.hits[0] ? r1.hits[0].topic.name : "";
  ok(first === "BM25-稀有词", "A1 IDF：稀有词命中压过泛词 × 多行（kbguid 主题排第一）",
    "top3=" + r1.hits.slice(0, 3).map((h) => h.topic.name + ":" + h.score).join(" "));

  const rare = r1.hits.find((h) => h.topic.name === "BM25-稀有词");
  const big = r1.hits.find((h) => h.topic.name === "BM25-大主题");
  ok(!!rare && !!big && rare.score > big.score, "A2 稀有词主题分 > 20 行的泛词大主题分（旧公式必然相反）",
    "rare=" + (rare && rare.score) + " big=" + (big && big.score));

  const r2 = run("排他词");
  const short = r2.hits.findIndex((h) => h.topic.name === "BM25-短主题");
  const long = r2.hits.findIndex((h) => h.topic.name === "BM25-长主题");
  ok(short >= 0 && long >= 0 && short < long, "A3 长度归一：同 1 行命中，短主题排长主题之前",
    "短=" + short + " 长=" + long + " scores=" + r2.hits.map((h) => h.topic.name + ":" + h.score).join(" "));

  const r3 = run("接口");
  const topScore = r3.hits[0] ? r3.hits[0].score : 0;
  const below = r3.hits.filter((h, i) => i > 0 && h.score < topScore * 0.15);
  ok(below.length === 0, "A4 相对地板：返回里没有低于 top×0.15 的噪音主题",
    "top=" + topScore + " n=" + r3.hits.length);

  const many = [];
  for (let i = 0; i < 15; i++) many.push("接口" + i);
  const r4 = run("接口", 10);
  ok(r4.hits.length <= 10, "A5 maxTopics 上限生效（≤10）", "n=" + r4.hits.length);

  // 回归对照：head（triggers）命中不再独占鳌头 —— 触发词权重 3×idf，仍低于稀有词正文命中
  const idA = store.resolveTopic("BM25-泛词甲").id;
  store.addTriggers(idA, ["kbguid"], { actor: "runtime" });   // 给泛词主题硬塞一个稀有 trigger
  const r5 = run("kbguid");
  const idxA = r5.hits.findIndex((h) => h.topic.id === idA);
  const idxRare = r5.hits.findIndex((h) => h.topic.name === "BM25-稀有词");
  ok(idxRare >= 0 && idxA >= 0, "A6 trigger 命中仍能进结果（head 字段没被废掉）", "rare=" + idxRare + " trig=" + idxA);
  // [4.5.32 档 1] 名字/别名 = 身份（权重 3）、triggers = 可选标签（权重 1）——名字命中必须压过"仅 trigger 命中"
  const idName = mk(store, "BM25-专属名主题", [], ["与专属名无关的正文一句"]);
  const idTrig = mk(store, "BM25-仅标签主题", ["专属名"], ["与专属名无关的正文一句"]);
  const r6 = run("专属名");
  const iName = r6.hits.findIndex((h) => h.topic.id === idName);
  const iTrig = r6.hits.findIndex((h) => h.topic.id === idTrig);
  ok(iName >= 0 && iTrig >= 0 && iName < iTrig, "A7 名字/别名命中（×3）压过仅 triggers 命中（×1）",
    "name=" + iName + " trig=" + iTrig + " " + r6.hits.map((h) => h.topic.name + ":" + h.score).join(" "));
  // [4.5.33] 会话笔记主题固定降权 ×0.6：同内容同长度下，笔记主题必须排在普通主题之后
  mk(store, "BM25-普通对照", [], ["共振词只出现在这一句里"]);
  const idNote = mk(store, "笔记·自测/abcdef12", [], ["共振词只出现在这一句里"]);
  const r7 = run("共振词");
  const iNormal = r7.hits.findIndex((h) => h.topic.name === "BM25-普通对照");
  const iNote = r7.hits.findIndex((h) => h.topic.id === idNote);
  const sN = iNormal >= 0 ? r7.hits[iNormal].score : 0, sNo = iNote >= 0 ? r7.hits[iNote].score : 0;
  ok(iNormal >= 0 && iNote >= 0 && iNormal < iNote, "A8 笔记主题（×0.6）排在同内容普通主题之后", "普通=" + iNormal + " 笔记=" + iNote + " 分=" + sN + "/" + sNo);
  ok(sNo > 0 && Math.abs(sNo / sN - 0.6) < 0.02, "A9 笔记降权比 ≈0.6（只降排序不降召回）", (sNo / sN).toFixed(3));
  be.close();
}

// ── D. 超限主题的「建议拆分点」（语义聚类，P5）────────────────────────
{
  const dFile = path.join(TMP, "split.db");
  const { be, store } = openDb(dFile);
  const ss = [];
  for (let i = 0; i < 8; i++) ss.push("kafka 消费组第" + i + "次调优记录：lag 与 rebalance 处理");
  for (let i = 0; i < 6; i++) ss.push("redis 缓存第" + i + "次踩坑：大 key 与过期策略");
  for (let i = 0; i < 6; i++) ss.push("部署流水第" + i + "条：与前面两个主题无关的杂项" + "填充".repeat(10));
  const big = mk(store, "拆分自测-大主题", [], ss);
  const sug = mod.__suggestSplitPoints(store, big, 3);
  ok(Array.isArray(sug) && sug.length >= 2, "D1 给出 ≥2 个候选拆分点", JSON.stringify(sug));
  ok(sug.some((x) => /kafka|redis/i.test(String(x.token))), "D2 候选拆分点命中有语义的主题词（kafka/redis）", JSON.stringify(sug.map((x) => x.token)));
  ok(sug.every((x) => x.sentences >= 2 && x.chars > 0), "D3 每组带句数与字符数（可直接喂 memory_split_topic）");
  // 噪音闸：路径片段/文件格式/代码常用词不进候选
  const noisy = mk(store, "拆分自测-噪音主题", [], Array.from({ length: 12 }, (_, i) => "见 docs/x" + i + ".md 与 tools/y" + i + " 以及 flag/return/note 这类词"));
  const sug2 = mod.__suggestSplitPoints(store, noisy, 3);
  ok(!sug2.some((x) => /^(docs|tools|flag|return|note|md)$/i.test(String(x.token))), "D4 噪音闸：路径片段与代码常用词被过滤", JSON.stringify(sug2.map((x) => x.token)));
  be.close();
}

fs.rmSync(TMP, { recursive: true, force: true });
console.log("\n" + (fails.length === 0 ? "全部通过 " + pass + "/" + pass : pass + " PASS / " + fails.length + " FAIL"));
if (fails.length) console.log("FAIL 清单：\n- " + fails.join("\n- "));
process.exit(fails.length ? 1 : 0);
