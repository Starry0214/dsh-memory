// test/_opt-maint-supersede-selftest.mjs —— [4.5.47] ④maintenanceLlm 接入 memory_correct 同一事实判定自测（T1–T15）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LedgerBackend } from '../memtopic/src/backend-ledger.mjs';
import { MemoryStore } from '../memtopic/src/memory-store.mjs';
import * as plugin from '../index.js';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-maint-sup-'));
  const be = new LedgerBackend(path.join(tmp, 'ledger.jsonl'));
  const store = new MemoryStore(be);
  const t = store.createTopic({ name: '服务端口配置', triggers: ['端口'], actor: 'lead' });
  const a1 = store.appendSentence({ topic: t.id, text: '主服务监听端口为 8080', actor: 'lead' });
  let supersedeCalls = 0;
  const origSup = store.supersedeSentence.bind(store);
  store.supersedeSentence = (args) => { supersedeCalls += 1; return origSup(args); };
  return {
    store,
    topicId: t.id,
    oldId: a1.sentenceId,
    oldText: '主服务监听端口为 8080',
    getSupersedeCalls: () => supersedeCalls,
    cleanup: () => { try { be.close(); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

const credsOk = (val = 'sk-host-test') => ({ resolve: async () => (val == null ? null : { value: val }) });
const credsThrow = () => ({ resolve: async () => { throw new Error('cred-service-down'); } });

function mkFetch({ reply = '{"shouldSupersede":true,"reason":"端口更新"}', status = 200, delayMs = 0, throwErr = null, capture } = {}) {
  return async (url, init) => {
    if (capture) capture.push({ url, init });
    if (throwErr) throw throwErr;
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        const tm = setTimeout(resolve, delayMs);
        if (init && init.signal) {
          init.signal.addEventListener('abort', () => { clearTimeout(tm); reject(new Error('aborted')); }, { once: true });
        }
      });
    }
    if (status !== 200) return { ok: false, status, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: reply } }] }) };
  };
}

// ── 6.1 关闭时行为不变（T1, T2, T3）──
{
  const fx = makeFixture();
  try {
    const cap = [];
    const raw = await plugin.__executeMemoryCorrect(fx.store,
      { topic: fx.topicId, oldSentenceId: fx.oldId, newText: '主服务监听端口改为 9090' },
      { maintCfg: { enabled: false }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ capture: cap }) } },
    );
    const r = JSON.parse(raw);
    ok(cap.length === 0, 'T1 enabled=false 时一次 HTTP 都不发', `calls=${cap.length}`);
    ok(r.ok === true && fx.getSupersedeCalls() === 1, 'T2 enabled=false 时 supersedeSentence 正常调用');
  } finally { fx.cleanup(); }

  const fx2 = makeFixture();
  try {
    const cap = [];
    const raw = await plugin.__executeMemoryCorrect(fx2.store,
      { topic: fx2.topicId, oldText: fx2.oldText, newText: '主服务监听端口改为 9091' },
      { maintCfg: undefined, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ capture: cap }) } },
    );
    const r = JSON.parse(raw);
    ok(cap.length === 0 && r.ok === true && fx2.getSupersedeCalls() === 1, 'T3 未配置 maintenanceLlm 时零请求且正常取代');
  } finally { fx2.cleanup(); }
}

// ── 6.2 开启 + 判定成功（T4, T5, T6 + oldSentenceId 原文解析 + T14/T15）──
{
  const fx = makeFixture();
  try {
    const cap = [];
    const raw = await plugin.__executeMemoryCorrect(fx.store,
      { topic: fx.topicId, oldSentenceId: fx.oldId, newText: '主服务监听端口改为 9090' },
      { maintCfg: { enabled: true }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ reply: '{"shouldSupersede":true,"reason":"同一端口配置更新"}', capture: cap }) } },
    );
    const r = JSON.parse(raw);
    ok(r.ok === true && fx.getSupersedeCalls() === 1, 'T4 模型返回 shouldSupersede:true ⇒ 放行并调用 supersedeSentence');
    ok(cap.length === 1, 'T14 单次 memory_correct 放行场景最多发 1 次 HTTP', `calls=${cap.length}`);
  } finally { fx.cleanup(); }

  const fx2 = makeFixture();
  try {
    const cap = [];
    const raw = await plugin.__executeMemoryCorrect(fx2.store,
      { topic: fx2.topicId, oldSentenceId: fx2.oldId, newText: '前端主题配色改为暗黑模式' },
      { maintCfg: { enabled: true }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ reply: '{"shouldSupersede":false,"reason":"端口配置与前端配色不是同一事实"}', capture: cap }) } },
    );
    const r = JSON.parse(raw);
    ok(r.ok === false && r.code === 'NOT_SAME_FACT' && fx2.getSupersedeCalls() === 0, 'T5 模型返回 shouldSupersede:false ⇒ 拦截返回 NOT_SAME_FACT 且不调用 supersedeSentence');
    ok(typeof r.reason === 'string' && r.reason.includes('不是同一事实') && typeof r.hint === 'string' && r.hint.includes('force:true'), 'T6 拦截返回体含 reason 与可操作 hint', r.reason);
    ok(cap.length === 1, 'T15 拦截场景也只发 1 次 HTTP（不重试）', `calls=${cap.length}`);
  } finally { fx2.cleanup(); }
}

// ── 6.3 失败必须放行（T7, T8, T9, T10, T11）──
{
  // T7: 无凭据
  const fx7 = makeFixture();
  try {
    const cap = [];
    const r = JSON.parse(await plugin.__executeMemoryCorrect(fx7.store,
      { topic: fx7.topicId, oldText: fx7.oldText, newText: '端口 9090' },
      { maintCfg: { enabled: true }, deps: { credentials: credsOk(null), env: {}, fetchImpl: mkFetch({ capture: cap }) } },
    ));
    ok(r.ok === true && fx7.getSupersedeCalls() === 1 && cap.length === 0, 'T7 无凭据 ⇒ 放行');
  } finally { fx7.cleanup(); }

  // T8: HTTP 500
  const fx8 = makeFixture();
  try {
    const r = JSON.parse(await plugin.__executeMemoryCorrect(fx8.store,
      { topic: fx8.topicId, oldText: fx8.oldText, newText: '端口 9090' },
      { maintCfg: { enabled: true }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ status: 500 }) } },
    ));
    ok(r.ok === true && fx8.getSupersedeCalls() === 1, 'T8 HTTP 500 ⇒ 放行');
  } finally { fx8.cleanup(); }

  // T9: 超时
  const fx9 = makeFixture();
  try {
    const r = JSON.parse(await plugin.__executeMemoryCorrect(fx9.store,
      { topic: fx9.topicId, oldText: fx9.oldText, newText: '端口 9090' },
      { maintCfg: { enabled: true, timeoutMs: 300 }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ delayMs: 2000 }) } },
    ));
    ok(r.ok === true && fx9.getSupersedeCalls() === 1, 'T9 超时 ⇒ 放行');
  } finally { fx9.cleanup(); }

  // T10: 非 JSON 响应
  const fx10 = makeFixture();
  try {
    const r = JSON.parse(await plugin.__executeMemoryCorrect(fx10.store,
      { topic: fx10.topicId, oldText: fx10.oldText, newText: '端口 9090' },
      { maintCfg: { enabled: true }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ reply: '这不是JSON文本，我觉得不太像' }) } },
    ));
    ok(r.ok === true && fx10.getSupersedeCalls() === 1, 'T10 非 JSON 响应 ⇒ 放行');
  } finally { fx10.cleanup(); }

  // T11: credentials 服务抛异常
  const fx11 = makeFixture();
  try {
    const r = JSON.parse(await plugin.__executeMemoryCorrect(fx11.store,
      { topic: fx11.topicId, oldText: fx11.oldText, newText: '端口 9090' },
      { maintCfg: { enabled: true }, deps: { credentials: credsThrow(), env: {}, fetchImpl: mkFetch() } },
    ));
    ok(r.ok === true && fx11.getSupersedeCalls() === 1, 'T11 credentials 抛异常 ⇒ 放行');
  } finally { fx11.cleanup(); }
}

// ── 6.4 逃生门（T12, T13）──
{
  const fx12 = makeFixture();
  try {
    const cap = [];
    const r = JSON.parse(await plugin.__executeMemoryCorrect(fx12.store,
      { topic: fx12.topicId, oldSentenceId: fx12.oldId, newText: '强制更新内容', force: true },
      { maintCfg: { enabled: true }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ reply: '{"shouldSupersede":false,"reason":"不同事实"}', capture: cap }) } },
    ));
    ok(cap.length === 0, 'T12 force:true 时零 HTTP 请求');
    ok(r.ok === true && fx12.getSupersedeCalls() === 1, 'T13 force:true + 模型本会拦截 ⇒ 仍然放行');
  } finally { fx12.cleanup(); }
}

console.log('\n' + (fails.length === 0 ? `全部通过 ${pass}/${pass}` : `${pass} PASS / ${fails.length} FAIL`));
if (fails.length) console.log('FAIL 清单：\n- ' + fails.join('\n- '));
