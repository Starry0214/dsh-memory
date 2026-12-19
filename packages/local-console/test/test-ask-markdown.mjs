// 验证 exe / 本地控制台「AI 归纳回答」的 Markdown 渲染（离线、无外部依赖、XSS 安全）。
// 运行：node packages/local-console/test/test-ask-markdown.mjs
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.resolve(HERE, "..", "ui", "index.html");
const html = fs.readFileSync(htmlPath, "utf8");

// 1) 整段内联脚本语法检查（确保渲染器接入未破坏 UI 脚本）
const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
assert.ok(scriptMatch, "index.html 应包含内联控制台脚本");
new vm.Script(scriptMatch[1], { filename: "local-console-inline.js" });

// 2) 提取渲染器区块并在隔离沙箱中求值
const start = html.indexOf("// [md-renderer:start]");
const end = html.indexOf("// [md-renderer:end]");
assert.ok(start > 0 && end > start, "渲染器区块标记应存在");
const block = html.slice(start, end);
const sandbox = {};
vm.runInNewContext(block + "; this.renderMarkdown = renderMarkdown; this.esc = esc;", sandbox, { filename: "md-renderer.js" });
const md = sandbox.renderMarkdown;

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log("PASS  " + name);
  } catch (err) {
    failed += 1;
    console.error("FAIL  " + name);
    console.error(err && err.stack ? err.stack : err);
  }
}

// 3) 与用户截图同形的真实模型输出
const sample = [
  "## 结论",
  "",
  "在**电脑的终端**（不要先进 `adb shell`）中执行：",
  "",
  "```bat",
  "adb shell dumpsys media.camera > media_camera_15u.txt",
  "```",
  "",
  "## 执行要点",
  "",
  "1. **不要先输入 `adb shell` 再敲这条命令。** `>` 会被手机上的 sh 解析。",
  "2. **先确认设备已连接**：`adb devices`。",
  "3. 文件不会落到手机里。",
  "",
  "```powershell",
  "adb shell dumpsys media.camera | Out-File -Encoding utf8 media_camera_15u.txt",
  "```",
].join("\n");
const out = md(sample);

check("标题：## 渲染为 h2 且不再出现原始井号", () => {
  assert.match(out, /<h2 class="md-h md-h2">结论<\/h2>/);
  assert.match(out, /<h2 class="md-h md-h2">执行要点<\/h2>/);
  assert.ok(!out.includes("## 结论"));
});
check("粗体 / 行内代码 / 中文标点保持正常", () => {
  assert.match(out, /<strong>电脑的终端<\/strong>/);
  assert.match(out, /<code>adb shell<\/code>/);
  assert.match(out, /<strong>不要先输入 <code>adb shell<\/code> 再敲这条命令。<\/strong>/);
});
check("围栏代码块：bat / powershell 高亮语言标注、内容原样保留", () => {
  assert.match(out, /<pre class="md-pre" data-lang="bat"><code>adb shell dumpsys media\.camera &gt; media_camera_15u\.txt<\/code><\/pre>/);
  assert.match(out, /data-lang="powershell"/);
  assert.ok(!out.includes("```"));
});
check("有序列表：三项 li，且内部粗体与 inline code 正常", () => {
  assert.match(out, /<ol><li><strong>不要先输入/);
  assert.ok(out.includes("<code>&gt;</code> 会被手机上的 sh 解析"));
  assert.ok(out.includes("<li><strong>先确认设备已连接</strong>：<code>adb devices</code>。</li>"));
  assert.ok(out.includes("<li>文件不会落到手机里。</li></ol>"));
});
check("代码块内不解析 Markdown（**x** / # / 反引号保持字面）", () => {
  const r = md(["```md", "**not bold** # h1 `x`", "<b>raw</b>", "```"].join("\n"));
  assert.ok(r.includes("<code>**not bold** # h1 `x`\n&lt;b&gt;raw&lt;/b&gt;</code>"));
  assert.ok(!r.includes("<strong>") && !r.includes("<h1") && !r.includes("<b>"));
});
check("RAW HTML 全部转义，不执行脚本或事件处理器", () => {
  const evil = "<img src=x onerror=alert(1)>\n\n<script>alert(2)</script>\n\n<svg/onload=alert(3)>";
  const r = md(evil);
  assert.ok(!/<img|<script|<svg/i.test(r), "不得输出可执行原始标签");
  assert.ok(r.includes("&lt;img src=x onerror=alert(1)&gt;"));
  assert.ok(r.includes("&lt;script&gt;alert(2)&lt;/script&gt;"));
});
check("危险链接协议（javascript:/data:）保留为纯文本，不生成 a 标签", () => {
  const r = md("[click](javascript:alert(1)) [d](data:text/html;base64,PHNjcmlwdD4=)");
  assert.ok(!r.includes("<a "));
  assert.ok(r.includes("[click](javascript:alert(1))"));
});
check("合法链接仅 http(s)/mailto，外链带 noopener；属性内引号被转义", () => {
  const r = md("[文档](https://example.com/a_b?x=1&y=2) 与 [信](mailto:a@b.c) 与 [坏](https://e.com/\" onmouseover=\"alert(1))");
  assert.ok(r.includes('<a href="https://example.com/a_b?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">文档</a>'));
  assert.ok(r.includes('<a href="mailto:a@b.c" target="_blank" rel="noopener noreferrer">信</a>'));
  assert.ok(!r.includes('onmouseover="'));
});
check("snake_case 标识符不被下划线斜体吞掉；正常斜体/删除线可用", () => {
  const r = md("文件名 media_camera_15u.txt 与 _italic_ 与 ~~old~~ 与 *em*");
  assert.ok(r.includes("media_camera_15u.txt"));
  assert.ok(r.includes("<em>italic</em>"));
  assert.ok(r.includes("<del>old</del>"));
  assert.ok(r.includes("<em>em</em>"));
  assert.ok(!r.includes("<em>camera</em>"));
});
check("表格：表头/对齐/行数据，单元格内 code 与竖线不破坏列", () => {
  const r = md(["| 命令 | 说明 |", "| --- | ---: |", "| `a|b` | 管道 |", "| **x** | [y](https://e.com) |"].join("\n"));
  assert.ok(r.includes("<table><thead><tr><th style=\"text-align:left\">命令</th><th style=\"text-align:right\">说明</th></tr></thead>"));
  assert.ok(r.includes("<td style=\"text-align:left\"><code>a|b</code></td><td style=\"text-align:right\">管道</td>"));
  assert.ok(r.includes("<td style=\"text-align:left\"><strong>x</strong></td>"));
  assert.ok(r.includes("<a href=\"https://e.com\""));
});
check("嵌套列表 + 松散列表 + 起始序号", () => {
  const r = md(["3. 父项", "   - 子项 A", "   - 子项 B", "4. 第二项", "", "   续行段落"].join("\n"));
  assert.ok(r.includes("<ol start=\"3\"><li>父项\n"));
  assert.ok(r.includes("<ul><li>子项 A</li><li>子项 B</li></ul>"));
  assert.ok(r.includes("<li><p>第二项</p>\n<p>续行段落</p></li></ol>"));
});
check("引用块 / 分隔线 / 未闭合围栏代码块", () => {
  const r = md(["> 注意 **重点**", ">", "> 第二段", "", "---", "", "```bash", "echo hi"].join("\n"));
  assert.ok(r.includes("<blockquote><p>注意 <strong>重点</strong></p>\n<p>第二段</p></blockquote>"));
  assert.ok(r.includes("<hr>"));
  assert.ok(r.includes("<pre class=\"md-pre\" data-lang=\"bash\"><code>echo hi</code></pre>"));
});
check("纯文本与单换行：段落 + br；空输入安全", () => {
  assert.equal(md("第一行\n第二行"), "<p>第一行<br>第二行</p>");
  assert.equal(md(""), "");
  assert.equal(md(null), "");
});
check("doAsk 接线：走 renderMarkdown，不再用 textContent 裸输出 answer", () => {
  assert.ok(html.includes('class="md-body"'), "回答容器应使用 md-body");
  assert.ok(html.includes("answerHtml = renderMarkdown(data.answer || \"\");"));
  assert.ok(html.includes("ansBody.innerHTML = thinkHtml + answerHtml;"));
  const askFn = /async function doAsk\(\)[\s\S]*?finally \{/.exec(html);
  assert.ok(askFn, "应定位到 doAsk 函数");
  assert.ok(!/ansBody\.textContent = data\.answer/.test(askFn[0]), "回答正文不得再以纯文本写入");
});

// 4) 运行时接线：在隔离沙箱里执行真实的 doAsk()，Mock /api/local/ask 的模型返回
const doAskSrc = /async function doAsk\(\) \{[\s\S]*?\n    \}\n/.exec(html);
assert.ok(doAskSrc, "应能提取完整的 doAsk 函数源码");
try {
  const els = {
    "#search-input": { value: "怎么导出 camera dumpsys" },
    "#btn-do-ask": { disabled: false, textContent: "AI 智能归纳" },
    "#ask-answer-card": { style: {} },
    "#ask-model-badge": { textContent: "" },
    "#ask-answer-body": { innerHTML: "", textContent: "" },
    "#ask-citations": { innerHTML: "" },
    "#search-output": { textContent: "" },
    "#search-latency": { textContent: "" },
  };
  const mock = {
    ok: true, model: "deepseek-flash", durMs: 1500,
    answer: "## 结论\n\n用**电脑终端**执行：\n\n```bat\nadb shell dumpsys media.camera > out.txt\n```\n\n- `>` 不要交给手机 sh\n- 文件保存在电脑",
    reasoning: "先确认 <script>alert(1)</script> 不进入 DOM",
    citations: [{ id: "T-0001", name: "ADB 相机导出" }],
    searchText: "snippet", searchQuery: "camera dumpsys",
  };
  const ui = {
    $: (sel) => els[sel],
    apiFetch: async () => ({ json: async () => mock }),
    renderMarkdown: md, esc: sandbox.esc,
    showToast: (m) => { throw new Error("unexpected toast: " + m); },
  };
  const ctx = vm.createContext(ui);
  vm.runInContext(doAskSrc[0] + "; this.doAsk = doAsk;", ctx, { filename: "doAsk.js" });
  await ctx.doAsk();
  const bodyHtml = els["#ask-answer-body"].innerHTML;
  assert.match(bodyHtml, /<h2 class="md-h md-h2">结论<\/h2>/);
  assert.match(bodyHtml, /<strong>电脑终端<\/strong>/);
  assert.match(bodyHtml, /<pre class="md-pre" data-lang="bat"><code>adb shell dumpsys media\.camera &gt; out\.txt<\/code><\/pre>/);
  assert.match(bodyHtml, /<ul><li><code>&gt;<\/code> 不要交给手机 sh<\/li><li>文件保存在电脑<\/li><\/ul>/);
  assert.ok(!bodyHtml.includes("## 结论") && !bodyHtml.includes("```"), "正文不应残留原始 Markdown 标记");
  assert.ok(bodyHtml.includes("查看思考过程") && !bodyHtml.includes("<script>alert(1)</script>"), "思考过程应保留且已转义");
  assert.equal(els["#ask-model-badge"].textContent, "deepseek-flash · 1.5s");
  assert.match(els["#ask-citations"].innerHTML, /参考 T-0001/);
  assert.equal(els["#btn-do-ask"].disabled, false);
  assert.equal(els["#search-output"].textContent, "snippet");
  passed += 1;
  console.log("PASS  doAsk 运行时：Mock 模型返回经 renderMarkdown 渲染后写入回答区");
} catch (err) {
  failed += 1;
  console.error("FAIL  doAsk 运行时渲染");
  console.error(err && err.stack ? err.stack : err);
}

console.log(`\nMarkdown renderer tests: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
