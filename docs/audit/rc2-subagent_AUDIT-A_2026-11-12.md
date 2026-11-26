# CRA 审计 A · 4.5.18 rc.2 子代理适配（调用链 / 竞态 / 边界 / 护栏）

> 审计员：rc2-audit-a（独立只读）。日期：2026-11-12。
> 待审方案：`docs/方案-4.5.18-rc2子代理适配与队友语义.md`（**v2**：C 项纯复用 `isPluginSubagent`、无新 flag、无新测试文件）。
> 基线：4.5.17（工作副本 + 4 profile 部署 sha16 `206241B7E0A20CD6`）。
> 宿主：桌面 App **0.2.2-rc.2**（`dsh --version` 0.2.1-rc.5 是全局 CLI 旧装）。
> 只读约束：未改代码/未构建/未部署/未写记忆库；实测脚本 `_tmp-find-callers.mjs`、`_tmp-cmp-asar.mjs` 已删除（见 §7）。

---

## 0. 结论摘要

**方案 A 的主方向对（必须适配 rc.2 的 spec），但「只把 parent 提升到 spec 顶层」不足以免除故障 —— 阻塞级 2 条、重要级 5 条、中低级 6 条。**

| 级别 | 编号 | 一句话 |
|---|---|---|
| **阻塞** | **B1** | rc.2 的 `startActivation(spec)` 是**扁平 spec**：`prompt`/`maxDepth`/`agentPreset`/`outputSchema`/`agentOptions` 全在**顶层**。只加 `spec.parent` ⇒ parent 校验过，但 `spec.prompt` 仍 undefined ⇒ **下一跳仍失败**（或提交空 prompt）。必须把整个 `req` 摊平。 |
| **阻塞** | **B2** | 0.2.1 与 0.2.2 的 spec 形状**不同**（0.2.1=nested `spec.request.*`；0.2.2=flat）。「双写 parent」只覆盖 1 个字段；要双版本兼容必须**按形状分支 + 探测缓存**。本机无法运行 0.2.1（桌面已 0.2.2）⇒ 该项只能静态论证，标未验证。 |
| 重要 | B3 | `agentPreset` 在 rc.2 必须放 spec 顶层；现嵌套 ⇒ 4.5.17 的 P4-A 精简在 rc.2 **静默失效**（不报错）。 |
| 重要 | B4 | `run.id` 为空 ⇒ `markPluginSubagent("")` 静默 no-op ⇒ 插件子代理漏登记 ⇒ 方案 v2 的 C 项会把它当普通子代理**放行写笔记**。**必须加 fail-closed 护栏**（回答 Lead 提问）。 |
| 重要 | B5 | preset fallback 的 catch 过宽：协议错误也当「preset 挂载失败」→ 去 preset 重试 → 再失败 ⇒ 每次触发 2 次失败 spawn + 2 条误导 warn。 |
| 重要 | B6 | dream 的 `spawnIntegrate` catch 只 `cwarn`，**不写 monitor / 不写 `.integrate.json` progress/lastFailAt** ⇒ 今天 19:37 的失败在持久层无痕，自动重试链可能不触发。方案 A-G3 只覆盖 compactOnce catch。 |
| 重要 | B7 | registry 登记在 spawn 返回后；子代理已启动 ⇒ 登记前窗口内调用 `memory_note` 会被 C 项放行（窗口极小，需记录/可加第二判据）。 |
| 中 | B8 | `MAX_PLUGIN_SIDS=200` LRU（#2117）⇒ 插件子代理频繁时旧 sid 被淘汰后会被误判普通子代理（C 项下可写笔记）。 |
| 中 | B9 | C 项无 flag、默认放行所有非插件子代理（含 task-implement / workflow / 其它插件 spawn）⇒ note 主题膨胀；回滚只能改代码。 |
| 中低 | B10-B15 | AGENTS 手术/模板、判定可靠性、测试并入可行性、工具面细节等，见 §5。 |

---

## 1. 表 1 · 调用链与语义（含可疑点）

### 1.1 关键函数与调用点

| 函数 | 定义 | 调用点 | 语义 |
|---|---|---|---|
| `startSubagentCompat(s, opts)` | `index.js#15148` | `#15214`（带 preset 首试）、`#15225`（去 preset 重试）——均在 `compactOnce`；`#22155`（dream `spawnIntegrate`） | 0.1.x → `s.start("spawn", opts)`；0.2.x → `s.startActivation({provider,label,request,signal,delivery})`（**nested 形状**，见 §2.1） |
| `subagentsHasStart(s)` | `#15145` | `#15761`（合并维护）、`#16150`（意图检查点）、`#21885`（dream） | 双协议守卫（start / startActivation） |
| `pickSpawnParent(preferred, sessionId)` | `#14216` | `#15188`（compactOnce）、`#21894`/`#21900`（dream） | 返回 **live agent**；`isArchivedAgent` 过滤；无 live 时返回 null |
| `isPluginSubagent(sid)` | `#2123` | `#14261`（`hintKindOf`）、`#18927`（提醒 kind 闸）、`#23337`（命令回传闸） | 读内存 Set `PLUGIN_SUBAGENT_SIDS`（#2116），`markPluginSubagent` 写入（#2118） |
| `isTopLevelSession(agent)` | `#14246` | `memory_note` 闸 `#20470`、`hintKindOf` `#14260`、注入/提醒多处 | `session.header.origin === 'subagent'` ⇒ 非顶层 |

### 1.2 四条链路 → 实际只有 **2 个 spawn 点**（重要收敛点）

| 链路 | 入口 | spawn 路径 | 失败表现（实测日志） |
|---|---|---|---|
| 压缩子代理（P3 阈值触发） | `p3` 阈值 | `compactOnce` → `startSubagentCompat`（`#15214/#15225`） | 「压缩子代理失败 … reading 'id'」 |
| 意图检查点 | compaction | 同上 | 「意图检查点：子代理无输出，跳过」 |
| 合并维护 | maint | 同上 | 「合并维护：子代理无输出」 |
| dream 整合 | `spawnIntegrate` | `startSubagentCompat`（`#22155`） | 「自动整合启动失败: … reading 'id'」 |

⇒ **修好 `startSubagentCompat` + dream 起点 catch，即覆盖全部四条链路**（方案 A 的落点正确）。

### 1.3 异常路径与 catch（关键：异常被吞）

- `compactOnce` catch（`#15240` 附近）：`cwarn("压缩子代理失败…")` + `if (e.__maintFail) throw e` + `return null` ⇒ TypeError **被吞成 null**，上层只看到「无输出」。
- `spawnIntegrate` catch（`#22647-22651`）：`cwarn("自动整合启动失败")` + 清 `DREAM_TRACK`/`DREAM_LISTENER` + `return false` ⇒ **不写 monitor、不写 `.integrate.json`**。
- 可疑点①：**协议错误被误分类为业务失败**（preset 挂载失败 / 无输出），现场无法归因到「宿主 API 不匹配」。
- 可疑点②：`spawnIntegrate` 的失败不落持久层，而 dream 的 2 小时自动重试依赖 `lastFailAt`（见 §2.4）⇒ **失败后可能不重试，等到下一周期**。

---

## 2. 表 2 · 状态 / 时序竞态（风险等级 + 护栏）

### 2.1 【阻塞 B1】rc.2 spec 是扁平的 —— 方案只挪 parent 不够

**rc.2 实证**（`@deepseek-ai/dsh-subagent/lib/index.js`，从 `app.asar` 抽出，路径见 §7）：
```js
async startActivation(spec) {
  const provider = this.expectProvider(spec.provider);
  ...
  assertSubagentMaxDepth(spec.maxDepth);                 // ← 顶层 maxDepth
  this.assertCapabilities(provider, spec);               // ← 顶层 agentPreset/agentOptions/outputSchema/maxDepth
  if (this.ctx.get("agents")?.get(spec.parent.id) !== spec.parent) throw ...  // ← 顶层 parent
  if (spec.outputSchema !== void 0) ...
  const prepare = provider.prepareContinuable?.bind(provider);
  if (prepare !== void 0) return manager.startLocal(spec, ...);   // spawn provider 有 prepareContinuable ⇒ 走 local
  ...
}
```
`startLocalNamed` 内：`submitMaterialized(activation, spec.delivery !== "caller" ? withResultDeliveryGuidance(spec.prompt) : spec.prompt, ...)` ⇒ **prompt 读 `spec.prompt`（顶层）**。

**provider 实证**：`SpawnInProcessProvider`（rc.2 asar）：
```js
capabilities = { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true };
inheritsParentContext = false;
prepareContinuable() { return Promise.resolve({}); }
```
⇒ `spawn` provider **有** `prepareContinuable` ⇒ `startActivation` 走 **`startLocal`（不是 external）**。

**对照插件现状**（`#15159-15169`）：
```js
const h = await s.startActivation({ provider:"spawn", label, request: req, signal, delivery:"caller" });
```
⇒ 顶层只有 `provider/label/request/signal/delivery`；`parent`、`prompt`、`maxDepth`、`agentPreset` 全在 `req`（嵌套）。

**结论**：只把 `parent` 提到顶层后，`spec.parent.id` 通过，但 `spec.prompt === undefined` ⇒ `submitMaterialized(..., undefined, ...)` ⇒ **下一跳仍失败**（或提交空 prompt 的畸形子代理）。
**修法（阻塞护栏 A-G6）**：0.2.2 分支必须**摊平整个 req**：
```js
const { label, signal, parent, ...flat } = Object.assign({}, opts || {});
const h = await s.startActivation({
  provider: "spawn",
  ...(label !== undefined ? { label } : {}),
  ...(parent !== undefined ? { parent } : {}),
  ...(signal !== undefined ? { signal } : {}),
  delivery: "caller",
  ...flat,        // prompt / maxDepth / agentPreset / outputSchema / agentOptions / cwd / toolFilter…
});
```
（`toolFilter` 在 local 路径不消费 ⇒ 可原样带、被忽略；见 §6 未验证项。）

### 2.2 【阻塞 B2】0.2.1 vs 0.2.2 形状不同 ⇒ 必须按形状分支

**0.2.1-rc.5 实证**（全局 CLI：`D:\Node\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-subagent\package.json` version=`0.2.1-rc.5`）：
```js
async startActivation(spec) {
  ...
  assertSubagentMaxDepth(spec.request.maxDepth);            // ← 嵌套 request
  this.assertCapabilities(provider, { ...spec.request, signal: spec.signal });
  if (this.ctx.get("agents")?.get(spec.request.parent.id) !== spec.request.parent) throw ...
  if (spec.request.outputSchema !== void 0) ...
```
⇒ **0.2.1 = nested（`spec.request.*`）**，与插件现写法一致（所以 4.5.17 在 11-11 能跑）；**0.2.2 = flat**。

**影响**：方案的「parent 双写」只解决 parent 一个字段；若同时摊平其余字段（A-G6），则 0.2.1 会因 `spec.request` 缺失而 TypeError（`reading 'maxDepth'`）。**双版本兼容必须形状分支**：
- 探测：先按 flat 调；catch 到 `Cannot read properties of undefined (reading 'maxDepth'/'parent'/'outputSchema')` ⇒ 记 `_activationShape="nested"`（模块级缓存，一次）→ 按 nested 重试；
- 或按宿主版本（**插件内未发现宿主版本服务**：grep `hostVersion|dshVersion|appVersion` 无有效命中 ⇒ 需新增探测）；
- 若决定**放弃 0.2.1**（桌面已 0.2.2）：删 nested 分支并在 CHANGELOG 声明 —— 但注意**全局 CLI 仍是 0.2.1-rc.5**，同插件若在 CLI 宿主跑会坏。
- **本机无法运行 0.2.1 验证**（桌面 0.2.2；`app.asar.bak-reveal-20261112100237` 也是 0.2.2，Lead 已确认）⇒ 该项标**未验证**，只能静态论证 + 探测兜底。

### 2.3 【重要 B3】`agentPreset` 位置错误 ⇒ P4-A 静默失效
rc.2：`assertCapabilities(provider, spec)` 读 `spec.agentPreset`；`startLocalNamed` 的 `composition: { agentPreset: spec.agentPreset }` 也读顶层。插件把 preset 放 `req` ⇒ **rc.2 下被忽略且不报错** ⇒ 4.5.17 的「精简 preset 收窄工具面」静默失效（子代理回到全工具面，token 成本回升）。摊平后自动修复；需在 CHANGELOG 说明「rc.2 下 preset 恢复生效」。

### 2.4 【重要 B6】dream 起点失败无持久留痕
`spawnIntegrate` catch（`#22647`）只 `cwarn` + 清内存占位。今天实测：19:37 自动整合失败，但 `.integrate.json` 的 `lastSuccessAt` 仍=11-11 21:37、`progress.status=done`（上轮残留）⇒ **持久层看不到失败**；若自动重试依赖 `lastFailAt`（代码中 dream 失败会写 `lastFailAt` → 2h 重试），则**起点失败不会触发重试**。
**护栏 A-G3′**：dream 起点 catch 也要 `monitorEvent("dream","spawn-failed …")` + `dreamProgressPatch({status:"failed", reason, lastFailAt})`；compactOnce catch 同样补 monitor。

### 2.5 【重要 B4】`run.id` 为空 ⇒ registry 静默 no-op（回答 Lead 提问）
- `startSubagentCompat` 映射：`id: (h && h.childId) || ""`（`#15170-15174`）；rc.2 `receipt()` 返回 `{childId, name, result, dispose}` ⇒ 正常有值，但**异常/协议不匹配/未来 API 变更时可能为空**。
- `markPluginSubagent("")`：`#2119 if (!sid) return` ⇒ **静默 no-op**。
- 后果（方案 v2 的 C 项）：插件子代理未登记 ⇒ `isPluginSubagent(sid)=false` ⇒ **被当普通子代理放行写笔记** + 拿到 B/C/D 提醒（`hintKindOf` 返回 'normal'）+ 命令回传放行。同时 `raceSubagentDead(run.id, run.result, …)` 以空 id 运行、`guardRegister("", …)` 也退化。
- **必须加护栏（A-G8，fail-closed）**：`if (!run || !run.id) { cwarn + monitorEvent("spawn","no-child-id …"); return null/throw }`，禁止继续用空 id 登记/await/guard。理由：空 id 下**所有下游身份语义都不可靠**，宁可让本轮 spawn 失败（走既有失败/重试链），也不能让插件子代理被误判成普通子代理。

### 2.6 【重要 B5】preset fallback 顺序放大失败
`#15212-15227`：先带 preset 起 → catch 任何异常 → 记「preset 挂载失败」→ 去 preset 再起。今天实测：协议 TypeError 被误标成 preset 失败，**每次触发 2 次失败 spawn + 2 条 warn**，掩盖真实原因。
**护栏 A-G9**：catch 内先分类——仅 `preset/UNSUPPORTED_CAPABILITY/agent preset` 相关才回退；`TypeError`/`UNAUTHORIZED`/`exact live parent` 等协议错误直接上抛到链路失败处理（不二次 spawn），并 `monitorEvent("spawn","protocol-mismatch …")`。

### 2.7 【中 B7】登记前窗口
`markPluginSubagent(run.id)` 在 `await startSubagentCompat` 返回后执行（`#15226`/`#22170`）；rc.2 local 路径 spawn 即提交首轮（`submitMaterialized`），子代理可能在登记前开始执行 ⇒ 其首个 `memory_note` 调用在窗口内会被 C 项放行。窗口 ≈ 模型首轮往返（数百 ms），概率低。
**护栏 A-G12**：note 闸增加第二判据（**不加状态**）——`session` 的 label/名字前缀 `dsh-memory-`（spawn 点 label 已带该前缀，`#15189`/`#22156`）或父会话上下文判定；至少 `monitorEvent("note","from-subagent-unregistered …")` 观测。

### 2.8 【中 B8】LRU 淘汰
`MAX_PLUGIN_SIDS = 200`（`#2117`）；插件子代理频繁（P3 压缩 + intent + maint + dream，正常每天数十个）⇒ 1~2 周内早期 sid 被淘汰；若该 sid 的**长任务子代理仍在运行**，C 项下会被误判普通子代理（可写笔记）。
**护栏 A-G11**：上限提到 ≥1000（内存开销可忽略）或改用 label 前缀双判（与 B7 同一护栏）。

### 2.9 【中 B9】C 项无 flag 的行为面
- 放行范围 = **所有非插件子代理**（含 `task-implement`、workflow worker、**其它插件** spawn 的子代理，如 `dsh-creation-recommendations` 的 `spawn` 调用）⇒ note 主题增量、dream 候选膨胀。
- 回滚 = 代码回退（方案 v2 已声明）。
- **护栏 A-G13**：CHANGELOG 明写「行为变化 + 回滚方式 + 观察指标（note 主题周增量 / monitor `note from-subagent` 计数）」；`monitorEvent` 计数（C-G3 已列）必须落地，否则无法评估噪音。

---

## 3. 表 3 · 边界场景（会发生什么 + 兜底）

| # | 边界 | 会发生什么 | 兜底 / 护栏 |
|---|---|---|---|
| 3.1 | 无 live parent | `pickSpawnParent` 返回 null → 跳过 + monitor（已有） | 保持；dream 30s 重试一次（`#21899`） |
| 3.2 | 已归档 parent | `pickSpawnParent` 过滤；但 pick 后到 startActivation 之间 parent 被归档 ⇒ rc.2 `UNAUTHORIZED` | A-G9/A-G10：识别 UNAUTHORIZED → monitor + 本轮放弃，**不**重试 preset |
| 3.3 | 并发 spawn | 多个触发同时 spawn；无 name 冲突（插件不传 name）；失败时日志放大 | 保持；A-G9 后失败不再 ×2 |
| 3.4 | 连续失败 | 今天实测 30s 一轮（P3 阈值 + intent 重试队列 + dream 2h）；preset fallback 使每轮 ×2 | A-G9；intent/maint 既有退避不变 |
| 3.5 | 宿主版本混杂 | 0.2.1 nested / 0.2.2 flat；0.1.x 无 startActivation | A-G1′ 形状分支 + 探测缓存；0.1.x 老路不动（A-G5） |
| 3.6 | 重启后 registry 空 | 内存 Set 丢失；在途子代理随宿主终止（风险低） | 记录；A-G8 空 id fail-closed |
| 3.7 | flag 关闭 | C 项无 flag（v2） | 回滚=代码回退（A-G13） |
| 3.8 | 插件子代理判定漏点 | ①run.id 空（B4）②LRU 淘汰（B8）③登记前窗口（B7）④其它插件 spawn 的子代理不算「插件子代理」 | A-G8 / A-G11 / A-G12；④记录为可接受（非本插件子代理） |
| 3.9 | `delivery:"caller"` | rc.2 `startExternal` 对 caller+name 有限制，但 spawn 走 local 路径；`delivery:"caller"` 仍有效（`startLocalNamed` 用 `spec.delivery`） | 不变（A-G5） |
| 3.10 | 返回结构 | rc.2 `receipt()` = `{childId, name, result: promise, dispose}` ⇒ 插件映射 `id/result/dispose` **仍正确** | 不变；A-G8 补空值检查 |
| 3.11 | `maxDepth:2` | rc.2 `assertSubagentMaxDepth(spec.maxDepth)` 顶层校验；摊平后 OK | A-G6 |
| 3.12 | `toolFilter` | rc.2 local 路径不消费（spawn provider `prepareContinuable()` 忽略参数；prompt 用 spec.prompt）⇒ 被忽略、不报错 | 记录；若未来宿主改 external 需重验 |

---

## 4. 护栏清单（必须加的 N 条）

> 阻塞 = 不加不许合入。方案原有 A-G1~A-G5 保留/改写，新增 A-G6~A-G14。

| # | 级别 | 护栏 | 落点 |
|---|---|---|---|
| **A-G1′** | 阻塞（改写 A-G1） | **形状分支**：0.2.2 用 flat、0.2.1 用 nested；**探测一次并缓存**（flat 失败且错误形如 `reading 'maxDepth'/'parent'` ⇒ 切 nested）；探测结果写 monitor（`spawn shape=flat/nested`） | `startSubagentCompat` #15148 |
| **A-G6** | 阻塞（新） | **摊平整个 req**（prompt/maxDepth/agentPreset/outputSchema/agentOptions/cwd…），不只 parent；label/signal/delivery 保持顶层 | 同上 |
| **A-G7** | 阻塞（新） | 0.2.1 兼容**本机不可验证** ⇒ 探测失败/两形状都失败时：`monitorEvent("spawn","shape-unknown …")` + cwarn 带宿主版本线索；不得静默 | 同上 |
| A-G2 | 保留 | parent 必须来自 `pickSpawnParent` 的 live agent；不改 `pickSpawnParent`；`isArchivedAgent` 过滤保持 | #14216 不动 |
| **A-G3′** | 重要（扩展 A-G3） | 失败可观测**覆盖 dream 起点**：compactOnce catch 与 `spawnIntegrate` catch 都 `monitorEvent`；dream 补 `progress.status=failed/lastFailAt` | #15240 / #22647 |
| A-G4 | 保留（补充） | 注释更新补 **rc.2 flat spec 全貌**（不只 parent），并记录 0.2.1 nested 对照 | #15131 注释 |
| A-G5 | 保留 | 不动 `subagentsHasStart` / 0.1.x `start()` 老路 | — |
| **A-G8** | 重要（新） | **`run.id` 空 ⇒ fail-closed**：cwarn + monitorEvent + 视为 spawn 失败（return null/throw）；禁止 `markPluginSubagent("")`/空 id await/guard | #15170 / #15226 / #22170 |
| **A-G9** | 重要（新） | preset fallback 只对 preset 相关错误回退；协议错误直接上抛 + `protocol-mismatch` 留痕（不再二次 spawn） | #15212-15227 |
| **A-G10** | 中（新） | `UNAUTHORIZED` / `exact live parent` 识别 → monitor + 本轮放弃（不重试） | 同上 |
| **A-G11** | 中（新） | `MAX_PLUGIN_SIDS` 200 → ≥1000（或 label 前缀双判） | #2117 |
| **A-G12** | 中（新） | 登记前窗口：note 闸第二判据（label 前缀 `dsh-memory-` / 父会话）或 monitor 观测 | #20470 |
| **A-G13** | 中（新） | C 项无 flag ⇒ CHANGELOG 写明行为变化/回滚/观察指标；monitor `note from-subagent` 计数必落地 | CHANGELOG / #20470 |
| **A-G14** | 中（新，测试并入） | `_test-fixed-removed.mjs` A 组补：flat spec 顶层含 prompt/parent/agentPreset、nested 分支存在、空 id fail-closed、preset catch 分类；`test/_memory-note-selftest.mjs` 补三态（top 放行 / normal 子代理放行 / plugin 子代理拒，用已导出 `__markPluginSubagent` #10015 造态） | 两个既有测试文件 |

---

## 5. 方案 v2 各节评估

| 方案节 | 评估 |
|---|---|
| §1A（parent 提升 + A-G1~A-G5） | **不足**（B1/B2）：需升级为「形状分支 + 整 req 摊平」；A-G3 需覆盖 dream 起点；A-G5 正确。 |
| §1B（AGENTS 模板 + 本机手术） | 可行。`~/.dsh/AGENTS.md` 单一文件、4 profile 共用 ⇒ 一处改全生效；`install.ps1#1063` 对被改文件「保留不动」⇒ 不会被覆盖回旧模板；新装用户走模板。改动破一次前缀缓存（一次性，方案已列）。 |
| §1C（纯复用 `isPluginSubagent`、无 flag） | 可行但需 A-G8（空 id）/A-G11（LRU）/A-G12（登记前窗口）/A-G13（行为面）。`isPluginSubagent` 覆盖**本插件**全部 spawn 点（compactOnce + dream 两处）✓；**不覆盖**其它插件 spawn 的子代理（按 C 项语义会被放行，属可接受但需记录）。 |
| §2（明确不改） | `isTopLevelSession`/`hintKindOf` 不改是合理的：rc.2 `childSessionMeta` 写 `origin:"subagent"`，队友被正确识别为非顶层。 |
| §3（兼容与回滚） | 三态兼容描述**过于乐观**：0.2.1 分支本机不可验证（标未验证）；回滚可行。 |
| §4（验收判据） | 判据 1-5、7 可执行；判据 6（不新增测试文件）**可行**（见 A-G14）；建议补：**判据 8**「`.integrate.json` 失败轮必须出现 `progress.status=failed`/`lastFailAt`（防 B6 复发）」；**判据 9**「日志出现 `spawn shape=flat` 一次（形状探测留痕）」。 |
| §6（待审计重点） | 本报告已逐项回答；`name` 非必填（rc.2 `reserveName(parent, spec.name)` 允许 undefined）；`childId` 非必填（传了才要求 continuable）；`maxDepth` 可选但会校验；`outputSchema` 可选。 |

---

## 6. 影响面结论

| 面 | 波及？ | 依据 |
|---|---|---|
| 核心记忆读写/检索 | 否 | spawn 适配只影响子代理创建 |
| 压缩子代理/意图检查点/合并维护/dream | **是（修复目标）** | 2 个 spawn 点 + 1 个 dream catch |
| 启动 | 否 | 惰性 |
| 性能 | 否（preset 恢复后 token 面改善） | — |
| 数据一致性 | **是（账本/进度层）** | `.integrate.json` progress/lastFailAt 新增失败留痕；C 项新增子代理笔记主题 |
| 产出物（G-9） | `.integrate.json`（变：失败留痕）、`.deposit-watch.json`（变：4.5.16 首跑 v2）、`~/.dsh/AGENTS.md`（变：人工手术）、记忆库（变：C 项子代理笔记）、报告文本（变） | 见各节 |

## 7. 诚实记录缺口

- **未验证 0.2.1 运行路径**：桌面宿主已 0.2.2；全局 CLI 0.2.1-rc.5 源码可读（`D:\Node\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-subagent`）但插件跑在桌面宿主 ⇒ 形状分支的 0.2.1 侧仅静态论证。
- **未实测 `toolFilter` 在 rc.2 的行为**：仅从源码推断 local 路径不消费（spawn provider `prepareContinuable()` 忽略入参）；因当前 spawn 起不来，无法运行验证。
- **未跑真实 dream/压缩轮**（审计只读，不改代码）。
- **未读** `index.js` 其余约 2.3 万行（dream settle 其余段、P2.5、面板、迁移链），只核了与 spawn/identity/note 闸相关段落。
- 临时脚本 `_tmp-find-callers.mjs`、`_tmp-cmp-asar.mjs` 已删除；未改动仓库任何文件（仅本报告）。
- rc.2 源码来源：`C:\Users\Starry\AppData\Local\Temp\asar-team-dump\dsh-subagent-lib.js`（从 `app.asar` 抽出，`@deepseek-ai/dsh-subagent/lib/index.js` 全文）。
