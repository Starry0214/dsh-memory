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

/**
 * [4.5.46 加固] 从 LLM 自由文本里稳健提取关键词列表。
 *   LLM 返回格式极不稳定，实测会见到：
 *     - 纯 JSON 数组          ["故障","排查"]        / ["故障", "排查"]
 *     - markdown 代码块       ```json\n["故障"]\n```
 *     - 带前缀说明           关键词：["故障","排查"]
 *     - 编号/项目符号         1. 故障  2. 排查       / - 故障\n- 排查
 *     - 空格或顿号分隔        故障 排查 接口         / 故障、排查、接口
 *   原实现只做 `split(/[\s,，、;；\n]+/)`，遇到 JSON 会把 `["故障"` 这种带括号引号的
 *   碎片直接当关键词（实测得到 `["[\"故障\"", "\"排查\""]`）。这里按可靠性从高到低逐级尝试。
 */
export function parseKeywordList(text, maxKeywords = 5) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return [];

  // 单个词条清洗：去首尾包裹符号 / 结尾标点 / 编号前缀，过滤过短过长与纯标点。
  //   注意：不用大字符类塞所有符号（易被转义/引号混淆），改用具体规则分步剥。
  const cleanOne = (s) => {
    let x = String(s == null ? '' : s).trim();
    // 1) 剥首尾成对或散落的包裹符号：引号、反引号、各类括号
    x = x.replace(/^["'`\u201c\u201d\u2018\u2019\s]+/, '')
         .replace(/["'`\u201c\u201d\u2018\u2019\s]+$/, '')
         .replace(/^[\[【(（{<]+/, '')
         .replace(/[\]】)）}>]+$/, '');
    // 2) 剥结尾标点
    x = x.replace(/[、,，.。;；:：!?！？\s]+$/, '');
    // 3) 剥编号/项目符号前缀："1." "2、" "- " "* " "• "
    x = x.replace(/^(?:[-*•·]|\d+[.)、])\s*/, '');
    // 4) 剥内层可能残留的包裹（如「排查」的书名号/直角引号）
    x = x.replace(/^[「『《<]+/, '').replace(/[」』》>]+$/, '');
    return x.trim();
  };
  // 单字停用词：这些单字是虚词/无检索价值，其余单字（如「甲」「A」）必须保留
  //   —— 原实现用 `length >= 2` 一刀切，会把模型返回的单字实词整组丢光。
  //   注意：不把单字母（a/i）列入，因为术语单字母（A/B 方案、C 语言）有检索价值。
  const STOP_1 = new Set(['的', '了', '和', '与', '或', '是', '在', '有', '就', '都', '而', '及', '等']);
  const clean = (arr) => [...new Set(
    (Array.isArray(arr) ? arr : [])
      .map(cleanOne)
      .filter((x) => x.length >= 1 && x.length <= 40 && !/^[\s\p{P}]+$/u.test(x))
      .filter((x) => !(x.length === 1 && STOP_1.has(x.toLowerCase()))),
  )].slice(0, Math.max(1, Number(maxKeywords) || 5));

  // ① 直接 JSON.parse（最常见：模型严格输出数组）
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) {
      const r = clean(v);
      if (r.length) return r;
    }
    if (v && typeof v === 'object') {
      for (const key of ['keywords', 'terms', 'queries', 'result', 'data']) {
        if (Array.isArray(v[key])) { const r = clean(v[key]); if (r.length) return r; }
      }
    }
  } catch { /* 继续降级 */ }

  // ② 从文本里截取第一个成对 [...] 再 parse（处理 ```json 包裹 / 带前缀说明）
  const startBr = raw.indexOf('[');
  const endBr = raw.lastIndexOf(']');
  if (startBr >= 0 && endBr > startBr) {
    const seg = raw.slice(startBr, endBr + 1);
    try {
      const v = JSON.parse(seg);
      if (Array.isArray(v)) { const r = clean(v); if (r.length) return r; }
    } catch { /* 括号内不合法 JSON（如单引号）⇒ 进 ③ */ }
    // ③ 剥掉最外层括号，按分隔符切（处理单引号数组等非标准 JSON）
    const r = clean(seg.slice(1, -1).split(/[,，、;；\n]+/));
    if (r.length) return r;
  }

  // ④ 兜底：按行切（处理编号列表/项目符号），再退到按分隔符切
  const byLine = raw.split(/\n+/).map((x) => x.trim()).filter(Boolean);
  if (byLine.length > 1) {
    const r = clean(byLine);
    if (r.length) return r;
  }
  return clean(raw.split(/[,，、;；\s]+/));
}

export async function expandZeroHitQuery(query, rawCfg = {}) {
  const cfg = normalizeExpansionCfg(rawCfg);
  const q = String(query || '').trim();
  if (!cfg.enabled || !q) return [];
  const text = await postChatCompletion(cfg, [
    {
      role: 'system',
      content: `你是记忆检索关键词提取器。将用户口语问题改写为 ${cfg.maxKeywords} 个最可能出现在技术/项目笔记中的简短中文或英文关键词。只输出 JSON 数组，如 ["关键词1","关键词2"]，不要任何解释。`,
    },
    { role: 'user', content: q.slice(0, 300) },
  ], { maxTokens: 64, temperature: 0 });
  if (!text) return [];
  return parseKeywordList(text, cfg.maxKeywords);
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
