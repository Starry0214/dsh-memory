/**
 * memtopic/src/cloud-llm-assist.mjs —— 厂商中立的可选云端轻量 LLM 辅助模块
 *
 * 全部默认空、默认关闭；endpoint 优先于 baseUrl；支持 extraBody / extraHeaders；
 * enabled=true 但缺 endpoint(或 baseUrl) 或缺 model ⇒ 强制 enabled=false。
 */
import { normalizeRerankCfg, resolveRerankEndpoint, resolveEnvKey } from './cloud-rerank.mjs';
import { normalizeSemanticCfg, resolveEmbeddingEndpoint } from './semantic-ollama.mjs';

export const DEFAULT_EXPANSION_CFG = Object.freeze({
  enabled: false,
  protocol: 'openai-compatible',
  endpoint: '',
  baseUrl: '',
  apiKeyEnv: '',
  model: '',
  extraBody: null,
  extraHeaders: null,
  timeoutMs: 2000,
  maxKeywords: 5,
});

export const DEFAULT_MAINT_LLM_CFG = Object.freeze({
  enabled: false,
  protocol: 'openai-compatible',
  endpoint: '',
  baseUrl: '',
  apiKeyEnv: '',
  model: '',
  extraBody: null,
  extraHeaders: null,
  timeoutMs: 15000,
});

function sanitizePlainObj(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof k === 'string' && k.trim() && val !== undefined) out[k.trim()] = val;
  }
  return Object.keys(out).length ? out : null;
}

export function resolveChatEndpoint(cfg = {}) {
  const ep = typeof cfg.endpoint === 'string' ? cfg.endpoint.trim() : '';
  if (ep) return ep;
  const base = typeof cfg.baseUrl === 'string' ? cfg.baseUrl.trim().replace(/\/+$/, '') : '';
  if (!base) return '';
  return `${base}/chat/completions`;
}

function normChatBase(raw, dflt) {
  const norm = { ...dflt };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.enabled === 'boolean') norm.enabled = raw.enabled;
    if (typeof raw.endpoint === 'string' && /^https?:\/\/.+/.test(raw.endpoint.trim())) norm.endpoint = raw.endpoint.trim();
    if (typeof raw.baseUrl === 'string' && /^https?:\/\/.+/.test(raw.baseUrl.trim())) norm.baseUrl = raw.baseUrl.trim().replace(/\/+$/, '');
    if (typeof raw.apiKeyEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.apiKeyEnv.trim())) norm.apiKeyEnv = raw.apiKeyEnv.trim();
    if (typeof raw.model === 'string' && raw.model.trim()) norm.model = raw.model.trim();
    norm.extraBody = sanitizePlainObj(raw.extraBody);
    norm.extraHeaders = sanitizePlainObj(raw.extraHeaders);
    const t = Number(raw.timeoutMs);
    if (Number.isFinite(t) && t >= 300 && t <= 60000) norm.timeoutMs = Math.round(t);
  }
  if (norm.enabled && (!resolveChatEndpoint(norm) || !norm.model)) norm.enabled = false;
  return norm;
}

export function normalizeExpansionCfg(raw) {
  const norm = normChatBase(raw, DEFAULT_EXPANSION_CFG);
  const k = Number(raw && raw.maxKeywords);
  if (Number.isFinite(k) && k >= 2 && k <= 10) norm.maxKeywords = Math.round(k);
  return norm;
}

export function normalizeMaintLlmCfg(raw) {
  return normChatBase(raw, DEFAULT_MAINT_LLM_CFG);
}

async function postChatCompletion(cfg, messages, { maxTokens = 128, temperature = 0 } = {}) {
  const url = resolveChatEndpoint(cfg);
  if (!url || !cfg.model) return null;
  const apiKey = resolveEnvKey(cfg.apiKeyEnv);
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (cfg.extraHeaders) {
    for (const [k, v] of Object.entries(cfg.extraHeaders)) {
      if (v != null) headers[k.toLowerCase()] = String(v);
    }
  }
  const coreBody = { model: cfg.model, messages, max_tokens: maxTokens, temperature };
  const body = cfg.extraBody ? { ...cfg.extraBody, ...coreBody } : coreBody;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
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

export async function callMaintenanceLlm(messages, rawCfg = {}, opts = {}) {
  const cfg = normalizeMaintLlmCfg(rawCfg);
  if (!cfg.enabled || !Array.isArray(messages) || !messages.length) return null;
  return postChatCompletion(cfg, messages, {
    maxTokens: Number(opts.maxTokens) || 512,
    temperature: Number.isFinite(Number(opts.temperature)) ? Number(opts.temperature) : 0.1,
  });
}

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

export async function testCloudEndpoint(kind, rawCfg = {}) {
  const t0 = Date.now();
  const k = String(kind || '').trim();
  try {
    if (k === 'rerank') {
      const cfg = normalizeRerankCfg({ ...(rawCfg || {}), enabled: true });
      const url = resolveRerankEndpoint(cfg);
      if (!url || !cfg.model) return { ok: false, status: 400, latencyMs: Date.now() - t0, hasEnvKey: false, message: '请先填写 endpoint（完整地址）与 model' };
      const apiKey = resolveEnvKey(cfg.apiKeyEnv);
      const headers = { 'content-type': 'application/json' };
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
      if (cfg.extraHeaders) for (const [hk, hv] of Object.entries(cfg.extraHeaders)) if (hv != null) headers[hk.toLowerCase()] = String(hv);
      const core = { model: cfg.model, query: 'ping', documents: ['ping test', 'other'], top_n: 1 };
      const body = cfg.extraBody ? { ...cfg.extraBody, ...core } : core;
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), Math.min(cfg.timeoutMs, 6000));
      try {
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
        return { ok: res.ok, status: res.status, latencyMs: Date.now() - t0, hasEnvKey: !!apiKey, message: res.ok ? 'Reranker 连通正常' : `HTTP ${res.status}` };
      } finally { clearTimeout(tm); }
    }
    if (k === 'expansion' || k === 'maintenance') {
      const cfg = k === 'expansion' ? normalizeExpansionCfg({ ...(rawCfg || {}), enabled: true }) : normalizeMaintLlmCfg({ ...(rawCfg || {}), enabled: true });
      const url = resolveChatEndpoint(cfg);
      if (!url || !cfg.model) return { ok: false, status: 400, latencyMs: Date.now() - t0, hasEnvKey: false, message: '请先填写 endpoint（完整地址）与 model' };
      const apiKey = resolveEnvKey(cfg.apiKeyEnv);
      const out = await postChatCompletion({ ...cfg, timeoutMs: Math.min(cfg.timeoutMs, 6000) }, [{ role: 'user', content: '回复 OK' }], { maxTokens: 8, temperature: 0 });
      return { ok: !!out, status: out ? 200 : 0, latencyMs: Date.now() - t0, hasEnvKey: !!apiKey, message: out ? '模型连通正常' : '请求失败或超时（请检查 endpoint / model / 环境变量）' };
    }
    if (k === 'embedding') {
      const cfg = normalizeSemanticCfg({ ...(rawCfg || {}), enabled: true });
      const url = resolveEmbeddingEndpoint(cfg);
      if (!url || !cfg.model) return { ok: false, status: 400, latencyMs: Date.now() - t0, hasEnvKey: false, message: '请先填写 endpoint（完整地址）与 model' };
      const apiKey = resolveEnvKey(cfg.apiKeyEnv);
      const headers = { 'content-type': 'application/json' };
      if (cfg.protocol !== 'ollama' && apiKey) headers.authorization = `Bearer ${apiKey}`;
      if (cfg.extraHeaders) for (const [hk, hv] of Object.entries(cfg.extraHeaders)) if (hv != null) headers[hk.toLowerCase()] = String(hv);
      const core = cfg.protocol === 'ollama' ? { model: cfg.model, prompt: 'ping' } : { model: cfg.model, input: 'ping' };
      const body = cfg.extraBody ? { ...cfg.extraBody, ...core } : core;
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), Math.min(cfg.timeoutMs, 6000));
      try {
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
        return { ok: res.ok, status: res.status, latencyMs: Date.now() - t0, hasEnvKey: cfg.protocol === 'ollama' ? true : !!apiKey, message: res.ok ? 'Embedding 连通正常' : `HTTP ${res.status}` };
      } finally { clearTimeout(tm); }
    }
    return { ok: false, status: 400, latencyMs: Date.now() - t0, hasEnvKey: false, message: '未知测试类型: ' + k };
  } catch (e) {
    return { ok: false, status: 0, latencyMs: Date.now() - t0, hasEnvKey: false, message: String((e && e.message) || e).slice(0, 120) };
  }
}
