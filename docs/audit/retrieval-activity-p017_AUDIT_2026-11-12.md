# 4.5.17「检索积极性 P0 四条」独立变更风险审计（CRA）

- 审计员：p017-cra-auditor（独立、只读；未改源码/未构建/未部署）
- 日期：2026-11-12 ｜ 范围：工作区未提交的 4.5.17 改动（`[4.5.17` 标记 7 处，index.js + 3 个门）
- 不在范围：工作区并存的 4.5.16 undeposit-db 改动、`index.js.v3.0.1.frozen`、mem-writer-tools/
- 版本状态：`PLUGIN_VERSION`/`package.json`/`version.txt` 仍 **4.5.16**（行为已是 4.5.17，发布前三处必须同步）
- 方法：静态调用链全仓 grep + 6 个既有门复跑 + 3 个临时运行时探针（temp 目录，未落仓）+ 1 个因果实验（临时副本删 `_verifyNote`）
- 结论摘要：**阻断（Block）**——四条里 ②③④ 各有一处必须修，①可放行；详见 §结论

## 表 1 调用链与语义（含可疑点）

| # | 入口/符号 | 调用方（文件:行） | 语义 | 可疑点 |
|---|---|---|---|---|
| 1 | `memorySearchToolDef.execute` | 工具面 `compatTool` (index.js:20788)；run_code `tools.memory_search`；mem-writer `DEFAULT_KEEP=["memory_search"]` (mem-writer-tools:22)；测试夹具 | 模型侧检索；新增 `detail` 布尔（:20579） | **默认 brief 后 writer 子代理每主题只拿 1 行**（原 3 行）→ 检查点/整合质量风险（未测） |
| 2 | `MEMORY_SEARCH_EXEC` | `/memory-search` 命令 (index.js:23206)；自检 #2 (index.js:20946) | 命令层强制 `detail:true`（:20734） | 闭包在调用时取 `.execute` ⇒ 命中 S3+记账两层包装，命令层与 detail 路径**逐字节一致**（探针 3 证实） |
| 3 | `topicDbRenderSearch` | S3 包装 (index.js:20752)；perf 自测导出 `__topicdbRenderSearch` (index.js:13570) | 主题块渲染；新增 `{brief}`，**默认 false**（:8892） | 默认值保住了其他调用方；brief 分支 `hs.slice(0,1)` 取的是**主题内 ord 首行**而非最高分行（:8876 只按 ord push）→ 可能展示最旧/最不相关的一行 |
| 4 | `recallTextOf(sid)` | **仅 1 处**：recall handler (index.js:18819) | 返回 RT 文本（base 或 base+领域线索） | 传参正确（sid 同源于 `agent.session.id`，:18791）；`RECALL_TEST_HOOKS.text`（:23462）**不调用它**，只回 base ⇒ 门永远测不到带线索路径 |
| 5 | `LAST_HINT_DOMAIN_BY_SID` | 写：A handler (index.js:18616-18627)；读：recallTextOf (:18681) | per-sid 最近 A 类领域名 | 写用**原始 sid**、读用 `String(sid)`（类型不对称）；无 TTL/无 session 结束清理；A 在 `await next()` **之后**记录，recall 在 next() **之内**读取 ⇒ 线索**恒滞后 1 轮**，单回合会话永不出现 |
| 6 | `buildPostCompactRehydrate` head | 压缩重灌链 (index.js:16882-16888)；`__p4Hooks` | 新增 `_verifyNote`（66 字） | 挂在 `PLUGIN_CFG.rebuildLearnings` 上（语义耦合：关 learnings 就静默丢 verify 提示）；默认 `rebuildLearnings:true`（:7974）⇒ **默认路径 R2 head 恒 +66 字** |
| 7 | `memory_note` 返回 `note` | 仅模型消费（全仓无解析器；grep 证实无 `.note` 消费方） | 成功/重复两处追加「先 memory_search 查重」 | 每次 note 多 ~60 字；高频通道 ⇒ 可能诱发额外检索（成本，非故障） |
| 8 | 门 `_test-search-commands.mjs` | 根目录，**被 `.gitignore:30 /_*.mjs` 忽略**（未跟踪） | 新增 brief 接线静态断言 (:79-82) | 门不在版本控制内 ⇒ 不入 diff/发布包；Lead「git stash 验基线红」对 ignored 文件**无效**（stash 不会回退它） |

## 表 2 状态/并发竞态（风险等级 + 护栏）

| 项 | 事实 | 等级 | 护栏 |
|---|---|---|---|
| 多会话串用（Lead 自查①） | **已解决**：per-sid Map 隔离成立。探针（db 模式、5 字领域）：sid1 RT=180 含线索 / sid2 RT=168 无线索 | — | 保持；补写路径 `String(sid)` 归一 |
| 并发/线程 | 单线程事件循环 + 同步 Map 读写；A/recall 同处一个 apply 闭包；无 await 穿插在 Map 读写之间 | 低 | 无需锁 |
| LRU | `delete`+`set` 重插尾 + `size>200` 逐出（:18619-18625） | 低 | 已够 |
| 生命周期清理 | 无 `session/end` 清理、无 TTL ⇒ 条目存活至 LRU 逐出；线索一旦写入**整会话每轮重复**（A 每领域每会话只命中一次） | **中** | 加 TTL（10 轮/30 分钟）或 session 结束删键；否则任务切换后长期误导 |
| 线索时效 | 恒滞后 1 轮（A 在 next() 后写、recall 在 next() 内读）；单回合会话 0 次出现 | 中 | 文档化，或把写点前移到 A 的 next() 之前 |
| `_verifyNote` 与 flag | 与 `rebuildLearnings` 耦合；默认开 ⇒ 默认 R2 字节变化 | **中** | 独立 flag `verifyBeforeAct`；flag 关才逐字回 4.5.14 |
| R2 饱和 | 四段各卡满时四段块 6025→**6091**（+66）；learnings 仍在第一刀被砍、画像/项目/检查点未误砍（L4g/L4h 绿）⇒ **无功能回归**，但既有门 L4j 变红（见 §门） | 中 | 更新 L4j 对照实例（用「learnings 空但 flag 开」量四段块） |
| 前缀缓存 | 工具 description+schema 变化 ⇒ 升级后每会话首请求前缀缓存 miss 一次；RT/R2 在请求尾部，不入稳定前缀 | 低 | CHANGELOG 说明一次性成本 |

## 表 3 边界场景（会发生什么 + 兜底）

| 场景 | 会发生什么 | 兜底/判定 |
|---|---|---|
| **md 模式 + A 类命中** | RT **永远不带线索**：base=179，最小后缀 7 字 ⇒ 186>180 ⇒ `return base`。探针：A 已命中并记录领域，下一轮 RT=179、无「相关领域」 | **功能实质失效**（方案目标落空） |
| **db 模式 + 长领域名** | 仅领域名 ≤5 字时可达（168+7+L≤180）。探针：5 字「智检API」→RT=180 含线索；16 字长名 → 不出现 | 同上；阈值应写进注释/门 |
| brief + 长命中行（8 主题×~300 字） | 探针：brief 输出 **935 字**（截断注在 slice 之后追加 ⇒ 超 900）；头部声明「命中 8 个主题」但**仅约 4.5 个块可见、且不列被截主题 ID**；full=3635 也截断但可见主题更多 | **可发现性下降**（Lead 自查②成立，且比预估更差）；必须修 |
| brief + 主题 0 命中 | `topicDbRenderSearch` 返回 null ⇒ 回落 raw（md 1 行/文件 + brief 提示）；0 结果升级文案不变 | 行为正确 |
| brief + 包装异常 | `catch` 返回 raw（brief 的 md 结果），无二次异常 | 行为正确 |
| `detail` 参数形态 | `{detail:true}` 生效；**嵌套 `{query:{detail:true}}` / 数组位置参数 ⇒ `_detail=false` 静默降级 brief**（无提示） | 低危；应归一化 |
| `detail:"true"` 字符串 | 真值 ⇒ 全量（schema 声明 boolean，宽松无害） | 可接受 |
| 命令层全路径 | 空参数→命令自身用法回显（不走 EXEC）；正常→强制 detail；`MEMORY_SEARCH_EXEC(null)`→`{detail:true}` 仍走用法回显 | 已覆盖 |
| flag 关（recallPerTurn=false） | RT 不注入 ⇒ 线索不出现；R3 兜底文本无 verify 提示（不对称，非故障） | 可接受 |
| flag 关（rebuildLearnings=false） | `_verifyNote=""` ⇒ R2 文本 sha16=31fb4a9f50217a4e（H10 绿） | 回滚点有效 |
| 空库/子代理 | 子代理被三闸拦（A 也不跑）⇒ 不写 Map、不注入；空库 recallHasTarget=false | 行为正确 |
| 截断与 brief 提示互斥 | brief 提示在截断判断**之前**追加 ⇒ 超预算时提示被切掉，模型看不到「传 detail:true」 | 低危；提示应放在截断注里 |

## 必查 8 项（逐项结论）

1. **调用链**：见表 1。反直觉用法 2 处：writer 子代理依赖 memory_search（brief 后信息量降为 1/3）；`RECALL_TEST_HOOKS.text` 绕过 `recallTextOf`（门盲区）。
2. **状态交互**：per-sid 隔离成立（探针实证）；遗留风险＝无 TTL/无清理 + 1 轮滞后 + 写读 sid 类型不对称。
3. **线程/锁**：无锁 Map 在单线程事件循环下安全（无 await 穿插）；无死锁面。
4. **正确性**：brief 影响检索质量（首行非最高分行、主题被静默截断、截断不列 ID）；detail 嵌套形态误读；命令层强制 detail 覆盖全部真实命令路径（探针 3：CMD≡detail）。
5. **边界**：见表 3。raw 回落路径**也是 brief**（md 1 行/文件）——语义一致，但「raw=改动前行为」的假设不再成立，需在文档/门里写明。
6. **方案对比**（≥2）：见 §结论「更稳替代」。
7. **护栏**：见 §最小护栏清单（8 条）。
8. **影响面**：见 §影响面结论。

## 观测门（G-0~G-9）

- **G-0（先观测后实现）**：**违规**。四条里 ②③ 只有静态字符串断言（H12a-c 全是 `SRC.indexOf`），无一条运行时证据证明「线索真的出现」「verify 提示真的进 R2」。实际结果：② 完全没出现，门全绿 ⇒ 正是「静态正确≠运行时有效」的教科书案例。
- **G-1（运行时验证）**：门只验「注入 ≤180」（H5b=179），无法区分「无线索」与「有线索但短」；需负例对照（构造 A 命中 ⇒ 断言含线索）。
- **G-2（分支语义）**：`total<=RECALL_TEXT_MAX ? 加线索 : base` 的极性正确，但**常量组合使真分支不可达**（md）/近乎不可达（db）——G-2 类「分支方向对但值域空」。
- **G-3（能力可达性）**：②的「具体化线索」能力在所有 md 会话 + 绝大多数 db 会话不可达；缺这份证明。
- **G-4（输入形态矩阵）**：缺 2×2＝db/md × 线索可容纳/不可容纳；实测只覆盖「md 无线索」一格。
- **G-5/G-9.4（单改上机）**：四条 + 3 个门改动一起进工作区，未单独验证；回滚包未备（见 §回滚）。
- **G-6（失败复盘）**：`_test-rehydrate-learnings` L4j 已红而 Lead 自查清单未含该门 ⇒ 门清单不全（见 §门复跑）。
- **G-7/G-8**：不涉字节码/极性。
- **G-9（产出物判据）**：见 §G-9 可执行判据。

## 门复跑（独立复核 Lead 记录）

| 门 | Lead 记录 | 本次实测 | 判定 |
|---|---|---|---|
| `test/_test-recall-reminder.mjs` | 74/0 | **74/0** ✓ | 但 H12a-c 为静态；H5b 无线索场景 |
| `test/_memory-note-selftest.mjs` | 36/36 | **36/36** ✓ | A11/A12 亦为静态正则 |
| `test/_alignment-discipline-selftest.mjs` | 28/28 | **28/28** ✓ | A2 正则放宽为 `\.map`；全仓仅 1 处命中（:8910），可接受但应写精确 |
| `test/_accept-p4.mjs` | 98/0 | **98/0** ✓ | 不覆盖饱和态 |
| `test/_search-perf-selftest.mjs` | 未列 | **12/12** ✓ | E2 rendered=3635/227ms（brief=false 默认路径未变） |
| **`test/_test-rehydrate-learnings.mjs`** | **未列** | **35 PASS / 1 FAIL（L4j）** | **新增红灯**：total=6091 vs four=6025，差值=66= `_verifyNote` 长度。因果实验：临时副本删 `_verifyNote` 后 **36/0**，L4j PASS ⇒ 该红**由 4.5.17 引入** |
| `_test-search-commands.mjs`（根，ignored） | 3 FAIL 基线红 | **FAIL 3 / PASS 11** | 3 红全在 session_search 的 CLI argv（`argv=null`），与 4.5.17 无关 ⇒ 基线红**说法成立**；但该门被 gitignore，基线验证方法不可靠 |
| `_gate-plugin-load.mjs index.js` | 1 FAIL 基线红 | **FAIL 1 / PASS 111** | 唯一红＝v2.6.7 旧「超限 NN B」文案，与 4.5.17 无关 ⇒ 说法成立 |

未复跑（缺口，如实记录）：`_p3-cost`、`_note-remind`、`_p3-readside`、`_rehydrate-gate`、`_test-size-warn-parity`、`_gate-freeze-sync`、`_test-undeposit-db`（4.5.16 范围）。以上按 Lead 记录采信，未独立验证。

## G-9 可执行判据（memory_search / R2 / RT 产出物）

基线口径：**4.5.16 工作区行为**（`detail` 缺省＝3 行命中 + 主题块 budget 3600）。

```bash
# 1) 门基线（必须全绿或与基线红一致）
node test/_test-recall-reminder.mjs            # 期望 PASS 74 / FAIL 0
node test/_test-rehydrate-learnings.mjs        # 当前期望 35/1（L4j）；修后期望 36/0
node test/_memory-note-selftest.mjs            # 期望 36/36
node test/_alignment-discipline-selftest.mjs   # 期望 28/28
node test/_search-perf-selftest.mjs            # 期望 12/12（E2 rendered=3635，±0）
node test/_accept-p4.mjs                       # 期望 98/0
node _test-search-commands.mjs                 # 期望 FAIL 3（session-search argv 基线）/ PASS 11
node _gate-plugin-load.mjs index.js            # 期望 FAIL 1（v2.6.7 旧文案基线）/ PASS 111
```
```js
// 2) 字节判据（临时 home，探针实测值；建议提升为 test/_p017-brief-gate.mjs）
//    md 夹具（1 文件 5 行）：brief=208 字（1 行/文件）vs detail=256 字（3 行/文件）
//    db 夹具（1 主题 6 句）：brief=273 字 vs detail=427 字
//    命令层：/memory-search 输出 === detail:true 工具输出（剥掉回传提示后逐字节相等）——已实测 true
//    RT：base db=168 / md=179 码点；带线索应为 +7+L（L=min(领域名,10)），当前 md 恒不可达
//    R2：flag 开 head +66；flag 关 sha16=31fb4a9f50217a4e（H10）
```

## 结论

**判定：阻断（Block）**。①（note 提示）可放行；②③④ 各需一处修复；门体系需补 3 处。修完并复跑下述门后可转「有条件通过」。

**Lead 两问的结论**

- **① per-sid Map：改法正确，不必回退**。recallTextOf 唯一调用点传参正确、A handler sid 同源、LRU 生效、多会话不串（探针：sid1=180 含线索 / sid2=168 无线索）。但**必须补两件事**：(a) 写路径 `String(sid)` 归一（防 numeric id）；(b) TTL 或 session 结束清理（否则线索整会话每轮重复，任务切换后误导）。注意：per-sid 只解决了「串」，没解决「永不出现」——长度问题见 ②。
- **② brief 900：必须修，且比 Lead 预估更严重**。实测 8 主题×~300 字命中行 ⇒ brief 935 字、仅约 4.5 个主题块可见、**不列被截主题 ID**（头部却说命中 8）。**更稳替代（推荐 A）**：不改预算语义，改「brief=每行硬截 160 字 + 保留 3 行/主题」——主题可见数不变、字节照样降；或 B：预算 1400–1600 + 截断时尾部追加「其余主题：topic:<id>「名」」清单（Lead 拟修方向，可行但 1400–1600 对 8×300 仍不够，需配行截断）。单纯提预算到 1600 仍会丢 2–3 个主题。

**最小护栏清单（必须加）**

1. **G1 brief 可发现性**：brief 每行硬截 160 字；截断时尾部列被截主题 `topic:<id>「名」`（≤8 条）；预算取 1400–1600。
2. **G2 线索可达性**：压缩 base 至 ≤163（db）/≤155（md），或 `RECALL_TEXT_MAX` 提到 200；**新增动态门**：构造 A 命中 → 下一轮注入 → 断言含「相关领域」且 ≤MAX。
3. **G3 `_verifyNote` 解耦**：独立 flag `verifyBeforeAct`（默认 true）；H10 同时关两 flag；L4j 对照实例改用「flag 开 + 无 learnings 数据」量四段块。
4. **G4 LAST_HINT**：写路径 `String(sid)`；TTL（10 轮/30 分钟）或 session 结束删键；monitorEvent 记 hit/miss。
5. **G5 门版本化**：`_test-search-commands.mjs` 移出 `.gitignore`（或把 brief 断言搬进 `test/`）——否则门不入发布物。
6. **G6 A2 精度**：恢复断言 `hs.slice(0, brief ? 1 : hs.length).map`。
7. **G7 detail 归一**：`_detail = args.detail === true || (args.query && args.query.detail === true)`；命令层强制逻辑不动。
8. **G8 发布纪律**：`PLUGIN_VERSION`/`package.json`/`version.txt` 三处同步到 4.5.17；CHANGELOG 补条目 + 工具 schema 变更的「前缀缓存一次性失效」说明；回滚包先备。

**影响面结论**

- **核心检索：是**——默认返回字节下降、可见主题数下降（brief 问题未修前属负向）；命令层否（逐字节等价，已实测）。
- **压缩/R2：是**——默认 head +66 字（功能无回归，但既有门 L4j 变红、flag 语义耦合）。
- **子代理/writer：是**——`DEFAULT_KEEP=["memory_search"]` 的 writer 由 3 行降为 1 行/主题，检查点/整合质量未测，建议 writer 侧显式传 `detail:true`。
- **性能：否/略好**（E2 227ms 未变）；**前缀缓存：是**（工具定义变更，一次性 miss）。
- **数据一致性：否**（无写路径改动；memory_note 只改返回文案）。

**失效路径（≥3，强制项）**

1. **brief 静默丢主题**：宽查询 + 长命中行 ⇒ 900 预算在块中间截断，头部说 8 个主题、实际可见 ~4.5、无 ID ⇒ 模型以为看全，最相关主题若排在后面即**检索假阴性**（实测 935 字）。
2. **线索永不出现却门全绿**：md 恒 179+7>180；db 仅 ≤5 字领域名可达。H12a 只查字符串存在 ⇒ 「检索积极性」P0 目标落空而 CI 绿（G-0 事故复现）。
3. **R2 新红门 + 语义耦合**：`_verifyNote` 挂 `rebuildLearnings` ⇒ (a) `_test-rehydrate-learnings` L4j 变红（已实测，删该行即恢复 36/0）；(b) 关 learnings 的用户静默丢 verify 提示；(c) 默认 R2 字节变化无基线。
4. **陈旧线索误导**（长度修好后暴露）：线索无 TTL、A 每领域每会话只命中一次 ⇒ 后续每轮 RT 都带同一「相关领域」，任务已切换仍诱导模型回旧领域。
5. **detail 静默降级**：嵌套/数组参数形态下 `_detail=false`，调用方以为全量却拿 brief，无任何提示（低危但难排障）。
6. **回滚不干净**：4.5.17 与 4.5.16 未提交改动混在同一 index.js；`git checkout -- index.js` 会连带回退 4.5.16 ⇒ 只能反向 patch 5 处，易漏。

**回滚方式**

- 软回滚（推荐）：为三条行为各加独立 flag——`memorySearchBrief`（默认 true）、`recallDomainClue`（默认 true）、`verifyBeforeAct`（默认 true）；任一置 false 即逐字回 4.5.16 路径（brief=false ⇒ budget 3600/3 行；clue 关 ⇒ recallTextOf 恒 base；verify 关 ⇒ head 无 `_verifyNote`）。
- 硬回滚：先把 4.5.16 单独提交（隔离 undeposit 改动），再 `git revert` 4.5.17 提交；**不要**在混装工作区直接 checkout。
- 回滚后必跑：`_test-recall-reminder` 74/0、`_test-rehydrate-learnings` 36/0、`_search-perf-selftest` 12/12、`_test-search-commands` 11/3、`_gate-plugin-load` 111/1。
- 版本回退限制：回滚到 4.5.16 后 `.deposit-watch.json` v2 账本需按 4.5.16 CHANGELOG「已知限制」处理（删除/备份），否则 aged 静默 0。

## 证据与缺口

- 证据文件：本文件；探针脚本（临时，未落仓）：`%TEMP%\probe-clue.mjs`、`probe-clue-db.mjs`、`probe-iso.mjs`、`probe-brief.mjs`、`probe-briefdb.mjs`、`probe-budget.mjs`；因果实验临时副本：`%TEMP%\r2base-151527\`（删 `_verifyNote` 后 L4j PASS）。**建议**把 `probe-clue`/`probe-budget` 提升为 `test/_p017-activity-gate.mjs` 常驻门。
- 已读未验：`_p3-cost`、`_note-remind`、`_p3-readside`、`_rehydrate-gate`、`_test-size-warn-parity`、`_gate-freeze-sync`（采信 Lead 记录）。
- 未覆盖：真实多 teammate 并发（探针只做双会话串扰）；writer 子代理 brief 后的实际产出质量；真机 DSH 前缀缓存命中率。
