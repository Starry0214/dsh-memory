// test/_opt-host-ai-selftest.mjs —— [4.5.47] 宿主 DeepSeek 通道
// 用户口径（2026-11-29）：「只调用 dsh 原生官方的 DP 接口吧，不让用户自己选择了，
//   就只给用户开启和关闭的选择」
//
// 核心设计断言：
//   1) 凭据复用宿主 ctx.get('credentials').resolve()，零配置
//   2) 就是一次 HTTP（POST /chat/completions），**不开子代理**
//   3) 配置面只有 enabled（不需要 endpoint/key/model 就能启用）
//   4) 没配 Key / 请求失败 ⇒ 静默 null，绝不抛、绝不阻塞
//   5) 低消耗：max_tokens 受限（改写 64 / 判定 96）
import fs from "node:fs";
import {
  callHostDeepSeek, judgeFactSupersedeViaHost, expandZeroHitQueryViaHost,
  normalizeExpansionCfg, normalizeMaintLlmCfg, parseKeywordList,
  DEFAULT_EXPANSION_CFG, DEFAULT_MAINT_LLM_CFG,
} from '../memtopic/src/cloud-llm-assist.mjs';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

// ── mock：记录请求，按 reply 返回 ──
function mkFetch({ reply = '["甲","乙"]', okStatus = true, capture } = {}) {
  return async (url, init) => {
    if (capture) capture.push({ url, init });
    if (!okStatus) return { ok: false, status: 401, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: reply } }] }) };
  };
}
const creds = (value) => ({ resolve: async () => (value == null ? null : { value }) });

// ── 1. 配置面收敛：只有开关就能启用（不再要求 endpoint/model）──
{
  const e = normalizeExpansionCfg({ enabled: true });
  ok(e.enabled === true, '1a 零命中改写：只写 enabled 即可启用（不需 endpoint/model）');
  ok(e.credentialRef === 'DEEPSEEK_API_KEY', '1b 默认复用 DEEPSEEK_API_KEY 凭据', e.credentialRef);
  ok(/deepseek\.com/.test(e.apiBase), '1c 默认官方端点', e.apiBase);
  ok(e.model === 'deepseek-chat', '1d 默认官方模型', e.model);

  const m = normalizeMaintLlmCfg({ enabled: true });
  ok(m.enabled === true, '1e 维护模型：只写 enabled 即可启用');

  ok(DEFAULT_EXPANSION_CFG.enabled === false, '1f 默认关闭');
  ok(DEFAULT_MAINT_LLM_CFG.enabled === false, '1g 维护模型默认关闭');
  ok(/token/.test(DEFAULT_EXPANSION_CFG.estTokens), '1h 带 token 量级提示（面板展示）', DEFAULT_EXPANSION_CFG.estTokens);
}

// ── 2. 凭据复用宿主 credentials（零配置）──
{
  const cap = [];
  const out = await callHostDeepSeek(
    { credentials: creds('sk-host-key'), fetchImpl: mkFetch({ capture: cap }) },
    { enabled: true }, [{ role: 'user', content: 'hi' }], { maxTokens: 16 },
  );
  ok(typeof out === 'string', '2a 用宿主凭据成功调用');
  ok(cap.length === 1, '2b 只发一次 HTTP（不开子代理）', `请求数=${cap.length}`);
  ok(/\/chat\/completions$/.test(cap[0].url), '2c 打到官方 /chat/completions', cap[0].url);
  ok(cap[0].init.headers.authorization === 'Bearer sk-host-key', '2d 用宿主解析出的 Key', cap[0].init.headers.authorization);
  const body = JSON.parse(cap[0].init.body);
  ok(body.model === 'deepseek-chat' && body.stream === false, '2e 请求体含 model 且非流式', JSON.stringify({ model: body.model, stream: body.stream }));
}

// ── 3. 回退环境变量 ──
{
  const cap = [];
  await callHostDeepSeek(
    { credentials: creds(null), env: { DEEPSEEK_API_KEY: 'sk-env' }, fetchImpl: mkFetch({ capture: cap }) },
    { enabled: true }, [{ role: 'user', content: 'hi' }],
  );
  ok(cap.length === 1 && cap[0].init.headers.authorization === 'Bearer sk-env', '3a credentials 拿不到时回退环境变量');
}

// ── 4. 没配 Key ⇒ 静默 null（不发请求、不抛）──
{
  const cap = [];
  const out = await callHostDeepSeek(
    { credentials: creds(null), env: {}, fetchImpl: mkFetch({ capture: cap }) },
    { enabled: true }, [{ role: 'user', content: 'hi' }],
  );
  ok(out === null, '4a 无凭据返回 null 不抛');
  ok(cap.length === 0, '4b 无凭据时不发请求');
}

// ── 5. 请求失败 ⇒ 静默 null ──
{
  const out = await callHostDeepSeek(
    { credentials: creds('k'), fetchImpl: mkFetch({ okStatus: false }) },
    { enabled: true }, [{ role: 'user', content: 'hi' }],
  );
  ok(out === null, '5a HTTP 失败返回 null 不抛');
  const out2 = await callHostDeepSeek(
    { credentials: creds('k'), fetchImpl: async () => { throw new Error('network'); } },
    { enabled: true }, [{ role: 'user', content: 'hi' }],
  );
  ok(out2 === null, '5b 网络异常返回 null 不抛');
}

// ── 6. 未启用 ⇒ 一次请求都不发 ──
{
  const cap = [];
  const deps = { credentials: creds('k'), fetchImpl: mkFetch({ capture: cap }) };
  ok((await callHostDeepSeek(deps, { enabled: false }, [{ role: 'user', content: 'x' }])) === null, '6a disabled 返回 null');
  ok((await judgeFactSupersedeViaHost(deps, { enabled: false }, { oldText: 'a', newText: 'b' })).shouldSupersede === false, '6b 判定未启用 ⇒ false');
  ok((await expandZeroHitQueryViaHost(deps, { enabled: false }, 'q')).length === 0, '6c 改写未启用 ⇒ []');
  ok(cap.length === 0, '6d 未启用时零请求', `请求数=${cap.length}`);
}

// ── 7. 事实判定（judgeFactSupersedeViaHost）──
{
  const cap = [];
  const r = await judgeFactSupersedeViaHost(
    { credentials: creds('k'), fetchImpl: mkFetch({ reply: '{"shouldSupersede":true,"reason":"端口变更"}', capture: cap }) },
    { enabled: true }, { oldText: '端口是 8080', newText: '端口改成 9090' },
  );
  ok(r.shouldSupersede === true, '7a 判定为取代', JSON.stringify(r));
  ok(r.reason === '端口变更', '7b 回传理由');
  ok(r.via === 'host', '7c 标注经宿主通道');
  const body = JSON.parse(cap[0].init.body);
  ok(body.max_tokens === 96, '7d 判定 max_tokens=96（低消耗）', body.max_tokens);
  ok(/旧结论：端口是 8080/.test(body.messages[1].content), '7e 把新旧结论都发给模型');
}

// ── 8. 判定异常返回 ⇒ false（回落原启发式）──
{
  const r = await judgeFactSupersedeViaHost(
    { credentials: creds('k'), fetchImpl: mkFetch({ reply: '不是 JSON' }) },
    { enabled: true }, { oldText: 'a', newText: 'b' },
  );
  ok(r.shouldSupersede === false && r.reason === 'error', '8a 解析失败 ⇒ false（不误判取代）', JSON.stringify(r));
  const r2 = await judgeFactSupersedeViaHost(
    { credentials: creds('k'), fetchImpl: mkFetch({ okStatus: false }) },
    { enabled: true }, { oldText: 'a', newText: 'b' },
  );
  ok(r2.shouldSupersede === false, '8b 请求失败 ⇒ false');
  const r3 = await judgeFactSupersedeViaHost({ credentials: creds('k'), fetchImpl: mkFetch({}) }, { enabled: true }, { oldText: '', newText: 'b' });
  ok(r3.shouldSupersede === false, '8c 空输入 ⇒ false');
}

// ── 9. 零命中改写（复用同一通道 + 稳健解析）──
{
  const cap = [];
  const kws = await expandZeroHitQueryViaHost(
    { credentials: creds('k'), fetchImpl: mkFetch({ reply: '["上传","失败","500"]', capture: cap }) },
    { enabled: true, maxKeywords: 3 }, '上传失败',
  );
  ok(JSON.stringify(kws) === JSON.stringify(['上传', '失败', '500']), '9a 改写返回干净关键词', JSON.stringify(kws));
  ok(JSON.parse(cap[0].init.body).max_tokens === 64, '9b 改写 max_tokens=64（低消耗）');
  // 混乱格式也要能吃
  const cap2 = [];
  const kws2 = await expandZeroHitQueryViaHost(
    { credentials: creds('k'), fetchImpl: mkFetch({ reply: '1. 推送\n2. 报错', capture: cap2 }) },
    { enabled: true, maxKeywords: 5 }, '推送失败',
  );
  ok(kws2.includes('推送') && kws2.includes('报错'), '9c 兼容编号列表格式', JSON.stringify(kws2));
}

// ── 10. 不新开子代理的静态证据：模块内无 subagents 引用 ──
{
  const src = (await import('node:fs')).readFileSync(new URL('../memtopic/src/cloud-llm-assist.mjs', import.meta.url), 'utf8');
  ok(!/subagents|spawn|AgentPreset/i.test(src), '10a 模块内无子代理/spawn 依赖（就是一次 HTTP）');
  ok(/fetch\(/.test(src) || /doFetch\(/.test(src), '10b 用 fetch 直调');
}

// ── 11. 探活（testCloudEndpoint）③④ 必须走宿主通道，不能要求填 endpoint/model ──
{
  const { testCloudEndpoint } = await import('../memtopic/src/cloud-llm-assist.mjs');
  const http = await import('node:http');
  const srv = http.createServer((req, res) => { req.on('data', () => {}); req.on('end', () => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] })); }); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (u, i) => origFetch(String(u).replace('https://api.deepseek.com', `http://127.0.0.1:${port}`), i);

  const credsOk = { resolve: async () => ({ value: 'sk-test' }) };
  for (const k of ['expansion', 'maintenance']) {
    const r = await testCloudEndpoint(k, { enabled: true, __credentials: credsOk });
    ok(r.ok === true, `11a ${k} 有凭据时探活成功（不要求填 endpoint/model）`, `ok=${r.ok} msg=${r.message}`);
    ok(!/请先填写 endpoint/.test(r.message), `11b ${k} 不再报"请先填写 endpoint"`);
  }
  const r2 = await testCloudEndpoint('expansion', { enabled: true, __credentials: { resolve: async () => null } });
  ok(r2.ok === false && r2.hasEnvKey === false, '11c 无凭据时明确报错');
  ok(/未找到 DeepSeek 凭据/.test(r2.message), '11d 错误信息给出可操作指引', r2.message);

  globalThis.fetch = origFetch;
  srv.close();
}

// ══════════ H-EMB. embedding 探活必须读宿主凭据（4.5.54 修）══════════
//   事故：面板点「测试连通性」报 hasEnvKey:false + HTTP 401，而同一把 Key 走 rerank 正常。
//   根因：testCloudEndpoint 的 embedding 分支用 resolveEnvKey(apiKeyEnv) —— **只读 process.env**，
//        但用户在面板填的 Key 落进 DSH 凭据库（source=credentials），不在环境变量里。
//   修法：对齐 fetchEmbedding 的三级优先（cfg.apiKey → 宿主凭据服务 → process.env）。
{
  const src = fs.readFileSync("memtopic/src/cloud-llm-assist.mjs", "utf8");
  const embBlock = src.match(/if \(k === 'embedding'\) \{[\s\S]*?\n    \}/);
  ok(!!embBlock, 'H-EMB0 找到 embedding 探活分支');
  if (embBlock) {
    const b = embBlock[0];
    // 只检查**代码行**（剔除注释），否则注释里提到旧写法会误报
    const codeOnly = b.split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
    ok(!/resolveEnvKey\(cfg\.apiKeyEnv\)/.test(codeOnly), 'H-EMB1 ★ 不再只用 resolveEnvKey（它只读 process.env）');
    ok(/__credentials/.test(b), 'H-EMB2 读宿主凭据服务 rawCfg.__credentials');
    ok(/svc\.resolve\(ref\)/.test(b), 'H-EMB3 调 credentials.resolve(apiKeyEnv)');
    ok(/process\.env\[ref\]/.test(b), 'H-EMB4 回退 process.env');
    // 顺序：凭据服务必须在 env 之前
    const iCred = b.indexOf('svc.resolve(ref)');
    const iEnv = b.indexOf('process.env[ref]');
    ok(iCred > 0 && iEnv > iCred, 'H-EMB5 凭据服务优先于环境变量');
  }
}

console.log('\nopt-host-ai-selftest: ' + (fails.length ? (pass + ' PASS / ' + fails.length + ' FAIL') : 'ALL PASS (' + pass + ' 项)'));
if (fails.length) console.log('FAIL: ' + fails.join(' | '));
