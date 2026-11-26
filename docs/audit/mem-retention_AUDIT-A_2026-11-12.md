# CRA 审计 A · 4.5.22 host main 内存增长 / agent 引用泄漏

> 审计员：rc2-audit-a（独立只读）。日期：2026-11-12 22:1x。
> 待审方案：`docs/方案-4.5.22-内存增长与agent引用泄漏.md`（基线 4.5.21，工作副本 sha16 `723320C201E43ED6`）。
> 约束：只读（未改代码/未构建/未部署/未写记忆库）；因宿主 main 已 ~1.7GB，**未跑套件、未打开 100MB 会话日志**，仅做 grep + 小段读取 + 轻量进程采样。
> 证据口径：所有结论带 `index.js#行号`；推断项显式标注。

---

## 0. 结论摘要

**方案方向对（agentsAnyBySid 确实是无界强引用），但「改 WeakRef + 剪枝」不足以解释/消除 2GB 增长；方案 §3「不改 agentsBySession」很可能是更大的坑。**

| 级别 | 编号 | 一句话 |
|---|---|---|
| **阻塞** | **M1** | `agentsBySession`（#14375/#18381）**只有 set、全仓无 delete/clear**，顶层 agent 永久强引用；而「顶层就是那个 100MB 会话」⇒ 方案明确不改它，等于放掉最大嫌疑之一。1.5GB 验收目标可能落空。 |
| **阻塞** | **M2** | 归因证据不足：22:03 2,018MB → 22:10（本次采样）**1,686MB，回落 332MB** ⇒ 存在大量可回收垃圾，与「插件强引用导致只增不减」模型不符；方案把 2GB 全归给 agentsAnyBySid 是**假设**，需先补字节级观测再定论。 |
| 重要 | M3 | prune 触发 `size % 64 === 0` 脆弱：size 稳定在非 64 倍数时**永不剪枝**；且只在 set 时触发。应改插入计数器/定时器。 |
| 重要 | M4 | 方案 C 的 `TEXT_STREAM_BUF`「按 at 字段 5 分钟清理」**结构里没有 at 字段**（#19244 `{parts,pending,killed}`）⇒ 按方案原文实现必然无效，需补 `at`。 |
| 重要 | M5 | `SUBAGENT_GUARDS`（#15185）**无 delete**（全仓只有 set/get）⇒ 每次 dream/压缩留一条 `{ctrl,timers,...}`，慢泄漏。 |
| 重要 | M6 | `REGRESSION_QUEUE`（#2122）**无任何上限**；插件子代理无消费通道时逐条累积（虽量级小，但与方案 C 同源）。 |
| 中 | M7 | `LAST_TOP_AGENT`（#2591）永不清理，且 `pickSpawnParent.usable()` 只查 `a.options && a.session`（#14420）**不查宿主活性** ⇒ 可能选到已死父 agent（rc.2 下 spawn 直接 UNAUTHORIZED）。 |
| 中 | M8 | `agentAnyBySid` 取不到 agent 时「不 cancel」**基本可接受**（agent 已被 GC ⇒ 子代理已不在跑），但 4.5.21 的 `degOnCancel` 重试会同时被跳过，需留 monitor 痕。 |

---

## 1. 表 1 · 全仓「强引用 agent/session」容器盘点

> 判定标准：是否持有 **agent/session 对象引用**（而非字符串/数字）；是否有上限/清理；是否可能解释 GB 级。

| # | 容器 | 定义/写入 | 内容 | 上限/清理 | 判定 |
|---|---|---|---|---|---|
| 1 | `agentsBySession` | #14375 def；#18381 唯一 set | sid → **agent（强）** | **无 delete/clear（全仓 grep 只有 set）** | **高危：顶层 agent 永久持有；含 100MB 会话 agent** |
| 2 | `agentsAnyBySid` | #14379 def；#14381 `rememberAnyAgent`；#14390 `agentAnyBySid` | sid → **agent（强）** | `MAX_AGENTS_ANY=1000` LRU（仅超限淘汰最早），**无按完成清理** | **高危（4.5.19 新增）：所有子代理 agent 累积** |
| 3 | `LAST_TOP_AGENT` | #2591 def；#18226 set；#1557/#14424/#21421 读 | 最近顶层 agent（强，单条） | 无清理 | 中：单条，但会与 ① 叠加成「永久顶层引用」；stale 风险 |
| 4 | `DREAM_TRACK` | #7231 def；#22997 赋值 | `{since, sessionId, steps}` | 多处置 null（#22175/#22200/#22349/#22469/#22578/#22922/#22936/#22953/#23024） | 低：**不含 agent 引用**，方案未列但已核实 |
| 5 | `INJECT_SNAPSHOT` | #8052 def；#8072-8096 读写 | sid → `{g,i,s,t,used,p}` **哈希/字符串** | save 时 LRU 500（#8085） | 低：**不持有 agent/session**（方案把它列为嫌疑属误判） |
| 6 | p1 快照 | `P1_TEST_HOOKS.getLastInjection` #23789；`EXTERNAL_FACT_STATS.last` | 统计对象（JSON 深拷贝） | 单条 | 低：不含 agent |
| 7 | `TEXT_STREAM_BUF` | #19244 def；#19250 end 删；#19257 写 | attemptId → `{parts[],pending,killed}` | end 帧删；#19264 压到 ~6000 字 | 中：**无 at 字段**；end 丢失即泄漏（方案 C 想修但结构不对） |
| 8 | `REGRESSION_QUEUE` | #2122 def；#2721 入队；#2747 消费 | sid → `[{sig,text,enqueueAt}]` | **无上限**（仅消费/清空） | 中低：子代理无消费通道时累积 |
| 9 | `CMD_ECHO_QUEUE` | #2233 def | sid → `[{title,text,at}]` | `CMD_ECHO_MAX_ITEMS=2`、TTL 20min、总 3600 字（#2241-2257） | 低：已限 |
| 10 | `PLUGIN_SUBAGENT_SIDS` | #2197 def；#2209 LRU 200 | sid 字符串 | LRU 200 | 低 |
| 11 | `SUBAGENT_GUARDS` | #15185 def；#15205 set；#15225/#15247/#15264/#19647/#20486/#20597/#22505 get | spSid → `{ctrl,timers,kind,...}` | **无 delete**（grep 全仓） | 中：每次 dream/压缩一条，慢泄漏 |
| 12 | `agentSeenAt` | #14412 附近；`touchAgent` #14414 | sid → 时间戳 | 无上限，但只在顶层分支 touch（#18383） | 低 |
| 13 | `SPIRAL_BUCKETS` | #7275 def；#7280 cap 200；#7457 win shift | sid → 画像/滑窗 | 200 + `win.length > ET.w` shift | 低：已限 |
| 14 | `GATE_SEG` | #7033 def；#7052 gateEvents cap 300 | key → 事件引用 | 随 gateEvents 滚动 300 | 低 |
| 15 | monitor 数组 | spiralEvents 100 / turnProfiles 200 / maintSamples 200 / breakerEvents 100 / gateEvents 300 / recentQueries 20 / lessonEvents 100 / events 2000 | 纯数据 | 各自 slice 上限（#6467/#6498/#7052/#7066/#7081/#7170/#7488/#7535） | 低：已限 |
| 16 | 其它 per-sid Map | MEMORY_HINT_* #2091-2096、SPIRAL_REMIND_* #2098-2103、REGRESSION_AT #2119、noteRemindState #2138、DEG_RETRY #1699、TOPIC_NOTIFIED #8835 | 小对象/数字 | 无上限，但会话数少 | 低 |
| 17 | `HIT_LAST` / `LAST_HINT_DOMAIN_BY_SID` | #9008 / #14340ish | 数字/短名 | 2000 / 200 | 低 |

**结论**：真正的「agent 对象强引用」只有 **#1 agentsBySession、#2 agentsAnyBySid、#3 LAST_TOP_AGENT** 三处；方案点名的 `INJECT_SNAPSHOT`/`DREAM_TRACK`/`p1 快照` 经核实**不持有 agent/session**（应写入方案以免误导实现）。

---

## 2. 表 2 · 竞态 / 时序 / 生命周期（风险 + 护栏）

### 2.1 【阻塞 M1】agentsBySession 永不释放
- 全仓 `agentsBySession.set` 仅 #18381；**无 delete/clear**（grep 证据：`agentsBySession.(set|delete|clear)` 只有 set）。
- 含义：所有**顶层** agent 永久强引用；用户关闭标签/会话结束后仍被插件持有。
- 方案 §3 明确「本版不动 agentsBySession」⇒ 若主因是它（100MB 会话就是顶层），改 agentsAnyBySid 后 1.5GB 目标仍可能达不到。
- **建议**：本版一并改 WeakRef（读点少：注入只在 `agent/created` 时用、`pickSpawnParent` 取不到就换分支、P3 阈值取不到就跳过），或至少加「宿主活性惰性剪枝」（见 M7）。

### 2.2 【阻塞 M2】归因证据不足，不能把 2GB 全记在 agentsAnyBySid 头上
- 实测时间线：21:41 重启 256MB → 21:46 打开 100MB 会话 **1,048MB（+792MB）** → 22:02 dream 完 1,969MB → 22:03 2,018MB → **22:10（本次采样）main 1,686MB（−332MB，无重启）**。
- 推断：+792MB 发生在 dream 之前、且 4.5.20 bounded decode 已生效 ⇒ 大头是 **DSH 自身持有打开中的 100MB 会话解码态**；−332MB 回落证明相当一部分是**可回收垃圾**（GC 已回收），不是「插件强引用只增不减」。
- 另：`Agent → Session → 全部 events`（方案 #23）是**假设**——插件代码从不读 `session.events`（grep 无），4.5.20 后解压是临时变量（#7753 局部 text，无缓存）。若宿主 session 对象只存 header/引用，则两个 map 合计 ≤ 数十 MB，不足以解释 GB。
- **结论**：agentsAnyBySid 是**真实泄漏面 + 延长子代理生命周期的放大器**，但**不是 2GB 的主因证据**；主因更可能是 DSH 持有打开会话的解码态 + dream 子代理状态。方案 D 的归因实验（关闭标签采样）必须先跑。

### 2.3 【重要 M3】prune 触发条件脆弱
- 方案：`if (agentsAnyBySid.size % 64 === 0) pruneAgentRefs()`（方案 #43）。
- 问题：① size 长期停在非 64 倍数（如 700）⇒ 永不剪枝；② 只有新 set 才触发，停止 spawn 后死键永久留着（虽只是字符串键，但「死引用计数」会失真）。
- **护栏**：改为插入计数器 `if (++refInserts % 64 === 0) prune()`，或复用方案 B 的 5 分钟 tick 定时 prune；并同时 prune 两个 map。

### 2.4 【重要 M4】TEXT_STREAM_BUF 清理按方案实现不了
- 结构（#19257）：`{ parts: [], pending: 0, killed: false }` —— **没有 `at`**。
- 方案 C 说「按 `at` 字段判断 5 分钟未活动」⇒ 必须先在写/更新时补 `st.at = Date.now()`，否则判断恒真/恒假。
- **护栏**：补 at + 惰性清理（写入时扫，或 5 分钟 tick 扫）+ 总条目上限（如 200）；end 丢失场景记 monitor。

### 2.5 【重要 M5/M6】两个无上限容器
- `SUBAGENT_GUARDS`：只有 set（#15205）与 get（多处），**无 delete** ⇒ 每次 dream/压缩留 `{ctrl,timers,kind,...}`。虽然 timers 会被 clear（#15280），条目本身不清。**护栏**：settle/finally 里 `SUBAGENT_GUARDS.delete(spSid)`；上限兜底 200。
- `REGRESSION_QUEUE`：无上限。**护栏**：per-sid ≤20、全局 ≤500，超限丢最旧（与方案 C 同款）。

### 2.6 【中 M7】stale agent 参与择父
- `pickSpawnParent.usable()`（#14420）= `live(a) && !isArchivedAgent(a)`，`live` 只查 `a.options && a.session` ⇒ 已 dispose 的 agent 仍「可用」；选中后 rc.2 `startActivation` 的 `agents.get(parent.id) === parent` 校验会抛 UNAUTHORIZED。
- 而 `agentsBySession` 永不删、`LAST_TOP_AGENT` 永不更新清理 ⇒ 该窗口真实存在（会话关闭后 dream 定时触发时）。
- **护栏**：`usable()` 增加宿主活性判定（`ctx.get("agents").get(sid) === a`；插件当前从未用 agents 服务，grep 为空，需新增一次 get，成本极低）；`LAST_TOP_AGENT` 在判死时置 null 并回退其它分支。

### 2.7 【中 M8】取不到 agent 的语义
- `agentAnyBySid` 只用于 cancel 路径（grep：def #14390 + #19270 stream cancel + #19787 子代理判定 + #19802 退化 cancel）⇒ **方案「仅两处 cancel 使用」成立**。
- 取不到 ⇒ 不 cancel：**基本可接受**（WeakRef 目标被 GC ⇒ 宿主已无强引用 ⇒ 子代理已结束）。但两个副作用要留痕：① `degOnCancel`（4.5.21 重试）被跳过 ⇒ 熔断后自动重试静默失效；② stream 路径 monitor 已带 `hasAgent=` 字段，退化路径没有 ⇒ 补 `monitorEvent("spiral","agent-miss path=degen …")`。

### 2.8 Node 24 WeakRef 语义（正确性基线）
- `WeakRef(target)`：target 必须是对象（`new WeakRef(undefined)` 抛 TypeError）；**不阻止 GC**；`deref()` 在目标被回收后返回 `undefined`。
- **GC 时机不确定**：无 `--expose-gc` 时无法断言何时回收；生产中可能在内存压力下才回收 ⇒ 死键可能长期滞留（靠 prune 清，不影响内存本身）。
- `deref()` 返回的引用在**当前同步执行内是强引用**（返回后到使用前不会被回收）⇒ 方案 `return ref.deref() || null` 后调用方同步用 agent 是安全的。
- 与 LRU 组合：Map 的插入序 LRU 仍有效；淘汰的是 key，不影响 WeakRef 语义。
- **护栏**：`new WeakRef` 用 try/catch 包住（防非对象）；`typeof WeakRef !== "function"` 时回退强引用（旧 Node/测试桩）；prune 测试需 `--expose-gc` 子进程（`global.gc()` 后断言）。

---

## 3. 表 3 · 边界（会发生什么 + 兜底）

| # | 边界 | 会发生什么 | 兜底 / 护栏 |
|---|---|---|---|
| 3.1 | 子代理正常结束 | agent 失去宿主强引用 → 下一次 GC 后 WeakRef 死 → prune 删键 | M3 修 prune；monitor `agent-refs-pruned` |
| 3.2 | 子代理长跑（dream 56 步） | 宿主强引用存在 ⇒ WeakRef 活 ⇒ 行为不变 | 无需处理；stats 可观测 |
| 3.3 | 大量子代理（dream 多次/压缩频繁） | LRU 1000 内累积；超限淘汰最早（可能淘汰仍活的长任务） | 可接受；stats 记录 `any` 与 `aliveAny` 差值 |
| 3.4 | 并发 dream | 各自独立 sid；`SUBAGENT_GUARDS`/`DREAM_TRACK` 已有互斥 | M5 清理 |
| 3.5 | 重启 | 内存态全丢（maps 清空）；无持久化影响 | 无需处理 |
| 3.6 | 会话关闭后 dream 定时触发 | `agentsBySession`/`LAST_TOP_AGENT` 可能选到死 agent → rc.2 UNAUTHORIZED | M7 活性检查 |
| 3.7 | `end` 帧丢失 | TEXT_STREAM_BUF 条目滞留 | M4 补 at + 5 分钟清理 |
| 3.8 | 插件子代理无 pre-step 消费 | REGRESSION_QUEUE 条目累积 | M6 上限 |
| 3.9 | WeakRef 目标非对象 | `new WeakRef` 抛错 | try/catch 包住（方案已 catch 整个 rememberAnyAgent） |
| 3.10 | 旧 Node（无 WeakRef） | 方案代码崩 | `typeof WeakRef === "function"` 回退强引用（宿主 Node 24 ✓，但门/测试桩要兼容） |

---

## 4. 必须加的护栏（可执行断言）

| # | 级别 | 护栏 | 断言/落点 |
|---|---|---|---|
| **M-G1** | 阻塞 | **观测补字节级**：`__agentRegistryStats()` 增 `heapUsed/heapTotal/rss`（`process.memoryUsage()`）、`top/any/aliveAny/aliveTop/streams/guards/regression` 计数；5 分钟 `monitorEvent("mem", …)` | 门断言导出字段齐全；真机 monitor 出现 `mem` 事件；验收用斜率而非单点 |
| **M-G2** | 阻塞 | **归因实验先行**：先只上 M-G1 观测（不改语义）跑方案 D：基线→开 100MB 会话→关标签→dream，各采 2-5 分钟 | 若关标签后 RSS 不回落 ⇒ 主因在插件持有；若回落 ⇒ DSH 会话态为主，A 只算加固 |
| **M-G3** | 阻塞 | **agentsBySession 同款处置**（WeakRef 或活性惰性剪枝）——不改则 1.5GB 目标存疑 | 读点 3 处取不到时安全跳过（注入/择父/P3）；门断言 |
| **M-G4** | 重要 | **prune 触发改计数器/定时器**（不用 `size % 64`），并 prune 两个 map | 门：构造 3 个死键 + 1 个活键，触发 prune 后 dead 删除、live 保留 |
| **M-G5** | 重要 | **TEXT_STREAM_BUF 补 `at`** + 5 分钟惰性清理 + 条目上限 200 | 门：无 end 的条目 5 分钟后被清；结构含 at |
| **M-G6** | 重要 | **SUBAGENT_GUARDS settle 后 delete** + 上限 200 | 门：guardRegister→settle→Map 不含该 sid |
| **M-G7** | 重要 | **REGRESSION_QUEUE per-sid ≤20 / 全局 ≤500** | 门：连入 30 条只留 20 |
| **M-G8** | 中 | **取不到 agent 的留痕**：degen/retry 路径 `monitorEvent("spiral","agent-miss path=…")`；`degOnCancel` 无 agent 时记 `retry-skip` | 门：静态断言含 monitor 调用 |
| **M-G9** | 中 | **择父活性检查**：`usable()` 加 `ctx.get("agents")?.get(sid) === a`；`LAST_TOP_AGENT` 判死置 null | 门：stale agent 不被选中 |
| **M-G10** | 中 | **WeakRef 测试**：`--expose-gc` 子进程构造死/活目标，`global.gc()` 后断言 prune 行为；`deref()` 空路径不抛 | 门脚本 |
| **M-G11** | 中 | **兼容回退**：`typeof WeakRef !== "function"` 时回退强引用（避免旧宿主/桩崩） | 静态断言 |
| **M-G12** | 低 | **方案文档纠错**：`INJECT_SNAPSHOT`/`DREAM_TRACK`/p1 快照不持有 agent（从嫌疑清单移除或标注「已核实非持有者」）；`Agent→Session→events` 标「待证」 | 文档 |

---

## 5. 方案评估与替代方案

| 方案节 | 评估 |
|---|---|
| §1A WeakRef + prune | 方向对、成本低；但 ①只覆盖 agentsAnyBySid（M1 未覆盖）②prune 触发脆弱（M3）③归因未证（M2）。 |
| §1B 观测 | **必须但不够**：缺 heapUsed/rss（只有计数）；建议 stats 直接带 `process.memoryUsage()`。 |
| §1C 顺带加固 | TEXT_STREAM_BUF 方案与结构不符（M4，必改）；REGRESSION_QUEUE/CMD_ECHO_QUEUE 中 CMD 已限、REGRESSION 需补（M6）。 |
| §1D 诊断步骤 | 好，但缺「基线」与「不改代码的纯观测轮」；建议先观测一轮再改（M-G2）。 |
| §3 不改 agentsBySession | **建议改**（M1）：读点少、取不到可安全跳过；否则最可疑的顶层 100MB 会话仍被永久持有。 |
| §5 验收判据 | 1.5GB/0.1MB/s 可作目标，但需先有基线斜率；判据 2 的 `aliveAny` 在子代理结束后 5 分钟回落——需 `--expose-gc` 或内存压力才可能，建议放宽为「不随 dream 次数线性增长」。 |

**替代方案（更彻底、更确定）**：cancel 时从宿主 agents 服务按 sid 查（`ctx.get("agents").list()` 找 `session.id === sid`），**完全不持有 agent**。代价：cancel 时 O(n)（n=活跃 agent，个位数～几十），远小于 WeakRef 的不确定性；且顺带解决 stale 问题。建议作为 A 的首选或兜底。

---

## 6. 影响面

| 面 | 波及？ | 说明 |
|---|---|---|
| 记忆读写/检索 | 否 | 只动内存容器 |
| 熔断/退化 cancel | 是（弱化：取不到 agent 时） | M8 留痕；顶层经 agentsBySession 不受影响 |
| 择父/spawn | 是（更稳） | M9 活性检查减少 UNAUTHORIZED |
| 数据面 | 否 | 无持久化变更 |
| 性能 | 否 | prune O(n≤1000) 仅在触发时；5 分钟 tick 可忽略 |

## 7. 诚实记录缺口

- **未验证 `agent.session` 是否持有事件**（决定 agent 强引用能否解释 GB）：插件代码不读 session.events；宿主内部未审计（asar 未读，避免重活）。→ M2 归因结论标「推断」。
- **未跑内存剖析**（heap snapshot / `--inspect` 不可用/过重）：仅用 `Get-Process` 轻量采样（22:10 main 1,686MB）。
- **未跑测试套件**（宿主内存吃紧，按要求）。
- 未读 index.js 其余约 2.4 万行；未打开 100MB 会话日志；未读 crash-* 日志（可能较大）。
- 本次仅只读：未改代码，未写记忆库。
