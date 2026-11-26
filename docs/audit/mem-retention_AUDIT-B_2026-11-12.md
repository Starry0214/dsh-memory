# CRA 审计 B · dsh-memory 4.5.22（host main 内存增长 / agent 引用泄漏）· 方案对比 / 失效路径 / 验收

> 审计员：`rc2-audit-b`（独立只读；任务板 task-13）
> 审计对象：`docs/方案-4.5.22-内存增长与agent引用泄漏.md`（v1，未实现）
> 基线：工作副本 4.5.21（sha16 `723320C201E43ED6`）；宿主运行 4.5.20；host main 实测 **1,725MB**（pid 52260，2026-11-12 22:2x 采样），top5 进程合计 ≈3,209MB
> 范围：CRA 8 项之 **6（方案对比）/ 8（影响面）** + G-9（产出物判据）+ 反面问题 + 归因实验/阈值评估
> 结论：**方向对，但主嫌疑对象可能错位（`agentsBySession` 顶层强引用未处理）、替代方案 S3 更优（零状态/确定性）、归因实验设计无法区分 DSH vs 插件、验收阈值 0.1MB/s 过松**。

---

## 0. 结论摘要

| 级别 | 发现 |
|---|---|
| **P0-1** | **主嫌疑可能错位**：方案只对 `agentsAnyBySid` 改 WeakRef，但 **`agentsBySession`（顶层会话，强引用、永不删除）** 与 `LAST_TOP_AGENT` 同样持有 agent。证据：21:46 仅打开 100MB 会话（dream 未跑）main 就 1,048MB ⇒ **顶层会话本身即大头**。只修 any-map ⇒ 顶层持有仍在 ⇒「改了也不降」。`index.js#14375/#18381/#18226` |
| **P0-2** | **替代 S3 严格更优**：host `agents.get(id)` 现查可用且 **agent.id === session.id**（`dsh-agent` lib `enter()` 强校验；`get(id)` 返回 live agent）⇒ **可直接删除 `agentsAnyBySid`（回退 4.5.19）**，cancel 时 `ctx.get("agents").get(sid)` 现查。零新状态、确定性、无 GC 依赖，比 WeakRef+prune 更简单。 |
| **P0-3** | **归因实验不可区分 DSH vs 插件**：关 100MB 标签后内存「不回落」**不能**证明是插件——插件 `agentsBySession` 也持有该 agent。必须加插件侧统计（`__agentRegistryStats`）+ **插件侧 purge 探针**做对照（见 §5）。 |
| **P1-4** | **验收阈值不合理**：`斜率 <0.1MB/s` × 30min = **允许 +180MB**，与「不持续增长」自相矛盾；且 WorkingSet 不随 GC 归还，斜率口径需固定采样法。1.5GB 峰值未说明测试条件（关标签后？dream 后？），若 host 自身保留会话状态则**不可达**。 |
| **P1-5** | 方案核心假设**已验证**：`Session` 持有 `this.log`（全量 events）与 `eventsSnapshot` 缓存（`dsh-session` lib `snapshotEvents`）⇒ 持有 agent = 持有整份会话事件。 |
| **P1-6** | **`agent/disposed` 事件存在**：host `enter()` 返回的 detach 闭包在注销时 emit（`dsh-agent` lib 注释实证）⇒ 可做**确定性清理**（比 WeakRef 可靠）；payload 形状需实现时打印确认（低风险）。 |
| **P2-7** | 方案**缺「版本与部署」段**：4.5.22 需 version/CHANGELOG/payload/冻结清单/3 profile 部署/重启，均未写；`__agentRegistryStats` 新增导出 ⇒ index.js sha 变 ⇒ 冻结清单必须重生成。 |
| **P2-8** | `TEXT_STREAM_BUF` 的「5 分钟未活动即清」若只在**写入时**判断，则异常断流（无后续写入）永不清理（`index.js#19244-19257`）。 |

**推荐：S3（删 any-map + `ctx.get("agents").get(sid)` 现查 + `agentsBySession`/`LAST_TOP_AGENT` 挂 `agent/disposed` 清理 + 观测/队列上限）**；若不想动 bySession，则 S2（两 map 都 WeakRef）次选；S1（方案原样）只修子代理、不解决顶层持有。

---

## 1. 表4 · 方案对比

| 方案 | 内容 | 改动面 | 收益 | 风险/代价 | 评级 |
|---|---|---|---|---|---|
| **S1** | 方案原样：`agentsAnyBySid` → WeakRef + prune + 观测 + 队列上限 | 1 文件 ~40 行 | 修掉**子代理**（dream 43MB 会话）持有 | **顶层持有（bySession/LAST_TOP_AGENT）未修 ⇒ 改了也不降**；GC 时机不确定；prune 仅 set 时触发 | ★★☆ |
| **S2** | 两个 map 都 WeakRef（any + bySession）+ prune + 观测 | ~50 行 | 覆盖顶层与子代理 | 注入/择父依赖弱引用，虽 host 强引用 live agent 故安全，但**GC 非确定 ⇒ `aliveAny` 验收不可靠**；仍要 prune 复杂度 | ★★★ |
| **S3（推荐）** | **删除 `agentsAnyBySid`**（回退 4.5.19），cancel 两处改 `ctx.get("agents").get(sid)`；`agentsBySession`/`LAST_TOP_AGENT`/`agentSeenAt` 挂 `agent/disposed` 清理；+ 观测 + 队列上限 | ~60 行（净删一个 Map） | **零新状态、确定性释放、语义等价**（live agent 必可得；disposed 取不到=不 cancel，同 WeakRef miss）；不依赖 GC | 需 `ctx.get("agents")` 在 handler 内可用（host 服务，必在）；`agent/disposed` payload 需实测确认；**改动面比 S1 大** | ★★★★★ |
| **S4** | 只加观测（`__agentRegistryStats` + monitor mem）先归因，不修 | ~20 行 | 零行为风险、拿到真实数据 | 3.28GB 崩溃史 ⇒ 只观测不够；泄漏持续 | ★★（可作为 S3 的一部分） |
| **S5** | S3 + WeakRef 兜底（防某宿主无 disposed 事件） | ~70 行 | 双保险 | 复杂度略升 | ★★★★（若 disposed 不可靠时） |

**推荐理由**：
1. **S3 直接消灭泄漏源**（不再存 agent），而不是把强引用换成「弱引用 + 剪枝」这种依赖 GC 的间接方案；cancel 语义完全不变（host 的 live registry 就是权威）。
2. `agent.id === session.id` 已由 host `enter()` 强制（不一致直接 throw）⇒ `get(sid)` 精确等价于原 map 查询，无需额外映射。
3. `agentsBySession` 是 v10.3 设计、服务注入/择父，**语义要保留**，但「disposed 后清理」不改变任何活会话行为（注入只在 created 时发生；`pickSpawnParent` 已有 `usable()` 活体校验）。
4. S1/S2 的 prune/GC 依赖会让验收判据 2（`aliveAny` 5 分钟内回落）不可控。

---

## 2. 表5 · 失效路径（≥3 条，实给 8 条）

| # | 失效路径 | 触发条件 | 后果 | 证据/护栏 |
|---|---|---|---|---|
| **F1** | **WeakRef 过早回收 ⇒ 退化熔断失效** | GC 在子代理仍活跃时回收（若 host 不持强引用）或 prune 误判 | `agentAnyBySid` 取不到 agent ⇒ 只检测不 cancel；且 4.5.21 自动重试 `degOnCancel(sid, ag, …)` **需要 ag** ⇒ 重试链也断，子代理继续烧 token | `index.js#19270/#19787/#19802`；方案 §2A 自认「取不到 ⇒ 不 cancel（可接受）」——但**叠加 4.5.21 重试**后不再「可接受」 |
| **F2** | **prune 触发面太窄 ⇒ 死条目永不清** | prune 只在 `rememberAnyAgent` 且 `size%64===0` 时跑；静默期无新 agent | 死条目长期驻留、`aliveAny` 统计失真、验收判据 2 假红/假绿 | 方案 §2A `if (agentsAnyBySid.size % 64 === 0) pruneAgentRefs()` |
| **F3** | **bySession 未处理 ⇒「改了也不降」** | 顶层会话关闭/归档后，`agentsBySession` 仍强引用其 agent（含 100MB 会话 log） | 内存不回落；验收 1.5GB 不可达；误判「WeakRef 无效」 | `index.js#14375`（定义）、`#18381`（只 set 不 delete）、`#18226` `LAST_TOP_AGENT = agent`（强引用最近顶层） |
| **F4** | **GC 压力下 deref 抖动 / 验收不可靠** | Node GC 时机不确定（无 `--expose-gc`） | `aliveAny` 可能长时间不降；验收「5 分钟内回落」随机失败；monitor 事件误导 | 方案 §5-2 判据依赖 GC；`dsh-agent` 对 live agent 有强引用 ⇒ 只有 disposed 后才可回收 |
| **F5** | **归因实验结论误读** | 关闭 100MB 标签后内存不回落 | 被解读为「插件问题」或「DSH 问题」都可能错——插件 bySession 同样持有；无法二分 | 方案 §2D 步骤 3「若显著回落 ⇒ 主因 DSH」逻辑不成立（见 §5） |
| **F6** | **1.5GB 峰值不可达** | host 自身保留 100MB 会话解压状态（99,432 事件/297MB + 284×341KB header） | 插件修好后进程仍 >1.5GB ⇒ 验收必红，但并非插件回归 | 方案 §0 表格；`dsh-session` `this.log` 由 host 持有；阈值需拆分（§6） |
| **F7** | **TEXT_STREAM_BUF 断流泄漏** | attempt 的 `end` 帧丢失/异常，之后无该 key 写入 | 惰性清理（写入时判断 at）永不触发 ⇒ 字符串块长期驻留 | `index.js#19244-19257`（仅 `end` 删除）；方案 §2C「在写入时按 at 判断」覆盖不全；护栏：挂到既有 tick 扫描 |
| **F8** | **`ctx.get("agents")` 现查抛错/不可用**（S3 风险） | 插件 ctx 无 agents 服务（极旧宿主）或服务在 teardown 中 | cancel 抛错 ⇒ 退化不打断（有 try/catch 时静默） | S3 需 `try/catch` + 失败降级（仅记 monitor）；`dsh-agent` 服务由 agent 插件注册，记忆插件注入链已依赖 agent 事件，实际必在 |

---

## 3. 影响面结论

| 面 | 影响 | 说明 |
|---|---|---|
| 退化熔断（stream-hit / 消息级） | **是（核心语义不变、取 agent 路径变）** | S1/S2 走 WeakRef（可能取不到）；S3 走 host live registry（等价原强引用语义） |
| dream / 检查点子代理 | **是（仅「能否 cancel」）** | spawn 链路不受影响；子代理结束后持有是否释放是本次目标 |
| 记忆注入 / 择父 | **是（若 S3 清理 bySession）** | 清理只发生在 disposed 之后；`pickSpawnParent` 有 `usable()` 活体校验，`isArchivedAgent` 过滤保持 |
| 性能 | 否（O(1) 级） | `ctx.get`/`Map.get` 均 O(1)；prune 遍历在 set 时 %64 触发（S1/S2） |
| 启动 | 否 | 无新增 IO/初始化 |
| 数据一致性 | 否 | 无数据面改动；仅内存引用与 monitor 事件 |
| 可观测性 | **是（新增 monitor `mem` 事件 + `__agentRegistryStats`）** | `.monitor.json` 每 5 分钟 +1 条（≈288 条/天，体积可忽略但需确认无上限问题） |

---

## 4. G-9.1 · 产出物判据（可观测项 / 验证命令 / baseline）

| 可观测项 | 本改动 | 验证命令 | baseline（审计时点 2026-11-12 22:2x） |
|---|---|---|---|
| `__agentRegistryStats()`（新增导出） | **新增** | `node -e "import('file:///E:/工具/插件开发调整/dsh-memory-plugin/index.js').then(m=>console.log(m.__agentRegistryStats()))"`（需按既有 `__dreamHooks` 方式挂测试钩子；门内直接 import） | 尚无（4.5.20 未导出）；首次部署后立即记录 `{top, any, aliveAny, aliveTop, streams}` 作为基线 |
| monitor `mem` 事件 | **新增**（每 5 分钟 + 阈值 warn） | 读 `~/.dsh/memory/.monitor.json` → `events` 中 `type=mem`；或插件日志环 | **0 条**（当前无 mem 事件） |
| host main 进程 WorkingSet | **应变小/不增长** | `Get-Process | ? {$_.ProcessName -match 'DeepSeek'} | sort WorkingSet64 -desc | select Id,WorkingSet64` | 审计采样：**1,725MB**（pid 52260，最大者）；方案记录 21:41 重启 ~256MB → 21:46 打开 100MB 会话 1,048MB → 22:03 2,018MB |
| 9 进程合计 | 应变小 | 同上求和 | 审计采样 top5 ≈ **3,209MB**；方案记录 22:03 合计 3,975MB |
| `agent/disposed` 计数（若 S3） | **新增**（monitor `mem disposed=N`） | 同上 | 0 |
| 记忆库主题/句子 | **不变** | `node -e` 读 mem.db count | topics 631 / sentences 34260（审计时点，动态） |
| `.monitor.json` 体积 | 微增（+288 条/天） | `(Get-Item .monitor.json).Length` | 需现场记录 |
| 部署面 | **变** | 3 profile sha / payload zip / 冻结清单 `--check` / CHANGELOG / version | 工作副本 4.5.21 `723320C201E43ED6`；部署 3 副本；宿主运行 4.5.20 |

> ⚠️ 方案缺「版本与部署」段：4.5.22 必须补 version/CHANGELOG/payload/冻结清单重生成/3 profile 部署/重启验证（否则 `_gate-freeze-sync`/payload 门必红）。

---

## 5. 归因实验评估：能否区分 DSH 自身 vs 插件？

**结论：按方案 §2D 原设计——不能。**

- 步骤 3「关闭 100MB 标签 → 采样 2 分钟（若显著回落 ⇒ 主因 DSH 会话状态，不是插件）」逻辑漏洞：**插件 `agentsBySession` 也强引用该 agent**（`index.js#18381`），若插件持有，即使 host 释放，内存也**不会回落** ⇒「不回落」不能证明是插件；「回落」也不能证明与插件无关（可能 host 与插件都释放了）。
- 同理步骤 5「看 `__agentRegistryStats` 是否随 dream 结束回落」：WeakRef 方案下 `aliveAny` 依赖 GC，可能不降但内存其实已可回收（或反之）。

**建议改为「插件侧 purge 对照法」**（低风险、可执行）：
1. 部署 4.5.22 后，记录 `__agentRegistryStats()` + `process.memoryUsage()`（rss/heapUsed/external）。
2. 打开 100MB 会话 → 关闭标签 → **等待 60s 空闲** → 采样（此时 host 已 dispose，插件若仍持有则内存不降）。
3. 调新增诊断钩子 `__purgeAgentRefs()`（仅测试钩子，S3 下 = 清空两个 Map + 置空 `LAST_TOP_AGENT`）→ 再采样；**差值 = 插件持有量**。
4. 若 purge 后仍不降 ⇒ host 自身持有（DSH 会话状态/投影缓存）；若 purge 后大降 ⇒ 插件持有（本次修复有效）。
5. dream 结束后重复步骤 1-4（此时应无需 purge 即回落）。
> 若不愿新增 purge 钩子：退而求其次用 S3（disposed 清理）——**disposed 计数为 0 或内存不降**即可判定 host 持有。

---

## 6. 验收阈值评估（1.5GB / 0.1MB/s）

| 判据 | 是否合理 | 建议 |
|---|---|---|
| main 峰值 **<1.5GB** | **需限定条件**：必须在「关闭 100MB 标签 + dream 结束后 5 分钟」测；否则 host 自身会话状态可能使其不可达 | 拆成两条：①插件可归因（`stats` 回落 / purge 差值 <50MB）；②进程峰值（明确测试步骤后取数，若 >1.5GB 但 purge 差值为 0 ⇒ 记为 host 已知占用，不算回归） |
| 30 分钟**斜率 <0.1MB/s** | **过松**：0.1×1800s = **+180MB**，与「不持续增长」矛盾；WorkingSet 不随 GC 归还（RSS 滞留），斜率噪声大 | 改为：①**绝对增量 <30MB/30min**；②线性回归斜率 <0.02MB/s；③≥10 个采样点、间隔 30s；④记录采样前后 `stats` 佐证 |
| `aliveAny` 5 分钟内回落 | **S1/S2 下不可靠**（GC 非确定） | S3 下改为「**disposed 后立即回落**（≤1 个 tick）」；S1/S2 下改为「≤30 分钟且不随 dream 次数线性增长」 |
| 门套件 = 基线 9 | 合理 | 需注意 `_test-fixed-removed` 新增断言要改该文件；且 4.5.22 属行为改动 ⇒ 走 CRA 全流程 |
| 回滚 | 合理 | 单文件回退 4.5.21 无数据面风险；但 4.5.21 与 4.5.20 均在运行/部署基线，回退后仍需重启 |

---

## 7. 待审重点逐条回答（方案 §6）

### A（归因/正确性）
- **WeakRef 在 Node 24 行为**：可用；但 GC 时机不确定 ⇒ 熔断偶发失效（F1/F4）。`agent/disposed` 是更确定的信号。
- **`agentAnyBySid` 仅两处 cancel 使用**：确认（`#19270` stream-hit、`#19802` 消息级；`#19787` 为 `_agForDeg` 同类）。取不到 agent 的后果：不 cancel + 4.5.21 重试链断（F1）。
- **prune 触发时机**：仅在 set 时 %64（F2），静默期不清理。
- **`agentsBySession` 是否才是真正大头**：**很可能**（21:46 打开 100MB 会话即 1,048MB，此时无 dream 子代理）。建议 S3 一并处理 disposed 清理；若坚持不改，至少给 `agentsBySession`/`LAST_TOP_AGENT` 也加观测（size 不降 = 泄漏仍在）。
- **其他强引用容器**（本次盘点，均**不含** agent 对象，风险低）：`LAST_TOP_AGENT`（**是，强引用**，`#2591/#18226`）、`agentSeenAt`（sid→时间戳，小）、`TEXT_STREAM_BUF`（字符串块，F7）、`REGRESSION_QUEUE`（提醒文本，按 sid）、`CMD_ECHO_QUEUE`（≤2 条/sid）、`INJECT_SNAPSHOT`（上限 500）、`SUBAGENT_GUARDS`（runId/ctrl，settle 释放 `#15280`）、`DREAM_LISTENER`（settle 置空）、`PLUGIN_SUBAGENT_SIDS`（仅 sid 字符串）。

### B（方案/验收/替代）
- 替代方案见 §1（S3 推荐）；归因见 §5；阈值见 §6；风险见 §2。

---

## 8. 诚实记录缺口

- **未跑真机实验**（宿主内存吃紧，按要求不做重活）：所有内存结论基于方案记录的数字 + 代码/源码推断。
- **`agent/disposed` payload 未逐字确认**：只从 `dsh-agent` lib 注释确认「emit `agent/disposed`（scope carrier）」；实现时需先打印一次 payload（含 `agent`/`source`？），再写清理逻辑（低风险 guard）。
- 未验证 `ctx.get("agents")` 在 `session/event` handler 内是否始终可用（推断：服务常驻；S3 需 try/catch 降级）。
- 未确认 `.monitor.json` 是否有条数上限（新增 mem 事件 288 条/天，体积影响小但未核）。
- 未读 `index.js` 全量（仅读引用容器/cancel 路径/队列/观测相关段）；未读 `dsh-session` 全量（仅 `snapshotEvents`/`this.log` 片段）。
- 只读纪律：未改代码/未构建/未部署/未写记忆库；临时 asar 解析脚本已删除（内容见证据索引）。

---

## 9. 证据索引（文件#行号）

| 证据 | 位置 |
|---|---|
| `agentsBySession` 定义/只 set 不 delete | `index.js#14375`、`#18381` |
| `agentsAnyBySid` 定义（4.5.19 引入）/ MAX 1000 / 只 set | `index.js#14379-14396`、`#14380`、`#14387` |
| 所有 agent 登记点 | `index.js#18379 rememberAnyAgent(agent)` |
| `LAST_TOP_AGENT` 强引用 | `index.js#2591`（声明）、`#18226`（赋值） |
| cancel 两处使用 | `index.js#19270`、`#19787`、`#19802` |
| `TEXT_STREAM_BUF` 仅 end 删除 | `index.js#19244`、`#19250`、`#19257` |
| 队列 | `index.js#2122 REGRESSION_QUEUE`、`#2233 CMD_ECHO_QUEUE`、`#8052 INJECT_SNAPSHOT`（上限 500 `#8084`） |
| guard 释放 | `index.js#15186`、`#15205`、`#15280` |
| host `agents.get(id)` / `list()` / id===session.id | `app.asar → dsh/node_modules/@deepseek-ai/dsh-agent/lib/index.js`（`get(id)`、`list()`、`enter()`） |
| host `agent/disposed` 事件 | 同上（`enter()` 注释：detach closure "emits `agent/disposed`"） |
| Session 持有全量 events | `app.asar → dsh/node_modules/@deepseek-ai/dsh-session/lib/index.js`（`snapshotEvents` 用 `this.log`、`eventsSnapshot ??= Object.freeze([...this.log])`） |
| 方案对应节 | `docs/方案-4.5.22-内存增长与agent引用泄漏.md#21-33`（嫌疑）、`#32-72`（A/B/C）、`#73-78`（D 实验）、`#88-92`（验收） |
