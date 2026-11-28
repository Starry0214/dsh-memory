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
  // protocol: "openai-compatible"（默认，适配硅基流动/百炼/智谱/Jina/OpenAI 等）
  //         | "ollama"（原生 Ollama /api/embeddings）
  //   Ollama 的 OpenAI 兼容层用 openai-compatible + baseUrl http://127.0.0.1:11434/v1 亦可
  protocol: 'openai-compatible',
  provider: 'openai-compatible',
  baseUrl: 'https://api.siliconflow.cn/v1',
  // 密钥不落盘：apiKeyEnv 指向环境变量名；也允许直接给 apiKey（不推荐，.config.json 是明文）
  apiKeyEnv: 'SILICONFLOW_API_KEY',
  model: 'BAAI/bge-m3',
  timeoutMs: 5000,
  topK: 15,
  minSimilarity: 0.35,
  sentenceLevel: false,
});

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
export async function fetchEmbedding(text, cfg = {}) {
  const o = { ...DEFAULT_SEMANTIC_CFG, ...cfg };
  const proto = String(o.protocol || '').toLowerCase() === 'ollama' ? 'ollama' : 'openai-compatible';
  const base = String(o.baseUrl || DEFAULT_SEMANTIC_CFG.baseUrl).replace(/\/+$/, '');
  const input = String(text == null ? '' : text);
  if (!input.trim()) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(300, Number(o.timeoutMs) || 5000));
  try {
    // apiKey：优先显式 cfg.apiKey，其次按 cfg.apiKeyEnv 从环境变量取（避免把密钥写进 .config.json）
    let apiKey = typeof o.apiKey === 'string' && o.apiKey.trim() ? o.apiKey.trim() : '';
    if (!apiKey && o.apiKeyEnv) {
      const envName = String(o.apiKeyEnv).trim();
      if (envName && process && process.env) apiKey = String(process.env[envName] || '').trim();
    }

    const url = proto === 'ollama' ? `${base}/api/embeddings` : `${base}/embeddings`;
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const body = proto === 'ollama'
      ? { model: o.model, prompt: input }
      : { model: o.model, input };

    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok) return null;
    const data = await res.json();

    // 两种响应形状都要兼容
    let emb = null;
    if (Array.isArray(data && data.embedding)) emb = data.embedding;                                  // ollama
    else if (data && Array.isArray(data.data) && data.data[0] && Array.isArray(data.data[0].embedding)) emb = data.data[0].embedding; // openai
    if (!emb || !emb.length) return null;

    // 部分服务商返回已归一化向量，但保险起见统一做 L2 归一化，保证余弦相似度口径一致
    const f32 = new Float32Array(emb.length);
    let norm = 0;
    for (let i = 0; i < emb.length; i++) { const v = Number(emb[i]) || 0; f32[i] = v; norm += v * v; }
    if (norm > 0) { const inv = 1 / Math.sqrt(norm); for (let i = 0; i < f32.length; i++) f32[i] *= inv; }
    return f32;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 向后兼容：旧名保留，等价于 protocol:"ollama" 的 fetchEmbedding */
export async function fetchOllamaEmbedding(text, cfg = {}) {
  return fetchEmbedding(text, { ...cfg, protocol: 'ollama' });
}


export class LocalSemanticIndex {
  constructor(sqliteBackend, cfg = {}) {
    this.be = sqliteBackend;
    this.cfg = { ...DEFAULT_SEMANTIC_CFG, ...cfg };
    this._vecs = new Map();       // topicId -> { sha, vec: Float32Array }
    this._queryCache = new Map(); // query -> Float32Array (LRU <= 128)
    this._inFlight = new Set();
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

  /** 后台增量索引主题向量（每次最多批处理 maxBatch 个变更主题，不阻塞主链路） */
  async syncTopics(topics, { maxBatch = 20 } = {}) {
    if (!this.cfg.enabled) return 0;
    let updated = 0;
    for (const t of Array.isArray(topics) ? topics : []) {
      if (updated >= maxBatch) break;
      if (!t || !t.id || t.state === 'archived') continue;
      const digest = topicDigestText(t);
      if (!digest) continue;
      const sha = sha16Text(digest);
      const cur = this._vecs.get(t.id);
      if (cur && cur.sha === sha) continue;
      const vec = await fetchEmbedding(digest, this.cfg);
      if (!vec) break; // embedding 服务不可达/鉴权失败时立刻早退，不空转
      this._vecs.set(t.id, { sha, vec });
      this._saveToDb(t.id, sha, vec);
      updated += 1;
    }
    return updated;
  }

  /** 预热查询向量（供异步检索前调用，或由同步 scorer 触发后台预取） */
  async warmQuery(q) {
    const key = String(q || '').trim().toLowerCase();
    if (!key || this._queryCache.has(key) || this._inFlight.has(key)) return this._queryCache.get(key) || null;
    this._inFlight.add(key);
    try {
      const vec = await fetchEmbedding(key, this.cfg);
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

export function createOllamaSemanticScorer(sqliteBackend, cfg = {}) {
  const index = new LocalSemanticIndex(sqliteBackend, cfg);
  const scorer = (q, liveTopics) => index.scoreSync(q, liveTopics);
  scorer.index = index;
  return scorer;
}
