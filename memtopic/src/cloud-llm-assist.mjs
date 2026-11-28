/**
 * memtopic/src/cloud-llm-assist.mjs —— 可选云端轻量 LLM 辅助模块
 *
 * 包含三项独立、默认关闭、环境变量鉴权、超时静默降级的能力：
 *   1) 零命中查询改写（expandZeroHitQuery）：仅在本地首轮检索 0 命中时扩写 3-5 个检索关键词；
 *   2) 独立后台维护模型（callMaintenanceLlm / judgeFactSupersede）：Dream/检查点/新旧事实取代判定与主模型解耦；
 *   3) 连通性探活（testCloudEndpoint）：供侧边栏「测试连通性」按钮安全探活，绝不回传任何 API Key。
 */
import { normalizeRerankCfg, resolveEnvKey } from './cloud-rerank.mjs';

export const DEFAULT_EXPANSION_CFG = Object.freeze({
  enabled: false,
  baseUrl: 'https://api.deepseek.com/v1',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  model: 'deepseek-chat',
  timeoutMs: 2000,
  maxKeywords: 5,
});

export const DEFAULT_MAINT_LLM_CFG = Object.freeze({
  enabled: false,
  baseUrl: 'https://api.deepseek.com/v1',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
  model: 'deepseek-chat',
  timeoutMs: 15000,
});

function normBase(raw, dflt) {
  const norm = { ...dflt };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return norm;
  if (typeof raw.enabled === 'boolean') norm.enabled = raw.enabled;
  if (typeof raw.baseUrl === 'string' && /^https?:\/\/.+/.test(raw.baseUrl.trim())) {
    norm.baseUrl = raw.baseUrl.trim().replace(/\/+$/, '');
  }
  if (typeof raw.apiKeyEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.apiKeyEnv.trim())) {
    norm.apiKeyEnv = raw.apiKeyEnv.trim();
  }
  if (typeof raw.model === 'string' && raw.model.trim()) norm.model = raw.model.trim();
  const t = Number(raw.timeoutMs);
  if (Number.isFinite(t) && t >= 300 && t <= 60000) norm.timeoutMs = Math.round(t);
  return norm;
}

export function normalizeExpansionCfg(raw) {
  const norm = normBase(raw, DEFAULT_EXPANSION_CFG);
  const k = Number(raw && raw.maxKeywords);
  if (Number.isFinite(k) && k >= 2 && k <= 10) norm.maxKeywords = Math.round(k);
  return norm;
}

export function normalizeMaintLlmCfg(raw) {
  return normBase(raw, DEFAULT_MAINT_LLM_CFG);
}

async function postChatCompletion(cfg, messages, { maxTokens = 128, temperature = 0 } = {}) {
  const apiKey = resolveEnvKey(cfg.apiKeyEnv);
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: cfg.model,
        messages,
        max_tokens: maxTokens,
        temperature,
      }),
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const data = await res.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    return typeof content === 'string' ? content.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 仅在本地首轮检索 0 命中时调用：把口语问题扩写为 3-5 个检索关键词 */
export async function expandZeroHitQuery(query, rawCfg = {}) {
  const cfg = normalizeExpansionCfg(rawCfg);
  const q = String(query || '').trim();
  if (!cfg.enabled || !q) return [];
  const text = await postChatCompletion(cfg, [
    {
      role: 'system',
      content: `你是记忆检索关键词提取器。将用户口语问题改写为 ${cfg.maxKeywords} 个最可能出现在技术/项目笔记中的简短中文或英文关键词，用空格分隔，只输出关键词，不要解释。`,
    },
    { role: 'user', content: q.slice(0, 300) },
  ], { maxTokens: 64, temperature: 0 });
  if (!text) return [];
  return [...new Set(text.split(/[\s,，、;；\n]+/).map((x) => x.trim()).filter((x) => x.length >= 2))].slice(0, cfg.maxKeywords);
}

/** 独立后台维护模型通用入口（供 Dream / 检查点摘要与主对话模型解耦） */
export async function callMaintenanceLlm(messages, rawCfg = {}, opts = {}) {
  const cfg = normalizeMaintLlmCfg(rawCfg);
  if (!cfg.enabled || !Array.isArray(messages) || !messages.length) return null;
  return postChatCompletion(cfg, messages, {
    maxTokens: Number(opts.maxTokens) || 512,
    temperature: Number.isFinite(Number(opts.temperature)) ? Number(opts.temperature) : 0.1,
  });
}

/** 用独立后台维护模型判定新句是否应取代旧句（配合 store.supersedeSentence 产出 supersedes_id 链） */
export async function judgeFactSupersede({ oldText, newText, rawCfg = {} } = {}) {
  const cfg = normalizeMaintLlmCfg(rawCfg);
  if (!cfg.enabled || !oldText || !newText) return { shouldSupersede: false, reason: 'disabled' };
  const reply = await postChatCompletion(cfg, [
    {
      role: 'system',
      content: '判断「新结论」是否在更新/纠正「旧结论」的同一事实（如端口、路径、版本、方案变更）。只输出 JSON：{"shouldSupersede":true/false,"reason":"简短理由"}',
    },
    { role: 'user', content: `旧结论：${String(oldText).slice(0, 300)}\n新结论：${String(newText).slice(0, 300)}` },
  ], { maxTokens: 96, temperature: 0 });
  if (!reply) return { shouldSupersede: false, reason: 'timeout-or-error' };
  try {
    const a = reply.indexOf('{');
    const b = reply.lastIndexOf('}');
    if (a >= 0 && b > a) {
      const j = JSON.parse(reply.slice(a, b + 1));
      return { shouldSupersede: j.shouldSupersede === true, reason: String(j.reason || '') };
    }
  } catch { /* fallback */ }
  return { shouldSupersede: false, reason: 'parse-failed' };
}

/** 安全连通性测试（绝不返回 API Key 值，仅反馈环境变量是否存在与接口状态） */
export async function testCloudEndpoint(kind, rawCfg = {}) {
  const t0 = Date.now();
  const k = String(kind || '').trim();
  try {
    if (k === 'rerank') {
      const cfg = normalizeRerankCfg({ ...(rawCfg || {}), enabled: true });
      const apiKey = resolveEnvKey(cfg.apiKeyEnv);
      const headers = { 'content-type': 'application/json' };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), Math.min(cfg.timeoutMs, 6000));
      try {
        const res = await fetch(`${cfg.baseUrl}/rerank`, {
          method: 'POST', headers,
          body: JSON.stringify({ model: cfg.model, query: 'ping', documents: ['ping test', 'other'], top_n: 1 }),
          signal: ctrl.signal,
        });
        return { ok: res.ok, status: res.status, latencyMs: Date.now() - t0, hasEnvKey: !!apiKey, message: res.ok ? 'Reranker 连通正常' : `HTTP ${res.status}` };
      } finally { clearTimeout(tm); }
    }
    if (k === 'expansion' || k === 'maintenance') {
      const cfg = k === 'expansion' ? normalizeExpansionCfg({ ...(rawCfg || {}), enabled: true }) : normalizeMaintLlmCfg({ ...(rawCfg || {}), enabled: true });
      const apiKey = resolveEnvKey(cfg.apiKeyEnv);
      const out = await postChatCompletion({ ...cfg, timeoutMs: Math.min(cfg.timeoutMs, 6000) }, [{ role: 'user', content: '回复 OK' }], { maxTokens: 8, temperature: 0 });
      return { ok: !!out, status: out ? 200 : 0, latencyMs: Date.now() - t0, hasEnvKey: !!apiKey, message: out ? '模型连通正常' : '请求失败或超时（请检查 baseUrl / model / 环境变量）' };
    }
    if (k === 'embedding') {
      const raw = (rawCfg && typeof rawCfg === 'object') ? rawCfg : {};
      const protocol = raw.protocol === 'ollama' ? 'ollama' : 'openai-compatible';
      const base = String(raw.baseUrl || (protocol === 'ollama' ? 'http://127.0.0.1:11434' : 'https://api.siliconflow.cn/v1')).trim().replace(/\/+$/, '');
      const model = String(raw.model || 'BAAI/bge-m3').trim();
      const apiKey = resolveEnvKey(raw.apiKeyEnv || 'SILICONFLOW_API_KEY');
      const headers = { 'content-type': 'application/json' };
      if (protocol !== 'ollama' && apiKey) headers.authorization = `Bearer ${apiKey}`;
      const url = protocol === 'ollama' ? `${base}/api/embeddings` : `${base}/embeddings`;
      const payload = protocol === 'ollama' ? { model, prompt: 'ping' } : { model, input: 'ping' };
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 6000);
      try {
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctrl.signal });
        return { ok: res.ok, status: res.status, latencyMs: Date.now() - t0, hasEnvKey: protocol === 'ollama' ? true : !!apiKey, message: res.ok ? 'Embedding 连通正常' : `HTTP ${res.status}` };
      } finally { clearTimeout(tm); }
    }
    return { ok: false, status: 400, latencyMs: Date.now() - t0, hasEnvKey: false, message: '未知测试类型: ' + k };
  } catch (e) {
    return { ok: false, status: 0, latencyMs: Date.now() - t0, hasEnvKey: false, message: String((e && e.message) || e).slice(0, 120) };
  }
}
