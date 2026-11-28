import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import {
  DEFAULT_SEMANTIC_CFG,
  normalizeSemanticCfg,
  resolveEmbeddingEndpoint,
  fetchEmbedding,
} from '../memtopic/src/semantic-ollama.mjs';
import {
  DEFAULT_RERANK_CFG,
  normalizeRerankCfg,
  resolveRerankEndpoint,
  rerankSearchHits,
} from '../memtopic/src/cloud-rerank.mjs';
import {
  DEFAULT_EXPANSION_CFG,
  DEFAULT_MAINT_LLM_CFG,
  normalizeExpansionCfg,
  normalizeMaintLlmCfg,
  resolveChatEndpoint,
  expandZeroHitQuery,
  judgeFactSupersede,
  testCloudEndpoint,
} from '../memtopic/src/cloud-llm-assist.mjs';

// A1 + A2: All 4 defaults empty & contain zero vendor names
const allDefaults = {
  semanticSearch: normalizeSemanticCfg({}),
  reranker: normalizeRerankCfg({}),
  queryExpansion: normalizeExpansionCfg({}),
  maintenanceLlm: normalizeMaintLlmCfg({}),
};
const serialized = JSON.stringify(allDefaults);
assert.ok(!/siliconflow|deepseek|bge-m3/i.test(serialized), 'A2: zero vendor strings in all 4 defaults: ' + serialized);
for (const [k, v] of Object.entries(allDefaults)) {
  assert.equal(v.enabled, false, `${k}.enabled default false`);
  assert.equal(v.endpoint, '', `${k}.endpoint default empty`);
  assert.equal(v.baseUrl, '', `${k}.baseUrl default empty`);
  assert.equal(v.apiKeyEnv, '', `${k}.apiKeyEnv default empty`);
  assert.equal(v.model, '', `${k}.model default empty`);
  assert.equal(v.extraBody, null, `${k}.extraBody default null`);
  assert.equal(v.extraHeaders, null, `${k}.extraHeaders default null`);
}

// A3: endpoint wins over baseUrl across all 4
assert.equal(resolveEmbeddingEndpoint({ endpoint: 'https://a.test/custom-emb', baseUrl: 'https://b.test/v1' }), 'https://a.test/custom-emb');
assert.equal(resolveRerankEndpoint({ endpoint: 'https://a.test/custom-rr', baseUrl: 'https://b.test/v1' }), 'https://a.test/custom-rr');
assert.equal(resolveChatEndpoint({ endpoint: 'https://a.test/custom-chat', baseUrl: 'https://b.test/v1' }), 'https://a.test/custom-chat');

// A5: enabled gate forces false when endpoint/baseUrl or model missing
for (const fn of [normalizeSemanticCfg, normalizeRerankCfg, normalizeExpansionCfg, normalizeMaintLlmCfg]) {
  assert.equal(fn({ enabled: true }).enabled, false, 'missing both -> disabled');
  assert.equal(fn({ enabled: true, endpoint: 'https://provider-a.example.test/v1/x' }).enabled, false, 'missing model -> disabled');
  assert.equal(fn({ enabled: true, model: 'custom-m' }).enabled, false, 'missing endpoint -> disabled');
  assert.equal(fn({ enabled: true, endpoint: 'https://provider-a.example.test/v1/x', model: 'custom-m' }).enabled, true, 'complete -> enabled');
}

// A4 + A6: Mock HTTP server with 2 distinct path shapes verifying extraBody, extraHeaders, and non-overwrite of core fields
const captured = [];
let serverMode = 'ok';
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (serverMode === 'fail') { res.statusCode = 500; res.end('err'); return; }
    const parsed = JSON.parse(body || '{}');
    captured.push({ url: req.url, headers: req.headers, body: parsed });
    res.setHeader('content-type', 'application/json');
    if (req.url.includes('rerank')) {
      res.end(JSON.stringify({ results: [{ index: 1, relevance_score: 0.95 }, { index: 0, relevance_score: 0.2 }] }));
      return;
    }
    if (req.url.includes('chat')) {
      const sys = (parsed.messages && parsed.messages[0] && parsed.messages[0].content) || '';
      const content = sys.includes('shouldSupersede')
        ? '{"shouldSupersede":true,"reason":"port changed"}'
        : '端口 配置 9090';
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      return;
    }
    if (req.url.includes('embed')) {
      res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }));
      return;
    }
    res.statusCode = 404; res.end('{}');
  });
});

await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
const port = srv.address().port;
process.env.GENERIC_TEST_KEY = 'secret-never-leak';

try {
  // Provider shape 1: explicit custom endpoint + extraBody + extraHeaders
  const embVec = await fetchEmbedding('hello', {
    enabled: true,
    endpoint: `http://127.0.0.1:${port}/provider-a/v2/embed`,
    apiKeyEnv: 'GENERIC_TEST_KEY',
    model: 'vendor-a-embed',
    extraBody: { dimensions: 512, model: 'SHOULD_NOT_OVERWRITE' },
    extraHeaders: { 'X-Custom-Tenant': 'tenant-a' },
  });
  assert.ok(embVec && embVec.length === 3, 'embedding ok');
  assert.equal(captured.at(-1).body.dimensions, 512, 'A4 embedding extraBody passed');
  assert.equal(captured.at(-1).body.model, 'vendor-a-embed', 'A4 core model not overwritten by extraBody');
  assert.equal(captured.at(-1).headers['x-custom-tenant'], 'tenant-a', 'A4 embedding extraHeaders passed');

  // Provider shape 2: baseUrl fallback + rerank + extraBody/extraHeaders
  const origHits = [
    { topic: { id: 'T-0001', name: '旧主题', triggers: [] }, score: 5.0, hits: [{ text: '旧内容' }] },
    { topic: { id: 'T-0002', name: '新主题', triggers: [] }, score: 2.0, hits: [{ text: '精准答案' }] },
  ];
  const reranked = await rerankSearchHits('精准问题', origHits, {
    enabled: true,
    endpoint: `http://127.0.0.1:${port}/provider-b/custom-rerank`,
    apiKeyEnv: 'GENERIC_TEST_KEY',
    model: 'vendor-b-rerank',
    extraBody: { return_documents: false },
    extraHeaders: { 'X-Trace-Id': 'rr-1' },
  });
  assert.equal(reranked[0].topic.id, 'T-0002');
  assert.equal(captured.at(-1).body.return_documents, false, 'A4 rerank extraBody passed');
  assert.equal(captured.at(-1).headers['x-trace-id'], 'rr-1', 'A4 rerank extraHeaders passed');

  // Expansion + Maintenance LLM with extraBody/extraHeaders
  const kws = await expandZeroHitQuery('上次端口怎么改的', {
    enabled: true,
    endpoint: `http://127.0.0.1:${port}/provider-b/v1/chat`,
    apiKeyEnv: 'GENERIC_TEST_KEY',
    model: 'vendor-b-chat',
    extraBody: { top_p: 0.9 },
    extraHeaders: { 'X-Client': 'dsh-exp' },
  });
  assert.ok(kws.includes('端口') && kws.includes('9090'));
  assert.equal(captured.at(-1).body.top_p, 0.9, 'A4 expansion extraBody passed');
  assert.equal(captured.at(-1).headers['x-client'], 'dsh-exp', 'A4 expansion extraHeaders passed');

  const j = await judgeFactSupersede({
    oldText: '旧端口 8080',
    newText: '新端口 9090',
    rawCfg: {
      enabled: true,
      baseUrl: `http://127.0.0.1:${port}/provider-c/v1`,
      apiKeyEnv: 'GENERIC_TEST_KEY',
      model: 'vendor-c-chat',
      extraBody: { seed: 42 },
      extraHeaders: { 'X-Client': 'dsh-maint' },
    },
  });
  assert.equal(j.shouldSupersede, true);
  assert.equal(captured.at(-1).body.seed, 42, 'A4 maintenance extraBody passed');
  assert.equal(captured.at(-1).headers['x-client'], 'dsh-maint', 'A4 maintenance extraHeaders passed');

  // Connectivity test across custom endpoints
  const t = await testCloudEndpoint('rerank', {
    endpoint: `http://127.0.0.1:${port}/provider-b/custom-rerank`,
    apiKeyEnv: 'GENERIC_TEST_KEY',
    model: 'vendor-b-rerank',
  });
  assert.equal(t.ok, true);
  assert.ok(!JSON.stringify(t).includes('secret-never-leak'));

  // Graceful fallback on 500
  serverMode = 'fail';
  const fb = await rerankSearchHits('精准问题', origHits, {
    enabled: true,
    endpoint: `http://127.0.0.1:${port}/provider-b/custom-rerank`,
    model: 'vendor-b-rerank',
  });
  assert.equal(fb[0].topic.id, 'T-0001');
} finally {
  delete process.env.GENERIC_TEST_KEY;
  await new Promise((resolve) => srv.close(resolve));
}

// B1-B5: Static verification of client/lib/client.js (left main panel + sidebar.panellist + zero vendor defaults)
const clientSrc = fs.readFileSync('client/lib/client.js', 'utf8');
assert.ok(clientSrc.includes('ctx.slots.inject("main", function* ()'), 'B1: main uses function* generator');
assert.ok(clientSrc.includes('yield ctx.slots.register({') && clientSrc.includes('key: PANEL_ID'), 'B1/B2: main.key === PANEL_ID');
assert.ok(clientSrc.includes('ctx.slots.inject("sidebar.panellist"') && clientSrc.includes('id: PANEL_ID'), 'B2: panellist.id === PANEL_ID');
assert.ok(clientSrc.includes('catch (eMain)') && clientSrc.includes('console.warn("[dsh-memory-client] 左侧记忆面板注册失败'), 'B3: try/catch + warn');
assert.ok(clientSrc.includes('settings.general.item'), 'B4: settings.general.item preserved');
assert.ok(clientSrc.includes('conversation.session.header.actions'), 'B4: header actions preserved');
assert.ok(clientSrc.includes('shell.overlay'), 'B4: shell.overlay preserved');
assert.ok(!/siliconflow|bge-m3|SILICONFLOW|DEEPSEEK_API_KEY/i.test(clientSrc), 'A2: zero vendor defaults in client.js');
assert.ok(!clientSrc.includes('type: "password"'), 'no plaintext API key input in client.js');

console.log('opt-cloud-ai-selftest (A1-A6 + B1-B5): ALL PASS');
