import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import {
  DEFAULT_RERANK_CFG,
  normalizeRerankCfg,
  rerankSearchHits,
} from '../memtopic/src/cloud-rerank.mjs';
import {
  DEFAULT_EXPANSION_CFG,
  DEFAULT_MAINT_LLM_CFG,
  normalizeExpansionCfg,
  normalizeMaintLlmCfg,
  expandZeroHitQuery,
  judgeFactSupersede,
  testCloudEndpoint,
} from '../memtopic/src/cloud-llm-assist.mjs';

// 1. Config normalization safety (invalid values always fall back, never throw)
const rBad = normalizeRerankCfg({ enabled: 'yes', baseUrl: 'ftp://bad', apiKeyEnv: '123-bad', timeoutMs: -1, topN: 999 });
assert.deepEqual(rBad, { ...DEFAULT_RERANK_CFG }, 'invalid rerank cfg falls back to defaults');
const eBad = normalizeExpansionCfg({ enabled: 1, baseUrl: 'not-a-url', maxKeywords: 99 });
assert.deepEqual(eBad, { ...DEFAULT_EXPANSION_CFG }, 'invalid expansion cfg falls back to defaults');
const mBad = normalizeMaintLlmCfg('not-an-object');
assert.deepEqual(mBad, { ...DEFAULT_MAINT_LLM_CFG }, 'invalid maint llm cfg falls back to defaults');

// 2. Live local HTTP mock server tests for rerank, expansion, supersede judgment, and cloud-test
let serverMode = 'ok';
const srv = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (serverMode === 'fail') { res.statusCode = 500; res.end('err'); return; }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/rerank') {
      res.end(JSON.stringify({ results: [{ index: 1, relevance_score: 0.95 }, { index: 0, relevance_score: 0.2 }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      const parsed = JSON.parse(body || '{}');
      const sys = (parsed.messages && parsed.messages[0] && parsed.messages[0].content) || '';
      const content = sys.includes('shouldSupersede')
        ? '{"shouldSupersede":true,"reason":"端口从8080更新为9090"}'
        : '端口 配置 9090 重启';
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      return;
    }
    if (req.url === '/v1/embeddings') {
      res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }));
      return;
    }
    res.statusCode = 404; res.end('{}');
  });
});

await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
const port = srv.address().port;
const baseUrl = `http://127.0.0.1:${port}/v1`;
process.env.TEST_CLOUD_KEY = 'secret-never-leak';

try {
  // 2a. Rerank reorders hits[1] ahead of hits[0]
  const origHits = [
    { topic: { id: 'T-0001', name: '旧主题', triggers: [] }, score: 5.0, hits: [{ text: '旧内容' }] },
    { topic: { id: 'T-0002', name: '新主题', triggers: [] }, score: 2.0, hits: [{ text: '精准答案' }] },
  ];
  const reranked = await rerankSearchHits('精准问题', origHits, { enabled: true, baseUrl, apiKeyEnv: 'TEST_CLOUD_KEY', model: 'm' });
  assert.equal(reranked[0].topic.id, 'T-0002', 'reranker promotes index 1 to #1');
  assert.equal(reranked[0].reranked, true);

  // 2b. Rerank graceful fallback on 500
  serverMode = 'fail';
  const fallback = await rerankSearchHits('精准问题', origHits, { enabled: true, baseUrl, apiKeyEnv: 'TEST_CLOUD_KEY', model: 'm' });
  assert.equal(fallback[0].topic.id, 'T-0001', 'reranker falls back to original order on HTTP 500');
  serverMode = 'ok';

  // 2c. Zero-hit query expansion
  const kws = await expandZeroHitQuery('上次那个端口怎么改的', { enabled: true, baseUrl, apiKeyEnv: 'TEST_CLOUD_KEY', model: 'm' });
  assert.ok(kws.includes('端口') && kws.includes('9090'), 'expansion extracts keywords');

  // 2d. Maintenance LLM supersede judgment
  const j = await judgeFactSupersede({
    oldText: '服务端口 8080',
    newText: '服务端口改为 9090',
    rawCfg: { enabled: true, baseUrl, apiKeyEnv: 'TEST_CLOUD_KEY', model: 'm' },
  });
  assert.equal(j.shouldSupersede, true, 'judgeFactSupersede detects supersede');

  // 2e. Connectivity test never leaks API key
  for (const kind of ['rerank', 'expansion', 'embedding']) {
    const t = await testCloudEndpoint(kind, { baseUrl, apiKeyEnv: 'TEST_CLOUD_KEY', model: 'm', protocol: 'openai-compatible' });
    assert.equal(t.ok, true, `testCloudEndpoint(${kind}) ok`);
    assert.equal(t.hasEnvKey, true, `testCloudEndpoint(${kind}) sees env key`);
    assert.ok(!JSON.stringify(t).includes('secret-never-leak'), 'never leaks API key');
  }
} finally {
  delete process.env.TEST_CLOUD_KEY;
  await new Promise((resolve) => srv.close(resolve));
}

// 3. Static checks on client/lib/client.js (sidebar panel + preserved slots + zero plaintext key input)
const clientSrc = fs.readFileSync('client/lib/client.js', 'utf8');
assert.ok(clientSrc.includes('sidebar.right.pane.tab'), 'sidebar panel slot registered');
assert.ok(clientSrc.includes('settings.general.item'), 'legacy settings slot preserved');
assert.ok(clientSrc.includes('conversation.session.header.actions'), 'header indicator slot preserved');
assert.ok(clientSrc.includes('shell.overlay'), 'toast overlay slot preserved');
assert.ok(clientSrc.includes('/dsh-memory/cloud-test'), 'connectivity test wired in UI');
assert.ok(!clientSrc.includes('type: "password"'), 'no plaintext password/API key input in client.js');

console.log('opt-cloud-ai-selftest: ALL PASS');
