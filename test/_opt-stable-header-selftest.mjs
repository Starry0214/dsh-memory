// test/_opt-stable-header-selftest.mjs —— [4.5.63] end-seed 重注时的「以本段为准」提示
//
// 背景（真机 case session-107219e1，2026-10-09 创建 / 2026-11-30 同 session.id 开新对话）：
//   `session/end-seed` 清空历史 ⇒ 插件判 _histEmpty=true 走 full 重注稳定层；
//   但 DSH 随后重放历史，把 10-09 旧版注入带回上下文 ⇒ 上下文里两份用户画像并存：
//     旧 4425 字（无「称呼只用 starry」）/ 新 4433 字（含该纪律），两段开头逐字节相同。
//   模型无从判断以哪份为准 ⇒ 本轮在 full 模式注入头加一句「以本段为准」。
//
// 本自测覆盖：
//   T1 histWasSeeded=false（真首次创建）→ 输出与原版逐字节一致（不扰动前缀缓存）
//   T2 histWasSeeded=true（end-seed 重注）→ 含「以本段为准」提示
//   T3 两种模式下都保留原有首行文案（不破坏既有识别特征）
//   T4 提示行位置在首行之后、正文之前（不能跑到 stableParts 后面）
//   T5 源码接线：histWasSeeded 由 `_histEmpty && snap` 判定（真首次无快照 → 不加提示）
//   T6 源码接线：full 分支确实调用 stableInjectHeader(histWasSeeded)
import fs from 'node:fs';
import * as M from '../index.js';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

const header = M.__stableInjectHeader;
const idxSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');

// 原版首行（4.5.62 及以前的固定文案），必须保持不变
const BASE_LINE = '以下为跨会话持久记忆（dsh-memory 稳定层，自动注入）。按需引用；更具体细节请调用 memory_search 工具。';

function run() {
  ok(typeof header === 'function', 'T0 测试钩子 __stableInjectHeader 已导出');

  const hFalse = header(false);
  const hTrue = header(true);

  // ── T1 真首次：与原版逐字节一致 ──
  const expectedFalse = '<system-reminder>\n' + BASE_LINE + '\n';
  ok(hFalse === expectedFalse,
    'T1 histWasSeeded=false（真首次）→ 输出与原版逐字节一致（零前缀缓存扰动）',
    hFalse === expectedFalse ? 'identical' : JSON.stringify(hFalse.slice(0, 120)));

  // ── T2 end-seed 重注：带提示 ──
  ok(hTrue.indexOf('以本段为准') >= 0 && hTrue.indexOf('早期版本的同段注入') >= 0,
    'T2 histWasSeeded=true（end-seed 重注）→ 含「以本段为准」提示',
    hTrue.indexOf('以本段为准') >= 0 ? 'ok' : 'missing');

  // ── T3 两种模式都保留原首行 ──
  ok(hFalse.indexOf(BASE_LINE) >= 0 && hTrue.indexOf(BASE_LINE) >= 0,
    'T3 两种模式都保留原首行文案（既有识别特征不破坏）');

  // ── T4 提示行位置：首行之后、正文之前 ──
  const posBase = hTrue.indexOf(BASE_LINE);
  const posHint = hTrue.indexOf('以本段为准');
  ok(posBase >= 0 && posHint > posBase,
    'T4 提示行在首行之后（拼在 stableParts 之前，位置正确）',
    `base@${posBase} hint@${posHint}`);

  // ── T5 源码接线：判定条件是 _histEmpty && snap ──
  const branchOk = /if \(_histEmpty\) \{\s*\r?\n\s*injectMode = "full";\s*\r?\n\s*histWasSeeded = !!snap;/.test(idxSrc);
  ok(branchOk,
    'T5 源码接线：full 分支里 histWasSeeded = !!snap（无旧快照的真首次不加提示）');

  // ── T6 源码接线：注入点确实用函数拼头 ──
  const callOk = /stableInjectHeader\(histWasSeeded\)\s*\+\s*stableParts\.join/.test(idxSrc);
  ok(callOk,
    'T6 源码接线：注入点调用 stableInjectHeader(histWasSeeded) + stableParts');

  // ── T7 变量声明存在且初始为 false（默认不加提示） ──
  const declOk = /let histWasSeeded = false;/.test(idxSrc);
  ok(declOk, 'T7 histWasSeeded 默认 false（非 end-seed 场景零影响）');

  console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
}

run();
