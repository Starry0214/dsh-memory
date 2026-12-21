/**
 * Shared OpenAI-compatible Chat Completions client supporting thinking/reasoning controls,
 * tool calling, usage normalization, and automatic fallback when a provider rejects
 * vendor-specific thinking parameters.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function normalizeChatUrl(rawUrl) {
  const u = String(rawUrl || "https://api.deepseek.com/v1/chat/completions").trim().replace(/\/+$/, "");
  if (u.endsWith("/chat/completions")) return u;
  if (u.endsWith("/v1")) return `${u}/chat/completions`;
  return `${u}/v1/chat/completions`;
}

export function normalizeEffort(raw) {
  const v = String(raw || "medium").trim().toLowerCase();
  return ["low", "medium", "high", "auto"].includes(v) ? v : "medium";
}

export function buildThinkingBodyFields({ url = "", model = "", thinkingEnabled = false, reasoningEffort = "medium" } = {}) {
  if (!thinkingEnabled) return { fields: {}, hasVendorExt: false };
  const effort = normalizeEffort(reasoningEffort);
  const fields = {};
  if (effort !== "auto") {
    fields.reasoning_effort = effort;
  }

  const lowerUrl = String(url || "").toLowerCase();
  const lowerModel = String(model || "").toLowerCase();
  let hasVendorExt = false;

  if (lowerUrl.includes("dashscope") || lowerUrl.includes("qianwen") || lowerModel.includes("qwen3")) {
    fields.enable_thinking = true;
    const budgetMap = { low: 2048, medium: 8192, high: 24576 };
    if (budgetMap[effort]) fields.thinking_budget = budgetMap[effort];
    hasVendorExt = true;
  } else if (lowerUrl.includes("deepseek") && !lowerModel.includes("reasoner")) {
    fields.thinking = { type: "enabled" };
    hasVendorExt = true;
  }

  return { fields, hasVendorExt };
}

function splitInlineThinkTags(rawText) {
  const text = String(rawText || "");
  const m = text.match(/^\s*<think>([\s\S]*?)<\/think>\s*/i);
  if (!m) return { reasoning: "", content: text };
  return {
    reasoning: m[1].trim(),
    content: text.slice(m[0].length).trim(),
  };
}

export function normalizeUsage(rawUsage = {}) {
  const u = rawUsage && typeof rawUsage === "object" ? rawUsage : {};
  const promptTokens = Number(u.prompt_tokens ?? u.input_tokens) || 0;
  const completionTokens = Number(u.completion_tokens ?? u.output_tokens) || 0;
  const totalTokens = Number(u.total_tokens) || promptTokens + completionTokens;
  const cachedTokens =
    Number(u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cache_read_input_tokens) || 0;
  return { promptTokens, completionTokens, totalTokens, cachedTokens };
}

export async function callChatCompletion(
  {
    url,
    model,
    apiKey,
    messages,
    tools = null,
    toolChoice = null,
    maxTokens = 2048,
    temperature = 0.2,
    thinkingEnabled = false,
    reasoningEffort = "medium",
    timeoutMs = 60000,
    signal = null,
  },
  fetchImpl = fetch
) {
  const endpoint = normalizeChatUrl(url);
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

  const { fields: thinkingFields, hasVendorExt } = buildThinkingBodyFields({
    url: endpoint,
    model,
    thinkingEnabled,
    reasoningEffort,
  });

  const baseBody = {
    model: String(model || "deepseek-chat"),
    messages,
    max_tokens: maxTokens,
  };
  if (!thinkingEnabled && typeof temperature === "number") {
    baseBody.temperature = temperature;
  }
  if (Array.isArray(tools) && tools.length) {
    baseBody.tools = tools;
    if (toolChoice) baseBody.tool_choice = toolChoice;
  }

  function isTransientNetworkError(err) {
    if (!err) return false;
    if (err.code === "LLM_TIMEOUT") return true;
    const msg = String(err.message || "").toLowerCase();
    const causeCode = String(err.cause?.code || "").toUpperCase();
    if (
      ["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED"].includes(
        causeCode
      )
    ) {
      return true;
    }
    return msg.includes("fetch failed") || msg.includes("network") || msg.includes("socket");
  }

  async function postOnce(extraFields, overrideMaxTokens = null) {
    const bodyPayload = { ...baseBody, ...extraFields };
    if (overrideMaxTokens) bodyPayload.max_tokens = overrideMaxTokens;

    const maxAttempts = 3;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (signal?.aborted) {
        throw Object.assign(new Error("请求已被中止"), { name: "AbortError", code: "CANCELLED" });
      }
      const ac = new AbortController();
      let timedOut = false;
      const onAbort = () => ac.abort();
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        ac.abort();
      }, timeoutMs);
      try {
        const resp = await fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(bodyPayload),
          signal: ac.signal,
        });
        const rawText = await resp.text();
        if ((resp.status === 429 || resp.status >= 500) && attempt < maxAttempts && !signal?.aborted) {
          await new Promise((r) => setTimeout(r, 350 * attempt));
          continue;
        }
        return { ok: resp.ok, status: resp.status, rawText };
      } catch (err) {
        if (signal?.aborted) {
          throw Object.assign(new Error("请求已被中止"), { name: "AbortError", code: "CANCELLED" });
        }
        if (timedOut) {
          lastErr = Object.assign(new Error(`LLM 请求超时（>${timeoutMs}ms）`), {
            code: "LLM_TIMEOUT",
            cause: err,
          });
        } else {
          lastErr = err;
        }
        if (attempt < maxAttempts && isTransientNetworkError(lastErr)) {
          await new Promise((r) => setTimeout(r, 350 * attempt));
          continue;
        }
        throw lastErr;
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    }
    throw lastErr || new Error("LLM 请求失败");
  }

  let res = await postOnce(thinkingFields);
  // Some OpenAI-compatible gateways reject extra thinking parameters or high max_tokens with HTTP 400.
  if (!res.ok && res.status === 400) {
    const lower = res.rawText.toLowerCase();
    if (/max_tokens|max_completion_tokens|range|exceed/.test(lower) && baseBody.max_tokens > 8192) {
      res = await postOnce(thinkingFields, 8192);
    }
    if (!res.ok && (hasVendorExt || Object.keys(thinkingFields).length > 0)) {
      const lower2 = res.rawText.toLowerCase();
      if (/unknown|unrecognized|unsupported|extra_forbidden|enable_thinking|thinking_budget|reasoning_effort|thinking/.test(lower2)) {
        const fallbackFields = hasVendorExt && thinkingFields.reasoning_effort ? { reasoning_effort: thinkingFields.reasoning_effort } : {};
        res = await postOnce(fallbackFields);
        if (!res.ok && res.status === 400 && Object.keys(fallbackFields).length > 0) {
          res = await postOnce({});
        }
      }
    }
  }

  if (!res.ok) {
    throw new Error(`LLM HTTP ${res.status}: ${res.rawText.slice(0, 280)}`);
  }

  const data = JSON.parse(res.rawText);
  const choice = data?.choices?.[0] || {};
  const msg = choice.message || {};
  const rawContent = typeof msg.content === "string" ? msg.content : "";
  const parsedThink = splitInlineThinkTags(rawContent);
  const reasoning = String(msg.reasoning_content || msg.reasoning || parsedThink.reasoning || "").trim();
  const content = parsedThink.content.trim();
  const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

  return {
    content,
    reasoning,
    toolCalls,
    finishReason: choice.finish_reason || "",
    usage: normalizeUsage(data.usage),
    model: data.model || String(model || "deepseek-chat"),
    rawMessage: msg,
  };
}

// ═══════════ [host-model 2026-12-21] 宿主模型桥客户端（DSH 已配置模型，无需 exe 填 API/Key） ═══════════

function hostBridgeError(code, message, extra = {}) {
  return Object.assign(new Error(String(message || code)), { code, ...extra });
}

/** exe 侧读取宿主发布的 bridge 描述（~/.dsh/memory/.host-llm-bridge.json）。 */
export function readHostBridgeInfo(memoryRoot) {
  const root = String(memoryRoot || process.env.DSH_MEMORY_ROOT || path.join(os.homedir(), ".dsh", "memory"));
  const file = process.env.DSH_MEMORY_HOST_BRIDGE_INFO || path.join(root, ".host-llm-bridge.json");
  try {
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    const port = Number(info && info.port);
    const token = String(info && info.token || "");
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || !/^[a-f0-9]{64}$/i.test(token)) return null;
    return { ...info, port, token, file };
  } catch {
    return null;
  }
}

async function callHostBridge({ memoryRoot, pathname, method = "GET", body = null, timeoutMs = 5000, signal = null }, fetchImpl = fetch) {
  const info = readHostBridgeInfo(memoryRoot);
  if (!info) {
    throw hostBridgeError("HOST_UNAVAILABLE", "未检测到运行中的 DSH 宿主模型桥。请先启动 DSH（宿主会发布 .host-llm-bridge.json），或切换到「独立 API」。");
  }
  const ac = new AbortController();
  let timedOut = false;
  const onAbort = () => ac.abort();
  if (signal) {
    if (signal.aborted) throw Object.assign(new Error("请求已被中止"), { name: "AbortError", code: "CANCELLED" });
    signal.addEventListener("abort", onAbort, { once: true });
  }
  const timer = setTimeout(() => { timedOut = true; ac.abort(); }, Math.max(1000, Number(timeoutMs) || 5000));
  try {
    let resp;
    try {
      resp = await fetchImpl(`http://127.0.0.1:${info.port}${pathname}`, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${info.token}`,
          ...(body !== null ? { "content-type": "application/json" } : {}),
        },
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
        signal: ac.signal,
      });
    } catch (err) {
      if (signal?.aborted) throw Object.assign(new Error("请求已被中止"), { name: "AbortError", code: "CANCELLED" });
      if (timedOut) throw hostBridgeError("HOST_TIMEOUT", `宿主模型桥请求超时（>${timeoutMs}ms）`, { cause: err });
      throw hostBridgeError("HOST_UNAVAILABLE", "连接 DSH 宿主模型桥失败（宿主可能已退出或重启中）。请确认 DSH 正在运行，或切换到「独立 API」。", { cause: err });
    }
    const rawText = await resp.text();
    let data = null;
    try { data = JSON.parse(rawText); } catch {}
    if (!resp.ok || !data || data.ok !== true) {
      const code = String(data && data.code || (resp.status === 401 ? "HOST_BRIDGE_UNAUTHORIZED" : `HOST_HTTP_${resp.status}`));
      let message = String(data && data.message || rawText.slice(0, 300) || `HTTP ${resp.status}`);
      if (resp.status === 401 || code === "HOST_BRIDGE_UNAUTHORIZED") {
        message = "DSH 宿主模型桥凭据已失效（宿主可能刚重启）。请稍后重试；若持续失败，请确认 DSH 正在运行。";
      }
      throw hostBridgeError(code, message, { status: resp.status });
    }
    return data;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/** 查询宿主在线状态、已配置模型列表、记忆子代理路由元数据。 */
export async function getHostBridgeStatus(memoryRoot, { timeoutMs = 8000, fetchImpl = fetch, signal = null } = {}) {
  const data = await callHostBridge({ memoryRoot, pathname: "/dsh-memory-host-llm/models", timeoutMs, fetchImpl, signal });
  return {
    ok: true,
    pid: data.pid || null,
    port: data.port || null,
    models: Array.isArray(data.models) ? data.models : [],
    memoryRoute: data.memoryRoute || null,
    memoryRouteError: data.memoryRouteError || null,
  };
}

/**
 * 经 DSH 宿主桥调用聊天模型。route: { mode:"memory"|"explicit", provider?, model?, reasoningEffort? }。
 * 返回形状与 callChatCompletion 完全一致（content/reasoning/toolCalls/finishReason/usage/model/rawMessage），并多一个 host 来源标记。
 */
export async function callHostChatCompletion(
  {
    memoryRoot,
    route = { mode: "memory" },
    messages,
    tools = null,
    maxTokens = 2048,
    temperature = undefined,
    timeoutMs = 120000,
    signal = null,
  },
  fetchImpl = fetch
) {
  const payload = {
    route: {
      mode: route && route.mode === "explicit" ? "explicit" : "memory",
      provider: String(route && route.provider || "").trim(),
      model: String(route && route.model || "").trim(),
      reasoningEffort: String(route && route.reasoningEffort || "").trim(),
    },
    messages: Array.isArray(messages) ? messages : [],
    maxTokens,
  };
  if (Array.isArray(tools) && tools.length) payload.tools = tools;
  if (Number.isFinite(Number(temperature))) payload.temperature = Number(temperature);
  const data = await callHostBridge({ memoryRoot, pathname: "/dsh-memory-host-llm/chat", method: "POST", body: payload, timeoutMs, signal }, fetchImpl);
  const resp = data.response;
  if (!resp || typeof resp !== "object") throw hostBridgeError("HOST_BAD_RESPONSE", "DSH 宿主模型桥返回格式异常");
  const rawUsage = resp.usage && typeof resp.usage === "object" ? resp.usage : {};
  const promptTokens = Number(rawUsage.promptTokens ?? rawUsage.prompt_tokens) || 0;
  const completionTokens = Number(rawUsage.completionTokens ?? rawUsage.completion_tokens) || 0;
  return {
    content: String(resp.content || ""),
    reasoning: String(resp.reasoning || ""),
    toolCalls: Array.isArray(resp.toolCalls) ? resp.toolCalls : [],
    finishReason: String(resp.finishReason || ""),
    usage: {
      promptTokens,
      completionTokens,
      totalTokens: Number(rawUsage.totalTokens ?? rawUsage.total_tokens) || promptTokens + completionTokens,
      cachedTokens: Number(rawUsage.cachedTokens ?? rawUsage.prompt_cache_hit_tokens) || 0,
    },
    model: String(resp.model || route.model || ""),
    rawMessage: resp.rawMessage && typeof resp.rawMessage === "object" ? resp.rawMessage : {},
    host: resp.host && typeof resp.host === "object" ? resp.host : { source: "dsh-host" },
  };
}

/**
 * 统一聊天入口：按 assistantLlm.source 路由到宿主或独立 API。旧配置（无 source）保持独立 API。
 * opts = { memoryRoot, messages, tools, toolChoice, maxTokens, temperature, thinkingEnabled, reasoningEffort, timeoutMs, signal }
 */
export async function callAssistantChat(llmCfg, opts = {}, fetchImpl = fetch) {
  const cfg = llmCfg && typeof llmCfg === "object" ? llmCfg : {};
  if (String(cfg.source || "custom") === "host") {
    const host = cfg.host && typeof cfg.host === "object" ? cfg.host : {};
    return callHostChatCompletion(
      {
        memoryRoot: opts.memoryRoot || cfg.memoryRoot,
        route: {
          mode: host.mode === "explicit" ? "explicit" : "memory",
          provider: host.provider || "",
          model: host.model || "",
          reasoningEffort: host.reasoningEffort || "",
        },
        messages: opts.messages,
        tools: opts.tools || null,
        maxTokens: opts.maxTokens,
        temperature: opts.temperature,
        timeoutMs: opts.timeoutMs,
        signal: opts.signal || null,
      },
      fetchImpl
    );
  }
  return callChatCompletion(
    {
      url: cfg.url,
      model: cfg.model,
      apiKey: cfg.apiKey,
      messages: opts.messages,
      tools: opts.tools || null,
      toolChoice: opts.toolChoice || null,
      maxTokens: opts.maxTokens,
      temperature: opts.temperature === undefined ? 0.2 : opts.temperature,
      thinkingEnabled: Boolean(opts.thinkingEnabled),
      reasoningEffort: opts.reasoningEffort || "medium",
      timeoutMs: opts.timeoutMs || 60000,
      signal: opts.signal || null,
    },
    fetchImpl
  );
}
