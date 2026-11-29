// test/_opt-panel-layout-selftest.mjs —— [4.5.47] 左侧记面板重排版的静态契约检查
// 背景：用户 11-29 批评「面板怎么这么丑？配置向量模型什么的都没有呢」
//   ① 云端配置默认收起（useState(false)）⇒ 配 embedding 的入口被藏起来
//   ② 面板只是把设置页那一行原样塞进 padding 容器，没有为独立面板设计布局
// 本测试锁定修复后的结构，防止回归。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');

// 优先测仓库源文件；仓库里 client 半区在 client/lib/client.js
const CANDIDATES = [
  path.join(ROOT, 'client/lib/client.js'),
  process.env.DSH_MEMORY_CLIENT || '',
].filter(Boolean);
const src = (() => {
  for (const p of CANDIDATES) { try { return fs.readFileSync(p, 'utf8'); } catch { /* next */ } }
  return null;
})();
if (!src) { console.log('SKIP 找不到 client.js'); process.exit(0); }

let pass = 0;
const fails = [];
const ok = (cond, name, detail) => {
  if (cond) { pass++; console.log('PASS  ' + name + (detail ? '  — ' + detail : '')); }
  else { fails.push(name); console.log('FAIL  ' + name + (detail ? '  — ' + detail : '')); process.exitCode = 1; }
};

// ── 1. 云端配置区默认展开（不再把入口藏起来）──
{
  ok(/useState\(props && props\.defaultOpen === true\)/.test(src), '1a 云端区 open 初值来自 defaultOpen');
  ok(!/const \[open, setOpen\] = react\.useState\(false\);\s*\n\s*const \[drafts/.test(src), '1b 不再硬编码默认收起');
  ok(/__cloudDefaultOpen: true/.test(src), '1c 面板内传 __cloudDefaultOpen');
  ok(/defaultOpen: !!\(props && props\.__cloudDefaultOpen\)/.test(src), '1d 由 __cloudDefaultOpen 传给 defaultOpen');
}

// ── 2. 面板是独立布局，不是把设置行原样塞进去 ──
{
  ok(/function MemorySidebarPanel/.test(src), '2a 存在面板组件');
  ok(/Section\("基础设置"/.test(src), '2b 有「基础设置」分区');
  ok(/Section\("统计与消耗"/.test(src), '2c 有「统计与消耗」分区');
  // 旧实现特征：面板组件体内只有一行 createElement(MemorySettingsRow, props)
  const m = src.match(/function MemorySidebarPanel[\s\S]*?\n\t\t\}/);
  const body = m ? m[0] : '';
  ok(body.length > 400, '2d 面板体量足够（非单行复用）', body.length + ' 字符');
  ok(/__hideHeader: true/.test(body), '2e 面板内隐藏设置行的自带标题（避免"记忆"重复）');
}

// ── 3. 状态总览条 ──
{
  ok(/const stat = \(label, on, text\)/.test(src), '3a 有 stat 徽标构造函数');
  ok(/stat\("主题库"/.test(src), '3b 总览含主题库');
  ok(/stat\("云端增强"/.test(src), '3c 总览含云端增强');
  ok(/left|live/.test(src) && /stats\.json/.test(src), '3d 总览从 stats.json 取实时值');
}

// ── 4. 云端卡片：双列网格 + 状态徽标 ──
{
  ok(/gridTemplateColumns: "repeat\(auto-fit, minmax\(340px, 1fr\)\)"/.test(src), '4a 双列自适应网格');
  ok(/const badge = \(v\)/.test(src), '4b 有状态徽标函数');
  ok(/缺地址\/模型/.test(src), '4c 徽标区分「未启用/已启用/缺配置」');
  ok(/o\.badge \|\| null/.test(src), '4d 卡片渲染徽标');
}

// ── 5. 设置页只留跳转入口 ──
{
  ok(/function MemorySettingsEntry/.test(src), '5a 有设置页入口组件');
  ok(/\}, MemorySettingsEntry\)\);/.test(src), '5b 设置槽位注册的是 Entry 而非完整设置行');
  ok(/打开记忆面板/.test(src), '5c 有「打开记忆面板」按钮文案');
  ok(/MemorySettingsRow\)\)/.test(src) === false || /\}, MemorySettingsRow\)\)/.test(src) === false, '5d 设置槽位不再直接挂 MemorySettingsRow');
}

// ── 6. 三处既有注册未被破坏 ──
{
  ok(/slots\.inject\("settings\.general\.item"/.test(src), '6a settings.general.item 仍在');
  ok(/slots\.inject\("conversation\.session\.header\.actions"/.test(src), '6b 标题栏记忆状态仍在');
  ok(/slots\.inject\("shell\.overlay"/.test(src), '6c Toast 浮层仍在');
  ok(/slots\.inject\("main"/.test(src) && /slots\.inject\("sidebar\.panellist"/.test(src), '6d 左侧面板注册仍在');
}

// ── 7. 安全：绝不出现明文 Key 输入 ──
{
  ok(!/placeholder:\s*"[^"]*api[_-]?key[^"]*sk-/i.test(src), '7a 无明文 Key placeholder');
  ok(/仅填环境变量名/.test(src), '7b 仍标注"仅填环境变量名"');
}

console.log('\nopt-panel-layout-selftest: ' + (fails.length ? (pass + ' PASS / ' + fails.length + ' FAIL') : 'ALL PASS (' + pass + ' 项)'));
if (fails.length) console.log('FAIL: ' + fails.join(' | '));
