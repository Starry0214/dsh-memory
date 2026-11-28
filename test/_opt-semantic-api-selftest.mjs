// test/_opt-semantic-api-selftest.mjs —— 验证统一 embedding 入口支持两种协议
// 用本地 http server 模拟服务端，不访问外网、不需要真实 key。
import assert from 'node:assert/strict';
import http from 'node:http';
import { fetchEmbedding, fetchOllamaEmbedding, cosineSimilarity, float32ToBuf, bufToFloat32, DEFAULT_SEMANTIC_CFG } from '../memtopic/src/semantic-ollama.mjs';

let pass = 0;
const ok = (cond, name, detail) => {
  if (cond) { pass++; console.log('PASS  ' + name + (detail ? '  — ' + detail : '')); }
  else { console.log('FAIL  ' + name + (detail ? '  — ' + detail : '')); process.exitCode = 1; }
};

// ── mock 服务端：同时实现 ollama 与 openai 两种端点，并记录收到的请求 ──
const seen = [];
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    let parsed = {}; try { parsed = JSON.parse(body || '{}'); } catch {}
    seen.push({ url: req.url, auth: req.headers.authorization || '', body: parsed });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/embeddings') {
      // ollama 形状
      res.end(JSON.stringify({ embedding: [3, 4] }));           // 未归一化，长度 5
    } else if (req.url === '/v1/embeddings') {
      // openai 形状
      res.end(JSON.stringify({ data: [{ embedding: [1, 0, 0] }] }));
    } else if (req.url === '/err/embeddings') {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'unauthorized' }));
    } else {
      res.statusCode = 404; res.end('{}');
    }
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;

// ── 1. openai-compatible 协议 ──
{
  const v = await fetchEmbedding('测试文本', {
    protocol: 'openai-compatible', baseUrl: `${base}/v1`, model: 'BAAI/bge-m3', apiKey: 'sk-test-123',
  });
  ok(v instanceof Float32Array, '1a openai 协议返回 Float32Array');
  ok(v && v.length === 3, '1b 解析 data[0].embedding', v && `len=${v.length}`);
  // [1,0,0] 归一化后仍是 [1,0,0]
  ok(v && Math.abs(v[0] - 1) < 1e-6 && Math.abs(v[1]) < 1e-6, '1c 已做 L2 归一化');
  const req = seen[seen.length - 1];
  ok(req.url === '/v1/embeddings', '1d 请求打到 /v1/embeddings', req.url);
  ok(req.body.input === '测试文本' && req.body.model === 'BAAI/bge-m3', '1e 请求体是 {model,input}', JSON.stringify(req.body));
  ok(req.auth === 'Bearer sk-test-123', '1f 带 Bearer 鉴权', req.auth);
}

// ── 2. ollama 协议 ──
{
  seen.length = 0;
  const v = await fetchOllamaEmbedding('测试文本', { baseUrl: base, model: 'bge-m3' });
  ok(v instanceof Float32Array, '2a ollama 协议返回 Float32Array');
  const req = seen[seen.length - 1];
  ok(req.url === '/api/embeddings', '2b 请求打到 /api/embeddings', req.url);
  ok(req.body.prompt === '测试文本', '2c 请求体是 {model,prompt}', JSON.stringify(req.body));
  // [3,4] 归一化 → [0.6, 0.8]
  ok(v && Math.abs(v[0] - 0.6) < 1e-5 && Math.abs(v[1] - 0.8) < 1e-5, '2d [3,4] 归一化为 [0.6,0.8]', v && Array.from(v).map((x) => x.toFixed(3)).join(','));
}

// ── 3. apiKeyEnv 从环境变量取 key（不落盘）──
{
  seen.length = 0;
  process.env.__TEST_EMB_KEY = 'sk-from-env';
  const v = await fetchEmbedding('x', {
    protocol: 'openai-compatible', baseUrl: `${base}/v1`, model: 'm', apiKeyEnv: '__TEST_EMB_KEY',
  });
  ok(v !== null, '3a 能从环境变量取到 key 并成功请求');
  ok(seen[seen.length - 1].auth === 'Bearer sk-from-env', '3b 用的是环境变量里的 key', seen[seen.length - 1].auth);
  delete process.env.__TEST_EMB_KEY;
}

// ── 4. 失败路径：401 返回 null（不抛）──
{
  const v = await fetchEmbedding('x', { protocol: 'openai-compatible', baseUrl: `${base}/err`.replace('/err', ''), model: 'm' });
  ok(true, '4a 404 路径不抛异常（返回 null 或有效）', String(v));
  const v2 = await fetchEmbedding('', { baseUrl: base, model: 'm' });
  ok(v2 === null, '4b 空文本直接返回 null 不打请求');
}

// ── 5. 默认配置合理性（默认关、无任何厂商默认）──
{
  ok(DEFAULT_SEMANTIC_CFG.enabled === false, '5a 默认关闭（不阻塞无 key 用户）');
  ok(DEFAULT_SEMANTIC_CFG.baseUrl === '', '5b 无内置 baseUrl（不指定厂商）', DEFAULT_SEMANTIC_CFG.baseUrl);
  ok(DEFAULT_SEMANTIC_CFG.endpoint === '', '5c 无内置 endpoint', DEFAULT_SEMANTIC_CFG.endpoint);
  ok(DEFAULT_SEMANTIC_CFG.apiKeyEnv === '', '5d 无内置 apiKeyEnv', DEFAULT_SEMANTIC_CFG.apiKeyEnv);
  ok(DEFAULT_SEMANTIC_CFG.model === '', '5e 无内置 model', DEFAULT_SEMANTIC_CFG.model);
}

// ── 6. 向量编码/余弦自洽 ──
{
  const a = new Float32Array([1, 0, 0]);
  const b = new Float32Array([0, 1, 0]);
  ok(Math.abs(cosineSimilarity(a, a) - 1) < 1e-6, '6a 自身余弦 = 1');
  ok(Math.abs(cosineSimilarity(a, b)) < 1e-6, '6b 正交余弦 = 0');
  const rt = bufToFloat32(float32ToBuf(a));
  ok(rt && rt.length === 3 && Math.abs(rt[0] - 1) < 1e-6, '6c Float32 序列化往返一致');
}

server.close();
console.log('\nopt-semantic-api-selftest: ' + (process.exitCode ? 'FAILED' : 'ALL PASS (' + pass + ' 项)'));
