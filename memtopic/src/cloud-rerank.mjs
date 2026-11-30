/**
 * memtopic/src/cloud-rerank.mjs —— 厂商中立的可选云端 Reranker 精排模块（OpenAI 兼容 /rerank）
 *
 * 契约：
 *   - 默认全空、默认关闭（不绑定任何厂商默认地址/模型/环境变量名）。
 *   - endpoint 优先于 baseUrl（endpoint 原样请求不拼后缀；baseUrl 向前兼容拼 /rerank）。
 *   - 支持 extraBody / extraHeaders 透传厂商私有参数（核心字段不可被 extraBody 覆盖）。
 *   - enabled=true 但缺 endpoint(或 baseUrl) 或缺 model ⇒ 强制 enabled=false。
 *   - 超时/异常一律静默回落原始排序。
 */
export const DEFAULT_RERANK_CFG = Object.freeze({
  enabled: false,
  protocol: 'openai-compatible',
  endpoint: '',
  baseUrl: '',
  apiKeyEnv: '',
  model: '',
  extraBody: null,
  extraHeaders: null,
  timeoutMs: 1800,
  topN: 15,
});

function sanitizePlainObj(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof k === 'string' && k.trim() && val !== undefined) out[k.trim()] = val;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * [4.5.48] endpoint 解析。三种情况：
 *   1) 已是完整端点（含 /rerank 或 DashScope 的 /services/rerank/...）⇒ 原样用
 *   2) 基地址（如 https://api.siliconflow.cn/v1）⇒ 补 /rerank
 *   3) 空 ⇒ 从 baseUrl 补
 *   用户实测 404 教训：填 .../compatible-mode/v1 时补 /rerank 得到 404，因为那个入口没有 rerank；
 *   DashScope 的真实路径完全不同（/api/v1/services/rerank/text-rerank/text-rerank），必须让用户填全。
 */
export function resolveRerankEndpoint(cfg = {}) {
  const ep = typeof cfg.endpoint === 'string' ? cfg.endpoint.trim() : '';
  if (ep) {
    const noSlash = ep.replace(/\/+$/, '');
    // DashScope 完整路径 / OpenAI 兼容完整路径 ⇒ 原样
    if (/\/services\/rerank\//i.test(noSlash) || /\/rerank$/i.test(noSlash)) return noSlash;
    return noSlash + '/rerank';
  }
  const base = typeof cfg.baseUrl === 'string' ? cfg.baseUrl.trim().replace(/\/+$/, '') : '';
  if (!base) return '';
  if (/\/services\/rerank\//i.test(base) || /\/rerank$/i.test(base)) return base;
  return `${base}/rerank`;
}

export function normalizeRerankCfg(raw) {
  const norm = { ...DEFAULT_RERANK_CFG };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.enabled === 'boolean') norm.enabled = raw.enabled;
    if (typeof raw.protocol === 'string' && raw.protocol.trim()) {
      const p = raw.protocol.trim().toLowerCase();
      norm.protocol = (p === 'dashscope' || p === 'openai' || p === 'openai-compatible') ? p : 'openai-compatible';
    }
    if (typeof raw.endpoint === 'string' && /^https?:\/\/.+/.test(raw.endpoint.trim())) norm.endpoint = raw.endpoint.trim();
    if (typeof raw.baseUrl === 'string' && /^https?:\/\/.+/.test(raw.baseUrl.trim())) norm.baseUrl = raw.baseUrl.trim().replace(/\/+$/, '');
    if (typeof raw.apiKeyEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.apiKeyEnv.trim())) norm.apiKeyEnv = raw.apiKeyEnv.trim();
    if (typeof raw.model === 'string' && raw.model.trim()) norm.model = raw.model.trim();
    norm.extraBody = sanitizePlainObj(raw.extraBody);
    norm.extraHeaders = sanitizePlainObj(raw.extraHeaders);
    const t = Number(raw.timeoutMs);
    if (Number.isFinite(t) && t >= 300 && t <= 30000) norm.timeoutMs = Math.round(t);
    const n = Number(raw.topN);
    if (Number.isFinite(n) && n >= 2 && n <= 50) norm.topN = Math.round(n);
  }
  if (norm.enabled && (!resolveRerankEndpoint(norm) || !norm.model)) norm.enabled = false;
  return norm;
}

export function resolveEnvKey(apiKeyEnv, deps) {
  const name = String(apiKeyEnv || '').trim();
  if (!name) return '';
  // [4.5.48] 支持宿主凭据服务（同步拿不到，故仅在 async 路径用 resolveRerankKey）
  if (typeof process !== 'undefined' && process.env) {
    const fromEnv = String(process.env[name] || '').trim();
    if (fromEnv) return fromEnv;
  }
  return '';
}

/**
 * [4.5.48] 异步解析 Key：宿主凭据库优先（用户口径「是要 key，我们自动去设置系统参数」）。
 *   顺序：deps.credentials.resolve(name) → process.env[name]
 */
export async function resolveRerankKey(apiKeyEnv, deps) {
  const name = String(apiKeyEnv || '').trim();
  if (!name) return '';
  try {
    const svc = deps && deps.credentials;
    if (svc && typeof svc.resolve === 'function') {
      const hit = await svc.resolve(name);
      if (hit && typeof hit.value === 'string' && hit.value.trim()) return hit.value.trim();
    }
  } catch { /* 回退环境变量 */ }
  if (typeof process !== 'undefined' && process.env) {
    return String(process.env[name] || '').trim();
  }
  return '';
}

/**
 * [4.5.48] 识别协议：DashScope 原生 rerank 与 OpenAI 兼容 rerank 的**请求体与响应结构都不同**。
 *   实测证据（2026-11-29，用户提供 + 真机验证）：
 *     POST https://maas.qianwenaiapi.com/api/v1/services/rerank/text-rerank/text-rerank
 *     body { model, input:{query, documents}, parameters:{top_n, return_documents} }
 *     resp { output:{ results:[{index, relevance_score, document}] }, usage, request_id }
 *   而 OpenAI 兼容风格（硅基流动/Jina/Cohere）是：
 *     body { model, query, documents, top_n }
 *     resp { results:[{index, relevance_score}] }
 *   旧实现只支持后者 ⇒ 对 DashScope 端点必然失败（即使路径填对了）。
 */
function detectRerankProtocol(cfg) {
  const p = String((cfg && cfg.protocol) || '').toLowerCase();
  if (p === 'dashscope') return 'dashscope';
  const u = String((cfg && cfg.endpoint) || cfg && cfg.baseUrl || '').toLowerCase();
  // 自动识别：路径含 services/rerank 或域名是 dashscope/aliyuncs
  if (/\/services\/rerank\//.test(u) || /dashscope|aliyuncs\.com/.test(u)) return 'dashscope';
  return 'openai';
}

/** 按协议组装请求体 */
function buildRerankBody(cfg, proto, query, documents) {
  const docs = documents.map((d) => String(d || '').slice(0, 600));
  const topN = Math.min(cfg.topN, docs.length);
  if (proto === 'dashscope') {
    const core = {
      model: cfg.model,
      input: { query: String(query), documents: docs },
      parameters: { top_n: topN, return_documents: false },
    };
    return cfg.extraBody ? { ...cfg.extraBody, ...core, input: { ...(cfg.extraBody.input || {}), ...core.input }, parameters: { ...(cfg.extraBody.parameters || {}), ...core.parameters } } : core;
  }
  const core = { model: cfg.model, query: String(query), documents: docs, top_n: topN };
  return cfg.extraBody ? { ...cfg.extraBody, ...core } : core;
}

/** 按协议取出 results 数组 */
function pickResults(data, proto) {
  if (!data) return null;
  if (proto === 'dashscope') {
    const out = data.output || {};
    return Array.isArray(out.results) ? out.results : null;
  }
  return Array.isArray(data.results) ? data.results : null;
}

export async function fetchCloudRerank(query, documents, rawCfg = {}, deps = {}) {
  const cfg = normalizeRerankCfg(rawCfg);
  const url = resolveRerankEndpoint(cfg);
  if (!cfg.enabled || !url || !cfg.model || !query || !Array.isArray(documents) || documents.length < 2) return null;
  const apiKey = await resolveRerankKey(cfg.apiKeyEnv, deps);
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (cfg.extraHeaders) {
    for (const [k, v] of Object.entries(cfg.extraHeaders)) {
      if (v != null) headers[k.toLowerCase()] = String(v);
    }
  }
  const proto = detectRerankProtocol(cfg);
  const body = buildRerankBody(cfg, proto, query, documents);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok) return null;
    const data = await res.json();
    const list = pickResults(data, proto);
    if (!list || !list.length) return null;
    return list
      .map((r) => ({ index: Number(r.index), score: Number(r.relevance_score ?? r.score ?? 0) }))
      .filter((r) => Number.isInteger(r.index) && r.index >= 0 && r.index < documents.length)
      .sort((a, b) => b.score - a.score);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function rerankSearchHits(query, hits, rawCfg = {}, deps = {}) {
  if (!Array.isArray(hits) || hits.length < 2) return hits;
  const cfg = normalizeRerankCfg(rawCfg);
  if (!cfg.enabled) return hits;
  const docs = hits.map((h) => {
    const t = (h && h.topic) || {};
    const head = [t.name || '', ...(Array.isArray(t.triggers) ? t.triggers.slice(0, 5) : [])].filter(Boolean).join(' ');
    const snips = Array.isArray(h.hits) ? h.hits.map((x) => x.text || '').join(' | ') : '';
    return `${head}\n${snips}`.trim();
  });
  const ranked = await fetchCloudRerank(query, docs, cfg, deps);
  if (!ranked || !ranked.length) return hits;
  const seen = new Set();
  const out = [];
  for (const r of ranked) {
    if (seen.has(r.index)) continue;
    seen.add(r.index);
    const orig = hits[r.index];
    out.push({ ...orig, score: Math.round(r.score * 1000) / 100, reranked: true });
  }
  for (let i = 0; i < hits.length; i++) {
    if (!seen.has(i)) out.push(hits[i]);
  }
  return out;
}
