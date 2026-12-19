// _subagent-model-selftest.mjs — 记忆插件子代理独立模型路由（subagentModel）验收
//
// 目标：记忆插件发起的子代理（检查点 / 维护 / 压缩 / dream 自动整合）走用户配置的 provider/model/reasoningEffort，
//       而不是父会话当前模型；未配置时保持旧行为（继承父会话，不传 agentOptions）。
// 断言面：
//   A 纯函数：normalizeSubagentModelCfg / subagentModelAgentOptions（半配置、空白修剪、非对象/非字符串）
//   B 默认配置：GET /dsh-memory/config 返回空路由；startSubagentCompat / compactOnce / 0.1.x legacy 均不传 agentOptions
//   C 配置生效：POST /dsh-memory/config → .config.json 落盘 + 热更新；0.2.x flat spec、compactOnce（含 preset 回落）、legacy start 全带 agentOptions
//   D 推理强度：reasoningEffort 传入 llm.resolveCallConfig 与 spawn agentOptions；清空后从用户文件移除键并恢复继承
//   E 校验：半配置/错类型/llm 拒绝（400 + 不落盘 + 旧值保持）；llm 服务缺失时仅形状校验放行
//   F 显式传入的 agentOptions 优先，不被本插件配置覆盖
// 跑法：node test/_subagent-model-selftest.mjs [index.js 路径]
// 安全：全部 os.tmpdir() 临时 HOME；不读写真实 ~/.dsh/memory；不重启 DSH。
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import {
  TARGET, mkHome, useHome, freshPlugin, makeCtx, applyPlugin, makeReporter, finish, sleep,
} from "./_accept-p0-lib.mjs";

const R = makeReporter("记忆插件子代理模型路由（subagentModel）验收");
const own = (o, k) => Object.prototype.hasOwnProperty.call(o || {}, k);
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const EMPTY = { provider: "", model: "", reasoningEffort: "" };

/** 0.2.x 桩：只有 startActivation（flat spec 顶层 agentOptions） */
function mkSub02(o) {
  const opt = o || {};
  const calls = [];
  const sub = {
    startActivation: async (spec) => {
      calls.push(spec);
      if (opt.failFirst && calls.length === 1) throw new Error("unknown agent preset: " + String(spec && spec.agentPreset));
      return { childId: opt.childId || ("submodel-child-" + calls.length), result: Promise.resolve({ output: [{ type: "text", text: opt.text == null ? "OK" : opt.text }], stopReason: "completed" }) };
    },
  };
  return { calls: calls, sub: sub };
}
/** 0.1.x 桩：只有 start("spawn", opts) */
function mkSub01() {
  const calls = [];
  return {
    calls: calls,
    sub: {
      start: async (kind, opts) => {
        calls.push({ kind: kind, opts: opts || {} });
        return { id: "submodel-legacy-" + calls.length, result: Promise.resolve({ output: [{ type: "text", text: "LEGACY-OK" }], stopReason: "completed" }) };
      },
    },
  };
}
function liveParent(tag) {
  return { options: {}, session: { id: "session-submodel-parent-" + tag, header: { cwd: "C:\\acc\\ws", origin: "user" }, cwd: "C:\\acc\\ws" }, inject() {}, __injected: [] };
}

/** 启动场景：临时 home + fake ctx（webServer 接线执行 + llm 桩可拒绝指定路由） */
async function boot(tag, opts) {
  const o = opts || {};
  const h = useHome(mkHome("submodel-" + tag));
  if (o.seedCfg) {
    fs.writeFileSync(path.join(h.mem, ".config.json"), JSON.stringify(o.seedCfg, null, 2), "utf8");
  }
  const mod = await freshPlugin();
  const base = makeCtx({ subagents: o.subagents === undefined ? null : o.subagents });
  const routes = [];
  const fakeWsrv = { port: 0, register(route) { routes.push(route); return () => {}; } };
  const origGet = base.ctx.get.bind(base.ctx);
  const origInject = base.ctx.inject.bind(base.ctx);
  const llmCalls = [];
  const fakeLlm = o.llm !== undefined ? o.llm : {
    resolveCallConfig: async (sel) => {
      llmCalls.push(sel);
      if (sel.provider === "bad-provider") { const e = new Error("LLM_PROVIDER_NOT_FOUND: provider \"bad-provider\" is not registered"); e.code = "LLM_PROVIDER_NOT_FOUND"; throw e; }
      if (sel.reasoningEffort === "bad-effort") { const e = new Error("LLM_EFFORT_UNSUPPORTED: unsupported reasoning effort"); e.code = "LLM_EFFORT_UNSUPPORTED"; throw e; }
      return sel;
    },
  };
  base.ctx.get = (name) => {
    if (name === "llm") return fakeLlm;
    if (name === "webServer") return fakeWsrv;
    return origGet(name);
  };
  base.ctx.inject = (names, cb) => {
    const arr = Array.isArray(names) ? names : [names];
    if (arr.includes("webServer")) { try { cb({ webServer: fakeWsrv }); } catch (e) { /* 注册失败不阻断插件应用 */ } return () => {}; }
    return origInject(names, cb);
  };
  applyPlugin(mod, o.cfg || {}, base.ctx);
  return { h, mod, ctx: base.ctx, routes, llmCalls };
}

/** 调一个已注册路由（https 路由 handler 是 (req,res) 形状） */
function callRoute(route, method, body) {
  return new Promise((resolve, reject) => {
    const req = new EventEmitter();
    req.method = method;
    req.headers = { origin: "http://127.0.0.1:53071", "content-type": "application/json" };
    req.destroy = () => {};
    let done = false;
    const res = {
      statusCode: 200, headers: {}, writableEnded: false,
      setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
      end(chunk) {
        if (done) return;
        done = true; this.writableEnded = true;
        const text = chunk == null ? "" : String(chunk);
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: this.statusCode, text: text, json: json });
      },
    };
    try { route.handler(req, res); } catch (e) { reject(e); return; }
    if (body !== undefined && body !== null) req.emit("data", typeof body === "string" ? body : JSON.stringify(body));
    req.emit("end");
  });
}
const readUserCfgFile = (h) => { try { return JSON.parse(fs.readFileSync(path.join(h.mem, ".config.json"), "utf8")); } catch (e) { return null; } };

// ═══════════════════ A. 纯函数 ═══════════════════
{
  const sc = await boot("pure", {});
  const hooks = sc.mod.__subagentHooks || {};
  R.ok(typeof hooks.normalizeModelCfg === "function" && typeof hooks.modelAgentOptions === "function", "A0 钩子接线：__subagentHooks.normalizeModelCfg / modelAgentOptions 存在", Object.keys(hooks).join(","));
  if (typeof hooks.normalizeModelCfg === "function") {
    const N = hooks.normalizeModelCfg;
    R.ok(eq(N(undefined), EMPTY), "A1 未配置 ⇒ 全空路由（跟随父会话）", JSON.stringify(N(undefined)));
    R.ok(eq(N({ provider: " p ", model: " m ", reasoningEffort: " high " }), { provider: "p", model: "m", reasoningEffort: "high" }), "A2 字符串修剪空白", JSON.stringify(N({ provider: " p ", model: " m ", reasoningEffort: " high " })));
    R.ok(eq(N({ provider: "p", model: "" }), EMPTY), "A3 半配置（仅 provider）⇒ 全空", JSON.stringify(N({ provider: "p", model: "" })));
    R.ok(eq(N({ provider: "", model: "m" }), EMPTY), "A4 半配置（仅 model）⇒ 全空", JSON.stringify(N({ provider: "", model: "", reasoningEffort: "high" })));
    R.ok(eq(N({ provider: "p", model: "m", reasoningEffort: "" }), { provider: "p", model: "m", reasoningEffort: "" }), "A5 reasoningEffort 可空", JSON.stringify(N({ provider: "p", model: "m", reasoningEffort: "" })));
    R.ok(eq(N("garbage"), EMPTY) && eq(N([1, 2]), EMPTY) && eq(N({ provider: 123, model: "m" }), EMPTY), "A6 非对象/数组/非字符串字段 ⇒ 全空（不产出坏路由）", JSON.stringify([N("garbage"), N([1, 2]), N({ provider: 123, model: "m" })]));
    R.ok(eq(hooks.modelAgentOptions({ subagentModel: { provider: "p", model: "m", reasoningEffort: "" } }), { provider: "p", model: "m" }), "A7 agentOptions 形状：空 effort ⇒ 不出现 reasoningEffort 键", JSON.stringify(hooks.modelAgentOptions({ subagentModel: { provider: "p", model: "m", reasoningEffort: "" } })));
    R.ok(eq(hooks.modelAgentOptions({ subagentModel: { provider: "p", model: "m", reasoningEffort: "high" } }), { provider: "p", model: "m", reasoningEffort: "high" }), "A8 agentOptions 形状：带 effort", JSON.stringify(hooks.modelAgentOptions({ subagentModel: { provider: "p", model: "m", reasoningEffort: "high" } })));
    R.ok(hooks.modelAgentOptions({ subagentModel: { provider: "", model: "", reasoningEffort: "" } }) === null, "A9 空路由 ⇒ null（调用方不注入）", String(hooks.modelAgentOptions({ subagentModel: { provider: "", model: "", reasoningEffort: "" } })));
  } else {
    R.skip("A1~A9 纯函数归一化", "缺 __subagentHooks.normalizeModelCfg");
  }
}

// ═══════════════════ B. 默认配置：完全不传 agentOptions（继承父会话） ═══════════════════
{
  const cap = mkSub02({ text: "DEFAULT-OK" });
  const cap01 = mkSub01();
  const sc = await boot("default", { subagents: cap.sub });
  const route = sc.routes.find((x) => x.path === "/dsh-memory/config");
  R.ok(!!route, "B0 路由接线：/dsh-memory/config 已注册", sc.routes.map((x) => x.path).join(","));
  if (route) {
    const g = await callRoute(route, "GET");
    R.ok(g.status === 200 && g.json && g.json.ok === true && g.json.cfg && eq(g.json.cfg.subagentModel, EMPTY), "B1 默认 GET：cfg.subagentModel 全空", JSON.stringify(g.json && g.json.cfg && g.json.cfg.subagentModel));
  }
  const hooks = sc.mod.__p4Hooks || {};
  const spec = { label: "dsh-memory-压缩-intent-submodel1", prompt: [{ type: "text", text: "P" }], toolFilter: { allow: ["memory_search"] }, agentPreset: "mem-writer" };
  let run = null, threw = null;
  try { run = await hooks.startSubagentCompat(cap.sub, spec); } catch (e) { threw = e; }
  const got = cap.calls[cap.calls.length - 1] || {};
  R.ok(!threw && !!run && run.id === "submodel-child-1", "B2 startSubagentCompat(0.2.x) 正常返回 {id,result}", threw ? threw.message : "id=" + (run && run.id));
  R.ok(!own(got, "agentOptions"), "B3 默认不配置 ⇒ spec 无 agentOptions 键（继承父会话，旧行为）", "keys=" + Object.keys(got).join(","));
  R.ok(String(got.agentPreset) === "mem-writer" && got.label === spec.label && got.provider === "spawn" && got.delivery === "caller", "B4 原有 preset/label/delivery 透传不受影响", JSON.stringify({ preset: got.agentPreset, label: got.label, provider: got.provider, delivery: got.delivery }));
  const legacyCap = mkSub01();
  let runL = null, threwL = null;
  try { runL = await hooks.startSubagentCompat(legacyCap.sub, { label: "L0", prompt: [{ type: "text", text: "P" }], agentPreset: "mem-writer" }); } catch (e) { threwL = e; }
  const gotL = (legacyCap.calls[0] || {}).opts || {};
  R.ok(!threwL && !!runL && gotL && !own(gotL, "agentOptions") && !own(gotL, "agentPreset"), "B5 0.1.x legacy 默认：不注入 agentOptions，仍摘除 agentPreset", "keys=" + Object.keys(gotL).join(","));
  // compactOnce 默认不带路由
  const capC = mkSub02({ text: "ONCE-DEFAULT" });
  const scC = await boot("default-once", { subagents: capC.sub, cfg: { writerPreset: "" } });
  const hC = scC.mod.__p4Hooks || {};
  let outC = null, threwC = null;
  try { outC = await hC.compactOnce(capC.sub, liveParent("d0"), "PROMPT", "submodel-d0", null, "session-submodel-d0"); } catch (e) { threwC = e; }
  const specC = capC.calls[0] || {};
  R.ok(!threwC && outC === "ONCE-DEFAULT", "B6 compactOnce 默认配置成功返回", threwC ? threwC.message : "out=" + outC);
  R.ok(!own(specC, "agentOptions"), "B7 compactOnce 默认 ⇒ spec(flat) 无 agentOptions", "keys=" + Object.keys(specC).join(","));
}

// ═══════════════════ C. 配置生效：POST → 落盘 → 热更新 → 三类子代理通道带路由 ═══════════════════
{
  const cap = mkSub02({ text: "ROUTED-OK" });
  const sc = await boot("configured", { subagents: cap.sub });
  const route = sc.routes.find((x) => x.path === "/dsh-memory/config");
  const hooks = sc.mod.__p4Hooks || {};
  const post = await callRoute(route, "POST", { subagentModel: { provider: " opencode-go ", model: " glm-5.3 ", reasoningEffort: "" } });
  R.ok(post.status === 200 && post.json && post.json.ok === true, "C0 POST 合法路由 → 200 ok", "status=" + post.status + " body=" + post.text.slice(0, 200));
  R.ok(post.json && eq(post.json.cfg && post.json.cfg.subagentModel, { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" }), "C1 返回 cfg.subagentModel 已修剪并热更新", JSON.stringify(post.json && post.json.cfg && post.json.cfg.subagentModel));
  R.ok(post.json && eq(post.json.saved && post.json.saved.subagentModel, { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" }), "C2 saved 只含白名单字段（subagentModel）", JSON.stringify(post.json && post.json.saved));
  const disk = readUserCfgFile(sc.h);
  R.ok(disk && eq(disk.subagentModel, { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" }), "C3 .config.json 已落盘（用户文件只存显式覆盖）", JSON.stringify(disk && disk.subagentModel));
  R.ok(sc.llmCalls.length === 1 && eq(sc.llmCalls[0], { provider: "opencode-go", model: "glm-5.3" }), "C4 保存前用宿主 llm.resolveCallConfig 实测（无 effort ⇒ 不传 reasoningEffort）", JSON.stringify(sc.llmCalls));
  const g = await callRoute(route, "GET");
  R.ok(g.json && eq(g.json.cfg.subagentModel, { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" }), "C5 GET 回读生效值一致", JSON.stringify(g.json && g.json.cfg && g.json.cfg.subagentModel));

  // 0.2.x flat spec 带 agentOptions
  let run = null, threw = null;
  try { run = await hooks.startSubagentCompat(cap.sub, { label: "dsh-memory-压缩-intent-submodel2", prompt: [{ type: "text", text: "P" }], toolFilter: { allow: ["memory_search"] }, agentPreset: "mem-writer" }); } catch (e) { threw = e; }
  const got = cap.calls[cap.calls.length - 1] || {};
  R.ok(!threw && !!run, "C6 配置后 startSubagentCompat(0.2.x) 成功", threw ? threw.message : "id=" + (run && run.id));
  R.ok(eq(got.agentOptions, { provider: "opencode-go", model: "glm-5.3" }) && !own(got.agentOptions, "reasoningEffort"), "C7 ★ flat spec 顶层带 agentOptions={provider,model}（不传空 effort）", JSON.stringify(got.agentOptions));
  R.ok(String(got.agentPreset) === "mem-writer" && got.label === "dsh-memory-压缩-intent-submodel2", "C8 preset/label 与路由共存", JSON.stringify({ preset: got.agentPreset, label: got.label }));

  // 0.1.x legacy start opts 带 agentOptions，且仍摘除 preset
  const cap01 = mkSub01();
  let run01 = null, threw01 = null;
  try { run01 = await hooks.startSubagentCompat(cap01.sub, { label: "L1", prompt: [{ type: "text", text: "P" }], agentPreset: "mem-writer" }); } catch (e) { threw01 = e; }
  const got01 = (cap01.calls[0] || {}).opts || {};
  R.ok(!threw01 && !!run01 && eq(got01.agentOptions, { provider: "opencode-go", model: "glm-5.3" }), "C9 ★ 0.1.x legacy start('spawn', opts) 也带 agentOptions", JSON.stringify(got01.agentOptions));
  R.ok(!own(got01, "agentPreset"), "C10 0.1.x legacy 仍摘除 agentPreset（旧后端不认）", "keys=" + Object.keys(got01).join(","));

  // compactOnce 带路由（默认 writerPreset=mem-writer）
  const capC = mkSub02({ text: "ONCE-ROUTED" });
  const scC = await boot("configured-once", { subagents: capC.sub, seedCfg: { subagentModel: { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" } } });
  const hC = scC.mod.__p4Hooks || {};
  let outC = null, threwC = null;
  try { outC = await hC.compactOnce(capC.sub, liveParent("c1"), "PROMPT", "submodel-c1", null, "session-submodel-c1"); } catch (e) { threwC = e; }
  const specC = capC.calls[0] || {};
  R.ok(!threwC && outC === "ONCE-ROUTED", "C11 compactOnce（配置来自 .config.json）成功", threwC ? threwC.message : "out=" + outC);
  R.ok(eq(specC.agentOptions, { provider: "opencode-go", model: "glm-5.3" }) && String(specC.agentPreset) === "mem-writer", "C12 ★ compactOnce（检查点/维护/压缩）子代理带用户路由 + preset", JSON.stringify({ agentOptions: specC.agentOptions, agentPreset: specC.agentPreset }));

  // preset 回落：两次 spawn 都带路由
  const capF = mkSub02({ text: "FALLBACK-ROUTED", failFirst: true });
  const scF = await boot("configured-fallback", { subagents: capF.sub, cfg: { subagentModel: { provider: "opencode-go", model: "glm-5.3" } } });
  const hF = scF.mod.__p4Hooks || {};
  let outF = null, threwF = null;
  try { outF = await hF.compactOnce(capF.sub, liveParent("c2"), "PROMPT", "submodel-c2", null, "session-submodel-c2"); } catch (e) { threwF = e; }
  R.ok(!threwF && outF === "FALLBACK-ROUTED" && capF.calls.length === 2, "C13 preset 挂载失败回落成功（2 次 spawn）", threwF ? threwF.message : "out=" + outF + " calls=" + capF.calls.length);
  R.ok(eq((capF.calls[0] || {}).agentOptions, { provider: "opencode-go", model: "glm-5.3" }) && eq((capF.calls[1] || {}).agentOptions, { provider: "opencode-go", model: "glm-5.3" }), "C14 ★ preset 回落重试的两次 spawn 都带用户路由", JSON.stringify(capF.calls.map((x) => x.agentOptions)));
  R.ok(!own(capF.calls[1] || {}, "agentPreset"), "C15 回落第二次仍不带 preset", "keys=" + Object.keys(capF.calls[1] || {}).join(","));
}

// ═══════════════════ D. reasoningEffort 与清空恢复继承 ═══════════════════
{
  const cap = mkSub02({ text: "EFF-OK" });
  const sc = await boot("effort", { subagents: cap.sub });
  const route = sc.routes.find((x) => x.path === "/dsh-memory/config");
  const hooks = sc.mod.__p4Hooks || {};
  const post = await callRoute(route, "POST", { subagentModel: { provider: "opencode-go", model: "glm-5.3", reasoningEffort: " high " } });
  R.ok(post.status === 200 && post.json && post.json.ok === true && eq(post.json.cfg.subagentModel, { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "high" }), "D1 POST 带 reasoningEffort 成功并修剪", "status=" + post.status + " " + post.text.slice(0, 160));
  R.ok(sc.llmCalls.length === 1 && eq(sc.llmCalls[0], { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "high" }), "D2 保存前实测把 reasoningEffort 一并传给 llm.resolveCallConfig", JSON.stringify(sc.llmCalls));
  let run = null, threw = null;
  try { run = await hooks.startSubagentCompat(cap.sub, { label: "dsh-memory-压缩-maint-d", prompt: [{ type: "text", text: "P" }] }); } catch (e) { threw = e; }
  const got = cap.calls[cap.calls.length - 1] || {};
  R.ok(!threw && !!run && eq(got.agentOptions, { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "high" }), "D3 ★ spawn 的 agentOptions 同时带 provider/model/reasoningEffort", threw ? threw.message : JSON.stringify(got.agentOptions));
  R.ok(own(got.agentOptions || {}, "reasoningEffort"), "D4 非空 effort ⇒ agentOptions 出现 reasoningEffort 键", JSON.stringify(got.agentOptions));

  // 清空恢复继承
  const clr = await callRoute(route, "POST", { subagentModel: { provider: "", model: "", reasoningEffort: "" } });
  R.ok(clr.status === 200 && clr.json && clr.json.ok === true && eq(clr.json.cfg.subagentModel, EMPTY), "D5 POST 全空 ⇒ 清空路由并恢复继承", "status=" + clr.status + " " + clr.text.slice(0, 160));
  const disk = readUserCfgFile(sc.h) || {};
  R.ok(!own(disk, "subagentModel"), "D6 清空后用户文件不含 subagentModel 键（只存显式覆盖）", JSON.stringify(disk));
  const callsBefore = sc.llmCalls.length;
  R.ok(callsBefore === 1, "D7 清空不发 llm 校验（空路由=合法）", "llmCalls=" + callsBefore);
  let run2 = null, threw2 = null;
  try { run2 = await hooks.startSubagentCompat(cap.sub, { label: "dsh-memory-压缩-intent-d2@p", prompt: [{ type: "text", text: "P" }] }); } catch (e) { threw2 = e; }
  const got2 = cap.calls[cap.calls.length - 1] || {};
  R.ok(!threw2 && !!run2 && !own(got2, "agentOptions"), "D8 ★ 清空后下一次 spawn 不再带 agentOptions（恢复继承父会话）", "keys=" + Object.keys(got2).join(","));
  // 再次配置（用不同路由）验证热更新即时生效（无需重启）
  const post2 = await callRoute(route, "POST", { subagentModel: { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "" } });
  R.ok(post2.status === 200 && post2.json && post2.json.ok === true, "D9 清空后重新配置另一路由成功", "status=" + post2.status);
  let run3 = null, threw3 = null;
  try { run3 = await hooks.startSubagentCompat(cap.sub, { label: "dsh-memory-压缩-intent-d3@p", prompt: [{ type: "text", text: "P" }] }); } catch (e) { threw3 = e; }
  const got3 = cap.calls[cap.calls.length - 1] || {};
  R.ok(!threw3 && !!run3 && eq(got3.agentOptions, { provider: "deepseek", model: "deepseek-chat" }), "D10 ★ 热更新：同一进程下一次 spawn 立即用新路由", threw3 ? threw3.message : JSON.stringify(got3.agentOptions));
}

// ═══════════════════ E. 校验（400 + 不落盘 + 旧值保持） ═══════════════════
{
  const sc = await boot("validation", {});
  const route = sc.routes.find((x) => x.path === "/dsh-memory/config");
  const bad = async (patch, needle, name) => {
    const r = await callRoute(route, "POST", patch);
    R.ok(r.status === 400 && r.json && r.json.ok === false && String(r.json.error || "").indexOf(needle) >= 0, name, "status=" + r.status + " error=" + (r.json && r.json.error));
    return r;
  };
  await bad({ subagentModel: { provider: "x", model: "" } }, "成对", "E1 仅 provider 无 model ⇒ 400 成对填写");
  await bad({ subagentModel: { provider: "", model: "y" } }, "成对", "E2 仅 model 无 provider ⇒ 400 成对填写");
  await bad({ subagentModel: { provider: "", model: "", reasoningEffort: "high" } }, "成对", "E3 仅 effort ⇒ 400 成对填写");
  await bad({ subagentModel: { provider: 123, model: "m" } }, "必须是字符串", "E4 provider 非字符串 ⇒ 400");
  await bad({ subagentModel: "abc" }, "必须是对象", "E5 subagentModel 非对象 ⇒ 400");
  await bad({ subagentModel: [] }, "必须是对象", "E6 subagentModel 数组 ⇒ 400");
  await bad({ subagentModel: { provider: "bad-provider", model: "x" } }, "LLM_PROVIDER_NOT_FOUND", "E7 llm.resolveCallConfig 拒绝 provider ⇒ 400 校验失败并带原错");
  await bad({ subagentModel: { provider: "p", model: "m", reasoningEffort: "bad-effort" } }, "LLM_EFFORT_UNSUPPORTED", "E8 llm 拒绝 reasoningEffort ⇒ 400 校验失败并带原错");
  const disk = readUserCfgFile(sc.h);
  R.ok(disk === null, "E9 所有非法 POST 均未落盘 .config.json", JSON.stringify(disk));
  const g = await callRoute(route, "GET");
  R.ok(g.json && eq(g.json.cfg.subagentModel, EMPTY), "E10 非法 POST 后生效值仍为默认空路由", JSON.stringify(g.json && g.json.cfg && g.json.cfg.subagentModel));
  // 先合法配置，再非法提交 → 旧值保持
  const okPost = await callRoute(route, "POST", { subagentModel: { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" } });
  R.ok(okPost.status === 200 && okPost.json && okPost.json.ok === true, "E11 合法路由先落盘", "status=" + okPost.status);
  await bad({ subagentModel: { provider: "bad-provider", model: "x" } }, "LLM_PROVIDER_NOT_FOUND", "E12 已配置后非法提交仍 400");
  const g2 = await callRoute(route, "GET");
  R.ok(g2.json && eq(g2.json.cfg.subagentModel, { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" }), "E13 非法提交不破坏已有合法配置（旧值保持）", JSON.stringify(g2.json && g2.json.cfg && g2.json.cfg.subagentModel));
  const disk2 = readUserCfgFile(sc.h) || {};
  R.ok(eq(disk2.subagentModel, { provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" }), "E14 磁盘仍保持旧合法配置", JSON.stringify(disk2.subagentModel));
}

// ═══════════════════ F. llm 服务缺失 + 显式 agentOptions 优先 ═══════════════════
{
  const cap = mkSub02({ text: "NULL-LLM" });
  const sc = await boot("no-llm", { subagents: cap.sub, llm: null });
  const route = sc.routes.find((x) => x.path === "/dsh-memory/config");
  const post = await callRoute(route, "POST", { subagentModel: { provider: "p", model: "m", reasoningEffort: "" } });
  R.ok(post.status === 200 && post.json && post.json.ok === true && eq(post.json.cfg.subagentModel, { provider: "p", model: "m", reasoningEffort: "" }), "F1 宿主 llm 服务缺失时仅形状校验放行并落盘（spawn 时由宿主兜底校验）", "status=" + post.status + " " + post.text.slice(0, 160));
  const hooks = sc.mod.__p4Hooks || {};
  let runExp = null, threwExp = null;
  try { runExp = await hooks.startSubagentCompat(cap.sub, { label: "explicit", prompt: [{ type: "text", text: "P" }], agentOptions: { provider: "explicit-provider", model: "explicit-model" } }); } catch (e) { threwExp = e; }
  const gotExp = cap.calls[cap.calls.length - 1] || {};
  R.ok(!threwExp && !!runExp && eq(gotExp.agentOptions, { provider: "explicit-provider", model: "explicit-model" }), "F2 调用方显式传入的 agentOptions 优先，不被插件配置覆盖", threwExp ? threwExp.message : JSON.stringify(gotExp.agentOptions));
  let runCfg = null, threwCfg = null;
  try { runCfg = await hooks.startSubagentCompat(cap.sub, { label: "from-cfg", prompt: [{ type: "text", text: "P" }] }); } catch (e) { threwCfg = e; }
  const gotCfg = cap.calls[cap.calls.length - 1] || {};
  R.ok(!threwCfg && !!runCfg && eq(gotCfg.agentOptions, { provider: "p", model: "m" }), "F3 未显式传时仍注入插件配置路由", threwCfg ? threwCfg.message : JSON.stringify(gotCfg.agentOptions));
}

// ═══════════════════ G. buildActivationSpec：两种宿主 spec 形状均携带 agentOptions ═══════════════════
{
  const sc = await boot("spec", {});
  const H = sc.mod.__subagentHooks || {};
  if (typeof H.buildSpec === "function") {
    const flat = H.buildSpec({ label: "L", prompt: [], agentOptions: { provider: "p", model: "m" } }, "flat");
    const nested = H.buildSpec({ label: "L", prompt: [], agentOptions: { provider: "p", model: "m" } }, "nested");
    R.ok(eq(flat.agentOptions, { provider: "p", model: "m" }) && flat.provider === "spawn" && flat.delivery === "caller", "G1 flat（0.2.2+/0.3.x）：agentOptions 在 spec 顶层", JSON.stringify(flat.agentOptions));
    R.ok(nested.request && eq(nested.request.agentOptions, { provider: "p", model: "m" }) && !own(nested.agentOptions, "provider"), "G2 nested（0.2.1）：agentOptions 在 spec.request 内", JSON.stringify(nested.request && nested.request.agentOptions));
  } else R.skip("G1/G2 buildActivationSpec", "缺 __subagentHooks.buildSpec");
}

await sleep(100);
finish(R);
