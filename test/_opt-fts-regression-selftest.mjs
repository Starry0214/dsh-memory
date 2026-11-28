import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LedgerBackend } from '../memtopic/src/backend-ledger.mjs';
import { MemoryStore } from '../memtopic/src/memory-store.mjs';
import * as plugin from '../index.js';

const NINE_WORDS = ['插件', '缓存', '知识库', '端口', '检查点', '回滚', '权重', '安装器', '主题库'];

function runSuite(label, makeStore) {
  const { store, close, reopen } = makeStore();
  try {
    const t = store.createTopic({ name: '回归测试主题', triggers: ['regression'], actor: 'lead' });
    for (const w of NINE_WORDS) {
      store.appendSentence({ topic: t.id, text: `关于${w}的详细配置与运行说明`, actor: 'lead' });
    }
    store.appendSentence({ topic: t.id, text: 'dsh-memory 正式包校验通过', actor: 'lead' });
    const tNoise = store.createTopic({ name: '无关主题', triggers: ['noise'], actor: 'lead' });
    store.appendSentence({ topic: tNoise.id, text: 'dsh 只是普通前缀，后面提到 memory 概念', actor: 'lead' });

    // 1. Direct searchSentencesByTokens + __topicdbSearchTopics on all 9 ICU-split words
    const fixedNow = Date.now();
    for (const w of NINE_WORDS) {
      const m = store.searchSentencesByTokens([w]);
      const rows = m.get(t.id) || [];
      assert.ok(rows.length >= 1, `[${label}] searchSentencesByTokens("${w}") must hit >=1 row, got ${rows.length}`);
      const res = plugin.__topicdbSearchTopics(store, w, { maxTopics: 5, nowMs: fixedNow });
      assert.ok(res.hits.length >= 1, `[${label}] __topicdbSearchTopics("${w}") must return >=1 topic`);
      assert.ok(res.hits[0].hits.length >= 1, `[${label}] __topicdbSearchTopics("${w}") must have non-empty hits[] snippets`);
      assert.ok(res.hits[0].hits[0].text.includes(w), `[${label}] snippet must contain "${w}"`);
    }

    // 2. Hyphenated identifier dsh-memory must NOT false-positive on separated "dsh ... memory"
    const mHyphen = store.searchSentencesByTokens(['dsh-memory']);
    assert.equal((mHyphen.get(t.id) || []).length, 1, `[${label}] dsh-memory hits exact row`);
    assert.equal((mHyphen.get(tNoise.id) || []).length, 0, `[${label}] dsh-memory must not false-positive on split words`);

    // 3. Restart + append-before-search must be immediately searchable (no lazy-init drop)
    if (typeof reopen === 'function') {
      close();
      const s2 = reopen();
      try {
        s2.store.appendSentence({ topic: t.id, text: '重启后新写入的缓存热更新条目', actor: 'lead' });
        const m2 = s2.store.searchSentencesByTokens(['热更新']);
        assert.equal((m2.get(t.id) || []).length, 1, `[${label}] post-restart append must be immediately searchable`);
      } finally {
        s2.close();
      }
      return;
    }
  } finally {
    if (typeof reopen !== 'function') close();
  }
  console.log(`PASS [${label}]: 9/9 ICU-split Chinese words + dsh-memory precision + post-restart write`);
}

// Always run on LedgerBackend (Node 18+)
const tmp1 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fts-reg-ledger-'));
try {
  runSuite('LedgerBackend', () => {
    const be = new LedgerBackend(path.join(tmp1, 'ledger.jsonl'));
    return { store: new MemoryStore(be), close: () => be.close() };
  });
} finally {
  fs.rmSync(tmp1, { recursive: true, force: true });
}

// Also run on SqliteBackend when node:sqlite is available (Node 22/24)
let SqliteBackend = null;
try {
  ({ SqliteBackend } = await import('../memtopic/src/backend-sqlite.mjs'));
} catch {
  console.log('SKIP [SqliteBackend]: node:sqlite unavailable on', process.version);
}
if (SqliteBackend) {
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-fts-reg-sqlite-'));
  const dbPath = path.join(tmp2, 'mem.db');
  try {
    const open = () => {
      const be = new SqliteBackend(dbPath);
      return { store: new MemoryStore(be), close: () => be.close() };
    };
    runSuite('SqliteBackend', () => ({ ...open(), reopen: open }));
    console.log('PASS [SqliteBackend]: 9/9 ICU-split Chinese words + dsh-memory precision + post-restart write');
  } finally {
    fs.rmSync(tmp2, { recursive: true, force: true });
  }
}
