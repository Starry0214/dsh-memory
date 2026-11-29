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
 * [4.5.48] 与 embedding 同口径：填基地址自动补 `/rerank`，填完整端点则原样用。
 *   （用户实测：不填全路径就 404 —— 不该让用户去理解 endpoint 与 baseUrl 的差别）
 */
export function resolveRerankEndpoint(cfg = {}) {
  const ep = typeof cfg.endpoint === 'string' ? cfg.endpoint.trim() : '';
  if (ep) {
    const noSlash = ep.replace(/\/+$/, '');
    if (/\/rerank$/i.test(noSlash)) return noSlash;
    return noSlash + '/rerank';
  }
  const base = typeof cfg.baseUrl === 'string' ? cfg.baseUrl.trim().replace(/\/+$/, '') : '';
  if (!base) return '';
  return `${base}/rerank`;
}

export function normalizeRerankCfg(raw) {
  const norm = { ...DEFAULT_RERANK_CFG };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.enabled === 'boolean') norm.enabled = raw.enabled;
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

export function resolveEnvKey(apiKeyEnv) {
  const name = String(apiKeyEnv || '').trim();
  if (!name || typeof process === 'undefined' || !process.env) return '';
  return String(process.env[name] || '').trim();
}

export async function fetchCloudRerank(query, documents, rawCfg = {}) {
  const cfg = normalizeRerankCfg(rawCfg);
  const url = resolveRerankEndpoint(cfg);
  if (!cfg.enabled || !url || !cfg.model || !query || !Array.isArray(documents) || documents.length < 2) return null;
  const apiKey = resolveEnvKey(cfg.apiKeyEnv);
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (cfg.extraHeaders) {
    for (const [k, v] of Object.entries(cfg.extraHeaders)) {
      if (v != null) headers[k.toLowerCase()] = String(v);
    }
  }
  const coreBody = {
    model: cfg.model,
    query: String(query),
    documents: documents.map((d) => String(d || '').slice(0, 600)),
    top_n: Math.min(cfg.topN, documents.length),
  };
  const body = cfg.extraBody ? { ...cfg.extraBody, ...coreBody } : coreBody;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok) return null;
    const data = await res.json();
    const list = Array.isArray(data && data.results) ? data.results : null;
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

export async function rerankSearchHits(query, hits, rawCfg = {}) {
  if (!Array.isArray(hits) || hits.length < 2) return hits;
  const cfg = normalizeRerankCfg(rawCfg);
  if (!cfg.enabled) return hits;
  const docs = hits.map((h) => {
    const t = (h && h.topic) || {};
    const head = [t.name || '', ...(Array.isArray(t.triggers) ? t.triggers.slice(0, 5) : [])].filter(Boolean).join(' ');
    const snips = Array.isArray(h.hits) ? h.hits.map((x) => x.text || '').join(' | ') : '';
    return `${head}\n${snips}`.trim();
  });
  const ranked = await fetchCloudRerank(query, docs, cfg);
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
