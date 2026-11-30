/**
 * memtopic/src/semantic-ollama.mjs —— 零外部依赖的本地 Ollama 语义向量插件
 *
 * 设计契约：
 *   - 默认关闭（不阻塞无 Ollama 用户）；在 .config.json 开启 `semanticSearch: { enabled: true }` 即生效。
 *   - 使用 Node 18+ 原生 fetch 调用本地 Ollama `/api/embeddings`（默认 model: `bge-m3` 或 `nomic-embed-text`）。
 *   - 向量以 Float32Array 存放在 mem.db 的 `topic_embeddings` 表中，按主题内容 sha 增量更新。
 *   - 提供同步内存向量缓存 + 异步后台刷新，确保 `topicDbSearchTopics` 同步调用路径零阻塞。
 */
import crypto from 'node:crypto';

export const DEFAULT_SEMANTIC_CFG = Object.freeze({
  enabled: false,
  protocol: 'openai-compatible',
  endpoint: '',
  baseUrl: '',
  apiKeyEnv: '',
  // [4.5.61] 直填 Key 通道：此前 DEFAULT 里没有该字段、normalize 也不保留 raw.apiKey，
  //   导致「配置里直接写 Key」被静默丢弃（实测：输入 apiKey=sk-direct-test → 输出 undefined）。
  //   resolveEmbeddingKey 本来就优先读 o.apiKey，这里补上字段即可打通。
  apiKey: '',
  model: '',
  extraBody: null,
  extraHeaders: null,
  timeoutMs: 8000,
  topK: 15,
  minSimilarity: 0.35,
  sentenceLevel: false,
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
 * [4.5.48] 解析最终请求地址。用户实测撞坑（2026-11-29）：
 *   在面板里填 `https://maas.qianwenaiapi.com/compatible-mode/v1`（基地址）⇒ 代码原样 POST ⇒ **404**
 *   因为该 URL 不是端点，正确端点是 `.../compatible-mode/v1/embeddings`。
 *   正确做法是：填基地址时自动补端点路径；已经填了完整端点则原样用。
 *   ⇒ 两类写法都能work，不再需要用户理解"什么是 endpoint"。
 */
export function resolveEmbeddingEndpoint(cfg = {}) {
  const o = { ...DEFAULT_SEMANTIC_CFG, ...cfg };
  const proto = String(o.protocol || '').toLowerCase() === 'ollama' ? 'ollama' : 'openai-compatible';
  const tail = proto === 'ollama' ? '/api/embeddings' : '/embeddings';

  const ep = typeof o.endpoint === 'string' ? o.endpoint.trim() : '';
  if (ep) {
    const noSlash = ep.replace(/\/+$/, '');
    // 已含端点点缀 ⇒ 原样用；否则视为基地址，补端点
    if (/\/(embeddings|embed)$/i.test(noSlash) || (proto === 'ollama' && /\/api\/embeddings$/i.test(noSlash))) return noSlash;
    return noSlash + tail;
  }
  const base = typeof o.baseUrl === 'string' ? o.baseUrl.trim().replace(/\/+$/, '') : '';
  if (!base) return '';
  return base + tail;
}

export function isEmbeddingConfigured(cfg = {}) {
  return Boolean(resolveEmbeddingEndpoint(cfg) && typeof cfg.model === 'string' && cfg.model.trim());
}

export function normalizeSemanticCfg(raw) {
  const norm = { ...DEFAULT_SEMANTIC_CFG };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.enabled === 'boolean') norm.enabled = raw.enabled;
    if (raw.protocol === 'ollama' || raw.protocol === 'openai-compatible') norm.protocol = raw.protocol;
    if (typeof raw.endpoint === 'string' && /^https?:\/\/.+/.test(raw.endpoint.trim())) norm.endpoint = raw.endpoint.trim();
    if (typeof raw.baseUrl === 'string' && /^https?:\/\/.+/.test(raw.baseUrl.trim())) norm.baseUrl = raw.baseUrl.trim().replace(/\/+$/, '');
    if (typeof raw.apiKeyEnv === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.apiKeyEnv.trim())) norm.apiKeyEnv = raw.apiKeyEnv.trim();
    // [4.5.61] 保留直填 Key（resolveEmbeddingKey 优先用它；不再被静默丢弃）
    if (typeof raw.apiKey === 'string' && raw.apiKey.trim()) norm.apiKey = raw.apiKey.trim();
    if (typeof raw.model === 'string' && raw.model.trim()) norm.model = raw.model.trim();
    norm.extraBody = sanitizePlainObj(raw.extraBody);
    norm.extraHeaders = sanitizePlainObj(raw.extraHeaders);
    const t = Number(raw.timeoutMs);
    if (Number.isFinite(t) && t >= 300 && t <= 60000) norm.timeoutMs = Math.round(t);
    const k = Number(raw.topK);
    if (Number.isFinite(k) && k >= 1 && k <= 100) norm.topK = Math.round(k);
    const ms = Number(raw.minSimilarity);
    if (Number.isFinite(ms) && ms >= 0 && ms <= 1) norm.minSimilarity = ms;
    if (typeof raw.sentenceLevel === 'boolean') norm.sentenceLevel = raw.sentenceLevel;
  }
  if (norm.enabled && !isEmbeddingConfigured(norm)) norm.enabled = false;
  return norm;
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || a.length === 0) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

export function float32ToBuf(vec) {
  const f32 = vec instanceof Float32Array ? vec : new Float32Array(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function bufToFloat32(buf) {
  if (!buf) return null;
  const u8 = buf instanceof Uint8Array ? buf : Buffer.from(buf);
  if (u8.byteLength % 4 !== 0) return null;
  const copy = new Uint8Array(u8.byteLength);
  copy.set(u8);
  return new Float32Array(copy.buffer);
}

export function topicDigestText(topic, { sampleSentences = null, sentenceLevel = false } = {}) {
  const name = String((topic && topic.name) || '');
  const aliases = Array.isArray(topic && topic.aliases) ? topic.aliases.join(' ') : '';
  const triggers = Array.isArray(topic && (topic.effectiveTriggers || topic.triggers))
    ? (topic.effectiveTriggers || topic.triggers).join(' ')
    : '';
  const base = [name, aliases, triggers].filter(Boolean).join(' | ');
  if (sentenceLevel && Array.isArray(sampleSentences) && sampleSentences.length) {
    const extra = sampleSentences.slice(-6).map((x) => String((x && x.text) || x || '').slice(0, 120)).filter(Boolean).join(' ; ');
    return (base + ' || ' + extra).slice(0, 1024);
  }
  return base.slice(0, 512);
}

export function sha16Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * [4.5.46] 统一 embedding 请求入口：同一份逻辑支持两种协议，靠 cfg.protocol 切换。
 *   · "ollama"             —— 原生 Ollama：POST {base}/api/embeddings {model, prompt}
 *   · "openai-compatible"  —— OpenAI 兼容 /v1/embeddings：{model, input}，支持 Bearer 鉴权
 *     适配：硅基流动(SiliconFlow)、阿里百炼、智谱、Jina、OpenAI 本体、以及 Ollama 的 /v1 兼容层。
 * 返回 Float32Array 或 null（失败一律 null，调用方按"本主题暂无向量"处理，绝不阻塞检索）。
 */
function normalizeVec(emb) {
  if (!Array.isArray(emb) || !emb.length) return null;
  const f32 = new Float32Array(emb.length);
  let norm = 0;
  for (let i = 0; i < emb.length; i++) { const v = Number(emb[i]) || 0; f32[i] = v; norm += v * v; }
  if (norm > 0) { const inv = 1 / Math.sqrt(norm); for (let i = 0; i < f32.length; i++) f32[i] *= inv; }
  return f32;
}

async function resolveEmbeddingKey(o, deps) {
  let apiKey = (typeof o.apiKey === 'string' && o.apiKey.trim()) ? o.apiKey.trim() : '';
  if (!apiKey && o.apiKeyEnv) {
    const ref = String(o.apiKeyEnv).trim();
    try {
      const svc = deps && deps.credentials;
      if (svc && typeof svc.resolve === 'function') {
        const hit = await svc.resolve(ref);
        if (hit && typeof hit.value === 'string' && hit.value.trim()) apiKey = hit.value.trim();
      }
    } catch { /* 忽略，回退环境变量 */ }
    if (!apiKey && typeof process !== 'undefined' && process.env) {
      apiKey = String(process.env[ref] || '').trim();
    }
  }
  return apiKey;
}

/**
 * [4.5.60 / Issue #6] 批量获取向量（OpenAI 兼容端点支持 input 数组，单次最多 20 条；Ollama 自动逐条兜底），
 *   返回 { vecs: Array<Float32Array|null>, error: string|null }，不再静默吞掉 HTTP/鉴权错误。
 */
export async function fetchEmbeddingsBatch(texts, cfg = {}, deps = {}) {
  const arr = Array.isArray(texts) ? texts.map((x) => String(x || '')) : [];
  if (!arr.length) return { vecs: [], error: null };
  const o = { ...DEFAULT_SEMANTIC_CFG, ...cfg };
  const proto = String(o.protocol || '').toLowerCase() === 'ollama' ? 'ollama' : 'openai-compatible';
  const url = resolveEmbeddingEndpoint(o);
  if (!url || !o.model) return { vecs: arr.map(() => null), error: 'missing_endpoint_or_model' };

  const fetchFn = (deps && deps.fetchImpl) || globalThis.fetch;
  if (typeof fetchFn !== 'function') return { vecs: arr.map(() => null), error: 'no_fetch_impl' };

  const apiKey = await resolveEmbeddingKey(o, deps);
  if (proto !== 'ollama' && o.apiKeyEnv && !apiKey) {
    return { vecs: arr.map(() => null), error: `missing_api_key:${o.apiKeyEnv}` };
  }

  const headers = { 'content-type': 'application/json' };
  if (proto !== 'ollama' && apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (o.extraHeaders && typeof o.extraHeaders === 'object') {
    for (const [k, v] of Object.entries(o.extraHeaders)) {
      if (typeof k === 'string' && k.trim() && v != null) headers[k.trim().toLowerCase()] = String(v);
    }
  }

  if (proto === 'ollama' || arr.length === 1) {
    const out = [];
    let lastErr = null;
    for (const input of arr) {
      let body = proto === 'ollama' ? { model: o.model, prompt: input } : { model: o.model, input };
      if (o.extraBody && typeof o.extraBody === 'object') body = { ...o.extraBody, ...body };
      const ctrl = new AbortController();
      const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, o.timeoutMs);
      try {
        const res = await fetchFn(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
        if (!res.ok) {
          lastErr = `http_${res.status}`;
          out.push(null);
          continue;
        }
        const data = await res.json();
        const emb = proto === 'ollama'
          ? (Array.isArray(data && data.embedding) ? data.embedding : null)
          : (Array.isArray(data && data.data && data.data[0] && data.data[0].embedding) ? data.data[0].embedding : null);
        out.push(normalizeVec(emb));
      } catch (e) {
        lastErr = String((e && e.message) || e || 'network_error').slice(0, 80);
        out.push(null);
      } finally {
        clearTimeout(timer);
      }
    }
    return { vecs: out, error: out.some(Boolean) ? null : (lastErr || 'empty_embedding') };
  }

  let body = { model: o.model, input: arr };
  if (o.extraBody && typeof o.extraBody === 'object') body = { ...o.extraBody, ...body };
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch {} }, Math.max(o.timeoutMs, 5000));
  try {
    const res = await fetchFn(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok) return { vecs: arr.map(() => null), error: `http_${res.status}` };
    const data = await res.json();
    const list = Array.isArray(data && data.data) ? data.data : [];
    const vecs = arr.map(() => null);
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const idx = (item && Number.isInteger(item.index) && item.index >= 0 && item.index < arr.length) ? item.index : i;
      if (idx < vecs.length) vecs[idx] = normalizeVec(item && item.embedding);
    }
    return { vecs, error: vecs.some(Boolean) ? null : 'empty_batch_embedding' };
  } catch (e) {
    return { vecs: arr.map(() => null), error: String((e && e.message) || e || 'network_error').slice(0, 80) };
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchEmbedding(text, cfg = {}, deps = {}) {
  const input = String(text || '');
  if (!input) return null;
  const res = await fetchEmbeddingsBatch([input], cfg, deps);
  return (res && res.vecs && res.vecs[0]) || null;
}

export async function fetchOllamaEmbedding(text, cfg = {}) {
  return fetchEmbedding(text, { ...cfg, protocol: 'ollama' });
}


export class LocalSemanticIndex {
  constructor(sqliteBackend, cfg = {}, deps = {}) {
    this.be = sqliteBackend;
    this.cfg = { ...DEFAULT_SEMANTIC_CFG, ...cfg };
    this.deps = deps || {};
    this._vecs = new Map();       // topicId -> { sha, vec: Float32Array }
    this._queryCache = new Map(); // query -> Float32Array (LRU <= 128)
    this._inFlight = new Set();
    this._lastSync = { at: 0, updated: 0, total: 0, covered: 0, coveragePct: 0, error: null };
    this._initTable();
    this._loadFromDb();
  }

  _initTable() {
    if (!this.be || !this.be.db) return;
    try {
      this.be.db.exec(`
        CREATE TABLE IF NOT EXISTS topic_embeddings (
          topic_id   TEXT PRIMARY KEY,
          model      TEXT NOT NULL,
          sha        TEXT NOT NULL,
          dims       INTEGER NOT NULL,
          vec        BLOB NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    } catch { /* noop */ }
  }

  _loadFromDb() {
    if (!this.be || !this.be.db) return;
    try {
      const rows = this.be.db.prepare('SELECT topic_id, sha, vec FROM topic_embeddings WHERE model=?').all(this.cfg.model);
      for (const r of rows) {
        const v = bufToFloat32(r.vec);
        if (v && v.length) this._vecs.set(String(r.topic_id), { sha: String(r.sha), vec: v });
      }
    } catch { /* noop */ }
  }

  _saveToDb(topicId, sha, vec) {
    if (!this.be || !this.be.db) return;
    try {
      this.be.db.prepare(
        'INSERT INTO topic_embeddings (topic_id,model,sha,dims,vec,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(topic_id) DO UPDATE SET model=excluded.model,sha=excluded.sha,dims=excluded.dims,vec=excluded.vec,updated_at=excluded.updated_at'
      ).run(topicId, this.cfg.model, sha, vec.length, float32ToBuf(vec), Date.now());
    } catch { /* noop */ }
  }

  _recordSyncAudit(op, detail) {
    try {
      if (!this.be || !this.be.db) return;
      this.be.db.prepare(
        'INSERT INTO audit (at,op,topic_id,sentence_id,old_sha,new_sha,old_text,new_text,actor,detail) VALUES (?,?,?,?,?,?,?,?,?,?)'
      ).run(Date.now(), op, null, null, null, null, null, null, 'runtime', JSON.stringify(detail || {}));
    } catch { /* 审计失败不阻断 */ }
  }

  getStats(totalSearchableTopics = null) {
    const total = Number(totalSearchableTopics) > 0
      ? Number(totalSearchableTopics)
      : (this._lastSync.total || this._vecs.size);
    const covered = this._vecs.size;
    const coveragePct = total > 0 ? Math.min(100, Number(((covered / total) * 100).toFixed(1))) : 0;
    return {
      enabled: !!this.cfg.enabled,
      model: this.cfg.model || '',
      vectors: covered,
      totalTopics: total,
      coveragePct,
      effective: !!(this.cfg.enabled && coveragePct >= 10),
      lastSyncAt: this._lastSync.at || 0,
      lastError: this._lastSync.error || null,
    };
  }

  /**
   * [4.5.60 / Issue #6] 后台增量索引主题向量：
   *   - 过滤 archived，按 active 优先 + updatedAt 降序排序（确保高价值活跃主题最先建立向量）；
   *   - 使用 meta 表持久化游标 `semantic.sync.cursor` 与 20 条/批的批量 embedding 请求（单轮默认上限 100 条）；
   *   - 透传 this.deps（含宿主 credentials 服务），失败写 audit + lastError 不静默。
   */
  async syncTopics(topics, { maxBatch = 100, chunkSize = 20 } = {}) {
    if (!this.cfg.enabled) return 0;
    const liveList = (Array.isArray(topics) ? topics : []).filter((t) => t && t.id && t.state !== 'archived');
    const statePri = (st) => (st === 'active' ? 3 : (st === 'draft' ? 2 : 1));
    liveList.sort((a, b) => {
      const dp = statePri(b.state) - statePri(a.state);
      if (dp !== 0) return dp;
      return (Number(b.updatedAt || b.updated_at || 0) - Number(a.updatedAt || a.updated_at || 0)) || String(a.id).localeCompare(String(b.id));
    });

    const total = liveList.length;
    if (!total) {
      this._lastSync = { at: Date.now(), updated: 0, total: 0, covered: this._vecs.size, coveragePct: 0, error: null };
      return 0;
    }

    let cursor = 0;
    try { cursor = Number(this.be && typeof this.be.getMeta === 'function' ? this.be.getMeta('semantic.sync.cursor') : 0) || 0; } catch { cursor = 0; }
    if (cursor < 0 || cursor >= total) cursor = 0;
    const rotated = cursor > 0 ? liveList.slice(cursor).concat(liveList.slice(0, cursor)) : liveList;

    const pending = [];
    for (const t of rotated) {
      if (pending.length >= maxBatch) break;
      const digest = topicDigestText(t);
      if (!digest) continue;
      const sha = sha16Text(digest);
      const cur = this._vecs.get(t.id);
      if (cur && cur.sha === sha) continue;
      pending.push({ id: t.id, sha, digest });
    }

    let updated = 0;
    let syncErr = null;
    const step = Math.max(1, Math.min(20, Number(chunkSize) || 20));
    for (let i = 0; i < pending.length; i += step) {
      const chunk = pending.slice(i, i + step);
      const res = await fetchEmbeddingsBatch(chunk.map((x) => x.digest), this.cfg, this.deps);
      if (res.error) syncErr = res.error;
      let anyOk = false;
      for (let j = 0; j < chunk.length; j++) {
        const vec = res.vecs && res.vecs[j];
        if (!vec) continue;
        anyOk = true;
        this._vecs.set(chunk[j].id, { sha: chunk[j].sha, vec });
        this._saveToDb(chunk[j].id, chunk[j].sha, vec);
        updated += 1;
      }
      if (!anyOk) break;
    }

    try {
      if (this.be && typeof this.be.setMeta === 'function') {
        const nextCursor = (cursor + updated) % total;
        this.be.setMeta('semantic.sync.cursor', String(nextCursor));
      }
    } catch { /* ignore */ }

    const cov = total > 0 ? Math.min(100, Number(((this._vecs.size / total) * 100).toFixed(1))) : 0;
    this._lastSync = { at: Date.now(), updated, total, covered: this._vecs.size, coveragePct: cov, error: syncErr };
    if (syncErr) {
      this._recordSyncAudit('semantic.sync.fail', { error: syncErr, updated, covered: this._vecs.size, total });
    }
    return updated;
  }

  /** 预热查询向量（供异步检索前调用，或由同步 scorer 触发后台预取） */
  async warmQuery(q) {
    const key = String(q || '').trim().toLowerCase();
    if (!key || this._queryCache.has(key) || this._inFlight.has(key)) return this._queryCache.get(key) || null;
    this._inFlight.add(key);
    try {
      const vec = await fetchEmbedding(key, this.cfg, this.deps);
      if (vec) {
        if (this._queryCache.size >= 128) this._queryCache.delete(this._queryCache.keys().next().value);
        this._queryCache.set(key, vec);
      }
      return vec;
    } finally {
      this._inFlight.delete(key);
    }
  }

  /**
   * 同步语义打分器（直接传入 registerSemanticScorer）：
   * - 若查询向量已缓存，立刻返回 topK 余弦相似度命中；
   * - 否则后台触发 warmQuery，本轮返回空数组不阻塞同步检索。
   */
  scoreSync(q, liveTopics) {
    if (!this.cfg.enabled || !this._vecs.size) return [];
    const key = String(q || '').trim().toLowerCase();
    if (!key) return [];
    const qVec = this._queryCache.get(key);
    if (!qVec) {
      this.warmQuery(key).catch(() => {});
      return [];
    }
    const minSim = Number(this.cfg.minSimilarity) || 0.35;
    const topK = Number(this.cfg.topK) || 15;
    const scored = [];
    for (const t of Array.isArray(liveTopics) ? liveTopics : []) {
      const entry = this._vecs.get(t.id);
      if (!entry) continue;
      const sim = cosineSimilarity(qVec, entry.vec);
      if (sim >= minSim) scored.push({ topicId: t.id, score: Math.round(sim * 10000) / 10000 });
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }
}

export function createOllamaSemanticScorer(sqliteBackend, cfg = {}, deps = {}) {
  const index = new LocalSemanticIndex(sqliteBackend, cfg, deps);
  const scorer = (q, liveTopics) => index.scoreSync(q, liveTopics);
  scorer.index = index;
  scorer.warmQuery = (q) => index.warmQuery(q);
  scorer.getStats = (n) => index.getStats(n);
  return scorer;
}
