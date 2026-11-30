// test/_opt-dream-capacity-selftest.mjs —— [4.5.55] Dream 容量治理机械硬约束闭环自测（T1–T19）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteBackend } from '../memtopic/src/backend-sqlite.mjs';
import { MemoryStore } from '../memtopic/src/memory-store.mjs';
import * as guard from '../src/dream-capacity-guard.js';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

function makeSqliteStore() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-dream-cap-'));
  const be = new SqliteBackend(path.join(tmp, 'memory.sqlite'));
  const store = new MemoryStore(be);
  return {
    store,
    be,
    cleanup: () => { try { be.close(); } catch {} fs.rmSync(tmp, { recursive: true, force: true }); },
  };
}

const credsOk = (val = 'sk-maint-test') => ({ resolve: async () => (val == null ? null : { value: val }) });
function mkFetch({ reply = '{"shouldSupersede":true,"reason":"同一事实更新"}', status = 200, throwErr = null, capture } = {}) {
  return async (url, init) => {
    if (capture) capture.push({ url, init });
    if (throwErr) throw throwErr;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({ choices: [{ message: { content: reply } }] }),
      text: async () => JSON.stringify({ choices: [{ message: { content: reply } }] }),
    };
  };
}

async function run() {
  // === 硬约束①：稳定层 global.md / index.md 字节+字符双闸 ===
  {
    // 复现真实事故：1525 个中文字符约 4575B (< 4608B)，再加 106 个中文字符变成 1631 字符 (< 3000 字符上限) 但 4893B (> 4608B)
    const prevGlobal = '中'.repeat(1524); // 4572B
    const nextGlobal = '中'.repeat(1631); // 4893B (< 3000 chars, > 4608B!)
    const r1 = guard.checkStableLayerBudget('global.md', prevGlobal, nextGlobal);
    ok(!r1.ok && r1.code === 'STABLE_LAYER_OVERLIMIT', 'T1 global.md 字符未超但字节写穿4608B被机械拒写', `${r1.prevBytes}B->${r1.nextBytes}B code=${r1.code}`);

    // 已超限（4893B）但本次净缩容（-> 4400B）允许放行
    const shrunk = '中'.repeat(1460); // 4380B
    const r2 = guard.checkStableLayerBudget('global.md', nextGlobal, shrunk);
    ok(r2.ok === true, 'T2 global.md 已超限时允许净缩容写入', `${r2.prevBytes}B->${r2.nextBytes}B`);

    // 已超限（4893B）继续膨胀（-> 5010B）必须拒写
    const bloated = '中'.repeat(1670); // 5010B
    const r3 = guard.checkStableLayerBudget('global.md', nextGlobal, bloated);
    ok(!r3.ok && r3.code === 'STABLE_LAYER_OVERLIMIT', 'T3 global.md 已超限时继续膨胀被拒写', `${r3.prevBytes}B->${r3.nextBytes}B`);

    // 非稳定层文件不受稳定层字节闸限制
    const r4 = guard.checkStableLayerBudget('topics/project.md', 'a'.repeat(5000), 'a'.repeat(6000));
    ok(r4.ok === true, 'T4 非稳定层路径不受稳定层字节闸拦截');
  }

  // === 硬约束②：超限非 index 主题机械禁纯 append ===
  {
    const r5 = guard.checkTopicAppendQuota({ topicId: 'T-0271', name: '某主线主题', currentChars: 9500, addChars: 300, tier: 'main' });
    ok(!r5.ok && r5.code === 'TOPIC_OVERLIMIT_SPLIT_REQUIRED', 'T5 main层超限主题继续append被机械拒写', r5.code);

    const r6 = guard.checkTopicAppendQuota({ topicId: 'T-0653', name: '某细节主题', currentChars: 45000, addChars: 500, tier: 'detail' });
    ok(!r6.ok && r6.code === 'TOPIC_OVERLIMIT_SPLIT_REQUIRED', 'T6 detail层超限主题继续append被机械拒写', r6.code);

    const tierIdx = guard.classifyTopicTier({ name: '系统历史索引汇总', triggers: ['索引'] }, '');
    const r7 = guard.checkTopicAppendQuota({ topicId: 'T-0474', name: '系统历史索引汇总', currentChars: 205000, addChars: 800, tier: tierIdx });
    ok(tierIdx === 'index' && r7.ok === true, 'T7 index层超大主题(T-0474/T-0475类)豁免append拒写', `tier=${tierIdx}`);

    const r8 = guard.checkTopicAppendQuota({ topicId: 'T-0001', name: '正常主题', currentChars: 2000, addChars: 200, tier: 'main' });
    ok(r8.ok === true, 'T8 正常未超限主题允许append');
  }

  // === 硬约束③：结算兜底自动分片 + 防死循环 + capacity_incomplete ===
  {
    const fx = makeSqliteStore();
    try {
      const makeHeavyTopic = (name, sentenceCount, sentenceLen) => {
        const t = fx.store.createTopic({ name, triggers: [name], actor: 'lead' });
        for (let i = 0; i < sentenceCount; i++) {
          const prefix = i === 6 ? '2026-11-28 阶段切换记录：' : `2026-11-20 第${i + 1}条记录：`;
          fx.store.appendSentence({
            topic: t.id,
            text: prefix + '内'.repeat(sentenceLen),
            actor: 'lead',
          });
        }
        return t;
      };

      const t1 = makeHeavyTopic('网关路由重构记录', 12, 1300); // ~15600 chars, ratio ~1.73 >= 1.5
      const t2 = makeHeavyTopic('前端渲染性能压测', 12, 1300);
      const t3 = makeHeavyTopic('数据库索引迁移方案', 12, 1300);
      const tIdx = makeHeavyTopic('项目总索引目录', 12, 1300); // index 层应跳过
      const tUnsplit = makeHeavyTopic('单句超大主题', 2, 8000); // 仅 2 句 (<4) 不可拆

      const beforeT1 = fx.store.readTopic(t1.id).sentences.length;
      const res = guard.enforceOverlimitFallbackSplits(fx.store, [
        { id: t1.id, name: t1.name, chars: 16000, limit: 9000, level: 'main', stuckRounds: 1 },
        { id: t2.id, name: t2.name, chars: 16000, limit: 9000, level: 'main', stuckRounds: 1 },
        { id: t3.id, name: t3.name, chars: 16000, limit: 9000, level: 'main', stuckRounds: 1 },
        { id: tIdx.id, name: tIdx.name, chars: 16000, limit: 9000, level: 'index', stuckRounds: 3 },
        { id: tUnsplit.id, name: tUnsplit.name, chars: 16000, limit: 9000, level: 'main', stuckRounds: 2 },
      ]);

      const afterT1 = fx.store.readTopic(t1.id).sentences.length;
      ok(res.splits.length === 2, 'T9/T10 兜底分片生效且严格受 maxAutoSplitsPerRound=2 限制', `splits=${res.splits.length}`);
      ok(afterT1 < beforeT1 && res.splits[0].toId && fx.store.readTopic(res.splits[0].toId).sentences.length > 0,
        'T9b 真实SQLite分片后原主题句数减少且新子主题可读', `${beforeT1}->${afterT1}, to=${res.splits[0].toId}`);

      const idxSkipped = res.skipped.some((s) => s.id === tIdx.id && s.reason === 'index_tier_exempt');
      ok(idxSkipped, 'T11 index层主题豁免兜底分片', JSON.stringify(res.skipped));

      const resUnsplit = guard.enforceOverlimitFallbackSplits(fx.store, [{ id: tUnsplit.id, name: tUnsplit.name, chars: 16000, limit: 9000, level: 'main', stuckRounds: 2 }]);
      const unsplittableSkipped = resUnsplit.skipped.some((s) => s.id === tUnsplit.id && s.reason === 'unsplittable_few_sentences');
      ok(unsplittableSkipped && resUnsplit.splits.length === 0, 'T12 少于4句的不可拆主题跳过分片防死循环');

      ok(res.verdict === 'capacity_incomplete' && res.remainingOverlimit.some((x) => x.id === t3.id),
        'T10b 仍有未消清非索引超限主题时返回 verdict=capacity_incomplete', `verdict=${res.verdict}, rem=${res.remainingOverlimit.length}`);

      // 清空场景应返回 ok
      const resOk = guard.enforceOverlimitFallbackSplits(fx.store, [
        { id: tIdx.id, name: tIdx.name, chars: 200000, limit: 9000, level: 'index', stuckRounds: 5 },
      ]);
      ok(resOk.verdict === 'ok' && resOk.splits.length === 0, 'T13 仅剩豁免index层或无超限时返回 verdict=ok');
    } finally {
      fx.cleanup();
    }
  }

  // === 硬约束④：dream 自动 supersede via ④ maintenanceLlm ===
  {
    const fx = makeSqliteStore();
    try {
      const t = fx.store.createTopic({ name: '插件发布状态', triggers: ['发布', '版本'], actor: 'lead' });
      const sHeading = fx.store.appendSentence({ topic: t.id, text: '# 发布记录', actor: 'lead' });
      const sShort = fx.store.appendSentence({ topic: t.id, text: '短句测试', actor: 'lead' });
      const sOld = fx.store.appendSentence({ topic: t.id, text: '当前生产环境 dsh-memory 插件部署版本为 4.5.54（稳定运行中）', actor: 'lead' });
      const sNew = fx.store.appendSentence({ topic: t.id, text: '当前生产环境 dsh-memory 插件部署版本已升级为 4.5.55（稳定运行中）', actor: 'lead' });

      const live = fx.store.readTopic(t.id).sentences;
      const cand = guard.findSupersedeCandidate(live, sNew.text || '当前生产环境 dsh-memory 插件部署版本已升级为 4.5.55（稳定运行中）', { excludeId: sNew.sentenceId });
      ok(cand && cand.id === sOld.sentenceId && cand.sim >= 0.25 && cand.sim < 0.95,
        'T14 本地 bigram Jaccard 预筛精准命中旧句并跳过标题/短句', `cand=${cand && cand.id} sim=${cand && cand.sim.toFixed(2)}`);

      // T15: ④ 开启 + LLM 判定 true -> 真实写入 supersedes_id
      const captured = [];
      const maintOn = { enabled: true, endpoint: 'https://api.example.com/v1', model: 'gpt-4o-mini', apiKeyRef: 'cred-1' };
      const r15 = await guard.runDreamAutoSupersede(
        fx.store,
        [{ topicId: t.id, sentenceId: sNew.sentenceId, text: '当前生产环境 dsh-memory 插件部署版本已升级为 4.5.55（稳定运行中）' }],
        { maintCfg: maintOn, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ reply: '{"shouldSupersede":true,"reason":"版本号升级"}', capture: captured }) } },
      );
      const liveAfter = fx.store.readTopic(t.id).sentences;
      const supIds = fx.be.listSupersededIds();
      const supIdx = fx.store._jsonMeta('supersedes.index', []);
      ok(r15.superseded === 1 && captured.length === 1 && !liveAfter.some((x) => x.id === sOld.sentenceId) && supIds.includes(sOld.sentenceId) && supIdx.some((x) => x.oldId === sOld.sentenceId && x.newId === sNew.sentenceId),
        'T15 ④开启且LLM判true时自动写入supersedes_id+supersedes.index并隐藏旧句', `superseded=${r15.superseded} supIds=${JSON.stringify(supIds)}`);

      // T16: ④ 开启 + LLM 判定 false -> 不 supersede
      const sOld2 = fx.store.appendSentence({ topic: t.id, text: '本地开发机测试环境配置了独立的备份目录用于回归验证', actor: 'lead' });
      const sNew2 = fx.store.appendSentence({ topic: t.id, text: '本地开发机测试环境配置了独立的日志目录用于回归验证', actor: 'lead' });
      const r16 = await guard.runDreamAutoSupersede(
        fx.store,
        [{ topicId: t.id, sentenceId: sNew2.sentenceId, text: '本地开发机测试环境配置了独立的日志目录用于回归验证' }],
        { maintCfg: maintOn, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ reply: '{"shouldSupersede":false,"reason":"不同配置项"}' }) } },
      );
      const live16 = fx.store.readTopic(t.id).sentences;
      ok(r16.superseded === 0 && live16.some((x) => x.id === sOld2.sentenceId), 'T16 LLM判false时保留旧句不做supersede');

      // T17: C4 降级 —— ④ 关闭时零调用
      const capOff = [];
      const r17 = await guard.runDreamAutoSupersede(
        fx.store,
        [{ topicId: t.id, sentenceId: sNew2.sentenceId, text: '本地开发机测试环境配置了独立的日志目录用于回归验证' }],
        { maintCfg: { enabled: false }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ capture: capOff }) } },
      );
      ok(r17.superseded === 0 && capOff.length === 0, 'T17 C4降级：④关闭时零LLM调用且静默放行');

      // T18: C4 降级 —— 网络报错时静默降级不抛错
      const r18 = await guard.runDreamAutoSupersede(
        fx.store,
        [{ topicId: t.id, sentenceId: sNew2.sentenceId, text: '本地开发机测试环境配置了独立的日志目录用于回归验证' }],
        { maintCfg: maintOn, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ throwErr: new Error('ECONNRESET') }) } },
      );
      ok(r18.superseded === 0, 'T18 C4降级：④网络异常时静默降级不阻断主链路');
    } finally {
      fx.cleanup();
    }
  }

  // === T19: index.js 集成挂点与版本号三处一致静态核验 ===
  {
    const idxSrc = fs.readFileSync(path.resolve('index.js'), 'utf8');
    const pkgVer = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
    const txtVer = fs.readFileSync(path.resolve('version.txt'), 'utf8').trim();
    const hasAll =
      idxSrc.includes('import * as dreamCapGuard from "./src/dream-capacity-guard.js";') &&
      idxSrc.includes('dreamCapGuard.checkTopicAppendQuota(') &&
      idxSrc.includes('dreamCapGuard.checkStableLayerBudget(') &&
      idxSrc.includes('dreamCapGuard.enforceOverlimitFallbackSplits(') &&
      idxSrc.includes('dreamCapGuard.runDreamAutoSupersede(') &&
      idxSrc.includes('const PLUGIN_VERSION = "4.5.60";') &&
      pkgVer === '4.5.60' &&
      txtVer === '4.5.60';
    ok(hasAll, 'T19 index.js 4处机械硬约束挂点完整且版本号三处同步(4.5.60)', `pkg=${pkgVer} txt=${txtVer}`);
  }

  // === T20-T22: [Issue #2 F] global.md 条目真实频次校准 ===
  {
    const fx = makeSqliteStore();
    try {
      const tHigh = fx.store.createTopic({ name: '桌面目录规范', triggers: ['Desktop'], actor: 'lead' });
      for (let i = 0; i < 6; i++) {
        fx.store.appendSentence({ topic: tHigh.id, text: `第${i + 1}次踩坑：注意两个 Desktop 不同目录的区别`, actor: 'lead' });
      }
      const tRare = fx.store.createTopic({ name: '隐私安全记录', triggers: ['隐私'], actor: 'lead' });
      fx.store.appendSentence({ topic: tRare.id, text: '遵守隐私纪律，不泄露敏感信息', actor: 'lead' });

      const sampleGlobal = [
        '## 硬纪律（高频 · 常驻）',
        '- ★ **两个 Desktop 不同目录**：发布前核对路径',
        '- ★ **隐私纪律**：严禁外泄密钥与本地路径',
        '## 普通备忘',
        '- **宿主真重启**：改插件后需重启宿主',
      ].join('\n');

      const audit = guard.auditGlobalFrequency(sampleGlobal, fx.store);
      const highRow = audit.entries.find((e) => e.keywords.includes('两个 Desktop 不同目录'));
      const rareRow = audit.entries.find((e) => e.keywords.includes('隐私纪律'));
      ok(highRow && highRow.mentionCount >= 6 && rareRow && rareRow.mentionCount === 1,
        'T20 auditGlobalFrequency 准确统计库内真实提及句数', `high=${highRow && highRow.mentionCount} rare=${rareRow && rareRow.mentionCount}`);
      ok(audit.mislabeledHighFreq.length === 1 && audit.mislabeledHighFreq[0].keywords.includes('隐私纪律'),
        'T21 精准标出「高频」节下实际低频条目（不误标普通节与真高频条目）');
      const hint = guard.renderGlobalFrequencyHint(audit);
      ok(hint.includes('隐私纪律') && hint.includes('必守 · 违反代价高'),
        'T22 renderGlobalFrequencyHint 输出诚实标签建议（不自动删用户规则）');
    } finally {
      fx.cleanup();
    }
  }

  // === T23-T25: [Issue #2 生产库核验反馈] levelMap 档位口径 + 物理墓碑假超限防呆 + 同主题单轮连拆收敛 ===
  {
    const fx = makeSqliteStore();
    try {
      // T23: detail 档位 20,000 字符主题不应被 collectOverlimitTopicsFromStore 误判为 main(9K) 超限
      const tDetail = fx.store.createTopic({ name: '常规明细记录', triggers: ['常规明细'], actor: 'lead' });
      fx.store.setLevel(tDetail.id, 'detail', { actor: 'runtime' });
      for (let i = 0; i < 10; i++) {
        fx.store.appendSentence({ topic: tDetail.id, text: `第${i + 1}条明细：` + '明'.repeat(1900), actor: 'lead' });
      }
      const scanned = guard.collectOverlimitTopicsFromStore(fx.store);
      ok(!scanned.some((x) => x.id === tDetail.id), 'T23 collectOverlimitTopicsFromStore 走 levelMap()，20K detail 主题不误报超限', `scanned=${scanned.length}`);

      // T24: 物理超限但已 note-compact 墓碑化（活跃仅 57 字）的假超限主题传入 enforceOverlimitFallbackSplits，直接跳过且 verdict=ok
      const tCompacted = fx.store.createTopic({ name: '笔记·会话流水归档', triggers: ['会话流水'], actor: 'lead' });
      const idsToDel = [];
      for (let i = 0; i < 20; i++) {
        const ap = fx.store.appendSentence({ topic: tCompacted.id, text: `旧流水${i}：` + '流'.repeat(2500), actor: 'lead' });
        idsToDel.push(ap.sentenceId);
      }
      for (const sid of idsToDel) fx.store.deleteSentence(tCompacted.id, { sentenceId: sid }, { actor: 'runtime' });
      fx.store.appendSentence({ topic: tCompacted.id, text: '> 已收敛 20 句（note-compact 指针）', actor: 'runtime' });
      const r24 = guard.enforceOverlimitFallbackSplits(fx.store, [
        { id: tCompacted.id, name: tCompacted.name, chars: 50000, limit: 40000, level: 'detail', stuckRounds: 3 },
      ]);
      ok(r24.splits.length === 0 && r24.verdict === 'ok' && r24.skipped.some((s) => s.id === tCompacted.id && s.reason === 'already_within_live_limit'),
        'T24 墓碑假超限主题(T-0560类)经活跃口径复核跳过且不误亮 capacity_incomplete', JSON.stringify(r24.skipped));

      // T25: 80K 真超限 detail 主题单轮连拆 2 次直接压回 40K 以内（verdict=ok）
      const tHuge = fx.store.createTopic({ name: '巨型项目技术定案', triggers: ['技术定案'], actor: 'lead' });
      fx.store.setLevel(tHuge.id, 'detail', { actor: 'runtime' });
      for (let i = 0; i < 20; i++) {
        fx.store.appendSentence({ topic: tHuge.id, text: `2026-11-${String((i % 28) + 1).padStart(2, '0')} 结论${i}：` + '案'.repeat(3900), actor: 'lead' });
      }
      const r25 = guard.enforceOverlimitFallbackSplits(fx.store, [
        { id: tHuge.id, name: tHuge.name, chars: 79000, limit: 40000, level: 'detail', stuckRounds: 2 },
      ]);
      const afterHuge = fx.store.readTopic(tHuge.id).chars;
      ok(r25.splits.length === 2 && afterHuge <= 40000 && r25.verdict === 'ok',
        'T25 80K真超限主题单轮连拆2次直接压回40K以内且 verdict=ok', `splits=${r25.splits.length} afterChars=${afterHuge} verdict=${r25.verdict}`);
    } finally {
      fx.cleanup();
    }
  }

  // === T26-T32: [4.5.56 / Issue #3 & #4] supersede 防误杀 + unsupersede 回滚 + audit 权威统计 ===
  {
    const fx = makeSqliteStore();
    try {
      // T26: 索引类主题默认关闭 auto-supersede（零 LLM 调用）
      const tIdx = fx.store.createTopic({ name: '精确字面量索引·明细1', triggers: ['字面量'], actor: 'lead' });
      fx.store.appendSentence({ topic: tIdx.id, text: '历史条目：端口 8080 对应服务网关配置记录', actor: 'lead' });
      const sIdxNew = fx.store.appendSentence({ topic: tIdx.id, text: '历史条目：端口 9090 对应服务网关配置记录', actor: 'lead' });
      const capIdx = [];
      const r26 = await guard.runDreamAutoSupersede(
        fx.store,
        [{ topicId: tIdx.id, sentenceId: sIdxNew.sentenceId, text: '历史条目：端口 9090 对应服务网关配置记录' }],
        { maintCfg: { enabled: true }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ capture: capIdx }) } },
      );
      ok(r26.skippedIndex === 1 && r26.superseded === 0 && capIdx.length === 0,
        'T26 Issue #4-C：索引类主题默认跳过 auto-supersede（零 LLM 调用）', JSON.stringify(r26));

      // T27: Issue #4 真实误报案例 A/B（模板化索引行）被本地预筛直接排除
      const liveTpl = [
        { id: 101, text: '- T-0006 ← <sid-a>（2026-11-29）' },
        { id: 102, text: '- 50mp_size.log ← <sid-b>（2026-11-30）' },
      ];
      const candA = guard.findSupersedeCandidate(liveTpl, '- T-0006 ← <sid-a>（2026-11-30）', { excludeId: 201, topicTier: 'main' });
      const candB = guard.findSupersedeCandidate(liveTpl, '- prog_trace.log ← <sid-b>（2026-11-30）', { excludeId: 202, topicTier: 'main' });
      ok(candA === null && candB === null,
        'T27 Issue #4-A：模板化索引行（不同日期/不同文件名）预筛直接排除');

      // T28: LLM 判定 prompt 包含显式反例约束
      const llmSrc = fs.readFileSync(path.resolve('memtopic/src/cloud-llm-assist.mjs'), 'utf8');
      ok(llmSrc.includes('以下情况【不是】同一事实，必须回答 false') && llmSrc.includes('并列的同类项'),
        'T28 Issue #4-B：judgeFactSupersedeViaHost prompt 包含显式反例约束');

      // T29: dryRun=true 只记审计不隐藏旧句
      const tNorm = fx.store.createTopic({ name: '服务部署端口定案', triggers: ['部署端口'], actor: 'lead' });
      const sOldDry = fx.store.appendSentence({ topic: tNorm.id, text: '当前网关服务在生产环境默认监听端口号为 8080', actor: 'lead' });
      const sNewDry = fx.store.appendSentence({ topic: tNorm.id, text: '当前网关服务在生产环境默认监听端口号已改为 9090', actor: 'lead' });
      const r29 = await guard.runDreamAutoSupersede(
        fx.store,
        [{ topicId: tNorm.id, sentenceId: sNewDry.sentenceId, text: '当前网关服务在生产环境默认监听端口号已改为 9090' }],
        { maintCfg: { enabled: true }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ reply: '{"shouldSupersede":true,"reason":"端口变更"}' }) }, dryRun: true },
      );
      const liveAfterDry = fx.store.readTopic(tNorm.id).sentences;
      ok(r29.dryRunHits === 1 && r29.superseded === 0 && liveAfterDry.some((x) => x.id === sOldDry.sentenceId),
        'T29 Issue #4-D：dryRun=true 仅记审计不隐藏旧句', JSON.stringify(r29));

      // T30: 真正 supersede 后可通过 unsupersedeSentence 回滚恢复旧句可见性
      const r30a = await guard.runDreamAutoSupersede(
        fx.store,
        [{ topicId: tNorm.id, sentenceId: sNewDry.sentenceId, text: '当前网关服务在生产环境默认监听端口号已改为 9090' }],
        { maintCfg: { enabled: true }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ reply: '{"shouldSupersede":true,"reason":"端口变更"}' }) } },
      );
      const hiddenBefore = !fx.store.readTopic(tNorm.id).sentences.some((x) => x.id === sOldDry.sentenceId);
      const unRes = fx.store.unsupersedeSentence({ oldSentenceId: sOldDry.sentenceId, reason: '误杀回滚测试' });
      const visibleAfter = fx.store.readTopic(tNorm.id).sentences.some((x) => x.id === sOldDry.sentenceId);
      ok(r30a.superseded === 1 && hiddenBefore && unRes.ok && visibleAfter,
        'T30 Issue #4-D：unsupersedeSentence 成功撤销取代并恢复旧句可见性');

      // T31: Issue #3-C audit 权威统计 + split 行格式化 + recentCreateRejectNames
      const tSince = Date.now() - 1000;
      const tSp = fx.store.createTopic({ name: '审计统计分片测试主题', triggers: ['审计统计'], actor: 'lead' });
      for (let i = 0; i < 6; i++) fx.store.appendSentence({ topic: tSp.id, text: `审计测试句 ${i + 1}：正文内容`, actor: 'lead' });
      const spRes = fx.store.splitTopic(tSp.id, { name: '审计统计分片测试主题·分段', count: 3, actor: 'runtime' });
      try { fx.store.createTopic({ name: '审计统计分片测试主题·自动索引', actor: 'lead' }); } catch {}
      const aud = guard.summarizeDreamRoundAudit(fx.store, tSince);
      const line = guard.formatDreamAuditSummary(aud);
      const rejects = guard.recentCreateRejectNames(fx.store, { days: 7 });
      ok(aud && aud.newTopicsBySplit === 1 && aud.splits[0].newTopicId === spRes.newTopicId && line.includes('split ' + tSp.id + ' → ' + spRes.newTopicId),
        'T31 Issue #3-C：summarizeDreamRoundAudit 与 formatDreamAuditSummary 精准还原 split 与写操作数', line);
      ok(rejects.includes('审计统计分片测试主题·自动索引'),
        'T31b Issue #3 附录：recentCreateRejectNames 准确提取近期拒建主题名', JSON.stringify(rejects));

      // T32: Issue #3-A/B index.js 提示词已修正矛盾口径
      const idxSrc2 = fs.readFileSync(path.resolve('index.js'), 'utf8');
      ok(!idxSrc2.includes('本轮恒 0：dream 无建主题权限') && idxSrc2.includes('仅统计 splitTopic 自动生成的明细子主题') && idxSrc2.includes('summarizeDreamRoundAudit('),
        'T32 Issue #3-A/B/C：index.js 提示词口径修正且 settle 已接入 audit 权威统计');
    } finally {
      fx.cleanup();
    }
  }

  // === T33-T36: [4.5.56] 5000字分层上下文组装 + 800字本体 + 5000ms超时 ===
  {
    // T33: 小主题（<=3500字）走快路径给完整全文并标注 [目标旧句]
    const smallSents = [
      { id: 1, text: '# 部署配置' },
      { id: 2, text: '主服务端口当前为 8080' },
      { id: 3, text: '备份目录位于 /data/backup' },
    ];
    const smallCtx = guard.buildSupersedeContext(
      { name: '服务配置定案', tier: 'main', triggers: ['端口', '部署'] },
      smallSents,
      { oldSentenceId: 2, newText: '主服务端口改为 9090' },
    );
    ok(smallCtx.includes('[主题全文]') && smallCtx.includes('[目标旧句] 主服务端口当前为 8080') && smallCtx.length <= 5000,
      'T33 小主题走快路径输出完整正文并标注[目标旧句]', `len=${smallCtx.length}`);

    // T34: 大主题（>10000字）走分层配额拼装，包含标题+邻域+相似+尾部且严格 <=5000 字
    const bigSents = [{ id: 1, text: '## 阶段二接口变更' }];
    for (let i = 2; i <= 40; i++) {
      bigSents.push({
        id: i,
        text: i === 20
          ? '核心网关服务的线上监听端口目前配置为 8080（生产集群 A）'
          : (i === 30 ? '核心网关服务的灰度监听端口目前配置为 8081（灰度集群 B）' : `第${i}条历史流水：` + '长'.repeat(320)),
      });
    }
    const bigCtx = guard.buildSupersedeContext(
      { name: '网关架构演进', tier: 'detail', triggers: ['网关', '端口'] },
      bigSents,
      { oldSentenceId: 20, newText: '核心网关服务的线上监听端口已调整为 9090（生产集群 A）' },
    );
    ok(bigCtx.includes('主题：网关架构演进') && bigCtx.includes('[旧句相邻上下文]') && bigCtx.includes('## 阶段二接口变更')
        && bigCtx.includes('[目标旧句]') && bigCtx.includes('[同主题相似条目参考]') && bigCtx.includes('[主题近期末尾记录]')
        && bigCtx.length <= 5000,
      'T34 大主题按4层配额拼装且严格封顶<=5000字', `len=${bigCtx.length}`);

    // T35: 端到端 runDreamAutoSupersede 真实把分层上下文 + >300字完整本体送入 LLM 请求体
    const fx = makeSqliteStore();
    try {
      const tCtx = fx.store.createTopic({ name: '长结论上下文透传验证', triggers: ['透传'], actor: 'lead' });
      const longTail = '【末尾关键限定条件：仅适用于华东区生产集群】';
      const oldLong = '核心网关服务在多活架构下的路由策略与监听端口配置为 8080，' + '详'.repeat(320) + longTail;
      const newLong = '核心网关服务在多活架构下的路由策略与监听端口配置已改为 9090，' + '详'.repeat(320) + longTail;
      fx.store.appendSentence({ topic: tCtx.id, text: oldLong, actor: 'lead' });
      const sNewLong = fx.store.appendSentence({ topic: tCtx.id, text: newLong, actor: 'lead' });
      const cap = [];
      await guard.runDreamAutoSupersede(
        fx.store,
        [{ topicId: tCtx.id, sentenceId: sNewLong.sentenceId, text: newLong }],
        { maintCfg: { enabled: true }, deps: { credentials: credsOk(), env: {}, fetchImpl: mkFetch({ reply: '{"shouldSupersede":true,"reason":"端口更新"}', capture: cap }) } },
      );
      const sentBody = cap.length ? JSON.parse(cap[0].init.body) : null;
      const userMsg = sentBody && sentBody.messages && sentBody.messages[1] ? sentBody.messages[1].content : '';
      ok(userMsg.includes('【参考上下文（只读') && userMsg.includes('【仅对以下两句做取代判定】') && userMsg.includes(longTail),
        'T35 端到端LLM请求携带分层参考上下文且>300字末尾限定词完整保留', `userMsgLen=${userMsg.length}`);
    } finally {
      fx.cleanup();
    }

    // T36: 默认配置确认
    ok(guard.DEFAULT_CAPACITY_CFG.supersedeTimeoutMs === 5000 && guard.DEFAULT_CAPACITY_CFG.supersedeContextMaxChars === 5000,
      'T36 默认超时5000ms与上下文上限5000字配置生效');
  }

  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
