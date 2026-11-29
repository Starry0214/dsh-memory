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

// ── 4. 云端卡片：双列网格 + 状态徽标 + 引导式说明 ──
{
  ok(/gridTemplateColumns: "repeat\(auto-fit, minmax\(340px, 1fr\)\)"/.test(src), '4a 双列自适应网格');
  ok(/function CloudCard\(props\)/.test(src), '4b 有 CloudCard 引导式卡片组件');
  ok(/const GUIDE = \{/.test(src), '4c 有 GUIDE 逐项人话说明');
  // 每项必须回答「有什么用」「例子」「代价」「怎么配」
  for (const k of ['semanticSearch', 'reranker', 'queryExpansion', 'maintenanceLlm']) {
    // 只在 GUIDE 常量块内找（避免匹配到 L39 那行 store 初始值里的同名键）
    const guideStart = src.indexOf('const GUIDE = {');
    const guideEnd = src.indexOf('\n\t\t\t};', guideStart);
    const guide = src.slice(guideStart, guideEnd);
    const seg = guide.match(new RegExp('\\b' + k + ':\\s*\\{[\\s\\S]*?\\n\\t\\t\\t\\t\\},'));
    const body = seg ? seg[0] : '';
    const has = (f) => new RegExp('\\b' + f + ':').test(body);
    // hostAi 型（③④）只要求 what/example/cost（用户口径：只给开关，不填 endpoint/model）
    const needSteps = k === 'semanticSearch' || k === 'reranker';
    const coreOk = has('what') && has('example') && has('cost');
    const stepsOk = needSteps ? has('steps') : has('hostAi');
    ok(coreOk && stepsOk,
      `4d ${k} 含 what/example/cost${needSteps ? '+steps' : '+hostAi'}`,
      `what=${has('what')} example=${has('example')} cost=${has('cost')} steps=${has('steps')} hostAi=${has('hostAi')}`);
  }
  ok(/hostAi\s*\?/.test(src), '4e hostAi 型卡片走"只给开关"分支');
  // [4.5.53] 状态徽标判据：分两类，且必须查 Key
  //   事故一：①② 已把 Key 存进 DSH 凭据库，面板仍显示「⚠️ 未设置」
  //           —— configured 只看 endpoint+model，且 v.__credSet 从无赋值处。
  //   事故二：③④ 是 hostAi 型（复用 DSH 凭据），本无 endpoint/model，被误判「还缺配置」。
  ok(/const isHostAi = g && g\.hostAi === true/.test(src), '4n 徽标区分 hostAi / 自填接口两类');
  ok(/const credReady = v && v\.__credSet === true/.test(src), '4o ①② 判据纳入 Key 是否已存');
  ok(/const configured = isHostAi \? \(v && v\.__hostAiReady === true\) : \(selfReady && credReady\)/.test(src), '4p ①②需 endpoint+model+Key；③④只看宿主凭据');
  ok(!/const configured = !!\(v && \(v\.endpoint \|\| v\.baseUrl\) && v\.model\);/.test(src), '4q 旧的"只看 endpoint+model"判据已移除');
  ok(/\/dsh-memory\/credential\?name=/.test(src), '4r 前端**实际查询**凭据状态（旧代码 __credSet 从无赋值）');
  ok(/setCredSet\(/.test(src) && /j\.status\.set === true/.test(src), '4s 查询结果写入 credSet 状态');
  ok(/credSet: credSet\[key\] === true/.test(src) && /hostAiReady: credSet\.__hostAi === true/.test(src), '4t 状态透传给 CloudCard');

  ok(/无需单独配置：直接复用你在 DSH 里已配好的 DeepSeek 凭据/.test(src), '4f 明示无需单独配置');
  ok(/填.*向量接口|通常以 \/embeddings 结尾/.test(src), '4f 地址输入框说明填什么');
  // [4.5.48] 用户口径变更：「面板上写的是 key 变量名！逻辑不对，是要 key」
  //   ⇒ 现在是"直接粘贴 Key，自动存入 DSH 凭据库"，不再要求填变量名
  ok(/直接粘贴 Key/.test(src), '4g Key 输入框说明可直接粘贴 Key（自动落凭据库）');
  ok(/borderLeft: on \? "3px solid/.test(src), '4h 已启用卡片加绿色左边条');
}

// ── 4i. 消耗区块不重复渲染 ──
{
  ok(/__hideCost: true/.test(src), '4i 面板内传 __hideCost');
  ok(/props\.__hideCost === true\) \? null : react\.createElement\(CostPanel/.test(src), '4j __hideCost 生效时不渲染 CostPanel');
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
  // [4.5.50] 架构变更：左侧面板槽位由**六分区面板**（原独立插件整合）注册，
  //   dsh-memory 自己的两节面板不再注册 main/sidebar（改作第 7 个 Tab「设置」）。
  ok(/ctx\.slots\.inject\('main'/.test(src) && /ctx\.slots\.inject\('sidebar\.panellist'/.test(src), '6d 六分区面板注册 main + sidebar.panellist');
  ok(/__panelGet\(\)\.apply\(ctx\)/.test(src), '6e 六分区面板由 dsh-memory apply 挂载');
  ok(/id: 'settings'/.test(src), '6f 基础设置作为第 7 个 Tab 保留');
}

// ── 7. 安全：绝不出现明文 Key 输入 ──
{
  ok(!/placeholder:\s*"[^"]*api[_-]?key[^"]*sk-/i.test(src), '7a 无明文 Key placeholder');
  // [4.5.48] 口径变更：不再要求用户管环境变量；Key 由插件写入 DSH 凭据库
  ok(/不会写进 \.config\.json/.test(src) || /自动存入 DSH 凭据库/.test(src), '7b 明确 Key 自动入库、不存明文配置');
}

console.log('\nopt-panel-layout-selftest: ' + (fails.length ? (pass + ' PASS / ' + fails.length + ' FAIL') : 'ALL PASS (' + pass + ' 项)'));
if (fails.length) console.log('FAIL: ' + fails.join(' | '));
