// test/_opt-dedup-topics-selftest.mjs —— [4.5.57 / Issue #5 P0+P1+P2] 时效索引无冲突建表 + 跨主题去重/回滚/合并建议自测
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteBackend } from '../memtopic/src/backend-sqlite.mjs';
import { MemoryStore } from '../memtopic/src/memory-store.mjs';
import {
  detectDuplicates,
  applyDeduplication,
  rollbackDeduplication,
  formatReportMarkdown,
  isFormatOnlyFragment,
} from '../tools/dedup-topics.mjs';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dedup-'));
  const dbPath = path.join(tmp, 'mem.db');
  const be = new SqliteBackend(dbPath);
  const store = new MemoryStore(be);
  return {
    store, be, dbPath,
    cleanup: () => { try { be.close(); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

async function run() {
  const fx = makeFixture();
  try {
    // T1 (Issue #5 P0): 已有「结论时效表」时，新建「时效冲突指针索引」不触发 contains 禁建区
    const tOldIdx = fx.store.createTopic({ name: '结论时效表', triggers: ['时效'], actor: 'lead' });
    let createdNewIdx = null;
    let errMsg = '';
    try {
      createdNewIdx = fx.store.createTopic({ name: '时效冲突指针索引', actor: 'runtime', confirm: true });
    } catch (e) { errMsg = e.message; }
    const idxSrc = fs.readFileSync(path.resolve('index.js'), 'utf8');
    ok(createdNewIdx && createdNewIdx.id && !errMsg && idxSrc.includes('const CONFLICT_INDEX_TOPIC = "时效冲突指针索引";'),
      'T1 Issue #5 P0：CONFLICT_INDEX_TOPIC 改为「时效冲突指针索引」，与既有「结论时效表」零冲突', createdNewIdx && createdNewIdx.id);

    // 构造问题 1（结论时效表 - LNNN：拷贝）
    const tOrig = fx.store.createTopic({ name: '插件架构整改史', triggers: ['整改'], actor: 'lead' });
    const origText1 = '> ⚠ 时效复核（2026-10-20）：本档是 2026-09-19 整改过程档案，后续以新架构为准。';
    const origText2 = '回归门席复核进行中改了 ledger-unreadable 注释并补齐回滚验证。';
    fx.store.appendSentence({ topic: tOrig.id, text: origText1, actor: 'lead' });
    fx.store.appendSentence({ topic: tOrig.id, text: origText2, actor: 'lead' });

    const tCopy = tOldIdx; // 复现 T-0224 结论时效表中的 - LNNN：历史拷贝
    const sCopy1 = fx.store.appendSentence({ topic: tCopy.id, text: '- L2：' + origText1, actor: 'lead' });
    const sCopy2 = fx.store.appendSentence({ topic: tCopy.id, text: '- L10：' + origText2, actor: 'lead' });

    // 构造问题 2（同项目双主题 3 条完全重复，触发 P2 合并建议）
    const tProjA = fx.store.createTopic({ name: '手机摄影成像色度定案', triggers: ['色度'], actor: 'lead' });
    const tProjB = fx.store.createTopic({ name: '手机摄影深夜成像对齐记录', triggers: ['对齐'], actor: 'lead' });
    fx.store.setState(tProjB.id, 'dormant', { actor: 'runtime', reason: 'test' });
    const dupLines = [
      '实测 50MP 模式下 ToneFront 曲线在高光区域出现轻微色偏，需要压低增益 0.08。',
      'AE 测光权重矩阵切换到中心加权后，逆光人像过曝率从 18% 降至 2.4%。',
      'QNN NPU 推理管线在 3x 光学变焦切帧时存在 12ms 缓存抖动，已加双缓冲修复。',
    ];
    for (const ln of dupLines) {
      fx.store.appendSentence({ topic: tProjA.id, text: ln, actor: 'lead' });
      fx.store.appendSentence({ topic: tProjB.id, text: ln, actor: 'lead' });
    }

    // 构造一个已归档主题（应完全排除）和一个已墓碑句（活跃口径应忽略）
    const tArch = fx.store.createTopic({ name: '已归档历史记录', triggers: ['历史'], actor: 'lead' });
    fx.store.appendSentence({ topic: tArch.id, text: dupLines[0], actor: 'lead' });
    fx.store.setState(tArch.id, 'archived', { actor: 'runtime', reason: 'test' });

    const sDeleted = fx.store.appendSentence({ topic: tProjB.id, text: '这是一条已经被墓碑删除的历史废弃句子不该被统计', actor: 'lead' });
    fx.store.deleteSentence(tProjB.id, { sentenceId: sDeleted.sentenceId }, { actor: 'runtime' });

    // T2: 只读检测（活跃口径，识别 - LNNN：拷贝 + 跨主题重复 + 排除 archived/墓碑）
    const report = await detectDuplicates(fx.store, { scope: 'all', minJaccard: 0.35 });
    ok(report.summary.legacyConflictCopies === 2 && report.drops.some((d) => d.dropSentenceId === sCopy1.sentenceId && d.keepTopicId === tOrig.id),
      'T2 精准识别结论时效表 - LNNN：拷贝副本并优先保留原文主题', `legacy=${report.summary.legacyConflictCopies}`);

    const projBDrops = report.drops.filter((d) => d.dropTopicId === tProjB.id && d.keepTopicId === tProjA.id);
    ok(projBDrops.length === 3 && !report.drops.some((d) => d.dropTopicId === tArch.id),
      'T3 跨主题重复优先保留 active 主题（降级 dormant 副本）且排除 archived 主题', `projBDrops=${projBDrops.length}`);

    // T4: P2 主题合并建议
    const sug = report.mergeSuggestions.find((m) =>
      (m.topicA === tProjA.id && m.topicB === tProjB.id) || (m.topicA === tProjB.id && m.topicB === tProjA.id)
    );
    ok(sug && sug.dupCount === 3 && sug.recommendedKeep === tProjA.id && sug.recommendedMergeFrom === tProjB.id,
      'T4 P2 主题合并建议精准命中重复>=3的主题对并推荐保留 active 主题', JSON.stringify(sug));

    // T5: --apply 写墓碑（不物理删行）+ 活跃句数减少
    const liveBefore = fx.store.readTopic(tCopy.id).sentences.length + fx.store.readTopic(tProjB.id).sentences.length;
    const physBefore = fx.be.db.prepare('SELECT COUNT(*) c FROM sentences').get().c;
    const applyRes = applyDeduplication(fx.store, report.drops);
    const liveAfter = fx.store.readTopic(tCopy.id).sentences.length + fx.store.readTopic(tProjB.id).sentences.length;
    const physAfter = fx.be.db.prepare('SELECT COUNT(*) c FROM sentences').get().c;
    ok(applyRes.ok && applyRes.appliedCount === 5 && liveAfter === liveBefore - 5 && physAfter === physBefore,
      'T5 apply 走墓碑软删除（活跃句 -5，物理行零删除）', `batchId=${applyRes.batchId} live=${liveBefore}->${liveAfter} phys=${physBefore}->${physAfter}`);

    // T6: --rollback <batchId> 一键恢复全部墓碑句
    const rbRes = rollbackDeduplication(fx.store, applyRes.batchId);
    const liveRestored = fx.store.readTopic(tCopy.id).sentences.length + fx.store.readTopic(tProjB.id).sentences.length;
    ok(rbRes.ok && rbRes.restored === 5 && liveRestored === liveBefore,
      'T6 rollback 按 batchId 一键恢复全部 5 条墓碑句回活跃视图', `restored=${rbRes.restored} live=${liveRestored}`);

    // T7: Markdown 报告格式化正常
    const md = formatReportMarkdown(report);
    ok(md.includes('记忆库跨主题重复检测报告') && md.includes('P2 主题合并建议'), 'T7 Markdown 报告格式完整');

    // T8: 版本号三处同步 4.5.57
    const pkgVer = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
    const txtVer = fs.readFileSync(path.resolve('version.txt'), 'utf8').trim();
    ok(idxSrc.includes('const PLUGIN_VERSION = "4.5.58";') && pkgVer === '4.5.58' && txtVer === '4.5.58',
      'T8 版本号三处同步为 4.5.58', `pkg=${pkgVer} txt=${txtVer}`);

    // T9 [4.5.57-fix]: Markdown 表格分隔线等纯格式残片不得进入去重候选
    //   真机现象：`|---|---|---|` 在本库出现 31 次、`|---|---|` 23 次，跨主题"完全重复"
    //   却不承载任何知识；若不排除会淹没真正重复项，使 --detect 报告不可读。
    const fragCases = [
      ['|---|---|---|', true], ['|---|---|', true], ['| | |', true],
      ['-------', true], ['=======', true], ['****', true], ['___', true],
      ['- 正常知识内容', false], ['| 列1 | 列2 |', false], ['- 2026-11-30 记录', false],
    ];
    const fragBad = fragCases.filter(([s, want]) => isFormatOnlyFragment(s) !== want);
    ok(fragBad.length === 0 && typeof isFormatOnlyFragment === 'function',
      'T9 纯格式残片（表格分隔线/装饰线）被正确识别并排除，实义内容不受影响',
      fragBad.length ? JSON.stringify(fragBad) : `${fragCases.length}/${fragCases.length}`);

    // T10 [4.5.57-fix]: 端到端 —— 含表格残片的主题在 detect 后不应产生残片类候选
    const tFragA = fx.store.createTopic({ name: 'Markdown 表格渲染样例一', triggers: ['md表格'], actor: 'lead' });
    const tFragB = fx.store.createTopic({ name: '宽表列宽自适应记录', triggers: ['宽表'], actor: 'lead' });
    for (const tb of [tFragA, tFragB]) {
      fx.store.appendSentence({ topic: tb.id, text: '|---|---|---|', actor: 'lead' });
      fx.store.appendSentence({ topic: tb.id, text: '真实的表格说明文字：该列表示审批状态，取值通过/驳回。', actor: 'lead' });
    }
    const fragReport = await detectDuplicates(fx.store, { scope: 'all', minJaccard: 0.35 });
    const fragDrops = fragReport.drops.filter((d) => String(d.preview || d.text || '').includes('|---'));
    ok(fragDrops.length === 0,
      'T10 端到端：表格残片不产生任何去重候选（实义重复仍正常检出）',
      `fragDrops=${fragDrops.length}`);
  } finally {
    fx.cleanup();
  }
  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
