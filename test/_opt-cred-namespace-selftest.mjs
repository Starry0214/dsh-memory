// test/_opt-cred-namespace-selftest.mjs —— [4.5.49] P0 事故回归：禁止覆盖用户已有凭据
//
// 事故（2026-11-29，用户发现）：
//   用户原话（逐字）：
//     「你自己的代码导致我的 DEEPSEEK_API_KEY 这个 key 被覆盖了你不知道吗？」
//     「我觉得应该是单独新增变量啊，给我们的记忆插件专用，怎么能覆盖用户的？」
//
//   根因：client.js 的 saveSection 里 `credName = payload.apiKeyEnv || "DEEPSEEK_API_KEY"`
//     ⇒ 用户给 ①embedding 填千问云 Key 时，因名字默认落到 DEEPSEEK_API_KEY，
//       把用户**原有的真 DeepSeek Key 覆盖成**千问云 Key。
//
//   证据（真实备份文件）：
//     .credentials.yaml.bak-local-llm-20261121 → DEEPSEEK_API_KEY = sk-343a5…（35 字符，真 DeepSeek）
//     .credentials.yaml（2026-11-29）           → DEEPSEEK_API_KEY = sk-ws-H…（116 字符，千问云）
//     ⇒ ③④（打 api.deepseek.com）全部 401。
//
// 修法（用户口径「名字全由插件自动决定」）：
//   1) 凭据名一律 DSH_MEMORY_<ABILITY>_<VENDOR>_API_KEY，由插件按能力+域名自动生成
//   2) writeCredentialRef 硬拒绝任何非 DSH_MEMORY_* 前缀
//   3) 面板保存请求带 auto:true，服务端二次校验前缀
//
// 本测试锁定以上三点，**且不触碰真实 .credentials.yaml**（用临时副本）。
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

const src = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
const client = fs.readFileSync(path.join(ROOT, 'client/lib/client.js'), 'utf8');

// ══════════ A. 服务端硬闸：只允许 DSH_MEMORY_* ══════════
{
  const grab = (name) => {
    const i = src.indexOf(`function ${name}(`);
    if (i < 0) return '';
    let j = src.indexOf('{', i), d = 0, e = -1;
    for (; j < src.length; j++) { if (src[j] === '{') d++; else if (src[j] === '}') { d--; if (d === 0) { e = j + 1; break; } } }
    return src.slice(i, e);
  };
  const wand = grab('writeCredentialRef');
  ok(!!wand, 'A0 writeCredentialRef 已定义');
  ok(/DSH_MEMORY_/.test(wand), 'A1 writeCredentialRef 含 DSH_MEMORY_ 命名空间校验');
  ok(/拒绝写入非本插件命名空间的凭据/.test(wand), 'A2 拒绝时的错误信息明确');
  ok(/绝不能覆盖|绝不覆盖/.test(wand), 'A3 注释写明"不覆盖用户 Key"的意图');

  // 实测：用临时副本验证
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-'));
  const f = path.join(tmpDir, '.credentials.yaml');
  fs.writeFileSync(f, 'version: 1\nrefs:\n  DEEPSEEK_API_KEY: sk-REAL-USER-KEY\nrecords:\n', 'utf8');
  const yq = grab('yamlQuote');
  const code = `const fs=require("node:fs");
const CREDENTIALS_FILE=${JSON.stringify(f)};
const CREDENTIALS_FILE_BAK=CREDENTIALS_FILE+".bak";
let HOST_CREDENTIALS=null;
${yq}
${wand}
module.exports={writeCredentialRef};`;
  const mf = path.join(tmpDir, 'm.cjs');
  fs.writeFileSync(mf, code, 'utf8');
  const { writeCredentialRef } = await import('file://' + mf.replace(/\\/g, '/'));

  // A4 核心回归：绝不允许写 DEEPSEEK_API_KEY
  const r1 = writeCredentialRef('DEEPSEEK_API_KEY', 'sk-QIANWEN-EVIL');
  ok(r1.ok === false, 'A4 拒绝写 DEEPSEEK_API_KEY（本次事故的直接防线）', JSON.stringify(r1));
  ok(/非本插件命名空间/.test(r1.error), 'A5 拒绝理由可读', r1.error);

  // A6 用户原 Key 必须完好无损
  const after = fs.readFileSync(f, 'utf8');
  ok(/sk-REAL-USER-KEY/.test(after), 'A6 ★ 用户原有 DEEPSEEK_API_KEY 未被篡改');
  ok(!/QIANWEN-EVIL/.test(after), 'A7 ★ 恶意值未被写入');

  // A8 其它用户已有名字也要拒
  for (const nm of ['CMD_API_KEY', 'OPENCODE_GO_API_KEY', 'XIAOMI_API_KEY', 'DEEPSEEK_192_API_KEY', 'OLLAMA_LOCAL_API_KEY']) {
    ok(writeCredentialRef(nm, 'x').ok === false, `A8 拒绝写用户的 ${nm}`);
  }

  // A9 自己的命名空间允许写
  const r2 = writeCredentialRef('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY', 'sk-mine');
  ok(r2.ok === true, 'A9 允许写 DSH_MEMORY_* 专用凭据', JSON.stringify(r2));
  const after2 = fs.readFileSync(f, 'utf8');
  ok(/DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY/.test(after2), 'A10 专用凭据已落盘');
  ok(/sk-REAL-USER-KEY/.test(after2), 'A11 ★ 写自己凭据时用户 Key 仍完好');

  // A12 覆盖自己的（重复保存）应允许
  ok(writeCredentialRef('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY', 'sk-mine-2').ok === true, 'A12 允许覆盖自己的 DSH_MEMORY_* 凭据');

  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// ══════════ B. 客户端自动命名（绝不落到用户名字上）══════════
{
  // 抽出 autoCredName 逻辑做行为验证
  ok(/autoCredName/.test(client), 'B0 client.js 含 autoCredName');
  ok(/DSH_MEMORY_/.test(client), 'B1 client.js 生成 DSH_MEMORY_ 前缀');
  ok(!/credName = String\(payload\.apiKeyEnv \|\| ""\)\.trim\(\) \|\| "DEEPSEEK_API_KEY"/.test(client),
    'B2 ★ 旧的"空值默认落 DEEPSEEK_API_KEY"已删除（事故根因）');
  ok(/FORBIDDEN/.test(client), 'B3 含禁止名单（DEEPSEEK/CMD/XIAOMI/… 等）');
  ok(/clean2\.apiKeyEnv = credName/.test(client), 'B4 配置里的 apiKeyEnv 用自动生成的名字（不用用户手填）');
  ok(/auto: true/.test(client), 'B5 面板请求带 auto:true（服务端二次校验）');

  // 行为验证：把 autoCredName 抽出来跑
  const s = client.indexOf('const autoCredName =');
  const e = client.indexOf('};', client.indexOf('return FORBIDDEN.test(base)', s)) + 2;
  const fnSrc = client.slice(s, e);
  ok(fnSrc.length > 100, 'B6 能抽出 autoCredName 源码', `${fnSrc.length} 字符`);
  const ABILITY = client.match(/const ABILITY_TAG = (\{[^}]+\});/);
  const VENDOR = client.match(/const VENDOR_HINT = (\[[\s\S]*?\]);/);
  if (ABILITY && VENDOR) {
    const harness = `const ABILITY_TAG = ${ABILITY[1]};\nconst VENDOR_HINT = ${VENDOR[1]};\n${fnSrc}\nreturn autoCredName;`;
    const fn = new Function(harness)();
    const cases = [
      ['semanticSearch', { endpoint: 'https://maas.qianwenaiapi.com/compatible-mode/v1' }, 'DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY'],
      ['reranker', { endpoint: 'https://maas.qianwenaiapi.com/api/v1/services/rerank/text-rerank/text-rerank' }, 'DSH_MEMORY_RERANK_DASHSCOPE_API_KEY'],
      ['semanticSearch', { endpoint: 'https://api.siliconflow.cn/v1' }, 'DSH_MEMORY_EMBEDDING_SILICONFLOW_API_KEY'],
      ['reranker', { endpoint: 'https://api.jina.ai/v1/rerank' }, 'DSH_MEMORY_RERANK_JINA_API_KEY'],
      ['semanticSearch', { endpoint: 'https://api.deepseek.com/v1' }, 'DSH_MEMORY_EMBEDDING_DEEPSEEK_API_KEY'],
      ['semanticSearch', { endpoint: 'https://api.somevendor.cn/v1' }, 'DSH_MEMORY_EMBEDDING_SOMEVENDOR_API_KEY'],
      ['semanticSearch', { endpoint: '' }, 'DSH_MEMORY_EMBEDDING_CLOUD_API_KEY'],
    ];
    for (const [sec, cfg, want] of cases) {
      const got = fn(sec, cfg);
      ok(got === want, `B7 ${sec}@${cfg.endpoint || '(空)'} ⇒ ${want}`, got);
    }
    // 关键：生成的名字永远不可能是用户已有名字
    const userNames = ['DEEPSEEK_API_KEY', 'CMD_API_KEY', 'OPENCODE_GO_API_KEY', 'XIAOMI_API_KEY', 'OLLAMA_LOCAL_API_KEY', 'STRATA_LOCAL_API_KEY', 'DEEPSEEK_192_API_KEY'];
    let collision = false;
    for (const sec of ['semanticSearch', 'reranker', 'queryExpansion', 'maintenanceLlm']) {
      for (const ep of ['https://api.deepseek.com/v1', 'https://api.commandcode.ai/provider/v1', 'https://api.xiaomi.com', '']) {
        const n = fn(sec, { endpoint: ep });
        if (userNames.includes(n)) { collision = true; console.log('    ⚠ 撞名:', n); }
      }
    }
    ok(!collision, 'B8 ★ 任何组合都不会生成用户已有的凭据名');
  } else {
    ok(false, 'B6/B7/B8 无法抽取 ABILITY_TAG / VENDOR_HINT');
  }
}

// ══════════ C. 服务端 auto 模式二次校验 ══════════
{
  ok(/isAuto/.test(src), 'C1 服务端识别 auto 标志');
  ok(/自动模式下只允许写入 DSH_MEMORY_\* 前缀/.test(src), 'C2 auto 模式下拒绝非 DSH_MEMORY_* 名字');
}

// ══════════ D. 事故证据可复现（文档化断言）══════════
{
  ok(/sk-343a5/.test(src) || /bak-local-llm-20261121/.test(src), 'D1 代码注释记录了事故证据（备份文件名/前缀）');
  ok(/被覆盖|覆盖成/.test(src), 'D2 代码注释写明"被覆盖"这一事实');
}

console.log('\nopt-cred-namespace-selftest: ' + (fails.length ? (pass + ' PASS / ' + fails.length + ' FAIL') : 'ALL PASS (' + pass + ' 项)'));
if (fails.length) console.log('FAIL: ' + fails.join(' | '));
