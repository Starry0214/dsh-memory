// _subagent-model-ui-selftest.mjs — 记忆面板「子代理模型（独立配置）」组件隔离执行验收
//
// 为什么单独测：node --check 抓不到 hooks / 事件处理器错误。本测试从 client.js 抽出
//   SubagentModelSection 源码，在最小 hooks 运行时里真实执行渲染与交互（保存/成对校验/清空/回显）。
// 跑法：node test/_subagent-model-ui-selftest.mjs
// 安全：纯内存组件执行，不发 fetch、不写任何文件。
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "..");
const CLIENT = path.join(ROOT, "client/lib/client.js");
const src = fs.readFileSync(CLIENT, "utf8");

let pass = 0, fail = 0;
const ok = (cond, name, detail) => {
  if (cond) { pass++; console.log("PASS  " + name + (detail !== undefined ? "  — " + detail : "")); }
  else { fail++; console.log("FAIL  " + name + (detail !== undefined ? "  — " + detail : "")); process.exitCode = 1; }
};

// ── 抽出组件源码（到「通用设置 → 记忆」注释前为止）──
const start = src.indexOf("function SubagentModelSection(props) {");
const endMarker = "// 通用设置 → 记忆（一行一项：每个配置项独立一行，左标签右控件 + 分割线）";
const end = src.indexOf(endMarker, start);
ok(start >= 0 && end > start, "U0 能从 client.js 抽出 SubagentModelSection 源码", `start=${start} end=${end}`);
if (start < 0 || end <= start) { console.log(`\n子代理模型设置 UI 验收：PASS ${pass} / FAIL ${fail}`); process.exit(1); }
const compSrc = src.slice(start, end);

// ── 最小 hooks 运行时（支持函数组件、useState、useEffect deps、事件回调）──
const hooks = [];
let hookIdx = 0;
let pendingEffects = [];
let stateDirty = false;
const react = {
  createElement(type, props, ...children) { return { type, props: props || {}, children: children.flat().filter((c) => c !== null && c !== undefined && c !== false) }; },
  useState(init) {
    const i = hookIdx++;
    if (!(i in hooks)) hooks[i] = typeof init === "function" ? init() : init;
    return [hooks[i], (v) => { const nv = typeof v === "function" ? v(hooks[i]) : v; if (nv !== hooks[i]) { hooks[i] = nv; stateDirty = true; } }];
  },
  useEffect(fn, deps) {
    const i = hookIdx++;
    const prev = hooks[i];
    const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((d, j) => d !== prev.deps[j]);
    if (changed) { hooks[i] = { deps: deps || null }; pendingEffects.push(fn); }
  },
};
const makeComp = new Function("react", compSrc + "\nreturn SubagentModelSection;");
const SubagentModelSection = makeComp(react);

function render(saved, setConfigField) {
  const props = { useStore: (sel) => sel({ subagentModel: saved }), setConfigField, descStyle: {} };
  let tree = null;
  for (let round = 0; round < 6; round++) {
    hookIdx = 0; pendingEffects = []; stateDirty = false;
    tree = SubagentModelSection(props);
    const fns = pendingEffects; pendingEffects = [];
    for (const fn of fns) fn();
    if (!stateDirty) break;
  }
  return tree;
}
function findAll(node, pred, out) {
  out = out || [];
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { for (const n of node) findAll(n, pred, out); return out; }
  if (pred(node)) out.push(node);
  if (node.children) findAll(node.children, pred, out);
  return out;
}
const textOf = (node) => {
  if (node == null) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node.children) return node.children.map(textOf).join("");
  return "";
};
const byAria = (tree, label) => findAll(tree, (n) => n.type === "input" && n.props["aria-label"] === label)[0];
const buttonByText = (tree, part) => findAll(tree, (n) => n.type === "button" && textOf(n).indexOf(part) >= 0)[0];
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

// ═══════════════════ U1：默认空路由渲染 ═══════════════════
{
  hooks.length = 0;
  const calls = [];
  let tree = render({ provider: "", model: "", reasoningEffort: "" }, (f, v) => { calls.push([f, v]); return Promise.resolve({ ok: true }); });
  ok(!!byAria(tree, "子代理 Provider") && !!byAria(tree, "子代理 Model") && !!byAria(tree, "推理强度（可空）"), "U1 三个输入框（Provider/Model/推理强度）均已渲染");
  ok(textOf(tree).indexOf("检查点写入、合并维护、压缩、自动整合（dream）") >= 0, "U2 说明文案点明覆盖的记忆子代理类型");
  ok(textOf(tree).indexOf("当前生效：跟随当前对话默认") >= 0, "U3 默认状态显示：当前生效：跟随当前对话默认");
  const clearBtn = buttonByText(tree, "清空");
  ok(!!clearBtn && clearBtn.props.disabled === true, "U4 默认状态清空按钮 disabled");
  ok(byAria(tree, "子代理 Provider").props.value === "" && byAria(tree, "子代理 Model").props.value === "" && byAria(tree, "推理强度（可空）").props.value === "", "U5 默认输入框为空");
}

// ═══════════════════ U2：填写并保存 → 整对象提交 + 成功提示 ═══════════════════
{
  hooks.length = 0;
  const calls = [];
  const setField = (f, v) => { calls.push([f, v]); return Promise.resolve({ ok: true }); };
  let tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  byAria(tree, "子代理 Provider").props.onChange({ target: { value: " opencode-go " } });
  tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  byAria(tree, "子代理 Model").props.onChange({ target: { value: " glm-5.3 " } });
  tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  byAria(tree, "推理强度（可空）").props.onChange({ target: { value: "  " } });
  tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  const saveBtn = buttonByText(tree, "保存模型路由");
  ok(!!saveBtn && saveBtn.props.disabled === false, "U6 填写后保存按钮可点", saveBtn && ("disabled=" + saveBtn.props.disabled));
  saveBtn.props.onClick();
  await flush();
  ok(calls.length === 1 && calls[0][0] === "subagentModel" && JSON.stringify(calls[0][1]) === JSON.stringify({ provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" }), "U7 ★ 点击保存提交 subagentModel 整对象（trim 后；空 effort 保留空串）", JSON.stringify(calls));
  tree = render({ provider: "opencode-go", model: "glm-5.3", reasoningEffort: "" }, setField);
  ok(textOf(tree).indexOf("已保存，下一次记忆子代理启动起生效") >= 0, "U8 成功提示渲染");
  ok(textOf(tree).indexOf("当前生效：opencode-go / glm-5.3") >= 0, "U9 保存后生效状态回显新路由");
}

// ═══════════════════ U3：半配置拦截（不发请求）+ 错误显示 ═══════════════════
{
  hooks.length = 0;
  const calls = [];
  const setField = (f, v) => { calls.push([f, v]); return Promise.resolve({ ok: true }); };
  let tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  byAria(tree, "子代理 Provider").props.onChange({ target: { value: "opencode-go" } });
  tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  buttonByText(tree, "保存模型路由").props.onClick();
  await flush();
  tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  const alerts = findAll(tree, (n) => n.props && n.props.role === "alert").map(textOf).join("\n");
  ok(calls.length === 0, "U10 仅填 Provider 未填 Model：不调用 setConfigField（不产生半截配置）", "calls=" + calls.length);
  ok(alerts.indexOf("成对") >= 0, "U11 错误提示：Provider 与 Model 必须成对填写", alerts.slice(0, 90));
  // 仅填 Model 同样拦截
  hooks.length = 0;
  const calls2 = [];
  const setField2 = (f, v) => { calls2.push([f, v]); return Promise.resolve({ ok: true }); };
  tree = render({ provider: "", model: "", reasoningEffort: "" }, setField2);
  byAria(tree, "子代理 Model").props.onChange({ target: { value: "glm-5.3" } });
  tree = render({ provider: "", model: "", reasoningEffort: "" }, setField2);
  buttonByText(tree, "保存模型路由").props.onClick();
  await flush();
  ok(calls2.length === 0, "U12 仅填 Model 未填 Provider：同样不提交", "calls=" + calls2.length);
}

// ═══════════════════ U4：已配置路由回显 + 清空 ═══════════════════
{
  hooks.length = 0;
  const calls = [];
  const setField = (f, v) => { calls.push([f, v]); return Promise.resolve({ ok: true }); };
  const saved = { provider: "deepseek", model: "deepseek-chat", reasoningEffort: "high" };
  let tree = render(saved, setField);
  ok(textOf(tree).indexOf("当前生效：deepseek / deepseek-chat · 推理强度 high") >= 0, "U13 已配置状态回显 provider/model/effort");
  const clearBtn = buttonByText(tree, "清空");
  ok(!!clearBtn && clearBtn.props.disabled === false, "U14 已配置时清空按钮可用");
  clearBtn.props.onClick();
  await flush();
  ok(calls.length === 1 && JSON.stringify(calls[0][1]) === JSON.stringify({ provider: "", model: "", reasoningEffort: "" }), "U15 ★ 清空提交空路由（恢复跟随当前对话）", JSON.stringify(calls));
}

// ═══════════════════ U5：宿主拒绝时显示错误（含服务端 message） ═══════════════════
{
  hooks.length = 0;
  const setField = () => Promise.resolve({ ok: false, error: "子代理模型路由校验失败：LLM_PROVIDER_NOT_FOUND" });
  let tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  byAria(tree, "子代理 Provider").props.onChange({ target: { value: "bad-provider" } });
  tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  byAria(tree, "子代理 Model").props.onChange({ target: { value: "x" } });
  tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  buttonByText(tree, "保存模型路由").props.onClick();
  await flush();
  tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  const alerts = findAll(tree, (n) => n.props && n.props.role === "alert").map(textOf).join("\n");
  ok(alerts.indexOf("保存失败：子代理模型路由校验失败：LLM_PROVIDER_NOT_FOUND") >= 0, "U16 宿主 400 时展示保存失败与服务端原因", alerts.slice(0, 120));
}

// ═══════════════════ U6：清空全空输入点保存 = 提交空路由（恢复默认） ═══════════════════
{
  hooks.length = 0;
  const calls = [];
  const setField = (f, v) => { calls.push([f, v]); return Promise.resolve({ ok: true }); };
  let tree = render({ provider: "", model: "", reasoningEffort: "" }, setField);
  buttonByText(tree, "保存模型路由").props.onClick();
  await flush();
  ok(calls.length === 1 && JSON.stringify(calls[0][1]) === JSON.stringify({ provider: "", model: "", reasoningEffort: "" }), "U17 三项全空点保存 = 提交空路由（清空语义）", JSON.stringify(calls));
}

console.log(`\n子代理模型设置 UI 验收：PASS ${pass} / FAIL ${fail}`);
process.exit(fail ? 1 : 0);
