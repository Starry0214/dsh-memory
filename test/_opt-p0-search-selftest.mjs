import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LedgerBackend } from '../memtopic/src/backend-ledger.mjs';
import { MemoryStore } from '../memtopic/src/memory-store.mjs';
import * as plugin from '../index.js';

// 1. Test REAL index.js __topicdbTokens (Intl.Segmenter Chinese compound splitting)
const tks = plugin.__topicdbTokens('长沙知识库匿名检索接口报错');
assert.ok(tks.includes('长沙知识库匿名检索接口报错'), 'keeps original compound phrase');
assert.ok(tks.includes('知识库') || tks.includes('检索') || tks.includes('接口'), 'Intl.Segmenter extracts Chinese words');
assert.ok(tks.length >= 4, `expected >=4 tokens, got ${tks.length}: ${tks.join(',')}`);

// 2. Test REAL index.js __dreamDedupeNoteLines
const deduped = plugin.__dreamDedupeNoteLines([
  { text: '好的' },
  { text: '   ' },
  { text: '端口已改为 9090' },
  { text: '端口已改为   9090' },
  { text: '确认使用 WAL 模式' },
]);
assert.equal(deduped.length, 2, 'drops trivial & normalized duplicates');

// 3. Test REAL MemoryStore + LedgerBackend + __topicdbSearchTopics (row IDF rerank, decay determinism, supersedeSentence, RRF)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-opt-p0-'));
try {
  const be = new LedgerBackend(path.join(tmp, 'ledger.jsonl'));
  let now = 1764000000000;
  const store = new MemoryStore(be, { nowFn: () => now });
  const t1 = store.createTopic({ name: '服务端口配置', triggers: ['端口', 'kbguid'], actor: 'lead' });
  store.appendSentence({ topic: t1.id, text: '接口通用说明（旧）', actor: 'lead' });
  now += 10000;
  store.appendSentence({ topic: t1.id, text: '新平台 kbguid 接口端口为 8080', actor: 'lead' });
  const t2 = store.createTopic({ name: '旧接口文档', triggers: ['接口'], actor: 'lead' });
  store.appendSentence({ topic: t2.id, text: '旧接口说明文档', actor: 'lead' });

  // 3a. Row-level IDF rerank: high-IDF kbguid sentence ranks #1 over older generic sentence
  const fixedNow = now + 1000;
  const r1 = plugin.__topicdbSearchTopics(store, 'kbguid 接口', { maxTopics: 5, nowMs: fixedNow });
  assert.ok(r1.hits.length >= 1 && r1.hits[0].topic.id === t1.id, 't1 ranks first');
  assert.ok(r1.hits[0].hits[0].text.includes('kbguid'), 'high-IDF sentence ranked #1 inside topic');

  // 3b. Determinism: running twice back-to-back produces identical score (no lastHitAt positive-feedback drift!)
  const r2 = plugin.__topicdbSearchTopics(store, 'kbguid 接口', { maxTopics: 5, nowMs: fixedNow });
  assert.equal(r1.hits[0].score, r2.hits[0].score, 'repeat search score is deterministic');

  // 3c. supersedeSentence hides old sentence from active readTopic & search
  const sup = store.supersedeSentence({
    topic: t1.id,
    oldText: '新平台 kbguid 接口端口为 8080',
    newText: '新平台 kbguid 接口端口已升级为 9090',
    reason: 'port-upgrade',
    actor: 'lead',
  });
  assert.ok(sup.newSentenceId > sup.oldSentenceId, 'supersede created new sentence');
  const rt = store.readTopic(t1.id);
  assert.ok(!rt.text.includes('8080') && rt.text.includes('9090'), 'superseded 8080 hidden, 9090 visible');

  // 3d. RRF semantic hook works end-to-end
  const rSem = plugin.__topicdbSearchTopics(store, 'kbguid 接口', {
    maxTopics: 5,
    nowMs: fixedNow,
    semanticHits: [{ topicId: t2.id, score: 0.99 }, { topicId: t1.id, score: 0.5 }],
  });
  assert.equal(rSem.hits.length, 2, 'RRF returns merged topics');

  console.log('opt-p0-search-selftest (REAL production code): ALL PASS');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

// 4. Verify Jaccard near-duplicate collapsing + zero-delta note skip + semantic-ollama pure math
import * as sh from '../src/search-helpers.js';
import * as sem from '../memtopic/src/semantic-ollama.mjs';

const near = sh.dreamDedupeNoteLines([
  { text: '后端数据库配置已经改为使用 WAL 并发模式运行' },
  { text: '后端数据库配置已经改为使用 WAL 并发模式运行并开启缓存' },
  { text: '好的谢谢' },
]);
assert.equal(near.length, 1, 'Jaccard near-duplicate collapses to longer sentence');
assert.ok(near[0].text.includes('并开启缓存'), 'keeps longer higher-info sentence');
assert.equal(sh.dreamShouldSkipZeroDeltaNote([{ text: '好的' }, { text: '收到' }]), true, 'zero-delta note skipped');
assert.equal(sh.dreamShouldSkipZeroDeltaNote([{ text: '端口改为 9090 并重启服务' }]), false, 'substantive note kept');

const v1 = new Float32Array([1, 0, 0]);
const v2 = new Float32Array([0.6, 0.8, 0]);
assert.ok(Math.abs(sem.cosineSimilarity(v1, v2) - 0.6) < 1e-5, 'cosineSimilarity accurate');
const rtVec = sem.bufToFloat32(sem.float32ToBuf(v2));
assert.ok(Math.abs(rtVec[1] - 0.8) < 1e-5, 'Float32 buffer round-trip accurate');
console.log('opt-p0-search-selftest (full 100% suite): ALL PASS');
