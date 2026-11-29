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
  testCloudEndpoint, expandZeroHitQueryViaHost, judgeFactSupersedeViaHost,
} from '../memtopic/src/cloud-llm-assist.mjs';

// A1: 4 项默认关闭
// [4.5.47] A2 口径变更（用户 2026-11-29 拍板）：
//   「只调用 DSH 原生官方的 DP 接口吧，不让用户自己选择了，就只给用户开启和关闭的选择」
//   ⇒ ③queryExpansion / ④maintenanceLlm **有意**固定为 DeepSeek 官方（复用宿主凭据、零配置），
//     不再要求"零厂商"；仍然要求 ①semanticSearch / ②reranker 保持厂商中立（embedding/rerank
//     宿主没有对应接口，必须由用户指定任意服务商）。
const allDefaults = {
  semanticSearch: normalizeSemanticCfg({}),
  reranker: normalizeRerankCfg({}),
  queryExpansion: normalizeExpansionCfg({}),
  maintenanceLlm: normalizeMaintLlmCfg({}),
};
const selfHosted = JSON.stringify({ a: allDefaults.semanticSearch, b: allDefaults.reranker });
assert.ok(!/siliconflow|deepseek|bge-m3/i.test(selfHosted), 'A2: ①embedding / ②reranker 仍零厂商默认: ' + selfHosted);
const hostAi = allDefaults.queryExpansion;
assert.equal(hostAi.credentialRef, 'DEEPSEEK_API_KEY', 'A2: ③ 复用宿主 DeepSeek 凭据');
assert.ok(/deepseek\.com/.test(hostAi.apiBase), 'A2: ③ 固定官方端点');
assert.equal(hostAi.model, 'deepseek-chat', 'A2: ③ 固定官方模型');
assert.equal(allDefaults.maintenanceLlm.credentialRef, 'DEEPSEEK_API_KEY', 'A2: ④ 复用宿主凭据');
// ③④ 不再有自填字段（用户只需开关）
for (const k of ['queryExpansion', 'maintenanceLlm']) {
  assert.equal(allDefaults[k].endpoint, undefined, `${k}: 无 endpoint 字段（用户不用填）`);
  assert.equal(allDefaults[k].apiKeyEnv, undefined, `${k}: 无 apiKeyEnv 字段（用户不用填）`);
  assert.ok(/token/.test(allDefaults[k].estTokens || ''), `${k}: 带 token 量级提示`);
}
for (const [k, v] of Object.entries(allDefaults)) {
  assert.equal(v.enabled, false, `${k}.enabled default false`);
}
for (const k of ['semanticSearch', 'reranker']) {
  assert.equal(allDefaults[k].endpoint, '', `${k}.endpoint default empty`);
}

// A3: ③④ 只写 enabled 就能启用（不需要 endpoint/model）
{
  const e = normalizeExpansionCfg({ enabled: true });
  assert.equal(e.enabled, true, 'A3: ③ 只写 enabled 即可启用');
  const m = normalizeMaintLlmCfg({ enabled: true });
  assert.equal(m.enabled, true, 'A3: ④ 只写 enabled 即可启用');
}
// A3: endpoint wins over baseUrl。
// [4.5.48] 语义变更：endpoint 是**基地址**时自动补端点路径（修用户实测的 404）；
//   已含端点点缀则原样用。所以断言要区分这两种形态。
//   —— 这两个断言同时证明 "endpoint 优先于 baseUrl" 仍成立。
assert.equal(resolveEmbeddingEndpoint({ endpoint: 'https://a.test/custom-emb/embeddings', baseUrl: 'https://b.test/v1' }), 'https://a.test/custom-emb/embeddings');
assert.equal(resolveRerankEndpoint({ endpoint: 'https://a.test/custom-rr/rerank', baseUrl: 'https://b.test/v1' }), 'https://a.test/custom-rr/rerank');
assert.equal(resolveChatEndpoint({ endpoint: 'https://a.test/custom-chat/chat/completions', baseUrl: 'https://b.test/v1' }), 'https://a.test/custom-chat/chat/completions');
// 基地址（无端点点缀）⇒ 自动补后缀
assert.equal(resolveEmbeddingEndpoint({ endpoint: 'https://a.test/v1', baseUrl: 'https://b.test/v1' }), 'https://a.test/v1/embeddings');
assert.equal(resolveRerankEndpoint({ endpoint: 'https://a.test/v1', baseUrl: 'https://b.test/v1' }), 'https://a.test/v1/rerank');
assert.equal(resolveChatEndpoint({ endpoint: 'https://a.test/v1', baseUrl: 'https://b.test/v1' }), 'https://a.test/v1/chat/completions');

// A5: 强制门分两类
//   ①embedding / ②reranker（自填接口）：缺 endpoint/model ⇒ 强制 false
for (const fn of [normalizeSemanticCfg, normalizeRerankCfg]) {
  assert.equal(fn({ enabled: true }).enabled, false, 'missing both -> disabled');
  assert.equal(fn({ enabled: true, endpoint: 'https://provider-a.example.test/v1/x' }).enabled, false, 'missing model -> disabled');
  assert.equal(fn({ enabled: true, model: 'custom-m' }).enabled, false, 'missing endpoint -> disabled');
  assert.equal(fn({ enabled: true, endpoint: 'https://provider-a.example.test/v1/x', model: 'custom-m' }).enabled, true, 'complete -> enabled');
}
//   ③④（宿主 DeepSeek）：不需要 endpoint/model，enabled 即生效（A3 已断言）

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

  // [4.5.47] ③零命中改写 / ④维护模型：已收敛为"只给开关"，走宿主 DeepSeek 一次 HTTP。
  //   这里用 fetchImpl 重定向到本地 mock，验证真实调用路径（不再有 endpoint/apiKeyEnv/extraBody 字段）。
  const hostDeps = {
    credentials: { resolve: async () => ({ value: 'host-key' }) },
    fetchImpl: (url, init) => fetch(String(url).replace('https://api.deepseek.com', `http://127.0.0.1:${port}/provider-b/v1`).replace('/v1/chat/completions', '/v1/chat'), init),
  };
  const kws = await expandZeroHitQueryViaHost(hostDeps, { enabled: true, maxKeywords: 3 }, '上次端口怎么改的');
  assert.ok(Array.isArray(kws) && kws.length > 0, 'A4 ③ 宿主通道返回关键词: ' + JSON.stringify(kws));
  assert.equal(captured.at(-1).headers['authorization'], 'Bearer host-key', 'A4 ③ 用宿主凭据');

  const j = await judgeFactSupersedeViaHost(hostDeps, { enabled: true }, { oldText: '旧端口 8080', newText: '新端口 9090' });
  assert.equal(typeof j.shouldSupersede, 'boolean', 'A4 ④ 判定返回布尔');
  assert.equal(j.via, 'host', 'A4 ④ 标注经宿主通道');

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

// B1-B5: Static verification of client/lib/client.js
const clientSrc = fs.readFileSync('client/lib/client.js', 'utf8');
// [4.5.50] 架构变更：左侧面板改由**六分区面板**（原独立插件 @dsh-local/view-f1f34574… 整合）注册。
//   旧断言检查 `function* () + yield ctx.slots.register` —— 那是 dsh-memory 自己旧的两节面板，
//   已按用户口径移除（"两个插件整合进记忆插件"）。新断言守住整合后的契约。
assert.ok(clientSrc.includes("ctx.slots.inject('main'") || clientSrc.includes('ctx.slots.inject("main"'), 'B1: 六分区面板注册 main');
assert.ok(/ctx\.slots\.inject\('sidebar\.panellist'/.test(clientSrc), 'B1/B2: 注册 sidebar.panellist');
assert.ok(clientSrc.includes('key: PANEL_ID') && clientSrc.includes('id: PANEL_ID'), 'B2: main.key 与 panellist.id 同为 PANEL_ID');
assert.ok(/__panelGet\(\)\.apply\(ctx\)/.test(clientSrc), 'B3: 六分区面板由 dsh-memory apply 挂载（try/catch 包裹）');
assert.ok(/catch \(eP2\)/.test(clientSrc), 'B3b: 六分区挂载失败仅 warn，不拖垮设置页');
assert.ok(/const __panelFactory = /.test(clientSrc), 'B4: 六分区代码用延迟工厂（apply 时才实例化，store 已就绪）');
assert.ok(/tabSettings: '设置'/.test(clientSrc) && /id: 'settings'/.test(clientSrc), 'B5: 基础设置作为第 7 个 Tab');
assert.ok(clientSrc.includes('settings.general.item'), 'B4: settings.general.item preserved');
assert.ok(clientSrc.includes('conversation.session.header.actions'), 'B4: header actions preserved');
assert.ok(clientSrc.includes('shell.overlay'), 'B4: shell.overlay preserved');
// [4.5.49] client.js 里的厂商词现在**合法且必要**：autoCredName 要用它们生成
//   DSH_MEMORY_<ABILITY>_<VENDOR>_API_KEY 形式的专用凭据名（见 P0 事故修复）。
//   真正要守的是：① 不得有硬编码的默认 endpoint/model（用户没填就不该有值）
//                ② 不得有明文 Key
//                ③ 不得引用用户已有凭据名作为写入目标
assert.ok(!/endpoint:\s*["']https?:\/\//.test(clientSrc), 'A2: client.js 无硬编码默认 endpoint');
assert.ok(!/model:\s*["'][a-z0-9\-\.]+["']/.test(clientSrc), 'A2: client.js 无硬编码默认 model');
assert.ok(!/sk-[A-Za-z0-9]{10,}/.test(clientSrc), 'A2: client.js 无明文 Key 字面量');
// [4.5.48] 口径变更（用户 2026-11-29）：「面板上写的是 key 变量名！逻辑不对，是要 key，
//   然后我们自动去设置系统参数呢」⇒ 现在**允许**用户直接填 Key（type=password 遮罩），
//   由插件写入 DSH 凭据库。旧断言「禁止 password 输入」已失效。
//   保留其真实安全意图：Key 不得落进 .config.json、不得被回显/落日志。
assert.ok(clientSrc.includes('type: "password"'), 'A2: Key 输入框用 password 遮罩（不明文显示）');
assert.ok(!/localStorage[\s\S]{0,80}apiKey/i.test(clientSrc), 'A2: Key 不写 localStorage');
assert.ok(!/console\.log\([^)]*draftKey/i.test(clientSrc), 'A2: Key 不进 console');

console.log('opt-cloud-ai-selftest (A1-A6 + B1-B5): ALL PASS');

