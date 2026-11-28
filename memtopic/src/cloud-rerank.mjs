/**
 * memtopic/src/cloud-rerank.mjs —— 可选云端 Reranker 精排模块（OpenAI / SiliconFlow / Jina 标准 /rerank）
 *
 * 设计契约：
 *   - 默认关闭（enabled: false）；开启后对 BM25+RRF 召回的 top-N 主题做跨编码器精排。
 *   - 密钥绝不落盘：仅通过 apiKeyEnv 读取 process.env[apiKeyEnv]。
 *   - 超时/网络异常/鉴权失败一律静默回落原始 BM25+RRF 顺序，绝不阻塞或抛错。
 */
export const DEFAULT_RERANK_CFG = Object.freeze({
  enabled: false,
  baseUrl: 'https://api.siliconflow.cn/v1',
  apiKeyEnv: 'SILICONFLOW_API_KEY',
  model: 'BAAI/bge-reranker-v2-m3',
  timeoutMs: 1800,
  topN: 15,
});

export function normalizeRerankCfg(raw) {
  const norm = { ...DEFAULT_RERANK_CFG };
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
  if (Number.isFinite(t) && t >= 300 && t <= 30000) norm.timeoutMs = Math.round(t);
  const n = Number(raw.topN);
  if (Number.isFinite(n) && n >= 2 && n <= 50) norm.topN = Math.round(n);
  return norm;
}

export function resolveEnvKey(apiKeyEnv) {
  const name = String(apiKeyEnv || '').trim();
  if (!name || typeof process === 'undefined' || !process.env) return '';
  return String(process.env[name] || '').trim();
}

export async function fetchCloudRerank(query, documents, rawCfg = {}) {
  const cfg = normalizeRerankCfg(rawCfg);
  if (!cfg.enabled || !query || !Array.isArray(documents) || documents.length < 2) return null;
  const apiKey = resolveEnvKey(cfg.apiKeyEnv);
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(`${cfg.baseUrl}/rerank`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: cfg.model,
        query: String(query),
        documents: documents.map((d) => String(d || '').slice(0, 600)),
        top_n: Math.min(cfg.topN, documents.length),
      }),
      signal: ctrl.signal,
    });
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

/**
 * 对 topicDbSearchTopics 返回的 hits 数组做云端精排；任何失败/超时原样返回 hits。
 */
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
