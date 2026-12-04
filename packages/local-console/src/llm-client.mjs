/**
 * Shared OpenAI-compatible Chat Completions client supporting thinking/reasoning controls,
 * tool calling, usage normalization, and automatic fallback when a provider rejects
 * vendor-specific thinking parameters.
 */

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
