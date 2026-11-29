// test/_opt-key-input-selftest.mjs —— [4.5.48] "用户直接填 Key" 三项改造
//
// 用户原话（2026-11-29，逐字）：
//   「奥，你面板上写的是key变量名！逻辑不对，是要key，然后我们自动去设置系统参数呢」
//
// 用户另一条实测反馈（404 根因）：
//   配了 https://maas.qianwenaiapi.com/compatible-mode/v1 但测试 404
//   —— 该 URL 是基地址不是端点，旧代码原样 POST ⇒ 404
//
// 本测试锁定：
//   A. 基地址自动补端点路径（embedding / rerank / chat），完整端点原样用
//   B. Key 解析优先级：cfg.apiKey > 宿主凭据服务 > 环境变量
//   C. writeCredentialRef 写入 DSH 凭据库：新增/覆盖/非法名/空值/原有键不被动
//      （全部在临时副本上做，绝不碰真 ~/.dsh/.credentials.yaml）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};
const eq = (a, b, n) => ok(JSON.stringify(a) === JSON.stringify(b), n, `got ${JSON.stringify(a)} want ${JSON.stringify(b)}`);

// ══════════ A. 基地址自动补端点 ══════════
{
  const sem = await import('../memtopic/src/semantic-ollama.mjs');
  const rr = await import('../memtopic/src/cloud-rerank.mjs');
  const llm = await import('../memtopic/src/cloud-llm-assist.mjs');

  // A1 用户实际撞坑的那个 URL
  eq(sem.resolveEmbeddingEndpoint({ endpoint: 'https://maas.qianwenaiapi.com/compatible-mode/v1' }),
    'https://maas.qianwenaiapi.com/compatible-mode/v1/embeddings',
    'A1 千问云基地址 ⇒ 自动补 /embeddings（原 404 场景）');

  // A2 已填完整端点 ⇒ 原样（不重复拼）
  eq(sem.resolveEmbeddingEndpoint({ endpoint: 'https://h.example/compatible-mode/v1/embeddings' }),
    'https://h.example/compatible-mode/v1/embeddings', 'A2 完整端点不重复拼');

  // A3 末尾斜杠
  eq(sem.resolveEmbeddingEndpoint({ endpoint: 'https://h.example/v1/embeddings/' }),
    'https://h.example/v1/embeddings', 'A3 末尾斜杠被去掉');

  // A4 ollama
  eq(sem.resolveEmbeddingEndpoint({ endpoint: 'http://127.0.0.1:11434', protocol: 'ollama' }),
    'http://127.0.0.1:11434/api/embeddings', 'A4 ollama 基地址补 /api/embeddings');
  eq(sem.resolveEmbeddingEndpoint({ endpoint: 'http://127.0.0.1:11434/api/embeddings', protocol: 'ollama' }),
    'http://127.0.0.1:11434/api/embeddings', 'A5 ollama 完整端点原样');

  // A6 rerank
  eq(rr.resolveRerankEndpoint({ endpoint: 'https://h.example/v1' }),
    'https://h.example/v1/rerank', 'A6 rerank 基地址补 /rerank');
  eq(rr.resolveRerankEndpoint({ endpoint: 'https://h.example/v1/rerank' }),
    'https://h.example/v1/rerank', 'A7 rerank 完整端点原样');

  // A8 chat
  eq(llm.resolveChatEndpoint({ endpoint: 'https://h.example/compatible-mode/v1' }),
    'https://h.example/compatible-mode/v1/chat/completions', 'A8 chat 基地址补 /chat/completions');
  eq(llm.resolveChatEndpoint({ endpoint: 'https://h.example/v1/chat/completions' }),
    'https://h.example/v1/chat/completions', 'A9 chat 完整端点原样');

  // A10 无地址 ⇒ 空
  eq(sem.resolveEmbeddingEndpoint({}), '', 'A10 无地址返回空');
}

// ══════════ B. Key 解析优先级 ══════════
{
  const sem = await import('../memtopic/src/semantic-ollama.mjs');
  const http = await import('node:http');
  const captured = [];
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      captured.push({ url: req.url, auth: req.headers.authorization || '' });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  // B1 宿主凭据服务优先于环境变量
  process.env.__TEST_EMB = 'sk-from-env';
  await sem.fetchEmbedding('x', { endpoint: base, model: 'm', apiKeyEnv: '__TEST_EMB' },
    { credentials: { resolve: async () => ({ value: 'sk-from-host' }) } });
  ok(captured.at(-1).auth === 'Bearer sk-from-host', 'B1 宿主凭据优先于环境变量', captured.at(-1).auth);

  // B2 宿主拿不到 ⇒ 回退环境变量
  await sem.fetchEmbedding('x', { endpoint: base, model: 'm', apiKeyEnv: '__TEST_EMB' },
    { credentials: { resolve: async () => null } });
  ok(captured.at(-1).auth === 'Bearer sk-from-env', 'B2 宿主无值 ⇒ 回退环境变量', captured.at(-1).auth);

  // B3 宿主服务抛异常 ⇒ 仍能回退，不抛
  await sem.fetchEmbedding('x', { endpoint: base, model: 'm', apiKeyEnv: '__TEST_EMB' },
    { credentials: { resolve: async () => { throw new Error('boom'); } } });
  ok(captured.at(-1).auth === 'Bearer sk-from-env', 'B3 宿主异常 ⇒ 回退不抛');

  // B4 cfg.apiKey 最高优先
  await sem.fetchEmbedding('x', { endpoint: base, model: 'm', apiKey: 'sk-direct', apiKeyEnv: '__TEST_EMB' },
    { credentials: { resolve: async () => ({ value: 'sk-from-host' }) } });
  ok(captured.at(-1).auth === 'Bearer sk-direct', 'B4 cfg.apiKey 优先级最高', captured.at(-1).auth);

  // B5 都没配 ⇒ 不发 Authorization（Ollama 本地不需要）
  await sem.fetchEmbedding('x', { endpoint: base, model: 'm' }, {});
  ok(!captured.at(-1).auth, 'B5 无 Key ⇒ 不带 Authorization 头');

  delete process.env.__TEST_EMB;
  srv.close();
}

// ══════════ C. writeCredentialRef 写入 DSH 凭据库 ══════════
{
  // 从 index.js 抽出三个函数，在**临时副本**上跑（绝不碰真文件）
  const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  const grab = (name) => {
    const i = src.indexOf(`function ${name}(`);
    if (i < 0) return '';
    let j = src.indexOf('{', i), d = 0, e = -1;
    for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}') { d--; if (d === 0) { e = j + 1; break; } } }
    return src.slice(i, e);
  };
  const wand = grab('writeCredentialRef');
  const stat = grab('credentialRefStatus');
  const yq = grab('yamlQuote');
  ok(!!wand && !!stat && !!yq, 'C0 三个函数已定义', `write=${!!wand} status=${!!stat} quote=${!!yq}`);
  if (wand && stat && yq) {
    // 造一个仿真的凭据文件（含注释行，验证不破坏）
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-'));
    const f = path.join(tmpDir, '.credentials.yaml');
    fs.writeFileSync(f, [
      'version: 1',
      'refs:',
      '  AAA_KEY: sk-aaa',
      '  # 这是注释，不能被破坏',
      '  BBB_KEY: sk-bbb',
      'records:',
      '  some-id:',
      '    kind: test',
    ].join('\n') + '\n', 'utf8');

    const code = `const fs=require("node:fs"),path=require("node:path");
const CREDENTIALS_FILE=${JSON.stringify(f)};
const CREDENTIALS_FILE_BAK=CREDENTIALS_FILE+".bak";
let HOST_CREDENTIALS=null;
${yq}
${wand}
${stat}
module.exports={writeCredentialRef,credentialRefStatus};`;
    const mf = path.join(tmpDir, 'm.cjs');
    fs.writeFileSync(mf, code, 'utf8');
    const { writeCredentialRef, credentialRefStatus } = await import('file://' + mf.replace(/\\/g, '/'));

    // C1 新增
    const r1 = writeCredentialRef('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY', 'sk-qwen-123');
    ok(r1.ok === true && r1.wrote === true, 'C1 新增凭据成功', JSON.stringify(r1));
    ok(credentialRefStatus('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY').set === true, 'C2 新增后状态为已设置');

    // C3 原有键完好 + 注释保留
    const after = fs.readFileSync(f, 'utf8');
    ok(/AAA_KEY: sk-aaa/.test(after) && /BBB_KEY: sk-bbb/.test(after), 'C3 原有键未被破坏');
    ok(/# 这是注释，不能被破坏/.test(after), 'C4 注释行保留');
    ok(/records:/.test(after) && after.indexOf('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY') < after.indexOf('records:'), 'C5 新键插入在 refs 块内（records 之前）');

    // C6 覆盖
    const r2 = writeCredentialRef('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY', 'sk-qwen-999');
    ok(r2.ok === true, 'C6 覆盖已有键成功');
    const txt = fs.readFileSync(f, 'utf8');
    ok((txt.match(/DASHSCOPE_API_KEY/g) || []).length === 1, 'C7 覆盖后该键只出现一次（不重复插入）');
    ok(/sk-qwen-999/.test(txt) && !/sk-qwen-123/.test(txt), 'C8 值被正确替换');

    // C9 非法名拒绝
    ok(writeCredentialRef('bad name!', 'x').ok === false, 'C9 非法凭据名被拒');
    ok(writeCredentialRef('1BAD', 'x').ok === false, 'C10 数字开头被拒');

    // C11 空值拒绝
    ok(writeCredentialRef('FOO', '').ok === false, 'C11 空 Key 被拒');
    ok(writeCredentialRef('FOO', '   ').ok === false, 'C12 纯空白 Key 被拒');

    // C13 含特殊字符的 Key 也能安全写入（YAML 单引号转义）
    const weird = "sk-a'b\"c#d";
    const r3 = writeCredentialRef('DSH_MEMORY_WEIRD_KEY', weird);
    ok(r3.ok === true, 'C13 含引号/井号的 Key 写入成功');
    ok(credentialRefStatus('DSH_MEMORY_WEIRD_KEY').set === true, 'C14 特殊字符 Key 可读回');

    // C15 状态查询绝不返回值本身
    const st = credentialRefStatus('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY');
    ok(!JSON.stringify(st).includes('sk-qwen'), 'C15 状态查询不回传 Key 值', JSON.stringify(st));

    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// ══════════ D. UI 契约：不能要求用户填"变量名" ══════════
{
  let c = fs.readFileSync(path.join(ROOT, 'client/lib/client.js'), 'utf8');
  // 去注释（本文件里我引用了用户原话，含"key 变量名"字样，不能误判）
  c = c.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  ok(!/key\s*变量名/i.test(c), 'D1 UI 不再出现「Key 变量名」输入');
  ok(/placeholder: "直接粘贴 Key/.test(c), 'D2 UI 提示直接粘贴 Key');
  ok(/type: "password"/.test(c), 'D3 Key 输入框是 password（不明文显示）');
  ok(/\/dsh-memory\/credential/.test(c), 'D4 UI 保存时调用凭据写入端点');
  ok(/不会写进 \.config\.json/.test(c), 'D5 提示不会存进明文配置');
}

console.log('\nopt-key-input-selftest: ' + (fails.length ? (pass + ' PASS / ' + fails.length + ' FAIL') : 'ALL PASS (' + pass + ' 项)'));
if (fails.length) console.log('FAIL: ' + fails.join(' | '));
