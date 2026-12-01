// test/_opt-semantic-sync-cursor-selftest.mjs —— [5.0.1 / Issue #6] 语义向量游标同步 + 宿主凭据透传 + 批量请求 + 覆盖率可见性 + rerank 协议保留自测
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteBackend } from '../memtopic/src/backend-sqlite.mjs';
import { MemoryStore } from '../memtopic/src/memory-store.mjs';
import { createOllamaSemanticScorer, fetchEmbeddingsBatch } from '../memtopic/src/semantic-ollama.mjs';
import { normalizeRerankCfg } from '../memtopic/src/cloud-rerank.mjs';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sem-sync-'));
  const be = new SqliteBackend(path.join(tmp, 'mem.db'));
  const store = new MemoryStore(be);
  return {
    store, be,
    cleanup: () => { try { be.close(); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

function mkEmbedFetch({ seenCalls = [], failStatus = 0 } = {}) {
  return async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    seenCalls.push({ url, auth: init.headers && init.headers.authorization, body });
    if (failStatus) {
      return { ok: false, status: failStatus, json: async () => ({ error: 'err' }) };
    }
    const inputs = Array.isArray(body.input) ? body.input : [body.input || body.prompt];
    const data = inputs.map((txt, idx) => {
      // 让包含「端口」或「网关」的文本具有高余弦相似度，其余正交
      const isNet = /端口|网关/.test(String(txt));
      return { index: idx, embedding: isNet ? [1, 0, 0] : [0, 1, 0] };
    });
    return { ok: true, status: 200, json: async () => ({ data }) };
  };
}

async function run() {
  const fx = makeFixture();
  try {
    // 构造 6 个主题：3 个 dormant（先建，ID 靠前）、2 个 active（后建，ID 靠后）、1 个 archived（不该建向量）
    const dormantIds = [];
    for (const nm of ['早期交易平台调研', '旧版音频驱动记录', '历史部署脚本备忘']) {
      const t = fx.store.createTopic({ name: nm, triggers: ['历史'], actor: 'lead' });
      fx.store.setState(t.id, 'dormant', { actor: 'runtime', reason: 'test' });
      dormantIds.push(t.id);
    }
    const tAct1 = fx.store.createTopic({ name: '活跃网关端口配置', triggers: ['端口', '网关'], actor: 'lead' });
    const tAct2 = fx.store.createTopic({ name: '活跃前端样式规范', triggers: ['样式'], actor: 'lead' });
    const tArch = fx.store.createTopic({ name: '已归档旧规范', triggers: ['归档'], actor: 'lead' });
    fx.store.setState(tArch.id, 'archived', { actor: 'runtime', reason: 'test' });

    const seen = [];
    const depsOk = {
      credentials: { resolve: async (k) => (k === 'DSH_EMBED_KEY' ? { value: 'sk-cred-999' } : null) },
      fetchImpl: mkEmbedFetch({ seenCalls: seen }),
    };
    const cfg = {
      enabled: true,
      protocol: 'openai-compatible',
      endpoint: 'https://maas.example/v1/embeddings',
      apiKeyEnv: 'DSH_EMBED_KEY',
      model: 'qwen3.7-text-embedding-flash',
      minSimilarity: 0.35,
    };

    const scorer = createOllamaSemanticScorer(fx.be, cfg, depsOk);

    // T1: 第一轮 maxBatch=2 必须优先建 active 主题（而不是 T-0001 dormant）且通过 deps.credentials 鉴权
    const u1 = await scorer.index.syncTopics(fx.store.topics(), { maxBatch: 2, chunkSize: 20 });
    const vecKeys1 = Array.from(scorer.index._vecs.keys());
    ok(u1 === 2 && vecKeys1.includes(tAct1.id) && vecKeys1.includes(tAct2.id)
        && seen.length === 1 && seen[0].auth === 'Bearer sk-cred-999' && Array.isArray(seen[0].body.input),
      'T1 优先同步 active 主题 + 透传宿主 credentials + 批量 input 数组请求', JSON.stringify({ u1, vecKeys1, auth: seen[0] && seen[0].auth }));

    // T2: 第二轮继续推进剩余 3 个 dormant 主题（游标持久化，不重跑已完成主题），排除 archived
    const u2 = await scorer.index.syncTopics(fx.store.topics(), { maxBatch: 10, chunkSize: 20 });
    const cursorVal = Number(fx.be.getMeta('semantic.sync.cursor') || -1);
    ok(u2 === 3 && scorer.index._vecs.size === 5 && !scorer.index._vecs.has(tArch.id) && cursorVal >= 0,
      'T2 游标推进覆盖剩余全部 5 个可搜索主题并排除 archived', `u2=${u2} vecs=${scorer.index._vecs.size} cursor=${cursorVal}`);

    // T3: 覆盖率统计 getStats() 与 effective 判定
    const st = scorer.getStats(5);
    ok(st.vectors === 5 && st.totalTopics === 5 && st.coveragePct === 100 && st.effective === true && st.lastError === null,
      'T3 getStats 返回 100% 覆盖率与 effective=true', JSON.stringify(st));

    // T4: warmQuery 预热后 scoreSync 立即可命中（触发 RRF 非空输入）
    await scorer.warmQuery('网关端口');
    const hits = scorer('网关端口', fx.store.topics().filter((t) => t.state !== 'archived'));
    ok(Array.isArray(hits) && hits.length >= 1 && hits[0].topicId === tAct1.id && hits[0].score > 0.9,
      'T4 warmQuery 透传凭据预热后 scoreSync 精准召回「活跃网关端口配置」', JSON.stringify(hits));

    // T5: 凭据缺失 / HTTP 401 时不静默吞错，记录 semantic.sync.fail 到 audit 与 lastError
    const fxErr = makeFixture();
    try {
      fxErr.store.createTopic({ name: '测试失败可见性主题', triggers: ['测试'], actor: 'lead' });
      const errScorer = createOllamaSemanticScorer(fxErr.be, cfg, {
        credentials: { resolve: async () => null },
        fetchImpl: mkEmbedFetch({ failStatus: 401 }),
      });
      const uErr = await errScorer.index.syncTopics(fxErr.store.topics(), { maxBatch: 10 });
      const stErr = errScorer.getStats(1);
      const audRow = fxErr.be.db.prepare("SELECT op, detail FROM audit WHERE op='semantic.sync.fail' ORDER BY id DESC LIMIT 1").get();
      ok(uErr === 0 && stErr.lastError && stErr.lastError.includes('missing_api_key') && audRow && audRow.op === 'semantic.sync.fail',
        'T5 缺凭据/失败时记录 lastError 与 semantic.sync.fail 审计，不再静默', JSON.stringify(stErr));

      const batch401 = await fetchEmbeddingsBatch(['测试'], cfg, { fetchImpl: mkEmbedFetch({ failStatus: 401 }), credentials: { resolve: async () => ({ value: 'bad' }) } });
      ok(batch401.error === 'http_401', 'T5b HTTP 401 返回明确 error=http_401', batch401.error);
    } finally {
      fxErr.cleanup();
    }

    // T6: cloud-rerank normalizeRerankCfg 保留 explicit protocol='dashscope'
    const rc = normalizeRerankCfg({ enabled: true, protocol: 'dashscope', endpoint: 'https://proxy.example/v1/rerank', model: 'qwen3-rerank' });
    ok(rc.enabled === true && rc.protocol === 'dashscope', 'T6 normalizeRerankCfg 保留显式 protocol=dashscope', JSON.stringify(rc));

    // T7: index.js 集成检查（HOST_AI_DEPS 透传 + warmQuery 预热 + stats.json retrieval + 定时 sync + 5.0.1）
    const idxSrc = fs.readFileSync(path.resolve('index.js'), 'utf8');
    const ver = fs.readFileSync(path.resolve('version.txt'), 'utf8').trim();
    const okIdx = idxSrc.includes(`const PLUGIN_VERSION = "${ver}";`)
      && idxSrc.includes('_SEMANTIC_SCORER.warmQuery(q)')
      && idxSrc.includes('base.retrieval = { semantic:')
      && idxSrc.includes('_SEMANTIC_SCORER.index.syncTopics(TOPICDB.store.topics()');
    ok(okIdx, 'T7 index.js 已接入凭据透传、首次 query 预热、coverage 指标与定时增量同步 (5.0.1)');
  } finally {
    fx.cleanup();
  }
  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
