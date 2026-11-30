// test/_opt-cred-proxy-selftest.mjs —— [4.5.61 / Issue #6 遗留] 凭据解析代理 + 文件回退 + apiKey 直填
//
// 背景（2026-11-30 生产实测）：
//   4.5.60 把 HOST_AI_DEPS() 透传给 LocalSemanticIndex，但 `{ ...HOST_AI_DEPS() }` 是值拷贝，
//   apply 时 DSH credentials 服务尚未注册（延迟 3s 重试）⇒ credentials 字段被固化成 null，
//   30 分钟定时器复用同一快照 ⇒ 永远 missing_api_key（audit 实证 15:53:43 / 16:01:58 / 16:23:42）。
//
// 本自测覆盖修复后的四条链路：
//   T1 文件回退：能从 .credentials.yaml 的 refs: 段读到值（用临时文件，不依赖真实凭据）
//   T2 文件回退：非法名/不存在的名/空值/'': 一律返回空串（不误读、不抛异常）
//   T3 代理对象：HOST_CREDENTIALS 为 null 时仍能 resolve 到 key（回退文件）
//   T4 apiKey 直填通道：normalizeSemanticCfg 保留 raw.apiKey（此前被静默丢弃）
//   T5 DEFAULT_SEMANTIC_CFG 含 apiKey 字段（否则 normalize 无处可写）
//   T6 端到端：用代理 deps 跑 syncTopics 能成功（不再 missing_api_key）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as M from '../index.js';
import {
  normalizeSemanticCfg,
  DEFAULT_SEMANTIC_CFG,
  createOllamaSemanticScorer,
} from '../memtopic/src/semantic-ollama.mjs';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

function tmpCredFile(content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cred-'));
  const p = path.join(dir, '.credentials.yaml');
  fs.writeFileSync(p, content, 'utf8');
  return { path: p, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} } };
}

async function run() {
  const readFrom = M.__readCredentialRefFromFile;
  const hostDeps = M.__hostAiDeps;

  ok(typeof readFrom === 'function' && typeof hostDeps === 'function',
    'T0 测试钩子已导出（__readCredentialRefFromFile / __hostAiDeps）');

  // ── T1 文件回退：能读到值（含去引号） ──
  const fix1 = tmpCredFile([
    'version: 1',
    'refs:',
    '  DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY: sk-test-abc123',
    "  DSH_MEMORY_RERANK_DASHSCOPE_API_KEY: 'sk-quoted-xyz'",
    "  EMPTY_ONE: ''",
    'records:',
    '  other: not-a-secret',
  ].join('\n'));
  try {
    const v1 = readFrom('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY', fix1.path);
    const v2 = readFrom('DSH_MEMORY_RERANK_DASHSCOPE_API_KEY', fix1.path);
    ok(v1 === 'sk-test-abc123' && v2 === 'sk-quoted-xyz',
      'T1 文件回退：能读到 refs 段的值，并正确去掉单引号包裹',
      `plain=${v1 === 'sk-test-abc123'} quoted=${v2 === 'sk-quoted-xyz'}`);

    // ── T2 边界：非法名 / 不存在 / 空值 都不误读 ──
    const badName = readFrom('BAD NAME', fix1.path);
    const missing = readFrom('NOT_EXIST_KEY_XYZ', fix1.path);
    const empty = readFrom('EMPTY_ONE', fix1.path);
    ok(badName === '' && missing === '' && empty === '',
      'T2 边界：非法名/不存在/空值 一律返回空串（不误读、不抛异常）',
      `bad=${JSON.stringify(badName)} missing=${JSON.stringify(missing)} empty=${JSON.stringify(empty)}`);
  } finally { fix1.cleanup(); }

  // ── T3 代理对象：HOST_CREDENTIALS 为 null 时回退文件 ──
  const fix3 = tmpCredFile([
    'version: 1',
    'refs:',
    '  DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY: sk-fallback-only',
  ].join('\n'));
  try {
    const deps = hostDeps();
    const isProxy = deps && deps.credentials && typeof deps.credentials.resolve === 'function';
    // 生产现状：走代理 → 内部先读 HOST_CREDENTIALS（此处为 null）→ 回退读真实文件
    // 注意：此处读的是真实 CREDENTIALS_FILE，不是 fix3；若真实文件无该 key 则为空。
    const realHit = isProxy ? await deps.credentials.resolve('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY') : null;
    // 用临时文件直接验证「文件回退」这一层（不依赖真实凭据是否存在）
    const fileLayer = readFrom('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY', fix3.path) === 'sk-fallback-only';
    ok(isProxy && fileLayer,
      'T3 代理对象存在且 resolve 可用；文件回退层能独立工作（不依赖 DSH credentials 服务）',
      `proxy=${!!isProxy} fileLayer=${fileLayer} realFileHit=${!!(realHit && realHit.value)}`);
  } finally { fix3.cleanup(); }

  // ── T4 apiKey 直填通道 ──
  const normKey = normalizeSemanticCfg({
    enabled: true,
    protocol: 'openai-compatible',
    endpoint: 'https://example.invalid/v1',
    model: 'test-model',
    apiKey: 'sk-direct-fill',
  });
  ok(normKey.apiKey === 'sk-direct-fill',
    'T4 normalizeSemanticCfg 保留 raw.apiKey（修复前被静默丢弃）',
    JSON.stringify(normKey.apiKey));

  // 空白 apiKey 不应覆盖默认值
  const normBlank = normalizeSemanticCfg({ enabled: true, endpoint: 'https://x.invalid/v1', model: 'm', apiKey: '   ' });
  ok(normBlank.apiKey === '',
    'T4b 空白 apiKey 不写入（保持默认空串）',
    JSON.stringify(normBlank.apiKey));

  // ── T5 DEFAULT 含 apiKey ──
  ok(Object.prototype.hasOwnProperty.call(DEFAULT_SEMANTIC_CFG, 'apiKey'),
    'T5 DEFAULT_SEMANTIC_CFG 含 apiKey 字段（normalize 有目标字段可写）',
    Object.keys(DEFAULT_SEMANTIC_CFG).join(','));

  // ── T6 端到端：代理 deps + syncTopics 不再 missing_api_key ──
  //   用一个空配置的临时库，避免触碰生产库；重点看错误类型是否从 missing_api_key 变为网络类
  const { SqliteBackend } = await import('../memtopic/src/backend-sqlite.mjs');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-sem-'));
  const dbPath = path.join(tmpDir, 'mem.db');
  let be = null;
  try {
    be = new SqliteBackend(dbPath);
    const realCred = hostDeps();
    const hit = await realCred.credentials.resolve('DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY');
    if (!hit || !hit.value) {
      // 本机确实没配 embedding key → 无法做联网端到端，退化为「代理可解析」断言
      ok(false, 'T6 端到端 syncTopics', '本机未配 DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY，跳过联网断言');
    } else {
      const cfg = { enabled: true, protocol: 'openai-compatible', endpoint: 'https://example.invalid/v1', model: 'm' };
      const scorer = createOllamaSemanticScorer(be, cfg, realCred);
      const n = await scorer.index.syncTopics(
        [{ id: 'T-9999', name: 'selftest', state: 'active', triggers: ['t'], updatedAt: Date.now() }],
        { maxBatch: 1 }
      );
      const err = scorer.index.getStats().lastError || '';
      // 关键：错误**不再是** missing_api_key（说明凭据拿到了，只是 endpoint 故意不可用）
      ok(!/missing_api_key/.test(err),
        'T6 端到端：代理 deps 下 syncTopics 不再回 missing_api_key（凭据已解析到）',
        `added=${n} err=${err.slice(0, 60) || '(none)'}`);
    }
  } finally {
    try { if (be) be.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
