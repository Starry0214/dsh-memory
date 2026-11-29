// test/_opt-rerank-protocol-selftest.mjs —— [4.5.48] 精排双协议支持（DashScope / OpenAI 兼容）
//
// 事故背景（2026-11-29 用户真机）：
//   「为什么精排 HTTP 404」
//   用户配的 endpoint 是 https://maas.qianwenaiapi.com/compatible-mode/v1（OpenAI 兼容入口），
//   但该入口**没有** /rerank 路径（实测 /embeddings 与 /chat/completions 返回 401=存在，
//   /rerank 返回 404=不存在，五种命名都试过）。
//   DashScope 的真实 rerank 端点是完全不同的路径 + 完全不同的请求/响应格式：
//     POST https://.../api/v1/services/rerank/text-rerank/text-rerank
//     body { model, input:{query, documents}, parameters:{top_n, return_documents} }
//     resp { output:{ results:[{index, relevance_score, document}] }, usage, request_id }
//   而 OpenAI 兼容风格（硅基流动/Jina/Cohere）是：
//     body { model, query, documents, top_n }  /  resp { results:[...] }
//
// 旧实现只支持后者 ⇒ 对 DashScope 必然失败（路径对了也失败，因请求体格式不对）。
// 本测试锁定：协议自动识别、请求体格式、响应解析、路径解析、宿主凭据。
import http from 'node:http';
import { resolveRerankEndpoint, fetchCloudRerank, rerankSearchHits, resolveRerankKey } from '../memtopic/src/cloud-rerank.mjs';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};
const eq = (a, b, n) => ok(JSON.stringify(a) === JSON.stringify(b), n, `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`);

// ══════════ A. endpoint 路径解析 ══════════
{
  const QS = 'https://h.example/api/v1/services/rerank/text-rerank/text-rerank';
  eq(resolveRerankEndpoint({ endpoint: QS }), QS, 'A1 DashScope 完整路径原样保留（不补 /rerank）');
  eq(resolveRerankEndpoint({ endpoint: 'https://h.example/v1/rerank' }), 'https://h.example/v1/rerank', 'A2 OpenAI 完整路径原样');
  eq(resolveRerankEndpoint({ endpoint: 'https://api.siliconflow.cn/v1' }), 'https://api.siliconflow.cn/v1/rerank', 'A3 基地址补 /rerank');
  eq(resolveRerankEndpoint({ endpoint: 'https://h.example/v1/rerank/' }), 'https://h.example/v1/rerank', 'A4 末尾斜杠去掉');
  eq(resolveRerankEndpoint({ baseUrl: 'https://h.example/v1' }), 'https://h.example/v1/rerank', 'A5 baseUrl 补 /rerank');
  eq(resolveRerankEndpoint({}), '', 'A6 无地址返回空');
  // 用户实际撞坑的那个地址：补 /rerank 后会 404，但这是"服务商没有 rerank"而非代码错
  eq(resolveRerankEndpoint({ endpoint: 'https://maas.qianwenaiapi.com/compatible-mode/v1' }),
    'https://maas.qianwenaiapi.com/compatible-mode/v1/rerank', 'A7 OpenAI 兼容入口仍按规则补 /rerank（该入口本身无 rerank）');
}

// ══════════ B. 协议自动识别 + 请求体格式 ══════════
{
  const captured = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      captured.push({ url: req.url, body: JSON.parse(b || '{}'), auth: req.headers.authorization || '' });
      // 同时返回两种结构，让被测代码按协议取对的那个
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        output: { results: [{ index: 2, relevance_score: 0.9 }, { index: 0, relevance_score: 0.4 }] },
        results: [{ index: 0, relevance_score: 0.4 }, { index: 1, relevance_score: 0.9 }],
      }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const docs = ['doc-A', 'doc-B', 'doc-C'];
  const deps = { credentials: { resolve: async () => ({ value: 'sk-host' }) } };

  // B1/B2 DashScope：路径含 /services/rerank/ ⇒ 自动识别，body 是嵌套结构
  captured.length = 0;
  const r1 = await fetchCloudRerank('q', docs, { enabled: true, endpoint: `${base}/api/v1/services/rerank/text-rerank/text-rerank`, model: 'm', apiKeyEnv: 'X', topN: 3 }, deps);
  ok(captured.length === 1, 'B1 DashScope 发出一次请求');
  const b1 = captured[0].body;
  ok(b1.input && Array.isArray(b1.input.documents) && b1.input.query === 'q', 'B2 DashScope body 用嵌套 input{query,documents}', JSON.stringify(Object.keys(b1)));
  ok(b1.parameters && b1.parameters.top_n === 3, 'B3 DashScope body 用 parameters{top_n}');
  ok(b1.query === undefined && b1.documents === undefined, 'B4 DashScope body 不含平铺 query/documents');
  ok(r1 && r1[0].index === 2 && r1[0].score === 0.9, 'B5 DashScope 从 output.results 解析', JSON.stringify(r1));
  ok(captured[0].auth === 'Bearer sk-host', 'B6 用宿主凭据服务解析 Key');

  // B7/B8 OpenAI 风格：显式 protocol=openai ⇒ 平铺 body、读顶层 results
  captured.length = 0;
  const r2 = await fetchCloudRerank('q', docs, { enabled: true, protocol: 'openai', endpoint: `${base}/v1/rerank`, model: 'm', apiKeyEnv: 'X', topN: 3 }, deps);
  const b2 = captured[0].body;
  ok(b2.query === 'q' && Array.isArray(b2.documents) && b2.top_n === 3, 'B7 OpenAI body 用平铺 query/documents/top_n', JSON.stringify(Object.keys(b2)));
  ok(b2.input === undefined && b2.parameters === undefined, 'B8 OpenAI body 不含嵌套字段');
  ok(r2 && r2[0].index === 1 && r2[0].score === 0.9, 'B9 OpenAI 从顶层 results 解析', JSON.stringify(r2));

  // B10 域名自动识别（dashscope/aliyuncs）
  captured.length = 0;
  await fetchCloudRerank('q', docs, { enabled: true, endpoint: `${base}/x`, model: 'm', apiKeyEnv: 'X', topN: 2 }, deps);
  // 本地 IP 域名不含 dashscope ⇒ 应为 openai 风格
  ok(captured[0].body.query === 'q', 'B10 非 DashScope 域名默认走 OpenAI 风格');

  srv.close();
}

// ══════════ C. Key 解析优先级 ══════════
{
  process.env.__RR_KEY = 'sk-from-env';
  eq(await resolveRerankKey('__RR_KEY', { credentials: { resolve: async () => ({ value: 'sk-from-host' }) } }), 'sk-from-host', 'C1 宿主凭据优先');
  eq(await resolveRerankKey('__RR_KEY', { credentials: { resolve: async () => null } }), 'sk-from-env', 'C2 宿主无值回退环境变量');
  eq(await resolveRerankKey('__RR_KEY', { credentials: { resolve: async () => { throw new Error('x'); } } }), 'sk-from-env', 'C3 宿主异常仍回退');
  eq(await resolveRerankKey('', {}), '', 'C4 空变量名返回空');
  delete process.env.__RR_KEY;
}

// ══════════ D. 失败与边界 ══════════
{
  const srv = http.createServer((req, res) => { req.on('data', () => {}); req.on('end', () => { res.statusCode = 500; res.end('{}'); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const r = await fetchCloudRerank('q', ['a', 'b'], { enabled: true, endpoint: base, model: 'm', apiKeyEnv: 'X' }, { credentials: { resolve: async () => ({ value: 'k' }) } });
  ok(r === null, 'D1 HTTP 500 ⇒ null（不抛，调用方回落原序）');
  srv.close();

  ok((await fetchCloudRerank('q', ['only-one'], { enabled: true, endpoint: 'http://x/v1/rerank', model: 'm' }, {})) === null, 'D2 文档数 <2 ⇒ null');
  ok((await fetchCloudRerank('q', ['a', 'b'], { enabled: false, endpoint: 'http://x/v1/rerank', model: 'm' }, {})) === null, 'D3 未启用 ⇒ null');
  ok((await fetchCloudRerank('q', ['a', 'b'], { enabled: true, endpoint: 'http://x/v1/rerank' }, {})) === null, 'D4 缺 model ⇒ null');
}

// ══════════ E. rerankSearchHits 端到端（含 deps 透传）══════════
{
  const captured = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      captured.push({ body: JSON.parse(b || '{}'), auth: req.headers.authorization || '' });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ output: { results: [{ index: 1, relevance_score: 0.95 }, { index: 0, relevance_score: 0.1 }] } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const hits = [
    { topic: { id: 'T-1', name: '旧主题', triggers: ['a'] }, hits: [{ text: '旧内容' }] },
    { topic: { id: 'T-2', name: '新主题', triggers: ['b'] }, hits: [{ text: '精准答案' }] },
  ];
  const out = await rerankSearchHits('问题', hits, {
    enabled: true, endpoint: `${base}/api/v1/services/rerank/text-rerank/text-rerank`, model: 'm', apiKeyEnv: 'X', topN: 2,
  }, { credentials: { resolve: async () => ({ value: 'sk-e2e' }) } });
  ok(out[0].topic.id === 'T-2' && out[0].reranked === true, 'E1 端到端：精排把 T-2 排到第一并打 reranked 标记', out[0].topic.id);
  ok(captured[0].auth === 'Bearer sk-e2e', 'E2 端到端：deps 凭据透传到 HTTP 层');
  ok(captured[0].body.input && captured[0].body.input.documents.length === 2, 'E3 端到端：DashScope 嵌套 body', JSON.stringify(Object.keys(captured[0].body)));
  srv.close();
}

// ══════════ F. 静态证据：探活与真实调用走同一实现 ══════════
{
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../memtopic/src/cloud-llm-assist.mjs', import.meta.url), 'utf8');
  ok(/fetchCloudRerank/.test(src), 'F1 探活复用 fetchCloudRerank（与真实调用同一实现）');
  ok(!/const core = \{ model: cfg\.model, query: 'ping'/.test(src), 'F2 探活不再手写 OpenAI 风格请求体');
}

console.log('\nopt-rerank-protocol-selftest: ' + (fails.length ? (pass + ' PASS / ' + fails.length + ' FAIL') : 'ALL PASS (' + pass + ' 项)'));
if (fails.length) console.log('FAIL: ' + fails.join(' | '));
