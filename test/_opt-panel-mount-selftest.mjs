// test/_opt-panel-mount-selftest.mjs —— [4.5.51] 六分区面板挂载回归（TDZ 类错误的永久防线）
//
// 事故（2026-11-29，用户重启后报告）：
//   「重启了，没看到侧边栏记忆面板入口了都」
//   实际现象：`[dsh-memory-client] 六分区面板挂载失败: store is not defined`
//
// 根因（两次都栽在同一个坑上）：
//   ① 第一版把六分区代码写成**立即执行 IIFE** ⇒ factory 执行时 `store` 还不存在
//   ② 第二版改成延迟工厂，但把 `const __panelFactory` 排在 `const store` **之前**
//      ⇒ `__panelGet()` 里引用 `store` 触发 TDZ（Cannot access 'store' before initialization）
//
// 教训：**静态检查 `node --check` 查不出 TDZ**，只有真正执行 apply 才会暴露。
//   本测试用最小 mock 环境**真实执行 client.js 的 apply**，断言 main / sidebar.panellist 被注册。
//   这是唯一能挡住这类错误的手段。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const CLIENT = path.join(ROOT, 'client/lib/client.js');

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

const src = fs.readFileSync(CLIENT, 'utf8');
const lines = src.split(/\r?\n/);

// ══════════ A. 静态：声明顺序（TDZ 隐患）══════════
{
  const pStore = lines.findIndex((l) => /^\s*const store = createMemoryStore\(\);/.test(l));
  const pBound = lines.findIndex((l) => /^\s*let boundActions = null;/.test(l));
  const pFactory = lines.findIndex((l) => /const __panelFactory = \(\(outerStore/.test(l));
  const pApply = lines.findIndex((l) => /^\s*function apply\(ctx\) \{/.test(l));
  ok(pStore >= 0 && pFactory >= 0, 'A0 能定位 store 与 __panelFactory', `store=L${pStore+1} factory=L${pFactory+1}`);
  ok(pStore < pFactory, 'A1 ★ store 声明在 __panelFactory 之前（防 TDZ）', `store=L${pStore+1} < factory=L${pFactory+1}`);
  ok(pBound < pFactory, 'A2 ★ boundActions 声明在 __panelFactory 之前', `bound=L${pBound+1}`);
  ok(pFactory < pApply, 'A3 工厂定义在 apply 之前', `factory=L${pFactory+1} < apply=L${pApply+1}`);
  ok(/__panelGet\(\)\.apply\(ctx\)/.test(src), 'A4 apply 里通过 __panelGet() 懒实例化');
  ok(!/const __panel = \(\(\(?\)? *=> \{/.test(src), 'A5 不再是立即执行 IIFE（第一版事故）');
}

// ══════════ B. 真实执行 apply（唯一能抓 TDZ 的手段）══════════
{
  let captured = null;
  const savedWindow = globalThis.window;
  const savedTimers = {
    setInterval: globalThis.setInterval,
    setTimeout: globalThis.setTimeout,
    clearInterval: globalThis.clearInterval,
    clearTimeout: globalThis.clearTimeout,
  };
  // 屏蔽定时器：apply 里有 ops 轮询，不屏蔽会挂住
  const noop = () => 0;
  globalThis.setInterval = noop;
  globalThis.setTimeout = noop;
  globalThis.clearInterval = noop;
  globalThis.clearTimeout = noop;
  globalThis.window = { __ModuleLoader__: { load(s) { captured = s; } } };

  const fakeReact = {
    createElement: () => null,
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useMemo: (f) => (typeof f === 'function' ? f() : null),
    useRef: (v) => ({ current: v }),
    Fragment: 'Fragment',
  };
  const req = (id) => {
    if (id === 'react') return fakeReact;
    if (id === '@deepseek-ai/dsh-client-store') return { defineStore: () => ({}) };
    return {};
  };

  const regs = [];
  const slots = {
    inject: (name, cb) => { try { cb(); } catch (e) { console.log('    [slots.inject "' + name + '" 抛错] ' + e.message); } },
    register: (o, comp) => { regs.push({ name: o.name, id: o.id || o.key, hasComp: typeof comp === 'function', hasStore: 'store' in o, hasInject: 'inject' in o }); return true; },
    entries: () => [],
  };
  const ctx = {
    inject: (deps, cb) => { try { cb({ slots: ctx.slots, locale: ctx.locale }); } catch (e) { console.log('    [ctx.inject 抛错] ' + e.message); } },
    get: () => null,
    effect: (fn, label) => {
      try { const r = fn(); if (typeof r === 'function') { /* 不执行 cleanup */ } }
      catch (e) { console.log('    [effect "' + (label || '?') + '" 抛错] ' + e.message); }
    },
    slots,
    locale: { register: () => {}, bind: () => (k) => k },
    tools: { register: () => {} },
    commands: { register: () => {} },
    settings: { register: () => {} },
  };

  let applyErr = null;
  let mod = null;
  try {
    // 用 new Function 执行整个 client.js（在受控环境里）
    new Function('require', 'window', src)(req, globalThis.window);
    ok(!!captured && typeof captured.factory === 'function', 'B0 client.js 执行并捕获 factory');
    mod = captured.factory(req);
    ok(typeof mod.apply === 'function', 'B1 factory 返回 apply');
    ok(Array.isArray(mod.inject) && mod.inject.includes('slots'), 'B2 inject 含 slots', JSON.stringify(mod.inject));
    ok(mod.inject.includes('locale'), 'B3 inject 含 locale（六分区面板需要）');
  } catch (e) {
    applyErr = e;
    ok(false, 'B0-B3 client.js / factory 执行失败', e.message);
  }

  if (mod && typeof mod.apply === 'function') {
    const consoleWarns = [];
    const origWarn = console.warn;
    console.warn = (...a) => { consoleWarns.push(a.join(' ')); };
    try { mod.apply(ctx); applyErr = null; }
    catch (e) { applyErr = e; }
    finally { console.warn = origWarn; }

    ok(!applyErr, 'B4 ★ apply 执行无异常（TDZ 会在此暴露）', applyErr ? applyErr.message : 'ok');

    const hasMain = regs.some((r) => r.name === 'main');
    const hasSide = regs.some((r) => r.name === 'sidebar.panellist');
    ok(hasMain, 'B5 ★ 注册了 main 槽位（左侧面板主体）', hasMain ? regs.find((r) => r.name === 'main').id : '未注册');
    ok(hasSide, 'B6 ★ 注册了 sidebar.panellist（侧边栏图标入口）', hasSide ? regs.find((r) => r.name === 'sidebar.panellist').id : '未注册');

    const mainId = hasMain ? regs.find((r) => r.name === 'main').id : null;
    const sideId = hasSide ? regs.find((r) => r.name === 'sidebar.panellist').id : null;
    ok(mainId && sideId && mainId === sideId, 'B7 main.key 与 panellist.id 一致（否则点图标打不开）', `${mainId} / ${sideId}`);
    ok(mainId === 'dsh-memory-panel', 'B8 PANEL_ID 正确', String(mainId));

    // B9：不应出现"挂载失败"这类 warn（说明 try/catch 吞掉了错）
    const mountFail = consoleWarns.filter((w) => /六分区面板挂载失败|store is not defined/.test(w));
    ok(mountFail.length === 0, 'B9 ★ 无"六分区面板挂载失败"告警（错误未被静默吞掉）', mountFail.length ? mountFail[0] : 'clean');

    // B11：[4.5.52 Bug2 防线] main 槽位不得传 store / inject（传 inject:()=>boundActions 会返回 null 导致 DSH bindInjectSources 报 reading 'hooks' 崩溃）
    const mainReg = regs.find((r) => r.name === 'main');
    ok(mainReg && !mainReg.hasInject && !mainReg.hasStore, 'B11 ★ main 槽位不传 store/inject（防 bindInjectSources null.hooks 崩溃）', JSON.stringify(mainReg));

    // B10：设置页入口也还在
    ok(regs.some((r) => r.name === 'settings.general.item'), 'B10 设置页入口保留');
  }

  // 还原环境
  globalThis.window = savedWindow;
  globalThis.setInterval = savedTimers.setInterval;
  globalThis.setTimeout = savedTimers.setTimeout;
  globalThis.clearInterval = savedTimers.clearInterval;
  globalThis.clearTimeout = savedTimers.clearTimeout;
}

// ══════════ B11b. 第 7 Tab 的设置壳：禁止裸 useState/useEffect ══════════
{
  // 事故（2026-11-29 agy 分支 f421612 引入）：SettingsTabWrapper 用了裸 useState/useEffect，
  //   但该作用域只有 React 对象（35 处都用 React.useState，无裸声明）
  //   ⇒ 切到第 7 个 Tab 时抛 ReferenceError: useState is not defined
  //   node --check 查不出（语法合法），32 项测试也没覆盖（只测到 main 注册）
  const m = src.match(/function SettingsTabWrapper\(\)[\s\S]*?\n      \}(?=\n)/);
  ok(!!m, 'B12a 找到 SettingsTabWrapper');
  if (m) {
    const body = m[0];
    const bareUse = /(^|[^.\w])(useState|useEffect)\s*\(/.test(body.replace(/React\.(useState|useEffect)\s*\(/g, 'REPLACED'));
    ok(!bareUse, 'B12b ★ SettingsTabWrapper 不用裸 useState/useEffect（该作用域无此声明）');
    ok(/React\.useState\(/.test(body), 'B12c 用 React.useState');
    ok(/React\.useEffect\(/.test(body), 'B12d 用 React.useEffect');
  }
  // 全文件层面：确认作用域里确实没有裸声明（否则上面断言无意义）
  const hasBareDecl = /(?:const|let|var|function)\s+(useState|useEffect)\s*[=(]/.test(src);
  ok(!hasBareDecl, 'B12e 全文件无裸 useState/useEffect 声明（佐证 B12b 的必要性）');
}

// ══════════ C. 七分区结构 ══════════
{
  const tabs = src.match(/const TABS = \[[\s\S]*?\n      \]/);
  ok(!!tabs, 'C0 找到 TABS 定义');
  if (tabs) {
    // 去掉注释行，避免 `]` 出现在注释里导致提前截断
    const clean = tabs[0].split(/\r?\n/).filter((l) => !/^\s*\/\//.test(l)).join('\n');
    const ids = [...clean.matchAll(/id: '([^']+)'/g)].map((m) => m[1]);
    ok(ids.length === 7, 'C1 七个 Tab', ids.join(', '));
    for (const want of ['overview', 'topics', 'checkpoints', 'notes', 'cost', 'tools', 'settings']) {
      ok(ids.includes(want), `C2 含 Tab「${want}」`);
    }
  }
  ok(/tabSettings: '设置'/.test(src), 'C3 第 7 个 Tab 文案为「设置」');
  ok(/tab === 'settings'/.test(src), 'C4 settings Tab 有渲染分支');
  ok(/h\(MemorySettingsRow/.test(src), 'C5 settings Tab 复用 MemorySettingsRow');
  ok(/h\(CostPanel/.test(src), 'C6 settings Tab 复用 CostPanel');
}

console.log('\nopt-panel-mount-selftest: ' + (fails.length ? (pass + ' PASS / ' + fails.length + ' FAIL') : 'ALL PASS (' + pass + ' 项)'));
if (fails.length) console.log('FAIL: ' + fails.join(' | '));
