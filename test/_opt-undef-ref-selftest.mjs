// test/_opt-undef-ref-selftest.mjs —— [4.5.48] 捕捉「只在调用处出现、从未定义」的标识符
//
// 事故（2026-11-29 真机发现）：
//   agy 在 4.5.46 里写了 `compatRoute(wsrv, "/dsh-memory/cloud-test", handler, label)`，
//   但全仓**没有任何地方定义 compatRoute** ⇒ 抛 ReferenceError 被外层 try/catch 吞掉
//   ⇒ 该端点从未注册成功（实测面板点「测试连通性」永远 405）。
//
//   为什么之前的测试没抓到：所有自测都是「导入模块 + 调函数」，
//   而这段代码在 apply(ctx) 里、且被 catch 兜住 —— 静态看不出来，只有真机才暴露。
//
// 本测试用「标识符级」静态扫描兜住这一类问题：找出所有 `xxx(wsrv, ...)` 形式调用，
// 验证 xxx 在同文件内有定义（函数声明 / const 赋值 / 对象方法）。零依赖、纯文本分析。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const target = path.join(ROOT, 'index.js');
if (!fs.existsSync(target)) { console.log('SKIP index.js 不存在'); process.exit(0); }

let src = fs.readFileSync(target, 'utf8');
const raw = src;
// 去注释，避免命中说明文字（本文件里就写了 compatRoute 的事故说明）
src = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

// ── 1. 事故回归：compatRoute 必须不存在「无定义调用」──
{
  // 只在代码里（已去注释）出现即为可疑
  const codeHits = [...src.matchAll(/\bcompatRoute\s*\(/g)].length;
  ok(codeHits === 0, '1a 代码中无 compatRoute 调用（此前是未定义函数）', `命中 ${codeHits} 处`);
}

// ── 2. 通用扫描：所有 `fn(wsrv,` 调用都要有定义 ──
{
  const calls = [...src.matchAll(/\b([a-zA-Z_$][\w$]*)\s*\(\s*wsrv\s*,/g)].map((m) => m[1]);
  const uniq = [...new Set(calls)];
  const undef = [];
  for (const fn of uniq) {
    // 三种定义形态：function fn / const fn = / fn: function 或 fn = (
    const defRe = new RegExp(`(function\\s+${fn}\\b|const\\s+${fn}\\s*=|let\\s+${fn}\\s*=|${fn}\\s*=\\s*(?:function|\\())`, 'm');
    if (!defRe.test(src)) undef.push(fn);
  }
  ok(undef.length === 0, '2a 所有 fn(wsrv,...) 调用均有定义', undef.length ? '未定义: ' + undef.join(', ') : `${uniq.length} 个全部有定义`);
}

// ── 3. 同类高危形态：`ctx.get("xxx")` 用到未声明的服务名（软检查，仅提示）──
{
  const svcNames = [...src.matchAll(/ctx\.get\(\s*["']([a-zA-Z][\w.]*)["']\s*\)/g)].map((m) => m[1]);
  const uniq = [...new Set(svcNames)];
  ok(uniq.length > 0, '3a 能识别 ctx.get 服务名', uniq.join(', '));
}

// ── 4. 兜底：handler 回调里引用的顶层标识符不应明显缺失（只查本文用到的 wsrv API）──
{
  const apiCalls = [...src.matchAll(/\bwsrv\.([a-zA-Z_$][\w$]*)\s*\(/g)].map((m) => m[1]);
  const uniq = [...new Set(apiCalls)];
  ok(uniq.includes('register'), '4a 使用 wsrv.register 注册路由', uniq.join(', '));
}

// ── 5. 事故伴随现象：cloud-test 端点必须真的用 wsrv.register 注册 ──
{
  ok(/ctx\.effect\(\(\)\s*=>\s*wsrv\.register\(\{[\s\S]{0,200}?path:\s*["']\/dsh-memory\/cloud-test["']/.test(src),
    '5a /dsh-memory/cloud-test 由 wsrv.register 注册（而非未定义 helper）');
  ok(/\/dsh-memory\/cloud-test/.test(raw), '5b 端点路径存在');
}

console.log('\nopt-undef-ref-selftest: ' + (fails.length ? (pass + ' PASS / ' + fails.length + ' FAIL') : 'ALL PASS (' + pass + ' 项)'));
if (fails.length) console.log('FAIL: ' + fails.join(' | '));
