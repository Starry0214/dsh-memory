// _test-p0-recall-reach.mjs —— 4.5.24「P0 检索积极性」门
//
// 跑法：node test/_test-p0-recall-reach.mjs [index.js 路径]
//
// 覆盖（对应 docs/方案-4.5.24-P0检索积极性.md §4）：
//   H14 [P0-d] hintTextOf 剥粘贴噪声：用户粘贴的「最近查询」仪表盘表格（1105 字 / 带 \t 多列）
//              不得再让 A 类命中无关领域；真问句保留；「贴报错问怎么修」不得被误杀。
//   H15 [P0-e] A 类表换源：db 模式用主题库 effectiveTriggers（file=topic:*），md 模式回退 index.md。
//   H16 [P0-b] RT 门放宽：空会话（无检查点/无 todo/无笔记）+ 库非空 ⇒ 仍发 RT；库空 ⇒ 退回原三条（0 注入）。
//   H17 [P0-c] A 类文案无「可忽略本条」豁免句，改显式弃权。
//
// 隔离纪律：全部场景在 os.tmpdir() 下造独立 DSH_HOME / DSH_MEMORY_ROOT / MEMTOPIC_DB（复用 test/_accept-p0-lib.mjs），
//   **不碰真实 ~/.dsh/memory**；不写运行副本；不重启 DSH。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  mkHome, useHome, freshPlugin, makeCtx, applyPlugin, mkAgent, waitTopicDb,
  makeReporter, finish, sleep,
} from "./_accept-p0-lib.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(process.argv[2] || path.join(here, "..", "index.js"));
const SRC = fs.readFileSync(PLUGIN, "utf8");
const R = makeReporter("4.5.24 P0 检索积极性（H14 剥噪 / H15 换源 / H16 门放宽 / H17 弃权）");
try { process.setMaxListeners(0); } catch (e) { }

const RECALL_MARK = "【记忆检索】";
const preSteps = (handlers) => handlers["agent/pre-step"] || [];
const userMsg = (text, id) => {
  const m = { role: "user", content: [{ type: "text", text: String(text) }], source: { kind: "user" } };
  if (id !== undefined) m.id = id;
  return m;
};
const msgTexts = (d) => ((d && Array.isArray(d.messages)) ? d.messages : []).map((m) => {
  try { return (m.content || []).map((b) => (b && b.text) || "").join(""); } catch (e) { return ""; }
});
const recallCount = (d) => msgTexts(d).filter((t) => t.indexOf(RECALL_MARK) >= 0).length;

async function boot(tag, cfg, seed) {
  const h = useHome(mkHome("p024-" + tag));
  if (typeof seed === "function") { try { seed(h); } catch (e) { /* 造数失败由断言体现 */ } }
  const mod = await freshPlugin();
  const { ctx, handlers, captured } = makeCtx({ subagents: null });
  applyPlugin(mod, cfg || {}, ctx);
  await sleep(250);
  return { h: h, mod: mod, handlers: handlers, captured: captured, hs: preSteps(handlers), hooks: mod.__recallHooks || {} };
}
async function callRecall(hs, agent, messages, opts) {
  const o = opts || {};
  const decision = o.decision || { kind: "enter", messages: [] };
  const next = async () => decision;
  const cap = { log: console.log, warn: console.warn, err: console.error };
  console.log = () => {}; console.warn = () => {}; console.error = () => {};
  try {
    return await hs[1]({ agent: agent, messages: messages, step: o.step == null ? 1 : o.step, signal: null }, next);
  } finally { console.log = cap.log; console.warn = cap.warn; console.error = cap.err; }
}

// ── 夹具：用户粘贴的「最近查询」仪表盘表格（2026-11-13 36c15752 真实事故，1105 字 / 20 行带 \t）──
const PASTE_ROWS = [
  "最近查询", "20 / 20 条", "查询词\t时间\t距今",
  "monitor.json heap OOM 会话日志路径\t2026/11/13 14:32:48\t6 分钟前",
  "1b736c53 日志瘦身 header.tools\t2026/11/13 14:32:47\t6 分钟前",
  "承包费用及结算评定邮件 xlsx 附件 里程碑\t2026/11/13 14:08:08\t31 分钟前",
  "免费维护期 财经结算规则调整 意见征集稿\t2026/11/13 14:08:07\t31 分钟前",
  "行政监督平台 中智 498000 承包 邮件 第九节\t2026/11/13 14:07:55\t31 分钟前",
  "概算变更 v4 四账户 0.926 交付 二开\t2026/11/13 14:07:54\t31 分钟前",
  "免费维护期 财经结算规则 OA 邮件\t2026/11/13 14:07:49\t31 分钟前",
  "承包制 结算 里程碑 刘果\t2026/11/13 14:07:48\t31 分钟前",
  "multistream 三路常驻 为什么放弃 rawsnap 第二会话 决策\t2026/11/13 11:33:02\t3 小时前",
  "子智能体看板 board-collapsed\t2026/11/13 11:05:27\t3 小时前",
  "rhine-custom useAnchoredPosition\t2026/11/13 11:05:26\t3 小时前",
  "openvpn\t2026/11/13 10:51:45\t3 小时前",
  "无极变焦 第二会话 不可行 专业模式 原生档\t2026/11/13 10:42:05\t3 小时前",
  "rhine-extras useAnchoredPosition 插件开发调整\t2026/11/13 10:21:02\t4 小时前",
  "BidOpening 开标大厅 csggzy 评标系统 地址\t2026/11/13 10:04:32\t4 小时前",
  "星易服 系统名称 智能问答 评标助手 开标助手\t2026/11/13 10:00:19\t4 小时前",
  "scene=evaluation scene=opening 三场景 综合问答 开标 评标 名称\t2026/11/13 10:00:19\t4 小时前",
  "218.4.136.119 8808 测试环境\t2026/11/13 10:00:12\t4 小时前",
  "评标助手 地址 场景\t2026/11/13 10:00:11\t4 小时前",
].join("\r\n");
const QUESTION = "虽然说我们优化了查询提醒逻辑，但是怎么感觉Agent还是查询的不够积极？";

// ═══════════════════════════════════════════════════════════════════════════
// H14 [P0-d] 剥粘贴噪声（md 模式 + 自造 index.md 让 A 类表非空，从而能真实复现误命中）
// ═══════════════════════════════════════════════════════════════════════════
{
  const S = await boot("p0d", {}, (h) => {
    fs.writeFileSync(path.join(h.mem, "index.md"), "# 记忆索引\n- 测试环境/格式 → MEMORY-bid-system-ops.md\n", "utf8");
  });
  const H = S.hooks;
  R.ok(typeof H.stripNoise === "function" && typeof H.matchHints === "function" && typeof H.hintTextOf === "function",
    "H14a P0-d 钩子可用（stripNoise / matchHints / hintTextOf）", "");

  const raw = PASTE_ROWS + "\r\n" + QUESTION;
  const rawHits = H.matchHints(raw) || [];
  R.ok(rawHits.length >= 1 && String(rawHits[0].name || "").indexOf("测试环境") >= 0,
    "H14b 复现事故：原始粘贴表 ⇒ A 类命中「测试环境/格式」（噪声源确认）",
    "hits=" + rawHits.map((x) => x.name).join(","));

  const cleaned = String(H.stripNoise(raw) || "");
  R.ok(cleaned.indexOf("测试环境") < 0, "H14c 剥噪后表格内容消失（测试环境 已剥离）", "len=" + cleaned.length);
  R.ok(cleaned.indexOf("不够积极") >= 0, "H14d 剥噪后真问句保留", "len=" + cleaned.length);

  const cleanHits = H.matchHints(cleaned) || [];
  R.ok(cleanHits.length === 0, "H14e 剥噪后 A 类 0 命中（误命中已消除）",
    "hits=" + cleanHits.map((x) => x.name).join(","));

  const endToEnd = H.matchHints(H.hintTextOf([userMsg(raw, "m-p0d-1")])) || [];
  R.ok(endToEnd.length === 0, "H14f 端到端 hintTextOf ⇒ 0 命中（不只是纯函数层）",
    "hits=" + endToEnd.map((x) => x.name).join(","));

  // 正向：贴一段报错问怎么修，不得被误杀（疑问句 + 末尾 600 字双保底）
  const errLog = "Traceback (most recent call last):\n  File \"a.py\", line 3, in <module>\nKeyError: 'x'\n" + "x".repeat(900) + "\n这段报错怎么修？";
  const cleanedErr = String(H.stripNoise(errLog) || "");
  R.ok(cleanedErr.indexOf("怎么修") >= 0 && cleanedErr.length > 0, "H14g 正向：贴报错问怎么修 ⇒ 疑问句保留（不误杀）", "len=" + cleanedErr.length);
}

// ═══════════════════════════════════════════════════════════════════════════
// H15 [P0-e] A 类表换源（db 用主题库 effectiveTriggers / md 回退 index.md）
// ═══════════════════════════════════════════════════════════════════════════
{
  const S = await boot("p0e", { memoryTopicDbEnabled: true });
  const okDb = await waitTopicDb(S.mod, 20000);
  const store = (S.mod.__topicdb && S.mod.__topicdb.store) || null;
  R.ok(!!(okDb && store), "H15a db 模式主题库就绪", "ok=" + !!okDb + " store=" + !!store);
  let created = null;
  try {
    created = store.createTopic({ name: "验收P0换源主题甲", triggers: ["验收换源关键词甲乙"], actor: "runtime", confirm: true });
  } catch (e) { created = null; }
  R.ok(!!created, "H15b 造主题（带非泛化 trigger）", created && created.id ? String(created.id) : "createTopic 失败");
  // [4.5.24 P0-e.1] 主题丙也必须在**第一次 hintTable() 之前**建好——db 表有 60s TTL 缓存，后建的主题进不了本场景的表。
  let created2 = null;
  try {
    created2 = store.createTopic({
      name: "验收P0垃圾trigger主题丙",
      triggers: ["正常关键词丙丁", "周报与OA工作流.md", "01 由 index.md 整节下沉", ".trash-20261020/merged/"],
      actor: "runtime", confirm: true,
    });
  } catch (e) { created2 = null; }
  // [4.5.24 P0-e.2] 主题丁（dormant）与戊（弱 trigger）同样必须在第一次 hintTable() 之前建好（60s TTL）
  //   注意：runtime 身份不能直接建 dormant（createStatesFor 只给 active/draft）⇒ 先建 active 再 setState 迁移。
  let created3 = null, created4 = null;
  try {
    const t3 = store.createTopic({ name: "验收P0休眠主题丁", triggers: ["验收休眠关键词丁戊"], actor: "runtime", confirm: true });
    if (t3) {
      let moved = false;
      try { store.setState(t3.id, "dormant", { actor: "runtime", reason: "selftest" }); moved = true; } catch (e2) { moved = false; }
      if (moved) created3 = t3;
    }
  } catch (e) { created3 = null; }
  try {
    // 注意：同一 actor 连续建多个主题时，store 的分档可能把后面的判成灰区 ⇒ 强制 draft（不进表）。
    //   这里建完显式 setState 回 active（draft→active 是合法迁移），弱 trigger 闸本身改用谓词钩子断言（见 H15i）。
    const t4 = store.createTopic({ name: "验收P0弱trigger主题戊", triggers: ["戊己庚辛关键词", "子丑寅卯关键词"], actor: "runtime", confirm: true });
    if (t4 && t4.id) {
      try { if (t4.state !== "active") store.setState(t4.id, "active", { actor: "runtime", reason: "selftest" }); } catch (e3) { /* 迁移失败则下面按实际 state 断言 */ }
      created4 = t4;
    }
  } catch (e) { created4 = null; }
  if (created) {
    // 启动自检（applyPlugin 后异步跑）会提前建表并缓存 60s ⇒ 上面刚建的主题可能不在缓存里，必须先清
    try { S.hooks.resetHintTableDb && S.hooks.resetHintTableDb(); } catch (e) { /* 忽略 */ }
    const rows = S.hooks.hintTable() || [];
    const topicRows = rows.filter((r) => String(r.file || "").indexOf("topic:") === 0);
    R.ok(topicRows.length >= 1, "H15c db 模式 A 类表换源主题库（file=topic:*，不再只吃 index.md）",
      "rows=" + rows.length + " topicRows=" + topicRows.length);
    const hit = S.hooks.matchHints("这段验收换源关键词甲乙怎么处理？") || [];
    R.ok(hit.length >= 1, "H15d 主题库 trigger 可被 A 类匹配到", "hits=" + hit.map((x) => x.name).join(","));
    // [4.5.24 P0-e.1] trigger 质量闸：主题库里 7.5% 的 trigger 是导入 index.md 带来的文件名/描述句/回收站路径
    //   （真机 2026-11-13 命中「MEMORY-index-相机徕卡一瞬.md（…由 index.md 整节下沉）」就是这么来的）
    if (created2) {
      const junkHit = S.hooks.matchHints("周报与OA工作流.md 这段怎么改？") || [];
      const junkNames = junkHit.map((x) => x.name);
      R.ok(junkNames.indexOf("验收P0垃圾trigger主题丙") < 0,
        "H15f 垃圾 trigger（.md 尾巴 / index.md 描述句 / .trash 路径）不参与匹配", "hits=" + junkNames.join(","));
      const goodHit = S.hooks.matchHints("正常关键词丙丁 怎么处理？") || [];
      R.ok(goodHit.map((x) => x.name).indexOf("验收P0垃圾trigger主题丙") >= 0,
        "H15g 同一主题的正常 trigger 仍能命中（质量闸不误杀）", "hits=" + goodHit.map((x) => x.name).join(","));
    } else {
      R.skip("H15f/H15g", "createTopic 不可用，无法验证 trigger 质量闸");
    }
    // [4.5.24 P0-e.2] ① 只取 active：dormant 主题整体不参与（噪声主题 308 个全是 dormant）
    if (created3) {
      const t3 = S.hooks.hintTable() || [];
      const has3 = t3.some((r) => String(r.name) === "验收P0休眠主题丁");
      const h3 = S.hooks.matchHints("验收休眠关键词丁戊 怎么处理？") || [];
      R.ok(!has3 && h3.map((x) => x.name).indexOf("验收P0休眠主题丁") < 0,
        "H15h dormant 主题不参与 A 类匹配（只取 active）", "inTable=" + has3 + " hits=" + h3.map((x) => x.name).join(","));
    } else {
      R.skip("H15h", "createTopic(state=dormant) 不可用");
    }
    // [4.5.24 P0-e.2] ③ 弱 trigger 闸：2 字中文（项目/端口）与短英文（route/USB/Key）不参与，长关键词仍参与
    {
      const weakOk = S.hooks.isWeakTrig && S.hooks.isWeakTrig("项目") === true && S.hooks.isWeakTrig("USB") === true
        && S.hooks.isWeakTrig("Key") === true && S.hooks.isWeakTrig("端口") === true && S.hooks.isWeakTrig("route") === false;
      const strongOk = S.hooks.isWeakTrig && S.hooks.isWeakTrig("戊己庚辛关键词") === false
        && S.hooks.isWeakTrig("OpenVPN") === false && S.hooks.isWeakTrig("107服务器") === false;
      R.ok(!!weakOk && !!strongOk, "H15i 弱 trigger 谓词：2 字中文/3 字符英文=弱；长中文/≥4 字符英文/带数字=强（不误杀）",
        "weak=" + JSON.stringify(["项目", "USB", "Key", "端口", "route"].map((s) => S.hooks.isWeakTrig && S.hooks.isWeakTrig(s))));
    }
    if (created4) {
      const strongHit = S.hooks.matchHints("戊己庚辛关键词 怎么处理？") || [];
      const _t4 = (store.topics() || []).find((x) => String(x.id) === String(created4.id)) || {};

      R.ok(strongHit.map((x) => x.name).indexOf("验收P0弱trigger主题戊") >= 0,
        "H15j 弱 trigger 主题里的长关键词仍命中（质量闸不误杀）", "hits=" + strongHit.map((x) => x.name).join(","));
    } else {
      R.skip("H15j", "createTopic 不可用");
    }
  } else {
    R.skip("H15c/H15d", "createTopic 不可用，无法验证换源（不伪造结论）");
  }
}

// md 模式回退：db 关闭时仍吃 index.md（行为不变）
{
  const S = await boot("p0e-md", {}, (h) => {
    fs.writeFileSync(path.join(h.mem, "index.md"), "# 记忆索引\n- 测试环境/格式 → MEMORY-bid-system-ops.md\n", "utf8");
  });
  const rows = S.hooks.hintTable() || [];
  const hasMdRow = rows.some((r) => String(r.file || "").indexOf("MEMORY-") === 0);
  const noTopicRow = rows.every((r) => String(r.file || "").indexOf("topic:") !== 0);
  R.ok(hasMdRow && noTopicRow, "H15e md 模式回退 index.md（file=MEMORY-*，无 topic: 行）",
    "rows=" + rows.length + " mdRow=" + hasMdRow);
}

// ═══════════════════════════════════════════════════════════════════════════
// H16 [P0-b] RT 门放宽：空会话 + 库非空 ⇒ 仍发；库空 ⇒ 退回原三条
// ═══════════════════════════════════════════════════════════════════════════
{
  const S = await boot("p0b", { memoryTopicDbEnabled: true });
  const okDb = await waitTopicDb(S.mod, 20000);
  const store = (S.mod.__topicdb && S.mod.__topicdb.store) || null;
  let hasLib = false;
  try { hasLib = !!(store && (store.topics() || []).length > 0); } catch (e) { hasLib = false; }
  if (!hasLib && store) {
    try { store.createTopic({ name: "验收P0可达主题乙", actor: "runtime", confirm: true }); hasLib = true; } catch (e) { /* 留 false */ }
  }
  R.ok(!!okDb && hasLib, "H16a 场景就绪（db 模式 + 库非空）", "topics=" + (store ? (store.topics() || []).length : -1));
  const { agent } = mkAgent("session-p0b-fresh", { cwd: "C:\\acc\\ws" });
  const has = S.hooks.hasTarget(agent, "session-p0b-fresh");
  R.ok(has === true, "H16b 空会话（无检查点/无 todo/无笔记）+ 库非空 ⇒ recallHasTarget=true（P0-b 第④条）", "has=" + has);
  try { S.hooks.resetDedup && S.hooks.resetDedup(); } catch (e) { /* 忽略 */ }
  const d = await callRecall(S.hs, agent, [userMsg("帮我看看这个报错", "m-p0b-1")], { step: 1 });
  const n = recallCount(d);
  R.ok(n === 1, "H16c 同场景 ⇒ RT 真的注入 1 条（新会话首轮也提醒）", "n=" + n + " skip=" + S.hooks.lastSkip());
}
{
  // 负向：md 模式（无库）+ 空 index.md ⇒ 退回原三条判据，行为不变
  const S = await boot("p0b-neg", {});
  const { agent } = mkAgent("session-p0b-neg", { cwd: "C:\\acc\\ws" });
  const has = S.hooks.hasTarget(agent, "session-p0b-neg");
  R.ok(has === false, "H16d md 模式/库空 ⇒ recallHasTarget=false（退回原三条，行为不变）", "has=" + has);
  try { S.hooks.resetDedup && S.hooks.resetDedup(); } catch (e) { /* 忽略 */ }
  const d = await callRecall(S.hs, agent, [userMsg("继续", "m-neg-1")], { step: 1 });
  R.ok(recallCount(d) === 0, "H16e 该场景 0 注入（skip=no-target）", "n=" + recallCount(d) + " skip=" + S.hooks.lastSkip());
}

// ═══════════════════════════════════════════════════════════════════════════
// H17 [P0-c] A 类文案：无豁免句、改显式弃权
// ═══════════════════════════════════════════════════════════════════════════
{
  R.ok(SRC.indexOf("纯读零成本；若无关可忽略本条") < 0, "H17a A 类文案已无旧豁免句（「纯读零成本；若无关可忽略本条」）", "");
  R.ok(SRC.indexOf("判定无关则先说明再作答") >= 0, "H17b A 类改显式弃权「判定无关则先说明再作答，不要静默跳过」", "");
  // [4.5.24 P0-e.2] A 类冷却 2 → 5（真机 A 类命中率 8.4%→29.6%、跟进率仅 ~12% ⇒ 拉回「偶发但准」）
  R.ok(/const inCooldown = \(seq - lastSeq\) < 5;/.test(SRC), "H18 A 类冷却 = 5 条用户输入（P0-e.2）", "");
}

// ═══════════════════════════════════════════════════════════════════════════
// H19~H22 [4.5.28] 英文 trigger 准入（Part A）+ per-trigger 影子统计（Part B）
// ═══════════════════════════════════════════════════════════════════════════
{
  const S = await boot("p028", { memoryTopicDbEnabled: true });
  const okDb = await waitTopicDb(S.mod, 20000);
  const store = (S.mod.__topicdb && S.mod.__topicdb.store) || null;
  const H = S.hooks;
  R.ok(!!(okDb && store), "H19 前置：db 模式主题库就绪", "");
  R.ok(SRC.indexOf("isEnglishTriggerAdmissible(s)") >= 0, "A42 db 过滤链包含英文准入闸", "");

  // H19a 判据真值表（审计 B：④ 必须是 veto 而不是"第四条放行判据"，否则 GUID/POST 含大写照样过）
  const allow = ["NexBot", "EpointMsg", "es_find", "OpenVPN", "dsh-memory", "applyDngMeta"];
  const deny = ["vendor", "value", "pattern", "enable", "width", "connect", "index", "GUID", "POST", "Range", "1b736c53", "dumpsys battery"];
  const bad = allow.filter((s) => H.isEnglishTrig(s) !== true).concat(deny.filter((s) => H.isEnglishTrig(s) !== false));
  R.ok(bad.length === 0, "H19a 英文 trigger 准入真值表（专有名词/工程标识放行；通用词/缩写/hex/短语拦截）", "不符合=" + JSON.stringify(bad));

  // H19b 词表覆盖回放证据里的全部误命中词（审计 B：不能只断言"词表存在"）
  const wl = new Set((H.enCommonWords() || []).map((s) => String(s).toLowerCase()));
  const need = ["vendor", "value", "pattern", "enable", "width", "connect", "index", "guid", "post", "range", "plugin", "read", "system", "action", "notice", "shell", "native", "apply", "docs"];
  const missW = need.filter((w) => !wl.has(w));
  R.ok(missW.length === 0, "H19b 通用词表覆盖回放证据里的全部误命中词", "缺=" + JSON.stringify(missW));

  // H19c 表集成：同一主题里 vendor 被拦、NexBot 保留
  let c1 = null;
  try {
    const t1 = store.createTopic({ name: "验收英文闸主题甲", triggers: ["ZxNexBotFixture", "vendor", "验收英文闸甲"], actor: "runtime", confirm: true });
    if (t1 && t1.id) {
      try { if (t1.state !== "active") store.setState(t1.id, "active", { actor: "runtime", reason: "selftest" }); } catch (e1) { /* 按实际 state 断言 */ }
      c1 = t1;
    }
  } catch (e) { c1 = null; }
  if (c1) {
    try { H.resetHintTableDb && H.resetHintTableDb(); } catch (e2) { /* 忽略 */ }
    const row = (H.hintTable() || []).find((r) => String(r.name) === "验收英文闸主题甲");
    const parts = row ? row.kws.map((k) => String(k.part)) : [];
    R.ok(parts.indexOf("ZxNexBotFixture") >= 0 && parts.indexOf("vendor") < 0,
      "H19c 表集成：vendor 被拦、NexBot 保留", "kws=" + JSON.stringify(parts));
    const hVendor = H.matchHints("vendor.img 这个文件怎么处理") || [];
    const hNex = H.matchHints("ZxNexBotFixture 页面打不开") || [];
    R.ok(hVendor.map((x) => x.name).indexOf("验收英文闸主题甲") < 0 && hNex.map((x) => x.name).indexOf("验收英文闸主题甲") >= 0,
      "H19d 行为：vendor 不再命中该主题，NexBot 仍命中", "vendorHits=" + hVendor.map((x) => x.name).join(","));
  } else {
    R.skip("H19c/H19d", "createTopic 不可用");
  }

  // H20 per-trigger 影子统计（默认 shadow：不写退役名单）
  H.resetTriggerStats();
  const hitObj = { file: "topic:" + ((c1 && c1.id) || "T-test"), name: "验收英文闸主题甲", parts: ["ZxNexBotFixture"] };
  for (let i = 0; i < 8; i++) H.recordHit("sid-h20", hitObj);
  H.recordFollow("sid-h20");
  const ts = H.triggerStats();
  const k0 = Object.keys(ts)[0];
  R.ok(!!k0 && ts[k0].hit === 8 && ts[k0].followed === 1,
    "H20a per-trigger 统计：hit=8 / followed=1（per-sid pending 生效）", JSON.stringify(ts[k0] || null));
  R.ok(Object.keys(H.hintBlockedMap()).length === 0,
    "H20b 默认 shadow：样本/开关不足 ⇒ 不写退役名单", JSON.stringify(H.hintBlockedMap()));
  // 中文 trigger 不进统计（审计 B 要求：只退役英文）
  H.resetTriggerStats();
  H.recordHit("sid-h21", { file: "topic:T-cn", name: "中文主题", parts: ["验收中文触发甲乙"] });
  R.ok(Object.keys(H.triggerStats()).length === 0, "H21 中文 trigger 不进 per-trigger 统计（只统计英文）", JSON.stringify(H.triggerStats()));
}

// H22：开关打开 + 样本达标 ⇒ 写退役名单；且名单按 until 过期自动恢复（静态保证）
{
  const S = await boot("p028b", { memoryTopicDbEnabled: true, triggerAutoRetire: true });
  await waitTopicDb(S.mod, 20000);
  const H = S.hooks;
  H.resetTriggerStats();
  const hitObj = { file: "topic:T-auto", name: "验收自动退役主题", parts: ["ZxNexBotFixture"] };
  for (let i = 0; i < 10; i++) H.recordHit("sid-h22", hitObj);
  const blocked = H.hintBlockedMap();
  const bk = Object.keys(blocked);
  R.ok(bk.length === 1 && Number(blocked[bk[0]].until) > Date.now(),
    "H22a 开关开 + hit≥10 且 follow=0 ⇒ 写入退役名单（until 在未来）", JSON.stringify(blocked[bk[0]] || null));
  R.ok(/Number\(v\.until\) > _nowB/.test(SRC), "H22b 建表按 until 过滤（到期自动恢复 = 天然 revive）", "");
  R.ok(!/retireTrigger\s*\(/.test(SRC),
    "H22c 退役不写 mem.db 的 triggers.retired（避免连带削弱 memory_search）", "");
}

finish(R);
