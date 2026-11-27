#!/usr/bin/env node
/**
 * [4.5.39 超限治理 V2 · 阶段2] 排队分层 + 渲染文案 + 滞留轮次 自测
 *
 * 覆盖：
 *   Q1  剔除 dormant+detail（开关开）
 *   Q2  开关关 ⇒ 逐字回退旧口径（含 dormant detail、按 chars 降序）
 *   Q3  active+main 恒排 active+detail 之前（危害分层）
 *   Q4  score 计算：tierBucket*100 + ratio + ageBonus
 *   Q5  老化加权：stuckRounds 多的能轮转进前列
 *   Q6  ratio2Fused 判据：ratio>2 且 ratio2Rounds>=2
 *   Q7  读路径不写 meta（连续调用 3 次 stuckRounds 不变）
 *   Q8  bumpOverLimitTracks：被渲染但没动 ⇒ stuckRounds+1
 *   Q9  bumpOverLimitTracks：本轮写过 ⇒ stuckRounds 归零
 *   Q10 bumpOverLimitTracks：ratio>2 且 replace=0 ⇒ ratio2Rounds+1；有 replace ⇒ 归零
 *   Q11 渲染文案：含 sentence_ids 指引（开关开）
 *   Q12 渲染文案：开关关 ⇒ 含 sentence_texts（旧文案）
 *   Q13 渲染文案：ratio2Fused ⇒ 含「熔断转拆」
 *   Q14 渲染文案：project 节点 ⇒ 含 memory_move_sentences 下沉指引
 *   Q15 渲染文案：轻度超限（≤1%）⇒ 含「优先删/精简 1~2 句」
 *   Q16 卫生 prompt：含「保底 1 席」且不再有 >40000 硬编码
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(process.argv[2] || path.join(here, "..", "index.js"));
const src = fs.readFileSync(PLUGIN, "utf8");

const R = { pass: 0, fail: 0 };
const ok = (c, n, d) => {
  if (c) { R.pass++; console.log("PASS  " + n + (d ? "  — " + d : "")); }
  else { R.fail++; console.log("FAIL  " + n + (d ? "  — " + d : "")); }
};

// ── 静态断言（源码级）──
console.log("── 静态断言 ──");
ok(/const OVERLIMIT_CFG = Object\.freeze\(\{[\s\S]{0,400}?maxAct:\s*2[\s\S]{0,400}?ageBonusPerRound:\s*0\.50[\s\S]{0,400}?ageBonusCap:\s*4\.00[\s\S]{0,400}?convergeStuckLimit:\s*2/.test(src),
  "S1 OVERLIMIT_CFG 常量齐备（maxAct/ageBonusPerRound 0.50/ageBonusCap 4.00/convergeStuckLimit）");
ok(/const INDEX_ROLLOVER_LIMIT = 190000;/.test(src), "S2 INDEX_ROLLOVER_LIMIT = 190000");
ok(/overlimitGovV2:\s*true/.test(src) && /splitBySentenceIds:\s*true/.test(src) && /indexAutoRollover:\s*true/.test(src),
  "S3 三个 PLUGIN_CFG 开关默认 true");
ok(/if \(typeof cfg\.overlimitGovV2 !== "boolean"\)/.test(src) && /if \(typeof cfg\.splitBySentenceIds !== "boolean"\)/.test(src) && /if \(typeof cfg\.indexAutoRollover !== "boolean"\)/.test(src),
  "S4 normalizeCfg 三个开关布尔归一");
ok(/function readOverLimitTrack\(/.test(src) && /function bumpOverLimitTracks\(/.test(src),
  "S5 readOverLimitTrack / bumpOverLimitTracks 已定义");
// 读路径不写 meta：readOverLimitTrack 体内不得出现 _metaSet
const _rotBody = src.slice(src.indexOf("function readOverLimitTrack("), src.indexOf("function bumpOverLimitTracks("));
ok(_rotBody.indexOf("_metaSet") < 0, "S6 readOverLimitTrack 体内无 _metaSet（读路径不写）");
ok(/bumpOverLimitTracks\(TOPICDB\.store, _snapOL, DREAM_ROUND_WRITTEN\)/.test(src),
  "S7 settleDream 已接线 bumpOverLimitTracks（传 act/rest 快照，4.5.41 起不再传 REPLACE 计数）");
ok(!/DREAM_ROUND_REPLACE = new Map/.test(src), "S7b DREAM_ROUND_REPLACE 已删除（H-2）");
ok(/lastDropRatio/.test(src), "S7c 记账改为按字数降幅 lastDropRatio（H-1）");
ok(/DREAM_LAST_RENDERED_OVERLIMIT = \{[\s\S]{0,300}?act: overTopics\.slice\(0, OVERLIMIT_CFG\.maxAct\)[\s\S]{0,300}?rest: overTopics\.slice\(OVERLIMIT_CFG\.maxAct\)/.test(src),
  "S8 buildDreamPromptLibrary 抓取 act+rest 双份快照（P0-1）");
// 卫生 prompt：保底席位 + 无 >40000 硬编码
ok(src.indexOf("【保底 1 席 · 超限主题】") >= 0, "S9 卫生 prompt 含「保底 1 席」");
ok(!/【例外优先】超限（>40000 字符）/.test(src), "S10 卫生 prompt 已删除 >40000 硬编码的旧 Priority 0");

// ── 纯函数级：按行号切片抽取（花括号配平会被字符串/正则干扰，改用「到下一个顶层 function/export」）──
const SRC_LINES = src.split("\n");
function extractFunc(name) {
  const startLine = SRC_LINES.findIndex((l) => l.startsWith("function " + name + "("));
  if (startLine < 0) return null;
  // 从 startLine 往下找到「顶格 }」即函数结束
  let endLine = -1;
  for (let i = startLine + 1; i < SRC_LINES.length; i++) {
    if (/^\}$/.test(SRC_LINES[i])) { endLine = i; break; }
  }
  if (endLine < 0) return null;
  return SRC_LINES.slice(startLine, endLine + 1).join("\n");
}
// OVERLIMIT_TRACK_KEY 是 const 箭头函数，单独抽
const trackKeyLine = SRC_LINES.find((l) => l.startsWith("const OVERLIMIT_TRACK_KEY ="));
const OVERLIMIT_TRACK_KEY = eval(trackKeyLine.replace(/^const OVERLIMIT_TRACK_KEY =/, "").replace(/;$/, ""));

// 构造最小沙箱：只注入被依赖的常量与桩函数
const sandbox = {
  PROJECT_CHAR_HARD: 9000,
  DETAIL_TOPIC_CHAR_LIMIT: 40000,
  INDEX_TOPIC_CHAR_LIMIT: 200000,
  INDEX_TOPIC_NAME_RE: /(?:精确)?字面量索引|记忆索引/,
  OVERLIMIT_CFG: { maxAct: 2, ageBonusPerRound: 0.35, ageBonusCap: 1.40, convergeStuckLimit: 2 },
  OVERLIMIT_TRACK_KEY,
  PLUGIN_CFG: { overlimitGovV2: true, splitBySentenceIds: true, indexAutoRollover: true },
  isNoteTopicName: (n) => /^笔记·/.test(String(n || "")),
  topicDbLevelMap: () => null,
  monitorEvent: () => {},
  _metaStore: new Map(),
};

// ★ 关键：buildFn 在调用时对依赖做快照 ⇒ 每次改 sandbox 后必须 rebuild
let F = null;
const rebuild = () => {
  const names = Object.keys(sandbox);
  const body = `
    ${extractFunc("readOverLimitTrack")}
    ${extractFunc("bumpOverLimitTracks")}
    ${extractFunc("listOverLimitTopicsFromDb")}
    return { readOverLimitTrack, bumpOverLimitTracks, listOverLimitTopicsFromDb };
  `;
  F = new Function(...names, body)(...names.map((k) => sandbox[k]));
};

const mkStore = (topics) => ({
  topics: () => topics,
  readTopic: (id) => ({ sentences: (topics.find((t) => t.id === id) || {})._sents || [] }),
  _metaGet: (k) => sandbox._metaStore.get(k) || null,
  _metaSet: (k, v) => { sandbox._metaStore.set(k, v); },
});

const buildFnOld = null; // 已由 rebuild() 取代

// 造主题：_sents 为单位句子（每条 100 字）
const mkTopic = (id, name, state, level, nSents) => ({
  id, name, state, _level: level,
  _sents: Array.from({ length: nSents }, (_, i) => ({ text: "x".repeat(100), id: id + "-" + i })),
});
const topics = [
  mkTopic("T-1", "active主主题超限", "active", "project", 100),      // 10000 字 > 9000 main
  mkTopic("T-2", "active明细超限", "active", "detail", 500),         // 50000 > 40000 detail
  mkTopic("T-3", "dormant明细超限", "dormant", "detail", 500),       // 应被剔除
  mkTopic("T-4", "active明细轻度", "active", "detail", 401),         // 40100，ratio=1.0025
  mkTopic("T-5", "小主题", "active", "detail", 50),                  // 不超限
];
sandbox.topicDbLevelMap = () => new Map(topics.map((t) => [t.id, t._level]));
const store = mkStore(topics);
rebuild();   // ★ 依赖快照必须重建

// ── Q1 剔除 dormant+detail ──
console.log("\n── 排队逻辑 ──");
sandbox._metaStore.clear();
const q1 = F.listOverLimitTopicsFromDb(store, { limit: 9000, excludeNotes: true });
ok(!q1.some((x) => x.topicId === "T-3"), "Q1 剔除 dormant+detail", q1.map((x) => x.topicId).join(","));

// ── Q2 开关关 ⇒ 旧口径 ──
const q2 = F.listOverLimitTopicsFromDb(store, { limit: 9000, excludeNotes: true, overlimitGovV2: false });
ok(q2.some((x) => x.topicId === "T-3"), "Q2a 开关关 ⇒ dormant+detail 回来", q2.map((x) => x.topicId).join(","));
const q2chars = q2.map((x) => x.chars);
ok(JSON.stringify(q2chars) === JSON.stringify([...q2chars].sort((a, b) => b - a)), "Q2b 开关关 ⇒ 按 chars 严格降序", q2chars.join(","));

// ── Q3 危害分层 ──
const q1ids = q1.map((x) => x.topicId);
ok(q1ids.indexOf("T-1") < q1ids.indexOf("T-2"), "Q3 active+main 排在 active+detail 之前", q1ids.join(" > "));

// ── Q4 score ──
const t1 = q1.find((x) => x.topicId === "T-1");
ok(t1.tierBucket === 3 && t1.score >= 300, "Q4a active+main tierBucket=3", "bucket=" + t1.tierBucket + " score=" + t1.score);
const t2 = q1.find((x) => x.topicId === "T-2");
ok(t2.tierBucket === 2, "Q4b active+detail tierBucket=2", "bucket=" + t2.tierBucket);

// ── Q5 老化加权轮转 ──
sandbox._metaStore.clear();
sandbox._metaStore.set("overlimit.track:T-4", JSON.stringify({ stuckRounds: 4, ratio2Rounds: 0 }));
sandbox._metaStore.set("overlimit.track:T-2", JSON.stringify({ stuckRounds: 0, ratio2Rounds: 0 }));
const q5 = F.listOverLimitTopicsFromDb(store, { limit: 9000, excludeNotes: true });
const t4 = q5.find((x) => x.topicId === "T-4");
ok(t4.stuckRounds === 4 && t4.score >= 200 + 1.0 + 1.4, "Q5a 老化加分封顶 1.40", "stuck=" + t4.stuckRounds + " score=" + t4.score);
const idxT4 = q5.findIndex((x) => x.topicId === "T-4"), idxT2 = q5.findIndex((x) => x.topicId === "T-2");
ok(idxT4 < idxT2, "Q5b 滞留 4 轮的 T-4 反超 T-2（同桶内轮转成功）", "T-4@" + idxT4 + " T-2@" + idxT2);

// ── Q6 ratio2Fused ──
sandbox._metaStore.clear();
// T-2: ratio = 50000/40000 = 1.25 ⇒ 不满足 >2。造一个 ratio>2 的：200000/40000=5
topics.push(mkTopic("T-6", "高倍超限", "active", "detail", 900)); // 90000/40000 = 2.25
sandbox.topicDbLevelMap = () => new Map(topics.map((t) => [t.id, t._level]));
sandbox._metaStore.set("overlimit.track:T-6", JSON.stringify({ stuckRounds: 3, ratio2Rounds: 2 }));
rebuild();   // ★ 新主题已加入 ⇒ 重建依赖快照
const q6 = F.listOverLimitTopicsFromDb(store, { limit: 9000, excludeNotes: true });
const t6 = q6.find((x) => x.topicId === "T-6");
ok(t6 && t6.ratio > 2 && t6.ratio2Fused === true, "Q6 ratio>2 且 ratio2Rounds>=2 ⇒ ratio2Fused", "ratio=" + (t6 && t6.ratio) + " fused=" + (t6 && t6.ratio2Fused));

// ── Q7 读路径不写 meta ──
sandbox._metaStore.clear();
sandbox._metaStore.set("overlimit.track:T-1", JSON.stringify({ stuckRounds: 1, ratio2Rounds: 0 }));
const before7 = sandbox._metaStore.get("overlimit.track:T-1");
F.listOverLimitTopicsFromDb(store, { limit: 9000, excludeNotes: true });
F.listOverLimitTopicsFromDb(store, { limit: 9000, excludeNotes: true });
F.listOverLimitTopicsFromDb(store, { limit: 9000, excludeNotes: true });
const after7 = sandbox._metaStore.get("overlimit.track:T-1");
ok(before7 === after7, "Q7 连调 3 次读路径 stuckRounds 不变（不写 meta）", String(after7));

// ── Q8/Q9/Q10 bumpOverLimitTracks ──
sandbox._metaStore.clear();
sandbox._metaStore.set("overlimit.track:T-1", JSON.stringify({ stuckRounds: 2, ratio2Rounds: 1 }));
// [4.5.40] bumpOverLimitTracks 新增依赖 topicLiveChars（收敛判定改用实时字数）⇒ 沙箱必须注入
sandbox.topicLiveChars = (st, id) => {
  const t = topics.find((x) => x.id === id);
  return t ? (t._sents || []).reduce((n, s) => n + String(s.text || "").length, 0) : 0;
};
// ── Q8/Q9/Q10 [4.5.40 重写] bumpOverLimitTracks 的 act/rest 语义 ──
// 修 P0-1 后的关键语义：act（本轮已给机会）⇒ stuck 归零；rest（本轮仍在等）⇒ stuck +1。
// 旧断言按「被渲染但没动 ⇒ +1」写，那正是 P0-1 的原 bug（把加分加给头部），必须改掉。
sandbox._metaStore.clear();
sandbox._metaStore.set("overlimit.track:T-1", JSON.stringify({ stuckRounds: 2, ratio2Rounds: 1 }));
sandbox._metaStore.set("overlimit.track:T-4", JSON.stringify({ stuckRounds: 0, ratio2Rounds: 0 }));
rebuild();
const snapQ8 = {
  act: [{ topicId: "T-1", chars: 12000, limit: 9000, ratio: 1.33 }],
  rest: [{ topicId: "T-4", chars: 40100, limit: 40000, ratio: 1.00 }],
};
F.bumpOverLimitTracks(store, snapQ8, new Set());
const t8act = JSON.parse(sandbox._metaStore.get("overlimit.track:T-1"));
const t8rest = JSON.parse(sandbox._metaStore.get("overlimit.track:T-4"));
ok(t8act.stuckRounds === 0, "Q8a act（本轮已给机会）⇒ stuckRounds 归零（P0-1 核心）", "stuck=" + t8act.stuckRounds);
ok(t8rest.stuckRounds === 1, "Q8b rest（本轮仍在等）⇒ stuckRounds +1（老化加分唯一来源）", "stuck=" + t8rest.stuckRounds);

// Q8c：连续 3 轮 rest ⇒ stuck 累加到 3，且 ageBonus 达到 1.5（> 旧 cap 1.40）
F.bumpOverLimitTracks(store, snapQ8, new Set());
F.bumpOverLimitTracks(store, snapQ8, new Set());
const t8c = JSON.parse(sandbox._metaStore.get("overlimit.track:T-4"));
ok(t8c.stuckRounds === 3, "Q8c rest 连续 3 轮 ⇒ stuckRounds 累加到 3", "stuck=" + t8c.stuckRounds);

// Q9：act 写过 ⇒ stuck 仍归零（收敛口径走实时字数）
sandbox._metaStore.set("overlimit.track:T-1", JSON.stringify({ stuckRounds: 5, ratio2Rounds: 0 }));
F.bumpOverLimitTracks(store, snapQ8, new Set(["T-1"]));
const t9 = JSON.parse(sandbox._metaStore.get("overlimit.track:T-1"));
ok(t9.stuckRounds === 0, "Q9 act 本轮写过 ⇒ stuckRounds 归零", "stuck=" + t9.stuckRounds);

// Q10 [4.5.41 重写] 熔断判据改为「字数实质下降 ≥10%」而不是「有没有 replace 动作」
sandbox._metaStore.clear();
sandbox._metaStore.set("overlimit.track:T-6", JSON.stringify({ stuckRounds: 1, ratio2Rounds: 0 }));
rebuild();
// Q10a：ratio>2、字数几乎没降（90 字 / 90000 = 0.1%）⇒ 累加熔断
F.bumpOverLimitTracks(store, { act: [{ topicId: "T-6", chars: 90000, limit: 40000, ratio: 2.25 }], rest: [] }, new Set());
const t10a = JSON.parse(sandbox._metaStore.get("overlimit.track:T-6"));
ok(t10a.ratio2Rounds === 1, "Q10a ratio>2 且字数未实质下降 ⇒ ratio2Rounds+1（H-1）", "r2=" + t10a.ratio2Rounds + " drop=" + t10a.lastDropRatio);
// Q10b：字数实质下降 ≥10% ⇒ 归零（即使没到 limit）
const before10b = sandbox._metaStore.get("overlimit.track:T-6");
sandbox.topicLiveChars = () => 80000;   // 90000 → 80000 = 11.1% 降幅
rebuild();
F.bumpOverLimitTracks(store, { act: [{ topicId: "T-6", chars: 90000, limit: 40000, ratio: 2.25 }], rest: [] }, new Set());
const t10b = JSON.parse(sandbox._metaStore.get("overlimit.track:T-6"));
ok(t10b.ratio2Rounds === 0 && t10b.lastDropRatio >= 0.10,
  "Q10b 字数降 ≥10% ⇒ ratio2Rounds 归零（H-1 核心：不再只看动作）", "r2=" + t10b.ratio2Rounds + " drop=" + t10b.lastDropRatio);
// Q10c：rest 不累计熔断（没给机会，不能惩罚）
sandbox.topicLiveChars = (st, id) => { const t = topics.find((x) => x.id === id); return t ? (t._sents || []).reduce((n, s) => n + String(s.text || "").length, 0) : 0; };
sandbox._metaStore.set("overlimit.track:T-6", JSON.stringify({ stuckRounds: 0, ratio2Rounds: 0 }));
rebuild();
F.bumpOverLimitTracks(store, { act: [], rest: [{ topicId: "T-6", chars: 90000, limit: 40000, ratio: 2.25 }] }, new Set());
const t10c = JSON.parse(sandbox._metaStore.get("overlimit.track:T-6"));
ok(t10c.ratio2Rounds === 0 && t10c.stuckRounds === 1, "Q10c rest 不累计 ratio2 熔断（只累 stuck）", "r2=" + t10c.ratio2Rounds + " stuck=" + t10c.stuckRounds);
// Q10d [4.5.41 修 P1-新1] converged 时必须短路清零 ratio2Rounds（防经 split/move 收敛后残留旧计数）
sandbox._metaStore.set("overlimit.track:T-1", JSON.stringify({ stuckRounds: 0, ratio2Rounds: 5 }));
sandbox.topicLiveChars = () => 8000;   // T-1 limit=9000 ⇒ 已收敛
rebuild();
F.bumpOverLimitTracks(store, { act: [{ topicId: "T-1", chars: 12000, limit: 9000, ratio: 1.33 }], rest: [] }, new Set());
const t10d = JSON.parse(sandbox._metaStore.get("overlimit.track:T-1"));
ok(t10d.ratio2Rounds === 0, "Q10d converged ⇒ ratio2Rounds 清零（P1-新1）", "r2=" + t10d.ratio2Rounds);
// Q10e [4.5.41 修 P2-新2] act/rest 重叠时以 act 为准（rest 不覆盖 act 的归零）
sandbox._metaStore.set("overlimit.track:T-1", JSON.stringify({ stuckRounds: 3, ratio2Rounds: 0 }));
sandbox.topicLiveChars = () => 8000;
rebuild();
F.bumpOverLimitTracks(store, {
  act: [{ topicId: "T-1", chars: 12000, limit: 9000, ratio: 1.33 }],
  rest: [{ topicId: "T-1", chars: 12000, limit: 9000, ratio: 1.33 }],
}, new Set());
const t10e = JSON.parse(sandbox._metaStore.get("overlimit.track:T-1"));
ok(t10e.stuckRounds === 0, "Q10e act/rest 重叠 ⇒ 以 act 为准（stuck=0，不被 rest 的 +1 覆盖）", "stuck=" + t10e.stuckRounds);

// ── 渲染文案（静态片段检查，因 render 依赖较多模块级状态）──
console.log("\n── 渲染文案（静态）──");
const renderSrc = src.slice(src.indexOf("function renderOverLimitTopicsForPrompt("), src.indexOf("function sectionTableOf("));
ok(/_splitByIds[\s\S]{0,200}?sentence_ids/.test(renderSrc), "Q11 文案含 sentence_ids 指引");
ok(/sentence_texts/.test(renderSrc), "Q12 保留 sentence_texts 旧路径（开关关时）");
ok(/【熔断转拆】/.test(renderSrc), "Q13 含「熔断转拆」分支");
ok(/memory_move_sentences/.test(renderSrc), "Q14 含 memory_move_sentences 下沉指引");
ok(/t0\.level === "project"/.test(renderSrc), "Q15 project 容器单点分支");
ok(/优先删\/精简 1~2 句/.test(renderSrc), "Q16 轻度超限分支保留");

// ── Q17 卫生 prompt 内容 ──
console.log("\n── 卫生 prompt ──");
ok(/保底 1 席/.test(src) && /不限档位/.test(src), "Q17a 保底席位措辞");
ok(/先 memory_read 拿全文；\*\*行首 \[#id\] 就是 sentence id/.test(src), "Q17b 含 [#id] 寻址指引");
ok(/标了「\*\*【熔断转拆】\*\*」的主题\*\*必须拆\*\*/.test(src), "Q17c 熔断主题必须拆");
ok(!/4\. 【最后】超限且内容单一/.test(src), "Q17d 已删除旧 Priority 4 末位条目");

console.log("\n结果：" + R.pass + " PASS / " + R.fail + " FAIL");
process.exit(R.fail === 0 ? 0 : 1);
