import assert from 'node:assert/strict';
import * as plugin from '../index.js';
import {
  DEFAULT_SEMANTIC_CFG,
  resolveEmbeddingEndpoint,
  isEmbeddingConfigured,
  normalizeSemanticCfg,
} from '../memtopic/src/semantic-ollama.mjs';

const norm = (raw) => (typeof plugin.__normalizeCfg === 'function' ? plugin.__normalizeCfg(raw).semanticSearch : normalizeSemanticCfg(raw.semanticSearch));

// A1/A2: Default empty, zero vendor strings
const d0 = norm({});
assert.equal(d0.enabled, false);
assert.equal(d0.protocol, 'openai-compatible');
assert.equal(d0.endpoint, '');
assert.equal(d0.baseUrl, '');
assert.equal(d0.apiKeyEnv, '');
assert.equal(d0.model, '');
assert.equal(d0.extraBody, null);
assert.equal(d0.extraHeaders, null);
assert.ok(!/siliconflow|deepseek|bge-m3/i.test(JSON.stringify(d0)), 'zero vendor strings in default semanticSearch');

// A3: endpoint wins over baseUrl
assert.equal(
  resolveEmbeddingEndpoint({ endpoint: 'https://custom-a.example.test/v2/embed', baseUrl: 'https://ignored.example.test/v1' }),
  'https://custom-a.example.test/v2/embed'
);
assert.equal(
  resolveEmbeddingEndpoint({ baseUrl: 'https://custom-b.example.test/v1/' }),
  'https://custom-b.example.test/v1/embeddings'
);
assert.equal(
  resolveEmbeddingEndpoint({ protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434/' }),
  'http://127.0.0.1:11434/api/embeddings'
);

// A5: enabled gate forces false when endpoint/baseUrl or model missing
assert.equal(norm({ semanticSearch: { enabled: true } }).enabled, false);
assert.equal(norm({ semanticSearch: { enabled: true, endpoint: 'https://x.test/v1/embeddings' } }).enabled, false);
assert.equal(norm({ semanticSearch: { enabled: true, model: 'my-embed' } }).enabled, false);
assert.equal(norm({ semanticSearch: { enabled: true, endpoint: 'https://x.test/v1/embeddings', model: 'my-embed' } }).enabled, true);
assert.equal(isEmbeddingConfigured({ endpoint: 'https://x.test/v1/embeddings', model: 'my-embed' }), true);

// Invalid fields fall back safely
const bad = norm({ semanticSearch: { enabled: 'yes', protocol: 'grpc', endpoint: 'ftp://x', timeoutMs: -5, topK: 999, minSimilarity: 3, extraBody: [1, 2] } });
assert.equal(bad.enabled, false);
assert.equal(bad.protocol, 'openai-compatible');
assert.equal(bad.endpoint, '');
assert.equal(bad.timeoutMs, DEFAULT_SEMANTIC_CFG.timeoutMs);
assert.equal(bad.topK, 15);
assert.equal(bad.minSimilarity, 0.35);
assert.equal(bad.extraBody, null);

console.log('semantic-config-selftest (zero-vendor generic): ALL PASS');
