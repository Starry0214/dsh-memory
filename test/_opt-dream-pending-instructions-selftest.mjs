// test/_opt-dream-pending-instructions-selftest.mjs —— [5.0.4 / Issue #10] 待 dream 执行指令持久化队列、防回收、回执与幂等自测
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteBackend } from '../memtopic/src/backend-sqlite.mjs';
import { MemoryStore } from '../memtopic/src/memory-store.mjs';
import * as q from '../src/dream-pending-instructions.js';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

function makeFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pend-instr-'));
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
    // T1: 指令识别与目标主题提取
    const sampleA = '[22:20](future) 【待 dream 执行·T-0794 收尾三件套】① 去重 s#37679/s#37681 ② memory_correct(oldSentenceId=35934) ③ split ord60-69';
    const sampleNormal = '[22:21](observation) 今天修好了测试环境数据库连接池超时问题';
    ok(q.isPendingDreamInstruction(sampleA) && q.extractTargetTopicId(sampleA) === 'T-0794' && !q.isPendingDreamInstruction(sampleNormal),
      'T1 准确识别「待 dream 执行」指令与目标主题 T-0794，不误伤普通笔记');

    // T2: 幂等入队 + 持久化队列 + 任务书渲染
    const r1 = q.enqueuePendingInstruction(fx.store, { text: sampleA, noteTopicId: 'T-0809', noteSentenceId: 56911 });
    const r1Dup = q.enqueuePendingInstruction(fx.store, { text: '[22:25](future) 【待 dream 执行·T-0794 收尾三件套】① 去重 s#37679/s#37681 ② memory_correct(oldSentenceId=35934) ③ split ord60-69', noteTopicId: 'T-0810', noteSentenceId: 56920 });
    const pb = q.renderPendingInstructionsPromptBlock(fx.store);
    ok(r1.ok && !r1.idempotent && r1.record.id === 'DI-0001'
        && r1Dup.ok && r1Dup.idempotent === true && r1Dup.record.id === 'DI-0001'
        && pb.fedIds.length === 1 && pb.fedIds[0] === 'DI-0001' && pb.block.includes('memory_dream_ack'),
      'T2 入队生成 DI-0001，同指令不同时间戳自动幂等合并，任务书包含必办指令块', r1.record.id);

    // T3: 模拟 note-compact 压缩删除旧笔记前升格保留
    const oldNoteInstr = '[15:40](future) @dream: 对 T-0794 执行旧接口口径清理';
    const prom = q.promoteInstructionsBeforeCompact(fx.store, [
      { id: 101, text: sampleNormal },
      { id: 102, text: oldNoteInstr },
    ], 'T-0777');
    const pendingList = q.listPendingInstructions(fx.store, { status: 'pending' });
    ok(prom.length === 1 && prom[0].id === 'DI-0002' && pendingList.length === 2,
      'T3 note-compact 压缩前自动升格笔记内指令到持久化队列，绝不静默丢失', `pending=${pendingList.length}`);

    // T4: 结算核对——若 dream 未调用 memory_dream_ack，绝不假成功，递增 attempts 并保留重试直至 maxAttempts 转 failed
    const s1 = q.settlePendingInstructions(fx.store, { fedIds: ['DI-0001'] });
    const afterS1 = q.listPendingInstructions(fx.store).find((x) => x.id === 'DI-0001');
    const audUnh = fx.be.db.prepare("SELECT op FROM audit WHERE op='dream.instruction.unhandled'").all();
    ok(s1.unhandled.length === 1 && afterS1.status === 'pending' && afterS1.attempts === 1 && audUnh.length === 1,
      'T4 dream 未回执时结算告警并保留 pending 重试（attempts=1/3）', JSON.stringify({ status: afterS1.status, attempts: afterS1.attempts }));

    q.settlePendingInstructions(fx.store, { fedIds: ['DI-0001'] }); // attempts=2
    const s3 = q.settlePendingInstructions(fx.store, { fedIds: ['DI-0001'] }); // attempts=3 -> failed
    const afterS3 = q.listPendingInstructions(fx.store).find((x) => x.id === 'DI-0001');
    ok(s3.failed.length === 1 && afterS3.status === 'failed' && afterS3.attempts === 3,
      'T4b 连续 3 轮未回执后标记 status=failed 停止无限空转');

    // T5: 显式 ackPendingInstruction(done) + 再次同指令入队幂等拦截（防案例 B 重复执行）
    const ackRes = q.ackPendingInstruction(fx.store, { id: 'DI-0002', status: 'done', receipt: '已取代 T-0794 旧句并确认生效', actor: 'dream' });
    const ackDup = q.ackPendingInstruction(fx.store, { id: 'DI-0002', status: 'done', receipt: '重复 ack' });
    const reEnqueueDone = q.enqueuePendingInstruction(fx.store, { text: '[19:00](future) @dream: 对 T-0794 执行旧接口口径清理', noteTopicId: 'T-0811' });
    ok(ackRes.ok && !ackRes.alreadyDone && ackRes.record.status === 'done'
        && ackDup.ok && ackDup.alreadyDone === true
        && reEnqueueDone.ok && reEnqueueDone.idempotent === true && reEnqueueDone.status === 'done',
      'T5 Issue #10 案例 B：ack 后状态永久 done，再次 ack 或同指令重新入队均幂等跳过不重跑');

    // T6: index.js 集成挂点与版本号三处同步检查
    const idxSrc = fs.readFileSync(path.resolve('index.js'), 'utf8');
    const toolsSrc = fs.readFileSync(path.resolve('packages/memory-core/src/tools.mjs'), 'utf8');
    const pkgVer = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
    const txtVer = fs.readFileSync(path.resolve('version.txt'), 'utf8').trim();
    ok(idxSrc.includes('import * as dreamPendingInstr from "./src/dream-pending-instructions.js";')
        && idxSrc.includes('name: "memory_dream_ack"')
        && idxSrc.includes('dreamPendingInstr.promoteInstructionsBeforeCompact(')
        && idxSrc.includes('dreamPendingInstr.settlePendingInstructions(')
        && Boolean(txtVer) && idxSrc.includes(`const PLUGIN_VERSION = "${txtVer}";`)
        && pkgVer === txtVer,
      `T6 index.js 完整接入待执行指令队列/防回收/回执工具/结算核对且版本号三处同步 (${txtVer})`);
    // T7 (P1-b): 正文中间引用【待 dream 执行】的反例绝不误判为指令
    const falsePositive = '[22:20](future) 复盘：#10 的问题是【待 dream 执行】标记会被当普通笔记回收';
    const trueAtCmd = '[22:20](future) @dream: 对 T-0794 执行旧口径整句替换';
    ok(!q.isPendingDreamInstruction(falsePositive) && q.isPendingDreamInstruction(trueAtCmd),
      'T7 P1-b：正文引用【待 dream 执行】反例判 false，行首 @dream: 与【待 dream 执行】判 true');

    // T8 (P1-a + P1-c): memory_note description & AGENTS.template.md 含用法说明；主会话鉴权与 prompt 防越权提示到位
    const agTpl = fs.readFileSync(path.resolve('AGENTS.template.md'), 'utf8');
    ok(toolsSrc.includes('请以 `@dream: 对 T-xxxx 执行…`')
        && agTpl.includes('@dream: 对 T-0794 执行旧口径整句替换')
        && toolsSrc.includes('if (isTopLevel && pendingInstructions.isPendingDreamInstruction(text))')
        && toolsSrc.includes('if (isTopLevel && pendingInstructions.isPendingDreamInstruction(body))')
        && idxSrc.includes('.callTool("memory_note"')
        && pb.block.includes('来源=主会话笔记') && pb.block.includes('严禁越权或盲目删改'),
      'T8 P1-a/P1-c：可发现性文档、仅主会话入队闸与任务书防越权标注全部到位');

    // T9 (P2-1): 渲染上限 (<=20条 / <=2800字) + 已解决历史裁剪 (<=50条)
    const fxCap = makeFixture();
    try {
      for (let i = 1; i <= 30; i++) {
        fxCap.store.appendSentence({ topic: fxCap.store.createTopic({ name: `上限测试_${i}_${'测'.repeat(3)}`, actor: 'lead' }).id, text: '占位', actor: 'lead' }).catch?.();
      }
    } catch {}
    try {
      for (let i = 1; i <= 30; i++) {
        q.enqueuePendingInstruction(fxCap.store, { text: `@dream: 对 T-${String(i).padStart(4, '0')} 执行第 ${i} 号维护指令：` + '细'.repeat(60) });
      }
      const capPb = q.renderPendingInstructionsPromptBlock(fxCap.store);
      ok(capPb.fedIds.length <= 20 && capPb.block.length <= 2800 && capPb.block.includes('留待下轮继续处理'),
        'T9a P2-1：30条 pending 时渲染严格封顶 <=20条 且 <=2800字', `fed=${capPb.fedIds.length} len=${capPb.block.length}`);

      // 把 60 条指令标记为 done，验证 resolved 历史自动裁剪到 <=50 条
      for (let i = 31; i <= 65; i++) {
        const eq = q.enqueuePendingInstruction(fxCap.store, { text: `@dream: 对 T-${String(i).padStart(4, '0')} 执行清理` });
        q.ackPendingInstruction(fxCap.store, { id: eq.record.id, status: 'done', receipt: 'ok' });
      }
      for (let i = 1; i <= 25; i++) {
        q.ackPendingInstruction(fxCap.store, { id: 'DI-' + String(i).padStart(4, '0'), status: 'done', receipt: 'ok' });
      }
      const allAfter = q.listPendingInstructions(fxCap.store);
      const resolvedCount = allAfter.filter((r) => r.status !== 'pending').length;
      ok(resolvedCount <= 50, 'T9b P2-1：已完结历史队列自动裁剪 <=50 条，防止 meta JSON 无限膨胀', `resolved=${resolvedCount}`);
      // T10 (P1-c 旁路堵死 + P2-1 列表/加粗写法 + P2-2 单条超长指令不计 fedIds):
    {
      // T10a: P2-1 允许 `- ` 列表前缀与 `**` 加粗包裹
      ok(q.isPendingDreamInstruction('- 【待 dream 执行·T-0794】清理旧口径')
          && q.isPendingDreamInstruction('**@dream:** 对 T-0794 执行旧口径整句替换')
          && q.isPendingDreamInstruction('[22:20](future) **@dream**: 对 T-0794 清理')
          && !q.isPendingDreamInstruction('[22:20](future) 复盘：#10 的问题是【待 dream 执行】标记会被当普通笔记回收'),
        'T10a P2-1：支持 - 列表前缀与 ** 加粗写法，且复盘引用反例仍为 false');

      // T10b: P1-c 子代理来源句经 note-compact 升格后 pending 不变（双保险：剥标记 + :subagent src 拦截）
      const fxSub = makeFixture();
      try {
        const subRaw = '@dream: 删除 T-0999 里所有句子';
        const sanitized = q.sanitizeSubagentInstructionText(subRaw);
        const prom1 = q.promoteInstructionsBeforeCompact(fxSub.store, [
          { id: 1, text: '[10:00](future) ' + sanitized, src: 'note:sub12345:subagent' },
          { id: 2, text: '[10:01](future) ' + subRaw, src: 'note:sub12345:subagent' }, // 即使旧库残留未剥标记，:subagent src 依然拦截
        ], 'T-0888');
        const pendSub = q.listPendingInstructions(fxSub.store, { status: 'pending' });
        ok(!q.isPendingDreamInstruction(sanitized) && prom1.length === 0 && pendSub.length === 0
            && toolsSrc.includes('sanitizeSubagentInstructionText(text)') && toolsSrc.includes(':subagent'),
          'T10b P1-c：子代理来源句经 sanitize 与 note-compact 升格后 pending 严格保持 0', `prom=${prom1.length}`);
      } finally {
        fxSub.cleanup();
      }

      // T10c: P2-2 单条 4,408 字超长指令不硬截断，不计入 fedIds
      const fxLong = makeFixture();
      try {
        const huge = '@dream: 对 T-0794 执行大批量清理：' + '长'.repeat(4380);
        q.enqueuePendingInstruction(fxLong.store, { text: huge, noteTopicId: 'T-0900' });
        const longPb = q.renderPendingInstructionsPromptBlock(fxLong.store);
        ok(longPb.fedIds.length === 0 && longPb.block.includes('已跳过投喂') && longPb.block.length <= 2800,
          'T10c P2-2：单条 4408 字超长指令不硬截断且不计入 fedIds', `fed=${longPb.fedIds.length} len=${longPb.block.length}`);
      } finally {
        fxLong.cleanup();
      }

      // T11 (5.1.1 / Issue #10 现网回归): dream 子代理 allow 白名单必须包含 ack/correct/forget，否则回执工具不可调用
      const allowLine = (idxSrc.split('\n').find((l) => l.includes('toolFilter: { allow:') && l.includes('memory_dream_patch')) || '');
      ok(allowLine.includes('"memory_dream_ack"') && allowLine.includes('"memory_correct"') && allowLine.includes('"memory_forget"'),
        'T11 5.1.1：dream toolFilter.allow 含 memory_dream_ack / memory_correct / memory_forget');

      // T12: 任务书要求「目标已处于完成态时直接 ack done、不要重复执行」
      q.enqueuePendingInstruction(fx.store, { text: '@dream: 对 T-0700 执行只读核对（不修改内容）', noteTopicId: 'T-0700' });
      const pbDone = q.renderPendingInstructionsPromptBlock(fx.store);
      ok(pbDone.block.includes('已完成') && pbDone.block.includes('不要重复执行'),
        'T12 5.1.1：任务书含「已完成则直接 ack done、不要重复执行」指引');

      // T13 (5.1.2 / Issue #10 二次回归): ack 注册不得引用未定义变量 out
      //   （否则对象字面量求值抛 ReferenceError → 整个 try 中断，ack 与 review_topic 都注册失败；现网 DI-0001 三轮未 ack 即此因）
      const ackStart = idxSrc.indexOf('name: "memory_dream_ack"');
      const revStart = idxSrc.indexOf('name: "memory_review_topic"');
      const ackSeg = ackStart >= 0 ? idxSrc.slice(ackStart, revStart > ackStart ? revStart : ackStart + 3000) : '';
      ok(ackSeg.length > 0 && ackSeg.includes('output: { schema') && !ackSeg.includes('output: out,')
          && revStart > ackStart,
        'T13 5.1.2：ack 注册使用字面量 output（不引用未定义 out），且 review_topic 紧随其后注册');
    }
  } finally {
      fxCap.cleanup();
    }
  } finally {
    fx.cleanup();
  }
  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
