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

    // T6: index.js 集成挂点与版本号 5.0.4 检查
    const idxSrc = fs.readFileSync(path.resolve('index.js'), 'utf8');
    const pkgVer = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
    const txtVer = fs.readFileSync(path.resolve('version.txt'), 'utf8').trim();
    ok(idxSrc.includes('import * as dreamPendingInstr from "./src/dream-pending-instructions.js";')
        && idxSrc.includes('name: "memory_dream_ack"')
        && idxSrc.includes('dreamPendingInstr.promoteInstructionsBeforeCompact(')
        && idxSrc.includes('dreamPendingInstr.settlePendingInstructions(')
        && idxSrc.includes('const PLUGIN_VERSION = "5.0.4";')
        && pkgVer === '5.0.4' && txtVer === '5.0.4',
      'T6 index.js 完整接入待执行指令队列/防回收/回执工具/结算核对且版本号同步 5.0.4');
  } finally {
    fx.cleanup();
  }
  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run().catch((e) => { console.error(e); process.exitCode = 1; });
