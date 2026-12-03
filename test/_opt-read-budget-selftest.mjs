// test/_opt-read-budget-selftest.mjs —— [5.0.1] memory_read 固定预算 + 三层降级
//
// 背景（2026-12-01 实测）：旧实现 `text.slice(0, budget)` + 模型可传 `maxChars`（无上限）
//   ⇒ 传 999999 可让 199,978 字索引主题全文进上下文（≈119,700 tokens，128K 窗口 93%）。
// 修复：预算内部固定 READ_TOPIC_BUDGET_CHARS=20000、不再暴露 maxChars；超预算按整句填充
//   并给 offset 分页把手。本自测覆盖三层降级 + schema 不再暴露 maxChars。
import fs from 'node:fs';
import * as M from '../index.js';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

const render = M.__renderBudgetedTopic;
const BUDGET = M.__readTopicBudgetChars;
const idxSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');

// 构造测试数据
const HEADER = 'topic:T-9999 @ active「测试主题」（N 句 / M 字）\n  triggers: a/b\n  generic(ignored): -';
const mkRows = (n, len) => Array.from({ length: n }, (_, i) => '- ' + 'x'.repeat(len) + '#' + (i + 1));

function run() {
  ok(typeof render === 'function', 'T0 测试钩子 __renderBudgetedTopic 已导出');
  ok(BUDGET === 20000, 'T0b 固定预算常量 = 20000 字', 'BUDGET=' + BUDGET);

  // ── T1 全量：小主题原样返回，无截断提示 ──
  const rowsSmall = mkRows(5, 20);
  const totalSmall = HEADER.length + rowsSmall.reduce((a, l) => a + l.length + 1, 0);
  const r1 = render({ header: HEADER, rows: rowsSmall, totalSent: 5, start: 0, budget: BUDGET });
  ok(r1 === HEADER + '\n' + rowsSmall.join('\n'),
    'T1 小主题（' + totalSmall + ' 字 ≤ 预算）→ 全文返回、无截断提示');
  ok(r1.indexOf('未显示') < 0 && r1.indexOf('超长已截断') < 0,
    'T1b 全量路径不含任何截断/分页提示');

  // ── T2 分句填充：大主题按整句切，尾部有 offset 找回把手 ──
  const rowsBig = mkRows(1000, 100);   // 1000 句 × ~100 字 ≈ 101K 字，远超 20K
  const r2 = render({ header: HEADER, rows: rowsBig, totalSent: 1000, start: 0, budget: BUDGET });
  ok(r2.length <= BUDGET + 400,
    'T2 大主题输出受预算约束（' + r2.length + ' 字 ≤ 预算+尾部提示余量）');
  ok(r2.indexOf('offset=') >= 0 && r2.indexOf('其余') >= 0,
    'T2b 尾部含「其余 N 句未显示」+ offset 找回把手（对标 mimocode 的 Read(offset=N)）');
  // 整句完整性：被显示的行都必须是完整的（以 #序号 结尾，没有被切半）
  const shownLines = r2.split('\n').filter((l) => l.startsWith('- x'));
  const allWhole = shownLines.every((l) => /#\d+$/.test(l));
  ok(allWhole && shownLines.length > 0,
    'T2c 每句完整显示（整句填充，不切句子中间）', 'shown=' + shownLines.length);

  // ── T3 分页续读：offset 能接上，且页码正确 ──
  const r2shown = shownLines.length;
  const r3 = render({ header: HEADER, rows: rowsBig, totalSent: 1000, start: r2shown, budget: BUDGET });
  ok(r3.indexOf('从第 ' + (r2shown + 1) + ' 句起') >= 0,
    'T3 offset 续读标注正确起始句号', 'start=' + (r2shown + 1));
  const firstLineR3 = r3.split('\n').find((l) => l.startsWith('- x'));
  const firstIdxR3 = firstLineR3 ? Number((firstLineR3.match(/#(\d+)$/) || [])[1]) : -1;
  ok(firstIdxR3 === r2shown + 1,
    'T3b 续读页首句 = 上页末句 +1（无重读/跳句）', '首句#' + firstIdxR3 + ' 期望#' + (r2shown + 1));

  // ── T4 单句超长：截断该句并显式标注 ──
  const hugeRow = ['- ' + 'y'.repeat(50000)];
  const r4 = render({ header: HEADER, rows: hugeRow, totalSent: 1, start: 0, budget: BUDGET });
  ok(r4.indexOf('该句超长已截断') >= 0,
    'T4 单句 > 预算 → 截断该句并标注（保护性兜底）');
  ok(r4.length <= BUDGET + 200,
    'T4b 单句超长场景输出仍受控（' + r4.length + ' 字）');

  // ── T5 边界：offset 超范围 / 负数 / 空主题 ──
  const r5a = render({ header: HEADER, rows: [], totalSent: 0, start: 0, budget: BUDGET });
  ok(r5a === HEADER, 'T5 空主题（0 句）→ 只返回 header');
  const r5b = render({ header: HEADER, rows: mkRows(3, 10), totalSent: 3, start: 999, budget: BUDGET });
  ok(typeof r5b === 'string' && r5b.indexOf(HEADER) === 0,
    'T5b offset 超范围 → 不崩、返回 header');
  const r5c = render({ header: HEADER, rows: mkRows(3, 10), totalSent: 3, start: -5, budget: BUDGET });
  ok(r5c === HEADER + '\n' + mkRows(3, 10).join('\n'),
    'T5c offset 负数 → 归一为 0（返回全文）');

  // ── T6 源码接线：schema 不再暴露 maxChars，改为 offset ──
  const readToolBlock = idxSrc.slice(idxSrc.indexOf('name: "memory_read"'), idxSrc.indexOf('name: "memory_read"') + 1600);
  ok(readToolBlock.indexOf('maxChars') < 0,
    'T6 memory_read schema 已移除 maxChars（模型无法指定预算）');
  ok(readToolBlock.indexOf('offset:') >= 0,
    'T6b memory_read schema 提供 offset（分页续读，不放大单次预算）');
  ok(!/const budget = Math\.max\(200, Number\(a\.maxChars/.test(idxSrc),
    'T6c 旧的 maxChars 取值代码已删除');

  // ── T7 源码接线：execute 委托 memory-core，后者使用固定常量 + 调用纯函数 ──
  const coreToolsSrc = fs.readFileSync(new URL('../packages/memory-core/src/tools.mjs', import.meta.url), 'utf8');
  ok(/callTool\("memory_read"/.test(idxSrc) && /const budget = READ_TOPIC_BUDGET_CHARS;/.test(coreToolsSrc),
    'T7 execute 委托 memory-core 并使用固定预算常量（非模型入参）');
  ok(/renderBudgetedTopic\(\{[\s\S]{0,80}header,\s*rows,\s*totalSent/.test(coreToolsSrc),
    'T7b memory-core 调用 renderBudgetedTopic 三层渲染');

  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run();
