// test/_opt-dream-edit-forget-selftest.mjs —— [5.0.4 / Issue #8 & #9] dream edit 半写阻断 + memory_forget({sentenceId}) 精确删重复句自测
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteBackend } from '../memtopic/src/backend-sqlite.mjs';
import { MemoryStore } from '../memtopic/src/memory-store.mjs';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-edit-fg-'));
  const be = new SqliteBackend(path.join(tmp, 'mem.db'));
  const store = new MemoryStore(be);
  return {
    store, be,
    cleanup: () => { try { be.close(); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

async function run() {
  const fx = makeFixture();
  try {
    // === Issue #9: memory_forget({sentenceId}) 与同文重复句精确单条删除 ===
    const tDup = fx.store.createTopic({ name: '重复句清理测试主题', triggers: ['重复清理'], actor: 'lead' });
    const dupText = 'FAQ 配置后台接口已改版为 admin/config/list-all，body 扁平无 scope 包裹（313字测试）';
    const d1 = fx.store.appendSentence({ topic: tDup.id, text: dupText, actor: 'lead' });
    const d2 = fx.store.appendSentence({ topic: tDup.id, text: dupText, actor: 'lead' });

    // T1: 按 text 删同文重复句应报 TEXT_NOT_UNIQUE 并给出候选 id
    let textErr = null;
    try { fx.store.deleteSentence(tDup.id, { text: dupText }, { actor: 'runtime' }); } catch (e) { textErr = e; }
    ok(textErr && textErr.code === 'TEXT_NOT_UNIQUE', 'T1 同文重复句按 text 删仍触发 TEXT_NOT_UNIQUE 保护', textErr && textErr.code);

    // T2: 按 sentenceId 精确删掉其中一条（d1），保留另一条（d2）
    const delRes1 = fx.store.deleteSentence(tDup.id, { sentenceId: d1.sentenceId }, { actor: 'runtime', reason: 'dedup-by-id' });
    const liveAfter1 = fx.store.readTopic(tDup.id).sentences;
    ok(delRes1 && delRes1.ok && liveAfter1.length === 1 && liveAfter1[0].id === d2.sentenceId,
      'T2 Issue #9：deleteSentence({sentenceId}) 精确作废重复句之一并保留另一条', `remaining=${liveAfter1.map((x) => x.id)}`);

    // T3: 兼容 selector.id 兜底
    const d3 = fx.store.appendSentence({ topic: tDup.id, text: '另一条待测句子', actor: 'lead' });
    const delRes2 = fx.store.deleteSentence(tDup.id, { id: d3.sentenceId }, { actor: 'runtime' });
    ok(delRes2 && delRes2.ok && !fx.store.readTopic(tDup.id).sentences.some((x) => x.id === d3.sentenceId),
      'T3 deleteSentence 兼容 selector.id 兜底不抛 SENTENCE_NOT_FOUND');

    // T4: memory_forget 工具层已收敛至 packages/memory-core/src/tools.mjs，且传 sel.sentenceId = Number(a.sentenceId)
    const idxSrc = fs.readFileSync(path.resolve('index.js'), 'utf8');
    const toolsSrc = fs.readFileSync(path.resolve('packages/memory-core/src/tools.mjs'), 'utf8');
    ok(toolsSrc.includes('if (a.sentenceId != null) sel.sentenceId = Number(a.sentenceId);')
        && !toolsSrc.includes('if (a.sentenceId != null) sel.id = Number(a.sentenceId);')
        && idxSrc.includes('.callTool("memory_forget", args)'),
      'T4 Issue #9：memory-core tools.mjs memory_forget 工具层传 sel.sentenceId 而非 sel.id 且 index.js 已委派');

    // === Issue #8: dream topic/rel edit 零半写 + 幂等检查 ===
    // T5: 共享 applyDbTopicPatchOp (packages/memory-core/src/tools.mjs) 已移除半写路径并接入 s#id 子串提示与 edit→dedup-delete-old，且 index.js 委派给 applyDbTopicPatchOp
    const hasUnsafeHalfWrite = idxSrc.includes('edit→append+delete') || toolsSrc.includes('edit→append+delete') || /else if \(whole === 0\) \{\s*(?:\/\/[^\n]*\n\s*)*(?:let addedId|if \(newS\.trim\(\)\))/.test(idxSrc);
    const hasSafeReject = toolsSrc.includes('检测到该文本仅为 s#') && toolsSrc.includes('edit→dedup-delete-old') && idxSrc.includes('applyDbTopicPatchOp(');
    ok(!hasUnsafeHalfWrite && hasSafeReject,
      'T5 Issue #8：memory-core + index.js topic:/rel: edit 分支已收敛移除半写逻辑并接入子串提示与幂等删旧');

    // T6: 版本号三处同步
    const pkgVer = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
    const txtVer = fs.readFileSync(path.resolve('version.txt'), 'utf8').trim();
    ok(Boolean(txtVer) && idxSrc.includes(`const PLUGIN_VERSION = "${txtVer}";`) && pkgVer === txtVer,
      `T6 版本号三处同步 (${txtVer})`, `pkg=${pkgVer} txt=${txtVer}`);
  } finally {
    fx.cleanup();
  }
  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
