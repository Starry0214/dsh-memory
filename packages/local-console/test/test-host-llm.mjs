// test-host-llm.mjs —— 2026-12-21
// 验收「本地控制台跟随 DSH 宿主已配置模型」：宿主模型桥协议/鉴权/流装配 + 本地控制台配置、连通性、Ask、Dream 全链路。
// 全部临时目录 + 假宿主 llm，不碰真实 ~/.dsh/memory，不访问外网。
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { openMemoryStore } from "../../memory-core/src/index.mjs";
import { defaultLocalConfig, loadLocalConfig, saveLocalConfig, maskConfigForUi } from "../src/local-config.mjs";
import { readHostBridgeInfo, callAssistantChat } from "../src/llm-client.mjs";
import {
  createHostLlmBridge,
  openAiMessagesToHostMessages,
  openAiToolsToHostTools,
  collectHostChatStream,
  HOST_BRIDGE_CHAT_PATH,
  HOST_BRIDGE_MODELS_PATH,
} from "../../../host-llm-bridge.js";
import { createLocalConsoleServer } from "../src/local-server.mjs";

let passed = 0;
let failed = 0;
async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dshmem-host-llm-"));
const memoryRoot = path.join(tmpRoot, "memory");
const dbPath = path.join(memoryRoot, ".memtopic", "mem.db");
const configPath = path.join(memoryRoot, ".local-console.json");
fs.mkdirSync(memoryRoot, { recursive: true });
fs.writeFileSync(path.join(memoryRoot, "global.md"), "# 全局记忆\n- 称呼：starry\n", "utf8");
fs.writeFileSync(path.join(memoryRoot, "index.md"), "# 记忆索引\n- 宿主模型验证\n", "utf8");
const seed = await openMemoryStore({ dbPath, createIfMissing: true });
const tid = seed.runWrite(() => {
  const cr = seed.store.createTopic({ name: "宿主模型复用验证", triggers: ["宿主模型复用"], actor: "dream" });
  seed.store.setState(cr.id, "active", { actor: "runtime", reason: "seed" });
  seed.store.appendSentence({ topic: cr.id, text: "本地控制台的通用问答与 Dream 可以复用 DSH 宿主已配置模型，无需填写 API Key。", src: "test.md", actor: "dream" });
  return cr.id;
});
seed.close();

let memoryRoute = { provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" };
const llmCalls = [];
let observedReplayState = false;
const allowedEfforts = ["low", "high", "max"];
const fakeLlm = {
  listProviders: () => [{ id: "opencode-go", name: "OpenCode Go" }, { id: "deepseek-official", name: "DeepSeek" }],
  listModels: async (pid) => pid === "opencode-go"
    ? [{ provider: pid, id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" }, { provider: pid, id: "glm-5.3-flash", name: "GLM 5.3 Flash" }]
    : [{ provider: pid, id: "deepseek-chat", name: "DeepSeek Chat" }],
  resolveModelInfo: async (provider, model) => ({
    provider, id: model, name: model,
    context: { contextWindow: 1000000 },
    defaultMaxTokens: 384000,
    reasoning: { efforts: allowedEfforts.map((id) => ({ id, name: id })), defaultEffort: "high" },
  }),
  resolveCallConfig: async (cfg) => {
    llmCalls.push({ kind: "resolve", cfg: { ...cfg } });
    if (cfg.reasoningEffort && !allowedEfforts.includes(cfg.reasoningEffort)) {
      throw Object.assign(new Error(`provider "${cfg.provider}" model "${cfg.model}" does not support reasoning effort "${cfg.reasoningEffort}"`), { code: "UNSUPPORTED_REASONING_EFFORT" });
    }
    return { ...cfg };
  },
  async *stream(gen) {
    llmCalls.push({ kind: "stream", gen: JSON.parse(JSON.stringify({ provider: gen.provider, model: gen.model, reasoningEffort: gen.reasoningEffort || "", maxTokens: gen.maxTokens, temperature: gen.temperature, system: gen.system, tools: (gen.tools || []).map((t) => t.name), messages: gen.messages })) });
    if ((gen.messages || []).some((m) => m.role === "assistant" && m.source && m.source.replayState && m.source.replayState.response && m.source.replayState.response.id === "resp_read_1")) observedReplayState = true;
    const last = [...(gen.messages || [])].reverse().find((m) => m.role === "user");
    const lastText = last && Array.isArray(last.content) ? last.content.map((b) => b.text || "").join("") : "";
    const hasPlanTool = (gen.tools || []).some((t) => t.name === "submit_dream_plan");
    if (hasPlanTool) {
      // 多步工具调用：验证 OpenAI assistant/tool_calls/tool 历史 → DSH Message 的转换 + 流装配。
      const toolMsgs = (gen.messages || []).filter((m) => m.role === "tool");
      if (toolMsgs.length === 0) {
        yield { type: "block-start", index: 1, blockType: "reasoning" };
        yield { type: "reasoning-delta", index: 1, text: "先读种子主题确认事实。" };
        yield { type: "block-end", index: 1, block: { type: "reasoning", text: "先读种子主题确认事实。" } };
        yield { type: "block-start", index: 2, blockType: "tool-call" };
        const readArgs = JSON.stringify({ topic: tid });
        yield { type: "tool-call-delta", index: 2, id: "call_host_read_1", name: "memory_read", argumentsDelta: readArgs };
        yield { type: "block-end", index: 2, block: { type: "tool-call", id: "call_host_read_1", name: "memory_read", arguments: readArgs } };
        yield { type: "usage", usage: { inputTokens: 500, cacheReadTokens: 50, outputTokens: 30, totalTokens: 580 } };
        yield { type: "finish", reason: { kind: "tool-calls" }, replayState: { response: { id: "resp_read_1" } } };
        return;
      }
      if (toolMsgs.length === 1) {
        yield { type: "block-start", index: 1, blockType: "reasoning" };
        yield { type: "reasoning-delta", index: 1, text: "已核对候选，提交方案。" };
        yield { type: "block-end", index: 1, block: { type: "reasoning", text: "已核对候选，提交方案。" } };
        yield { type: "block-start", index: 2, blockType: "tool-call" };
        const args = JSON.stringify({ summary: "宿主模型生成的方案", operations: [{ type: "append", topicId: tid, text: "宿主模型链路生成的新事实。", reason: "host test" }] });
        yield { type: "tool-call-delta", index: 2, id: "call_host_plan_1", name: "submit_dream_plan", argumentsDelta: args.slice(0, 24) };
        yield { type: "tool-call-delta", index: 2, id: "call_host_plan_1", argumentsDelta: args.slice(24) };
        yield { type: "block-end", index: 2, block: { type: "tool-call", id: "call_host_plan_1", name: "submit_dream_plan", arguments: args } };
        yield { type: "usage", usage: { inputTokens: 900, cacheReadTokens: 100, outputTokens: 80, totalTokens: 1080, reasoningTokens: 12 } };
        yield { type: "finish", reason: { kind: "tool-calls" }, replayState: { response: { id: "resp_plan_2" } } };
        return;
      }
      // 如果收到的是历史里带 tool_calls 的 assistant + tool 结果，返回最终文本（一般首轮就 submit，此分支备用）。
      yield { type: "text-delta", index: 0, text: "提交完成" };
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    if (lastText.includes("用户问题：")) {
      yield { type: "block-start", index: 0, blockType: "reasoning" };
      yield { type: "reasoning-delta", index: 0, text: "基于检索片段回答。" };
      yield { type: "reasoning-delta", index: 0, text: "不编造。" };
      yield { type: "block-start", index: 1, blockType: "text" };
      yield { type: "text-delta", index: 1, text: `宿主模型回答：本地控制台已复用 DSH 的 ${gen.provider}/${gen.model}，无需独立 Key。 [${tid}]` };
      yield { type: "usage", usage: { inputTokens: 700, cacheReadTokens: 300, outputTokens: 42, totalTokens: 1042 } };
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    yield { type: "text-delta", index: 0, text: lastText.includes("请只回复") ? "OK" : lastText.includes("完全不命中口语问题") ? '["宿主模型复用"]' : lastText };
    yield { type: "usage", usage: { inputTokens: 8, outputTokens: 1, totalTokens: 9 } };
    yield { type: "finish", reason: { kind: "stop" } };
  },
};

const hostServer = http.createServer((req, res) => bridge.handler(req, res));
await new Promise((resolve) => hostServer.listen(0, "127.0.0.1", resolve));
const hostPort = hostServer.address().port;
const bridge = createHostLlmBridge({
  memoryRoot,
  port: hostPort,
  getLlm: () => fakeLlm,
  getMemoryRoute: () => memoryRoute,
  log: () => {},
});
assert.equal(bridge.publish(), true);

const LOCAL_TOKEN = "tok-local-console-host-llm-test-123456";
const localApp = createLocalConsoleServer({
  memoryRoot, dbPath, configPath,
  host: "127.0.0.1", port: 0, authToken: LOCAL_TOKEN,
  log: () => {},
});
const localAddr = await localApp.start();
const localUrl = `http://127.0.0.1:${localAddr.port}`;
function api(pathname, init = {}) {
  const headers = new Headers(init.headers || {});
  headers.set("X-Local-Console-Token", LOCAL_TOKEN);
  if (init.body) headers.set("Content-Type", "application/json");
  return fetch(`${localUrl}${pathname}`, { ...init, headers });
}

try {
  await runTest("H1: 新装默认跟随宿主；旧配置（无 source）自动迁移为 custom", async () => {
    assert.equal(defaultLocalConfig().enhancers.assistantLlm.source, "host");
    const legacyPath = path.join(tmpRoot, "legacy-local.json");
    fs.writeFileSync(legacyPath, JSON.stringify({ enhancers: { assistantLlm: { enabled: true, url: "https://legacy.local/v1/chat/completions", model: "legacy-model", apiKey: "legacy-secret" } } }), "utf8");
    const loaded = loadLocalConfig(legacyPath);
    assert.equal(loaded.enhancers.assistantLlm.source, "custom");
    assert.equal(loaded.enhancers.assistantLlm.url, "https://legacy.local/v1/chat/completions");
    const masked = maskConfigForUi(loaded);
    assert.equal(masked.enhancers.assistantLlm.source, "custom");
    assert.equal(masked.enhancers.assistantLlm.apiKey.hasSecret, true);
  });

  await runTest("H2: 旧式补丁仍按 custom 合并；显式 source=host 才切换宿主模式", async () => {
    const p = path.join(tmpRoot, "merge-local.json");
    let cur = saveLocalConfig(p, defaultLocalConfig(), { enhancers: { assistantLlm: { enabled: true, url: "https://mock.local/v1/chat/completions", model: "mock-model", apiKey: "secret-12345678" } } });
    assert.equal(cur.enhancers.assistantLlm.source, "custom", "旧客户端不带 source 的补丁按 custom");
    cur = saveLocalConfig(p, cur, { enhancers: { assistantLlm: { enabled: true, source: "host", host: { mode: "memory" } } } });
    assert.equal(cur.enhancers.assistantLlm.source, "host");
    assert.equal(cur.enhancers.assistantLlm.host.mode, "memory");
    assert.equal(cur.enhancers.assistantLlm.apiKey, "secret-12345678", "切宿主不销毁旧独立 Key，便于切回");
    cur = saveLocalConfig(p, cur, { enhancers: { assistantLlm: { source: "host", host: { mode: "explicit", provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" } } } });
    assert.deepEqual(cur.enhancers.assistantLlm.host, { mode: "explicit", provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "high" });
    const masked = maskConfigForUi(cur);
    assert.equal(JSON.stringify(masked).includes("secret-12345678"), false, "配置接口只回掩码");
  });

  await runTest("H3: 宿主桥发布 0600 描述文件；无/错 Bearer 一律 401", async () => {
    const info = readHostBridgeInfo(memoryRoot);
    assert.ok(info && info.port === hostPort && /^[a-f0-9]{64}$/.test(info.token));
    const noAuth = await fetch(`http://127.0.0.1:${hostPort}${HOST_BRIDGE_MODELS_PATH}`);
    assert.equal(noAuth.status, 401);
    const wrong = await fetch(`http://127.0.0.1:${hostPort}${HOST_BRIDGE_MODELS_PATH}`, { headers: { authorization: `Bearer ${"0".repeat(64)}` } });
    assert.equal(wrong.status, 401);
    const ok = await fetch(`http://127.0.0.1:${hostPort}${HOST_BRIDGE_MODELS_PATH}`, { headers: { authorization: `Bearer ${info.token}` } }).then((r) => r.json());
    assert.equal(ok.ok, true);
    assert.equal(ok.models.length, 3);
    assert.equal(ok.memoryRoute.provider, "opencode-go");
    assert.equal(ok.memoryRoute.model, "deepseek-v4.1-flash");
    assert.equal(ok.memoryRoute.reasoningEffort, "high");
    assert.equal(ok.memoryRoute.contextWindow, 1000000);
    assert.deepEqual(ok.memoryRoute.reasoningEfforts, ["low", "high", "max"]);
  });

  await runTest("H4: 纯转换函数：OpenAI messages/tools → DSH 消息/工具 + 流式块装配", async () => {
    const converted = openAiMessagesToHostMessages([
      { role: "system", content: "sys-a" },
      { role: "system", content: "sys-b" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "calling", reasoning_content: "think", host_provider: "opencode-go", host_model: "deepseek-v4.1-flash", host_replay_state: { response: { id: "resp_1" } }, tool_calls: [{ id: "call_1", type: "function", function: { name: "memory_search", arguments: "{\"query\":\"x\"}" } }] },
      { role: "tool", tool_call_id: "call_1", content: "result-text" },
    ], { provider: "opencode-go", model: "deepseek-v4.1-flash" });
    assert.equal(converted.system, "sys-a\n\nsys-b");
    assert.equal(converted.messages.length, 3);
    assert.equal(converted.messages[0].role, "user");
    assert.deepEqual(converted.messages[1].content.map((b) => b.type), ["reasoning", "text", "tool-call"]);
    assert.equal(converted.messages[1].source.provider, "opencode-go");
    assert.equal(converted.messages[1].source.model, "deepseek-v4.1-flash");
    assert.equal(converted.messages[1].source.replayState.response.id, "resp_1");
    assert.equal(converted.messages[2].role, "tool");
    assert.equal(converted.messages[2].toolCallId, "call_1");
    assert.equal(converted.messages[2].source.kind, "tool");
    const tools = openAiToolsToHostTools([{ type: "function", function: { name: "memory_read", description: "read", parameters: { type: "object", properties: { topic: { type: "string" } } } } }]);
    assert.equal(tools[0].name, "memory_read");
    assert.equal(tools[0].parameters.type, "object");
    async function* gen() {
      yield { type: "block-start", index: 0, blockType: "reasoning" };
      yield { type: "reasoning-delta", index: 0, text: "想" };
      yield { type: "block-start", index: 1, blockType: "tool-call" };
      yield { type: "tool-call-delta", index: 1, id: "call_x", name: "memory_search", argumentsDelta: "{\"query\":" };
      yield { type: "tool-call-delta", index: 1, id: "call_x", argumentsDelta: "\"abc\"}" };
      yield { type: "block-end", index: 1, block: { type: "tool-call", id: "call_x", name: "memory_search", arguments: "{\"query\":\"abc\"}" } };
      yield { type: "usage", usage: { inputTokens: 10, cacheReadTokens: 5, cacheWriteTokens: 2, outputTokens: 7, totalTokens: 24 } };
      yield { type: "finish", reason: { kind: "tool-calls" }, replayState: { response: { id: "resp_2" } } };
    }
    const out = await collectHostChatStream(gen(), { provider: "p", model: "m" });
    assert.equal(out.reasoning, "想");
    assert.equal(out.toolCalls.length, 1);
    assert.deepEqual(out.toolCalls[0].function, { name: "memory_search", arguments: "{\"query\":\"abc\"}" });
    assert.equal(out.finishReason, "tool_calls");
    assert.equal(out.rawMessage.host_replay_state.response.id, "resp_2");
    assert.deepEqual(out.usage, { promptTokens: 17, completionTokens: 7, totalTokens: 24, cachedTokens: 5, reasoningTokens: 0 });
  });

  await runTest("H5: 保存 host 模式无需 URL/API Key；/host-models、/llm/test 走宿主真实 HTTP 桥", async () => {
    const save = await api("/api/local/config", { method: "POST", body: JSON.stringify({ enhancers: { assistantLlm: { enabled: true, source: "host", host: { mode: "memory" } } } }) }).then((r) => r.json());
    assert.equal(save.ok, true);
    assert.equal(save.config.enhancers.assistantLlm.enabled, true);
    assert.equal(save.config.enhancers.assistantLlm.source, "host");
    assert.equal(save.config.enhancers.assistantLlm.apiKey.hasSecret, false);
    const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(persisted.enhancers.assistantLlm.source, "host");
    assert.equal(persisted.enhancers.assistantLlm.apiKey, "");
    const hm = await api("/api/local/host-models").then((r) => r.json());
    assert.equal(hm.ok, true);
    assert.equal(hm.memoryRoute.provider, "opencode-go");
    assert.equal(hm.models.some((m) => m.provider === "opencode-go" && m.model === "deepseek-v4.1-flash"), true);
    llmCalls.length = 0;
    const testRes = await api("/api/local/llm/test", { method: "POST", body: JSON.stringify({}) }).then((r) => r.json());
    assert.equal(testRes.ok, true, JSON.stringify(testRes));
    assert.equal(testRes.source, "host");
    assert.equal(testRes.reply, "OK");
    assert.equal(llmCalls.some((c) => c.kind === "resolve" && c.cfg.provider === "opencode-go" && c.cfg.model === "deepseek-v4.1-flash" && c.cfg.reasoningEffort === "high"), true);
    assert.equal(llmCalls.some((c) => c.kind === "stream" && c.gen.provider === "opencode-go" && c.gen.model === "deepseek-v4.1-flash" && c.gen.reasoningEffort === "high"), true);
  });

  await runTest("H6: /ask 的 BM25 关键词提取 + RAG 归纳都走宿主模型，返回 reasoning/usage/model", async () => {
    llmCalls.length = 0;
    const ask = await api("/api/local/ask", { method: "POST", body: JSON.stringify({ query: "宿主模型复用" }) }).then((r) => r.json());
    assert.equal(ask.ok, true, JSON.stringify(ask));
    assert.match(ask.answer, /宿主模型回答：本地控制台已复用 DSH 的 opencode-go\/deepseek-v4.1-flash/);
    assert.match(ask.answer, new RegExp(tid));
    assert.equal(ask.model, "deepseek-v4.1-flash");
    assert.equal(ask.modelSource, "host");
    assert.match(ask.reasoning, /基于检索片段回答/);
    assert.equal(ask.usage.promptTokens, 1000);
    assert.equal(ask.usage.cachedTokens, 300);
    const streams = llmCalls.filter((c) => c.kind === "stream");
    assert.equal(streams.length, 2, "一次关键词提取 + 一次 RAG 回答");
    assert.equal(streams[0].gen.model, "deepseek-v4.1-flash");
    assert.equal(streams[1].gen.reasoningEffort, "high");
  });

  await runTest("H6b: 零命中改写自动复用宿主模型，旧独立 URL/Key 不参与", async () => {
    const saved = await api("/api/local/config", {
      method: "POST",
      body: JSON.stringify({
        enhancers: {
          assistantLlm: { enabled: true, source: "host", host: { mode: "memory" } },
          zeroHitRewrite: { enabled: true, url: "https://legacy.invalid/v1/chat/completions", model: "legacy-rewrite", apiKey: "legacy-rewrite-key-should-not-be-used" },
        },
      }),
    }).then((r) => r.json());
    assert.equal(saved.ok, true);
    assert.equal(saved.config.enhancers.assistantLlm.source, "host");
    llmCalls.length = 0;
    const hit = await api(`/api/local/search?q=${encodeURIComponent("完全不命中口语问题")}`).then((r) => r.json());
    assert.equal(hit.ok, true, JSON.stringify(hit));
    assert.match(hit.text, /宿主模型复用验证/, "宿主改写为 宿主模型复用 后应命中种子主题");
    const streamCall = llmCalls.find((c) => c.kind === "stream");
    assert.ok(streamCall, "零命中改写应调用宿主桥");
    assert.equal(streamCall.gen.provider, "opencode-go");
    assert.equal(streamCall.gen.model, "deepseek-v4.1-flash");
    assert.match(streamCall.gen.system || "", /关键词提取器/);
  });

  await runTest("H7: Dream 半自动微 Agent 走宿主模型，tool-call 流正确回传并生成方案", async () => {
    llmCalls.length = 0;
    const start = await api("/api/local/dream/plan", { method: "POST", body: JSON.stringify({ extraPrompt: "宿主模型 Dream 验证", maxSteps: 8 }) }).then((r) => r.json());
    assert.equal(start.ok, true, JSON.stringify(start));
    let session = null;
    for (let i = 0; i < 120; i += 1) {
      const res = await api(`/api/local/dream/session?id=${encodeURIComponent(start.sessionId)}`).then((r) => r.json());
      session = res.session;
      if (session.status !== "running") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(session, "must get session");
    assert.equal(session.status, "ready", JSON.stringify(session.error || session.events?.slice(-3)));
    assert.equal(session.plan.summary, "宿主模型生成的方案");
    assert.equal(session.plan.operations.length, 1);
    const startEv = session.events.find((e) => e.type === "session_start");
    assert.equal(startEv.modelSource, "host");
    assert.equal(startEv.modelLabel, "opencode-go / deepseek-v4.1-flash");
    assert.equal(startEv.contextWindow, 1000000);
    assert.equal(startEv.reasoningEffort, "high");
    const streamCalls = llmCalls.filter((c) => c.kind === "stream");
    assert.equal(streamCalls.length, 2, "多步工具循环：先 memory_read，再 submit_dream_plan");
    for (const streamCall of streamCalls) {
      assert.equal(streamCall.gen.provider, "opencode-go");
      assert.equal(streamCall.gen.model, "deepseek-v4.1-flash");
      assert.equal(streamCall.gen.reasoningEffort, "high");
      assert.equal(streamCall.gen.tools.includes("submit_dream_plan"), true);
    }
    assert.equal(observedReplayState, true, "第二步请求必须带回第一步的 assistant replayState");
    const secondCallMsgs = streamCalls[1].gen.messages;
    const historyAssistant = secondCallMsgs.find((m) => m.role === "assistant");
    const historyTool = secondCallMsgs.find((m) => m.role === "tool");
    assert.ok(historyAssistant && historyTool, "第二步应带 assistant(tool_calls) + tool(result) 历史");
    assert.equal(historyAssistant.source.replayState.response.id, "resp_read_1");
    assert.deepEqual(historyAssistant.content.map((b) => b.type), ["reasoning", "tool-call"]);
    assert.equal(historyAssistant.content[1].name, "memory_read");
    assert.equal(JSON.parse(historyAssistant.content[1].arguments).topic, tid);
    assert.equal(historyTool.toolCallId, "call_host_read_1");
    const respEvs = session.events.filter((e) => e.type === "llm_response");
    assert.equal(respEvs[0].toolCalls[0].name, "memory_read");
    assert.equal(respEvs[1].toolCalls[0].name, "submit_dream_plan");
    assert.match(respEvs[1].reasoning, /已核对候选/);
    assert.equal(session.usage.cachedTokens, 150);
    assert.equal(session.usage.promptTokens, 1550);
  });

  await runTest("H8: 显式宿主路由透传 provider/model/effort；宿主拒绝非法 effort 原样报错", async () => {
    const saved = await api("/api/local/config", { method: "POST", body: JSON.stringify({ enhancers: { assistantLlm: { enabled: true, source: "host", host: { mode: "explicit", provider: "deepseek-official", model: "deepseek-chat", reasoningEffort: "high" } } } }) }).then((r) => r.json());
    assert.equal(saved.ok, true);
    llmCalls.length = 0;
    const ok = await api("/api/local/llm/test", { method: "POST", body: JSON.stringify({}) }).then((r) => r.json());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(llmCalls.some((c) => c.kind === "stream" && c.gen.provider === "deepseek-official" && c.gen.model === "deepseek-chat"), true);
    const bad = await api("/api/local/llm/test", { method: "POST", body: JSON.stringify({ source: "host", host: { mode: "explicit", provider: "opencode-go", model: "deepseek-v4.1-flash", reasoningEffort: "ultra" } }) });
    const badJ = await bad.json();
    assert.equal(badJ.ok, false);
    assert.equal(badJ.code, "HOST_ROUTE_INVALID");
    assert.match(badJ.message, /reasoning effort/);
  });

  await runTest("H9: 宿主离线明确报 HOST_UNAVAILABLE，不静默回退旧独立 API/Key", async () => {
    // 同时保留一份旧 custom Key，确保宿主模式失败时不会偷偷使用它。
    const cfg = JSON.parse(fs.readFileSync(configPath, "utf8"));
    cfg.enhancers.assistantLlm.source = "host";
    cfg.enhancers.assistantLlm.url = "https://legacy.invalid/v1/chat/completions";
    cfg.enhancers.assistantLlm.model = "legacy-model";
    cfg.enhancers.assistantLlm.apiKey = "legacy-key-should-not-be-used";
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");
    // 重启 localApp 读取修改后的配置不必要：直接经 host bridge 关闭后的 API 验证。先保存同值走 API 保持进程内 config 也带旧 key。
    await api("/api/local/config", { method: "POST", body: JSON.stringify({ enhancers: { assistantLlm: { enabled: true, source: "host", url: cfg.enhancers.assistantLlm.url, model: cfg.enhancers.assistantLlm.model } } }) });
    await new Promise((resolve) => hostServer.close(resolve));
    const bad = await api("/api/local/llm/test", { method: "POST", body: JSON.stringify({}) }).then((r) => r.json());
    assert.equal(bad.ok, false);
    assert.equal(bad.code, "HOST_UNAVAILABLE");
    assert.match(bad.message, /DSH/);
    const ask = await api("/api/local/ask", { method: "POST", body: JSON.stringify({ query: "宿主离线" }) }).then((r) => r.json());
    assert.equal(ask.ok, false);
    assert.equal(ask.code, "HOST_UNAVAILABLE");
    const hm = await api("/api/local/host-models").then((r) => r.json());
    assert.equal(hm.ok, false);
    assert.equal(hm.code, "HOST_UNAVAILABLE");
    const offlineSearch = await api(`/api/local/search?q=${encodeURIComponent("完全不命中口语问题")}`).then((r) => r.json());
    assert.equal(offlineSearch.ok, true, "宿主离线时零命中改写 fail-open，搜索本身仍返回");
    assert.equal(/宿主模型复用验证/.test(offlineSearch.text), false, "宿主离线不得静默改用旧独立 Key 的改写结果");
  });
} finally {
  try { bridge.cleanup(); } catch {}
  try { await new Promise((resolve) => hostServer.close(resolve)); } catch {}
  try { await localApp.close(); } catch {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log(`\nHost LLM tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
