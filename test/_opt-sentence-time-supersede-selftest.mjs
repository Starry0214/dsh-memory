// test/_opt-sentence-time-supersede-selftest.mjs —— [5.0.2 / Issue #7] memory_search / memory_read 句级时间与取代关系展示自测
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteBackend } from '../memtopic/src/backend-sqlite.mjs';
import { MemoryStore } from '../memtopic/src/memory-store.mjs';
import * as plugin from '../index.js';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-time-sup-'));
  const be = new SqliteBackend(path.join(tmp, 'mem.db'));
  const store = new MemoryStore(be);
  return {
    store, be,
    cleanup: () => { try { be.close(); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

function dayLocal(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function run() {
  const fx = makeFixture();
  try {
    // 复现 Issue #7：旧接口口径（2026-10-15）vs 新接口口径（2026-11-27）
    const tsOld = new Date('2026-10-15T10:00:00Z').getTime();
    const tsNew = new Date('2026-11-27T10:00:00Z').getTime();
    const dayOld = dayLocal(tsOld);
    const dayNew = dayLocal(tsNew);

    const tOldTopic = fx.store.createTopic({ name: '交易平台早期接口汇总', triggers: ['legacy-config'], actor: 'lead' });
    const sOld = fx.store.appendSentence({ topic: tOldTopic.id, text: 'FAQ配置后台接口 admin/config/list + admin/config/save，body {scope:{...}}', src: 'topic:T-0279', actor: 'lead' });
    fx.be.db.prepare('UPDATE sentences SET created_at=?, updated_at=? WHERE id=?').run(tsOld, tsOld, sOld.sentenceId);
    fx.be.db.prepare('UPDATE topics SET created_at=?, updated_at=? WHERE id=?').run(tsOld, tsOld, tOldTopic.id);

    const tNewTopic = fx.store.createTopic({ name: '交易平台技术事实定案', triggers: ['list-all-config'], actor: 'lead' });
    fx.store.setState(tNewTopic.id, 'dormant', { actor: 'runtime', reason: 'test' });
    const sBase = fx.store.appendSentence({ topic: tNewTopic.id, text: 'FAQ配置后台接口早期版本使用 admin/config/list', actor: 'lead' });
    const sSup = fx.store.supersedeSentence({
      topic: tNewTopic.id,
      oldSentenceId: sBase.sentenceId,
      newText: 'FAQ配置后台接口已改版为 admin/config/list-all / admin/config/save-all，body 扁平无 scope 包裹',
      reason: '接口改版',
      actor: 'lead',
    });
    fx.be.db.prepare('UPDATE sentences SET created_at=?, updated_at=? WHERE id=?').run(tsNew, tsNew, sSup.newSentenceId);
    fx.be.db.prepare('UPDATE topics SET created_at=?, updated_at=? WHERE id=?').run(tsNew, tsNew, tNewTopic.id);

    // T1: formatSentenceTimeTag 同时输出句级日期与 [已取代旧版]
    const supCounts = new Map([[sSup.newSentenceId, 1]]);
    const tagOld = plugin.__formatSentenceTimeTag({ id: sOld.sentenceId, createdAt: tsOld, updatedAt: tsOld }, supCounts);
    const tagNew = plugin.__formatSentenceTimeTag({ id: sSup.newSentenceId, createdAt: tsNew, updatedAt: tsNew }, supCounts);
    ok(tagOld.includes(`[${dayOld}]`) && !tagOld.includes('已取代旧版'),
      'T1a 旧句带句级日期标记', tagOld);
    ok(tagNew.includes(`[${dayNew}]`) && tagNew.includes('[已取代旧版]'),
      'T1b 新句同时带句级日期与 [已取代旧版] 标记', tagNew);

    // T2: topicDbRenderSearch (sync detail + brief) 显式展示主题更新日期、句级日期与 [已取代旧版]
    const searchDetail = plugin.__topicDbRenderSearch(fx.store, 'admin/config', { brief: false, budget: 4000 });
    ok(searchDetail && searchDetail.includes(`更新 ${dayOld}`) && searchDetail.includes(`更新 ${dayNew}`)
        && searchDetail.includes(`[${dayOld}] FAQ配置后台接口`)
        && searchDetail.includes(`[${dayNew}] [已取代旧版] FAQ配置后台接口已改版`),
      'T2 memory_search detail 结果清晰区分新旧口径时间与取代关系', searchDetail);

    const searchBrief = plugin.__topicDbRenderSearch(fx.store, 'admin/config', { brief: true, budget: 4000 });
    ok(searchBrief && searchBrief.includes(`[${dayNew}] [已取代旧版]`) && searchBrief.includes(`[${dayOld}]`),
      'T3 memory_search brief 结果同样展示句级日期与 [已取代旧版]');

    // T4: CONFLICT_MARK_RE 覆盖「改版 / 已迁移 / 已切换 / 新接口 / 新版」
    ok(plugin.__conflictMarkRe.test('已于 2026-11-27 改版为 list-all')
        && plugin.__conflictMarkRe.test('该接口已切换至新版鉴权')
        && plugin.__conflictMarkRe.test('旧方案已迁移至主题库'),
      'T4 CONFLICT_MARK_RE 覆盖改版/已切换/已迁移/新版等表述');

    // T5: index.js memory_read 路径与版本号 5.0.2 检查
    const idxSrc = fs.readFileSync(path.resolve('index.js'), 'utf8');
    const pkgVer = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
    const txtVer = fs.readFileSync(path.resolve('version.txt'), 'utf8').trim();
    ok(idxSrc.includes('const _supMapRead = topicDbSupersedeMap(TOPICDB.store);')
        && idxSrc.includes('+ formatSentenceTimeTag(s, _supMapRead.counts)')
        && idxSrc.includes('const PLUGIN_VERSION = "5.0.2";')
        && pkgVer === '5.0.2' && txtVer === '5.0.2',
      'T5 memory_read 已接入句级时间+取代统计且版本号三处同步 5.0.2');
  } finally {
    fx.cleanup();
  }
  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
