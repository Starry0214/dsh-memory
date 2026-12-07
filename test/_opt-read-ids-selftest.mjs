// test/_opt-read-ids-selftest.mjs —— [5.2.1] memory_read ids:true 参数 + NOT_FOUND 候选 [#id]
import fs from 'node:fs';
import { TOOL_DEFINITIONS, pickSentenceCandidates } from '../packages/memory-core/src/tools.mjs';

const src = fs.readFileSync(new URL('../packages/memory-core/src/tools.mjs', import.meta.url), 'utf8');
let pass = 0;
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

// ① schema 暴露 ids:boolean
const def = TOOL_DEFINITIONS.find((t) => t.name === 'memory_read');
ok(def && def.inputSchema.properties.ids && def.inputSchema.properties.ids.type === 'boolean',
  'T1 memory_read schema 含 ids:boolean');
ok(def.inputSchema.required.length === 1 && def.inputSchema.required[0] === 'topic',
  'T1b ids 为可选，required 仍只有 topic');

// ② 显示开关：ids:true 或 Dream 租约
ok(/const showSentenceId = a\.ids === true \|\| \(await resolveDreamActive\(callCtx, a\)\);/.test(src),
  'T2 showSentenceId = ids:true || Dream 租约（写权限校验未改动）');

// ③ 候选挑选
const sents = [
  { id: 11, text: '用户要求称呼只用 starry，禁止俊杰' },
  { id: 12, text: '推送后必须核宿主真重启：pid+启动时间+就绪行指纹' },
  { id: 13, text: '删除类操作一律单条独占，禁止管道' },
  { id: 14, text: '完全无关的一句话 abcdefg' },
];
const c1 = pickSentenceCandidates(sents, '推送后必须核宿主真重启 pid 启动时间');
ok(c1.length >= 1 && c1[0].id === 12, 'T3 抄错/截断原文仍能把正确句排第一', JSON.stringify(c1.map((s) => s.id)));
ok(pickSentenceCandidates(sents, '称呼 starry', 3).length <= 3, 'T3b 最多 3 条');
ok(pickSentenceCandidates(sents, '', 3).length === 0, 'T3c 空查询返回空');
ok(pickSentenceCandidates(sents, 'zzzzqqqq', 3).length === 0, 'T3d 零重合不返回噪声候选');
ok(pickSentenceCandidates(null, 'x', 3).length === 0, 'T3e 非数组入参安全');

// ④ NOT_FOUND 报错已拼候选
ok(/pickSentenceCandidates\(liveSents, oldStr, 3\)/.test(src) && /候选句：/.test(src),
  'T4 SENTENCE_NOT_FOUND 提示附 3 条候选 [#id]');

console.log(`\n${pass} passed` + (process.exitCode ? ', FAILED' : ''));
