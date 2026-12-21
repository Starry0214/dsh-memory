/**
 * host-llm-bridge.js —— DSH 宿主模型桥（给独立运行的 dsh-memory 本地控制台 / exe 复用宿主已配置聊天模型）
 *
 * 设计：
 *   - 只在本机 127.0.0.1 的 DSH WebServer 上挂两条匿名路由（/dsh-memory-host-llm/chat、/models），
 *     但路由自身强制校验每次宿主启动随机生成的 Bearer bridge token（32 字节 hex）。
 *   - token/port/pid 写到 ~/.dsh/memory/.host-llm-bridge.json（0600）；exe 同用户进程读取它，不接触任何 provider API Key。
 *   - 真正的模型调用走宿主 ctx.llm.resolveCallConfig + ctx.llm.stream：provider 适配、OAuth、重试、推理强度都由宿主处理。
 *   - 对 exe 返回与 llm-client.callChatCompletion 相同的归一化结果，exe 只替换请求通道。
 *
 * 默认路由：跟随 dsh-memory 插件已有的 subagentModel（用户已配置的记忆子代理模型路由）；也可由客户端显式传 provider/model/effort。
 * 本模块只依赖 Node 内置模块，便于 independent 单测。
 */
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

export const HOST_BRIDGE_INFO_NAME = ".host-llm-bridge.json";
export const HOST_BRIDGE_CHAT_PATH = "/dsh-memory-host-llm/chat";
export const HOST_BRIDGE_MODELS_PATH = "/dsh-memory-host-llm/models";
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_LISTED_MODELS = 400;

function trimStr(v, max = 256) {
  return String(v == null ? "" : v).trim().slice(0, max);
}

function bridgeErr(code, message, statusCode = 500) {
  return Object.assign(new Error(String(message || code)), { code, statusCode });
}

function sendJson(res, status, obj) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw bridgeErr("PAYLOAD_TOO_LARGE", "请求体过大", 413);
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("body must be object");
    return obj;
  } catch {
    throw bridgeErr("INVALID_JSON", "请求体不是合法 JSON 对象", 400);
  }
}

export function getBridgeInfoPath(memoryRoot) {
  return path.join(String(memoryRoot || ""), HOST_BRIDGE_INFO_NAME);
}

/** 读取 exe 侧应使用的 bridge 描述；由 exe/local-console 共用。 */
export function readBridgeInfo(memoryRoot) {
  const file = getBridgeInfoPath(memoryRoot);
  try {
    const obj = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!obj || typeof obj !== "object") return null;
    const port = Number(obj.port);
    const token = String(obj.token || "");
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !/^[a-f0-9]{64}$/i.test(token)) return null;
    return { ...obj, port, token, file };
  } catch {
    return null;
  }
}

/** 把 OpenAI Chat Completions 形状的 messages 转成 DSH RequestMessage（并摘出 system 文本）。 */
export function openAiMessagesToHostMessages(messages, route = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const systems = [];
  const out = [];
  const makeId = () => randomUUID();
  const textOf = (content) => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return content == null ? "" : String(content);
    return content
      .map((p) => {
        if (typeof p === "string") return p;
        if (p && typeof p === "object" && (p.type === "text" || p.type === "input_text") && typeof p.text === "string") return p.text;
        return "";
      })
      .join("");
  };
  for (const msg of list) {
    if (!msg || typeof msg !== "object") continue;
    const role = String(msg.role || "");
    if (role === "system") {
      const t = textOf(msg.content);
      if (t) systems.push(t);
      continue;
    }
    if (role === "user") {
      const text = textOf(msg.content);
      out.push({ id: makeId(), role: "user", source: { kind: "user" }, content: [{ type: "text", text }] });
      continue;
    }
    if (role === "assistant") {
      const content = [];
      const reasoning = msg.reasoning_content != null ? String(msg.reasoning_content) : (msg.reasoning != null ? String(msg.reasoning) : "");
      if (reasoning) content.push({ type: "reasoning", text: reasoning });
      const text = textOf(msg.content);
      if (text) content.push({ type: "text", text });
      for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
        const fn = tc && typeof tc === "object" ? (tc.function || {}) : {};
        const id = trimStr(tc && tc.id ? tc.id : `call_${makeId()}`, 256);
        content.push({
          type: "tool-call",
          id,
          name: trimStr(fn.name != null ? fn.name : tc.name, 256),
          arguments: typeof fn.arguments === "string" ? fn.arguments : JSON.stringify(fn.arguments == null ? {} : fn.arguments),
        });
      }
      out.push({
        id: makeId(),
        role: "assistant",
        source: {
          kind: "model",
          provider: trimStr(msg.host_provider || route.provider),
          model: trimStr(msg.host_model || route.model),
          ...(msg.host_replay_state !== undefined && msg.host_replay_state !== null ? { replayState: msg.host_replay_state } : {}),
        },
        content,
      });
      continue;
    }
    if (role === "tool") {
      const id = trimStr(msg.tool_call_id != null ? msg.tool_call_id : msg.callId, 256);
      const text = textOf(msg.content);
      out.push({
        id: makeId(),
        role: "tool",
        source: { kind: "tool", callId: id },
        toolCallId: id,
        isError: msg.isError === true,
        content: [{ type: "text", text }],
      });
      continue;
    }
    throw bridgeErr("INVALID_MESSAGE_ROLE", `不支持的聊天消息角色：${role || "(empty)"}`, 400);
  }
  return { messages: out, system: systems.length ? systems.join("\n\n") : undefined };
}

/** 把 OpenAI tools（或已是 DSH ToolSchema）转成宿主 ToolSchema[]。 */
export function openAiToolsToHostTools(tools) {
  if (!Array.isArray(tools)) return [];
  const out = [];
  for (const item of tools) {
    if (!item || typeof item !== "object") continue;
    const fn = item.type === "function" && item.function && typeof item.function === "object" ? item.function : item;
    const name = trimStr(fn.name, 256);
    if (!name) continue;
    const parameters = fn.parameters && typeof fn.parameters === "object" && !Array.isArray(fn.parameters)
      ? fn.parameters
      : { type: "object", properties: {} };
    out.push({ name, description: String(fn.description || name), parameters });
  }
  return out;
}

/** 将宿主 StreamChunk 序列装配成 llm-client 兼容的归一化响应。 */
export async function collectHostChatStream(stream, route = {}) {
  const entries = new Map();
  const ensure = (index, type) => {
    let e = entries.get(index);
    if (!e) {
      e = { type: type || "text", text: "", reasoning: "", args: "", id: "", name: "", block: null };
      entries.set(index, e);
    }
    if (type && !e.type) e.type = type;
    return e;
  };
  let usage = null;
  let finish = { kind: "stop" };
  let replayState;
  for await (const ch of stream || []) {
    if (!ch || typeof ch !== "object") continue;
    const index = Number.isFinite(Number(ch.index)) ? Number(ch.index) : 0;
    switch (ch.type) {
      case "block-start": {
        const e = ensure(index, String(ch.blockType || "text"));
        e.type = String(ch.blockType || e.type || "text");
        break;
      }
      case "text-delta": {
        const e = ensure(index, "text");
        e.text += String(ch.text || "");
        break;
      }
      case "reasoning-delta": {
        const e = ensure(index, "reasoning");
        e.reasoning += String(ch.text || "");
        break;
      }
      case "tool-call-delta": {
        const e = ensure(index, "tool-call");
        if (ch.id) e.id = String(ch.id);
        if (ch.name) e.name = String(ch.name);
        e.args += String(ch.argumentsDelta || "");
        break;
      }
      case "block-end": {
        const block = ch.block && typeof ch.block === "object" ? ch.block : null;
        if (block) {
          const e = ensure(index, String(block.type || "text"));
          e.type = String(block.type || e.type);
          e.block = block;
          if (block.type === "tool-call") {
            e.id = String(block.id || e.id || "");
            e.name = String(block.name || e.name || "");
            e.args = typeof block.arguments === "string" ? block.arguments : JSON.stringify(block.arguments || {});
          } else if (block.type === "reasoning") {
            e.reasoning = String(block.text || e.reasoning || "");
          } else if (block.type === "text") {
            e.text = String(block.text || e.text || "");
          }
        }
        break;
      }
      case "usage": {
        usage = ch.usage && typeof ch.usage === "object" ? ch.usage : null;
        break;
      }
      case "finish": {
        finish = ch.reason && typeof ch.reason === "object" ? ch.reason : finish;
        if (ch.replayState !== undefined) replayState = ch.replayState;
        break;
      }
      default:
        break;
    }
  }
  const kind = String(finish && finish.kind || "stop");
  if (kind === "error" || kind === "aborted") {
    const failure = finish && finish.failure || {};
    const detail = String(failure.message || failure.code || kind);
    throw bridgeErr(kind === "aborted" ? "HOST_LLM_ABORTED" : "HOST_LLM_ERROR", `宿主模型调用失败：${detail}`, kind === "aborted" ? 499 : 502);
  }
  let content = "";
  let reasoning = "";
  const toolCalls = [];
  for (const e of entries.values()) {
    if (e.type === "text") content += e.block && e.block.type === "text" ? String(e.block.text || "") : e.text;
    else if (e.type === "reasoning") reasoning += e.block && e.block.type === "reasoning" ? String(e.block.text || "") : e.reasoning;
    else if (e.type === "tool-call") {
      const id = String(e.id || `call_${randomUUID()}`);
      const name = String(e.name || "");
      const args = typeof e.args === "string" ? e.args : "";
      toolCalls.push({ id, type: "function", function: { name, arguments: args } });
    }
  }
  const trimmedContent = content.trim();
  const trimmedReasoning = reasoning.trim();
  const mapFinish = kind === "tool-calls" ? "tool_calls" : kind === "max-tokens" ? "length" : kind;
  const u = usage || {};
  const promptTokens = (Number(u.inputTokens) || 0) + (Number(u.cacheReadTokens) || 0) + (Number(u.cacheWriteTokens) || 0);
  const completionTokens = Number(u.outputTokens) || 0;
  const totalTokens = Number.isFinite(Number(u.totalTokens)) && Number(u.totalTokens) > 0 ? Number(u.totalTokens) : promptTokens + completionTokens;
  const normalizedUsage = {
    promptTokens,
    completionTokens,
    totalTokens,
    cachedTokens: Number(u.cacheReadTokens) || 0,
    reasoningTokens: Number(u.reasoningTokens) || 0,
  };
  const rawMessage = { role: "assistant", content: trimmedContent || null, host_provider: trimStr(route.provider), host_model: trimStr(route.model) };
  if (trimmedReasoning) rawMessage.reasoning_content = trimmedReasoning;
  if (toolCalls.length) rawMessage.tool_calls = toolCalls;
  if (replayState !== undefined) rawMessage.host_replay_state = replayState;
  return {
    content: trimmedContent,
    reasoning: trimmedReasoning,
    toolCalls,
    finishReason: mapFinish,
    usage: normalizedUsage,
    model: trimStr(route.model),
    rawMessage,
  };
}

/**
 * 创建一个宿主模型桥实例（持有本次宿主启动的随机 token）。
 * @param {object} opts
 * @param {string} opts.memoryRoot - ~/.dsh/memory
 * @param {number} opts.port - DSH WebServer loopback port
 * @param {() => object|null} opts.getLlm - 返回宿主 ctx.llm（可能为 undefined）
 * @param {() => object|null} opts.getMemoryRoute - 返回 {provider,model,reasoningEffort}
 * @param {(msg:string)=>void} [opts.log]
 */
export function createHostLlmBridge(opts = {}) {
  const memoryRoot = String(opts.memoryRoot || "");
  const port = Number(opts.port) || 0;
  const getLlm = typeof opts.getLlm === "function" ? opts.getLlm : () => null;
  const getMemoryRoute = typeof opts.getMemoryRoute === "function" ? opts.getMemoryRoute : () => null;
  const log = typeof opts.log === "function" ? opts.log : () => {};
  const token = randomBytes(32).toString("hex");
  const startedAt = Date.now();
  const info = { version: 1, pid: process.pid, port, token, startedAt, updatedAt: startedAt };
  const infoPath = getBridgeInfoPath(memoryRoot);

  function publish() {
    if (!memoryRoot || !(port > 0)) return false;
    try {
      fs.mkdirSync(memoryRoot, { recursive: true });
      info.updatedAt = Date.now();
      const tmp = `${infoPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(info, null, 2), { encoding: "utf8", mode: 0o600 });
      fs.renameSync(tmp, infoPath);
      return true;
    } catch (e) {
      try { log(`宿主模型桥描述写入失败：${e && e.message ? e.message : e}`); } catch {}
      return false;
    }
  }

  function cleanup() {
    try {
      const cur = readBridgeInfo(memoryRoot);
      if (cur && cur.token === token) fs.rmSync(infoPath, { force: true });
    } catch {}
  }

  function authorized(req) {
    const raw = String((req && req.headers && req.headers.authorization) || "");
    if (!raw.startsWith("Bearer ")) return false;
    const got = Buffer.from(raw.slice(7).trim(), "utf8");
    const expected = Buffer.from(token, "utf8");
    return got.length === expected.length && timingSafeEqual(got, expected);
  }

  function normalizeMemoryRoute() {
    const raw = getMemoryRoute() || {};
    return {
      provider: trimStr(raw.provider),
      model: trimStr(raw.model),
      reasoningEffort: trimStr(raw.reasoningEffort, 64),
    };
  }

  function resolveRoute(requested) {
    const req = requested && typeof requested === "object" ? requested : {};
    const mode = String(req.mode || "memory") === "explicit" ? "explicit" : "memory";
    if (mode === "explicit") {
      const provider = trimStr(req.provider);
      const model = trimStr(req.model);
      if (!provider || !model) throw bridgeErr("HOST_ROUTE_NOT_CONFIGURED", "宿主模型桥：显式路由缺少 provider 或 model", 400);
      return { provider, model, reasoningEffort: trimStr(req.reasoningEffort, 64) || undefined, mode };
    }
    const mem = normalizeMemoryRoute();
    if (!mem.provider || !mem.model) {
      throw bridgeErr("HOST_ROUTE_NOT_CONFIGURED", "宿主模型桥：记忆子代理路由尚未配置。请在 DSH 记忆插件设置中配置模型路由，或在本地控制台选择宿主的具体模型", 400);
    }
    return { provider: mem.provider, model: mem.model, reasoningEffort: mem.reasoningEffort || undefined, mode };
  }

  async function describeRoute(llm, route) {
    const infoOut = { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort || "", mode: route.mode || "memory" };
    try {
      if (llm && typeof llm.resolveModelInfo === "function") {
        const mi = await llm.resolveModelInfo(route.provider, route.model);
        if (mi && typeof mi === "object") {
          if (mi.context && Number(mi.context.contextWindow) > 0) infoOut.contextWindow = Number(mi.context.contextWindow);
          if (Number(mi.defaultMaxTokens) > 0) infoOut.maxTokens = Number(mi.defaultMaxTokens);
          if (mi.reasoning && Array.isArray(mi.reasoning.efforts)) {
            infoOut.reasoningEfforts = mi.reasoning.efforts.map((e) => String(e && e.id != null ? e.id : e)).filter(Boolean);
          }
          if (mi.reasoning && mi.reasoning.defaultEffort != null) infoOut.defaultEffort = String(mi.reasoning.defaultEffort);
          if (mi.name) infoOut.name = String(mi.name);
        }
      }
    } catch {}
    return infoOut;
  }

  async function chat(body) {
    const llm = getLlm();
    if (!llm || typeof llm.stream !== "function") {
      throw bridgeErr("HOST_LLM_SERVICE_UNAVAILABLE", "DSH 宿主 llm 服务不可用（可能尚未就绪或当前为 CLI/headless 模式）", 503);
    }
    const requestedRoute = resolveRoute(body && body.route);
    let callCfg = { provider: requestedRoute.provider, model: requestedRoute.model };
    if (requestedRoute.reasoningEffort) callCfg.reasoningEffort = requestedRoute.reasoningEffort;
    let resolvedCfg = callCfg;
    if (typeof llm.resolveCallConfig === "function") {
      try {
        const r = await llm.resolveCallConfig(callCfg);
        if (r && typeof r === "object") resolvedCfg = r;
      } catch (e) {
        throw bridgeErr("HOST_ROUTE_INVALID", `宿主模型路由校验失败：${e && e.message ? e.message : String(e)}`, 400);
      }
    }
    const route = {
      provider: trimStr(resolvedCfg.provider || callCfg.provider),
      model: trimStr(resolvedCfg.model || callCfg.model),
      reasoningEffort: trimStr(resolvedCfg.reasoningEffort || callCfg.reasoningEffort, 64) || undefined,
      mode: requestedRoute.mode,
    };
    const converted = openAiMessagesToHostMessages(body && body.messages, route);
    const tools = openAiToolsToHostTools(body && body.tools);
    const gen = {
      provider: route.provider,
      model: route.model,
      messages: converted.messages,
    };
    if (converted.system) gen.system = converted.system;
    if (route.reasoningEffort) gen.reasoningEffort = route.reasoningEffort;
    if (tools.length) gen.tools = tools;
    const maxTokens = Number(body && body.maxTokens);
    if (Number.isFinite(maxTokens) && maxTokens > 0) gen.maxTokens = Math.max(1, Math.min(2_000_000, Math.round(maxTokens)));
    const temperature = Number(body && body.temperature);
    if (Number.isFinite(temperature) && temperature >= 0 && temperature <= 2) gen.temperature = temperature;
    const stream = llm.stream(gen);
    if (!stream || typeof stream[Symbol.asyncIterator] !== "function") {
      throw bridgeErr("HOST_LLM_STREAM_INVALID", "宿主 llm.stream 未返回异步流", 502);
    }
    const response = await collectHostChatStream(stream, route);
    response.host = { source: "dsh-host", provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort || "", mode: route.mode };
    return response;
  }

  async function models() {
    const llm = getLlm();
    if (!llm) throw bridgeErr("HOST_LLM_SERVICE_UNAVAILABLE", "DSH 宿主 llm 服务不可用", 503);
    const out = [];
    let providers = [];
    try { providers = (typeof llm.listProviders === "function" ? await llm.listProviders() : []) || []; } catch { providers = []; }
    for (const p of Array.isArray(providers) ? providers : []) {
      const pid = trimStr(p && (p.id || p.provider || p.name));
      if (!pid) continue;
      let list = [];
      try { list = (typeof llm.listModels === "function" ? await llm.listModels(pid) : []) || []; } catch { list = []; }
      for (const m of Array.isArray(list) ? list : []) {
        const mid = trimStr(m && typeof m === "object" ? (m.id || m.model || m.name) : m);
        if (!mid) continue;
        out.push({
          provider: pid,
          providerName: trimStr(p && (p.name || p.id)),
          model: mid,
          name: trimStr(m && typeof m === "object" ? (m.name || m.id || mid) : mid),
        });
        if (out.length >= MAX_LISTED_MODELS) break;
      }
      if (out.length >= MAX_LISTED_MODELS) break;
    }
    let memoryRoute = null;
    let memoryRouteError = null;
    try {
      const route = resolveRoute({ mode: "memory" });
      memoryRoute = await describeRoute(llm, route);
    } catch (e) {
      memoryRouteError = String(e && e.message ? e.message : e);
    }
    return { ok: true, pid: process.pid, port, models: out, memoryRoute, memoryRouteError };
  }

  async function handler(req, res) {
    try {
      const url = new URL(String(req && req.url || "/"), "http://127.0.0.1");
      const isModels = url.pathname === HOST_BRIDGE_MODELS_PATH;
      const isChat = url.pathname === HOST_BRIDGE_CHAT_PATH;
      if (!isModels && !isChat) return sendJson(res, 404, { ok: false, code: "NOT_FOUND", message: "not found" });
      if (!authorized(req)) return sendJson(res, 401, { ok: false, code: "HOST_BRIDGE_UNAUTHORIZED", message: "宿主模型桥鉴权失败" });
      if (isModels) {
        if (String(req.method || "").toUpperCase() !== "GET") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", message: "GET only" });
        return sendJson(res, 200, await models());
      }
      if (String(req.method || "").toUpperCase() !== "POST") return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", message: "POST only" });
      const body = await readJsonBody(req);
      const response = await chat(body);
      return sendJson(res, 200, { ok: true, response });
    } catch (e) {
      const status = Number(e && e.statusCode) || (e && e.code === "PAYLOAD_TOO_LARGE" ? 413 : e && e.code === "HOST_LLM_SERVICE_UNAVAILABLE" ? 503 : 502);
      const code = String(e && e.code || "HOST_LLM_ERROR");
      const message = String(e && e.message ? e.message : e).slice(0, 800);
      try { log(`宿主模型桥请求失败 [${code}] ${message}`); } catch {}
      return sendJson(res, status, { ok: false, code, message });
    }
  }

  return { token, info, infoPath, publish, cleanup, handler, chat, models, resolveRoute };
}
