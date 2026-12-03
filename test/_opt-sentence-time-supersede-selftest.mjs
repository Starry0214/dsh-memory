// test/_opt-sentence-time-supersede-selftest.mjs —— [5.0.4 / Issue #7] memory_search / memory_read 句级时间、取代关系、零读库性能与全路径装饰剥离自测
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
    // 故意把 topic.updated_at 设为旧日期，验证统一以句级最大时间展示
    fx.be.db.prepare('UPDATE topics SET created_at=?, updated_at=? WHERE id=?').run(tsOld, tsOld, tNewTopic.id);

    // T1: formatSentenceTimeTag 输出 [日期] + （取代旧版）
    const supCounts = new Map([[sSup.newSentenceId, 1]]);
    const tagOld = plugin.__formatSentenceTimeTag({ id: sOld.sentenceId, createdAt: tsOld, updatedAt: tsOld }, supCounts);
    const tagNew = plugin.__formatSentenceTimeTag({ id: sSup.newSentenceId, createdAt: tsNew, updatedAt: tsNew }, supCounts);
    ok(tagOld.includes(`[${dayOld}]`) && !tagOld.includes('取代旧版'), 'T1a 旧句带句级日期标记', tagOld);
    ok(tagNew.includes(`[${dayNew}]`) && tagNew.includes('（取代旧版）'), 'T1b 新句同时带句级日期与（取代旧版）标记', tagNew);

    // T2 & P0-1: topicDbRenderSearch detail/brief 零额外 readTopic 调用 + 日期/取代展示 + brief 空格规范
    let readTopicCalls = 0;
    const origReadTopic = fx.store.readTopic.bind(fx.store);
    fx.store.readTopic = (...args) => { readTopicCalls += 1; return origReadTopic(...args); };

    const searchDetail = plugin.__topicDbRenderSearch(fx.store, 'admin/config', { brief: false, budget: 4000 });
    const searchBrief = plugin.__topicDbRenderSearch(fx.store, 'admin/config', { brief: true, budget: 4000 });
    const searchAsync = await plugin.__topicDbRenderSearchAsync(fx.store, 'admin/config', { brief: false, budget: 4000 });

    ok(readTopicCalls === 0, 'T2 P0-1 零额外 readTopic() 调用（消除 2.8–3.5× 延迟回归）', `readTopicCalls=${readTopicCalls}`);
    ok(searchDetail && searchDetail.includes(`更新 ${dayOld}`) && searchDetail.includes(`更新 ${dayNew}`)
        && searchDetail.includes(`[${dayOld}] FAQ配置后台接口`)
        && searchDetail.includes(`[${dayNew}] （取代旧版） FAQ配置后台接口已改版`),
      'T3a memory_search detail 展示句级日期、（取代旧版）及统一句级更新日期');
    ok(searchBrief && searchBrief.includes(` · 更新 ${dayNew} · 相关度 `)
        && searchBrief.includes(`[${dayNew}] （取代旧版）`) && searchBrief.includes(`[${dayOld}]`),
      'T3b memory_search brief 分隔符空格规范且展示句级日期与（取代旧版）');
    ok(searchAsync && searchAsync.includes(`[${dayNew}] （取代旧版）`),
      'T3c topicDbRenderSearchAsync 异步通道同步展示句级日期与（取代旧版）');

    // 恢复 readTopic 用于后续测试
    fx.store.readTopic = origReadTopic;

    // T4: P0-2 装饰剥离与逐字复制闭环（含 - [#id] [日期] （取代旧版） 原文 ⟪src⟫）
    const origRaw = 'FAQ配置后台接口 admin/config/list + admin/config/save，body {scope:{...}}';
    const copiedDreamLine = `- [#${sOld.sentenceId}] [${dayOld}] （取代旧版） ${origRaw} ⟪topic:T-0279⟫`;
    const copiedNormalLine = `[${dayOld}] ${origRaw} ⟪topic:T-0279⟫`;
    const copiedBulletLine = `- [${dayOld}] ${origRaw}`;
    ok(plugin.__stripMemoryLineDecorations(copiedDreamLine) === origRaw
        && plugin.__stripMemoryLineDecorations(copiedNormalLine) === origRaw
        && plugin.__stripMemoryLineDecorations(copiedBulletLine) === origRaw
        && plugin.__stripMemoryLineDecorations('- 普通带杠开头的正文条目') === '- 普通带杠开头的正文条目',
      'T4a P0-2 stripMemoryLineDecorations 精准剥离装饰并保留普通列表前缀');

    // T4b: 真实带装饰整行直接传入 replaceSentence / deleteSentence（模拟 memory_write / memory_dream_patch / memory_forget）
    const strippedForReplace = plugin.__stripMemoryLineDecorations(copiedDreamLine);
    const repRes = fx.store.replaceSentence({ topic: tOldTopic.id, oldText: strippedForReplace, newText: origRaw + '（已核对）', actor: 'runtime' });
    ok(repRes && repRes.sentenceId > 0, 'T4b P0-2 带完整装饰整行剥离后 replaceSentence 命中零报错');

    // T5: unsupersedeSentence 撤销后，新句不再显示（取代旧版）
    fx.store.unsupersedeSentence({ oldSentenceId: sBase.sentenceId, reason: '测试撤销' });
    const afterUnsup = plugin.__topicDbRenderSearch(fx.store, 'list-all', { brief: false, budget: 4000 });
    ok(afterUnsup && !afterUnsup.includes('（取代旧版）') && afterUnsup.includes(`[${dayNew}]`),
      'T5 unsupersede 后（取代旧版）标记立即消失，日期标记仍保留');

    // T6: CONFLICT_MARK_RE 精确词表（防「新版 skill 脚本」噪声）
    ok(plugin.__conflictMarkRe.test('已于 2026-11-27 改版为 list-all')
        && plugin.__conflictMarkRe.test('接口已迁移到新网关')
        && plugin.__conflictMarkRe.test('新版接口去掉了 scope 包裹')
        && !plugin.__conflictMarkRe.test('新版 skill 脚本已同步')
        && !plugin.__conflictMarkRe.test('请更新到新版插件'),
      'T6 CONFLICT_MARK_RE 覆盖改版/新接口/新版接口且过滤「新版 skill/插件」非冲突噪声');

    // T7: index.js + memory-core 全链路剥离挂点 + 版本号三处同步检查
    const idxSrc = fs.readFileSync(path.resolve('index.js'), 'utf8');
    const toolsSrc = fs.readFileSync(path.resolve('packages/memory-core/src/tools.mjs'), 'utf8');
    const pkgVer = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
    const txtVer = fs.readFileSync(path.resolve('version.txt'), 'utf8').trim();
    ok((toolsSrc.includes('stripMemoryLineDecorations(p.old_string)') && toolsSrc.includes('stripMemoryLineDecorations(a.old_text)'))
        && toolsSrc.includes('sel.text = stripMemoryLineDecorations(a.text);')
        && toolsSrc.includes('stripMemoryLineDecorations(p.content)')
        && (toolsSrc.includes('stripSrcTag') || idxSrc.includes('stripSrcTag'))
        && Boolean(txtVer) && idxSrc.includes(`const PLUGIN_VERSION = "${txtVer}";`)
        && pkgVer === txtVer,
      `T7 P0-2 全 5 处精确匹配入口均接入 stripMemoryLineDecorations 且版本号三处同步 (${txtVer})`);
  } finally {
    fx.cleanup();
  }
  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
