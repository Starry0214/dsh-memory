# CRA 审计 A（独立只读）· 4.5.16 未沉淀清单换源与账本口径

- 审计员：undeposit-audit-a（fresh、只读；未改任何代码、未构建、未部署、未写记忆库）
- 待审方案：`dsh-memory-plugin/docs/方案-4.5.16-未沉淀清单换源与口径.md`（全文已读，96 行）
- 仓库：`E:\工具\插件开发调整`，基线 `PLUGIN_VERSION = "4.5.15"`（`index.js#635`；`version.txt` 实测 `4.5.15`）
- 审计范围：CRA 8 项之 1/2/3/4/5/7（6/8 由审计 B 负责）
- 证据口径：静态结论带 `文件#行号`；实测结论带「实测」并注明方法。实测一律在**真库只读副本**上做（`mem.db` 30,093,312 B + `mem.db-wal` 4,618,552 B 快照，2026-11-11 22:2x 复制到工作区临时目录），未打开真库、未写库。临时脚本与副本**已删除**（见 §6）。

---

## 0. 一句话结论

**方案的主方向（换源 + 提高 cap + 账本出账）成立，但 src 分类口径有一个实测可证的系统性反例：`src` 是「导入来源」而不是「是否已沉淀」，按 `^sessions/` 判原始侧会把 87 条已进长期库主题的字面量误报成未沉淀（占方案口径 422 条的 20.6%）；同时「出账」在 DB 不可用/空库/截断/连续多轮四类边界上会误删账本。必须加 14 条护栏，其中 4 条是阻塞级（G1/G2/G3/G8）。**

---

## 表 1 · 调用链与语义（含可疑点）

| # | 事实 | 证据 | 判定 / 可疑点 |
|---|---|---|---|
| 1.1 | `scanUndeposited(opts)` 定义 | `index.js#3487-3570` | 模块级函数，导出于 `#3594`；md 版：扫 `sessions/*.md`（14 天）+ **`sessions/archive/*.md` 全量**（`#3503` 无日期过滤），拼 `knowledge/projects/tools/ROOT_FILES` 全文（`#3506-3518`），5 组正则（`#3519-3525`）+ `isWorthyLiteral`（`#3531-3544`），`deposited.includes(lit)`（`#3559`），`cap` 默认 300（`#3489`），到 cap 提前 `return truncated:true`（`#3561`） |
| 1.2 | **全仓唯一调用点** | `index.js#22279` | grep 全仓（含 `*.mjs`、`docs/`）：生产调用只有这一处；其余命中是文档/冻结件/门脚本。**无并发调用方** |
| 1.3 | `updateDepositWatch(items)` 定义 | `index.js#3573-3593` | 读 `.deposit-watch.json`（`#3576`）→ 只补 `firstSeen`（`#3578`）→ 2000 上限裁剪（`#3580-3588`）→ 写回（`#3591`）。**不出账、不删条目**（与方案 §0.2-3 一致） |
| 1.4 | **全仓唯一调用点** | `index.js#22281` | 且被 `if (dw && dw.ok && dw.items.length)` 包住（`#22280`）⇒ **items 为空时账本完全不更新**。方案 §1.2 的「未出现条目 n+1 → n≥3 删除」若沿用此接线，**出账永远不触发**（空轮不写账本是当前 864 条永不清的根因之一） |
| 1.5 | 转播通道 | `index.js#22259`（`danglingLegacyTxt` 定义）→ `#22285`（拼接）→ `#22302-22318`（进 `health` 分支/`DREAM_PATCH.dangling`/`noticeSettle`） | 非阻塞通道，不进 health 判定（`#22275` 注释与实现一致）。**注意**：`noticeSettle` 只在 `settleListener` 存在时送达（`#22292`）⇒ 自动/定期轮**用户看不到**，只落 `.integrate.json` progress.dangling；方案 §1.1 新增的 `monitorEvent` 是合理补充 |
| 1.6 | settle 上下文 | `settleDream` 定义 `#21913`；触发 `run.result.then(async () => { await settleDream(); })` `#22348` | 结算跑在**宿主主进程主线程的事件循环**上（Promise 续体），不是 worker；`settleDream` 内部有多个 `await`（`#21915/#21934` 等），但**扫描段（`#22278-22287`）本身是全同步的** |
| 1.7 | settle 时 `TOPICDB.store` 可用性 | `TOPICDB` 对象 `#8485-8496`（`ready` `#8487`、`store` `#8490`）；惰性加载 `topicDbEnsure` `#8551-8595`（成功 `#8582`、失败只 cwarn + `ready=false` `#8588-8592`）；flag 同步 `topicDbSync` `#8598-8604`（关 ⇒ `topicDbReset` 置空 store `#8601`、`#8538`） | settle 时 store **可能为 null** 的三种形态：①flag 关；②flag 开但加载失败（`TOPICDB.err`）；③dream 运行期间 flag 被关（`topicDbSync(false)`）。方案 §1.1 的前置判断（enabled && ready && store）**必须写在调用点当场读**，不能复用 dream spawn 前捕获的 store/rows（`#21807-21827` 的 `_preRows` 是 spawn 前快照，跨了整轮 dream，可能已过期） |
| 1.8 | 反直觉用法 ①：`aged` 口径 | `index.js#3590`：`aged = Object.keys(prev).filter(now - prev[k] > 21d)` | 是**对全账本**算（含已沉淀、已滑出窗口的历史项），而报告文案（`#22282`）写成「滞龄 >21 天 N 条」⇒ 用户会理解成「本轮这批里老的」。方案 §1.2 改口径 B 正确，但**文案同步要改**，否则口径与文案再次错位 |
| 1.9 | 反直觉用法 ②：`scanned` 语义 | `#3566` 返回 `scanned: files.length`（文件数） | 方案 §1.1 改成 `scannedSentences`，报告文案「本轮扫描 N 句原始侧」；旧字段名保留会造成两个版本字段含义不同，建议**新字段名并存**并在 md 版也补 `rawSentences:null`，避免调用方误读 |
| 1.10 | 反直觉用法 ③：导出串被门逐字断言 | `#3594` `export { scanUndeposited, updateDepositWatch }`；`_test-fixed-removed.mjs#72` 断言 `/export \{ scanUndeposited, updateDepositWatch \}/` | 若实现写成 `export { scanUndeposited, updateDepositWatch, scanUndepositedDb }`，**该正则不再命中 → 门红**。改导出行必须同步改门，或保持该子串原样（把新符号另起一行导出） |
| 1.11 | 反直觉用法 ④：md 版必扫 archive | `#3503`；`_test-fixed-removed.mjs#104`（B9「**必扫 archive**」） | 方案 §2 说旧 md 版保留为兜底 ⇒ B9 必须继续过。**DB 版不要照搬 archive 语义**（见 4.3/表3-4） |
| 1.12 | DB 侧「已沉淀」如何构造 | 方案 §1.1-2/3；现库实测：已沉淀侧 28,770 句 / 3,976,103 字（src 口径） | 方案写 `depositedText.includes(lit)` ⇒ 需要把已沉淀侧拼成**一个约 4.0 MB 的字符串**再做 841~849 次 `includes`。实测 966 ms（我）/1,544 ms（Lead）——**真正的瓶颈是 includes，不是取库** |
| 1.13 | 账本文件独立性 | `#3485` `DEPOSIT_WATCH_FILE`；实测 `.integrate.json`（382,598 B）顶层键 34 个**不含任何 deposit 字段** | 「独立点文件、不碰 .integrate.json」**成立**（本次实测复核）。但报告文本会经 `DREAM_PATCH` 写进 `.integrate.json` 的 `progress.dangling`（`#22305/#22313`；`dreamProgressPatch` `#21434-21442` 每次 read-modify-write，同步），属既有通道，不构成双写覆盖 |
| 1.14 | 新公开方法需要动 vendored memtopic | 方案 §1.3(a)；`topicDbDirCandidates()` `#8530-8534`（env → 插件同目录 `memtopic` → 上级 `memtopic`）；实测部署树 `~/.dsh/profiles/web/plugins/memory/memtopic/src/memory-store.mjs` 与仓库版 **sha256 完全相同**（`DE2E7B94…`） | 部署树是**独立副本**（非软链），加方法必须同步两份；而 `_gate-freeze-sync.mjs#33-35` 只比对 `index.js`，**不比对 memtopic** ⇒ 漏同步不会被门拦住（见 G13） |

---

## 表 2 · 状态 / 线程 / 竞态（风险等级 + 护栏）

| # | 竞态/状态 | 证据 | 等级 | 会发生什么 | 护栏 |
|---|---|---|---|---|---|
| 2.1 | **主线程同步阻塞** | `#21913` settleDream（Promise 续体）→ 扫描段全同步 `#22278-22287`；方案 (a) 取句实测 174~203 ms + includes 966~1,544 ms + 分类 ~39 ms ⇒ 端到端 **1.78 s**（Lead 实测）；同构 `exportMd()` 实测 **2,714 ms**，其同步调用点 `#8963` 在 `setTimeout` 里（`#9048-9051`） | 中 | dream settle 时宿主事件循环停 1.8 s（GUI/agent 卡顿一次）。**有先例**（exportMd 2.7 s 同类同步），且频率 = 每次 dream 一轮 | **G4 耗时阈值 + 日志带值**（>3 s cwarn+monitorEvent）；**G5 超大库降级**（depText > 8 MB 跳过比对并如实标注） |
| 2.2 | 取法 (b) 成本被低估 | 实测（真 MemoryStore + 副本）：`store.topics()` **75 ms**；`topics()+readTopic()` 循环 **3,045 ms**（620 主题 / 33,663 句）；`store.exportMd()` 2,714 ms；而 `be.listSentencesByTopic()` **174 ms**、`store._liveSentencesByTopic()` **203 ms** | 中高 | 若选 (b)：**+3.0 s**（不是方案写的 2.2 s），且 `readTopic` 每主题都做视图/墓碑计算；总计 ~4.8 s，明显比 (a) 差 | **G12 选 (a)**：`MemoryStore` 增公开 `allSentences()`（内部复用 `_liveSentencesByTopic()`，**带墓碑过滤**）；不选 (b) |
| 2.3 | **`TOPICDB_SRC_CACHE` 60 s 缓存** | 定义 `#8793-8794`；TTL 判定 `#8828`；写入 `#8846`；**唯一失效点是 flag 关闭复位** `#10127`（写库路径不失效；`topicDbHealthTick` 只失效图谱缓存 `#8800-8819`） | 高（若复用） | 若新扫描「复用 `topicDbSrcMap` 的缓存模式」，dream 本轮刚沉淀的字面量在 60 s 内仍读不到 ⇒ **同轮刚沉淀就被报未沉淀**（假阳性）。且该缓存对 dream patch 的映射已是既存隐患（`#14147` 在写之前取缓存） | **G6 不复用该缓存**：DB 版每次直接读（一次 SQL 203 ms 已足够快）；不要新增第二个 TTL 缓存 |
| 2.4 | **store 就绪 TOCTOU** | `#8551-8595`（`loading` 去重 `#8554`）；`#8601-8602`（flag 关立刻置空） | 中 | settle 有多个 `await`，期间 flag 可被关/库可被重置；若实现提前捕获 store 引用后使用，读到的是**已关闭的 backend**（`be.close()` 后 `DatabaseSync` 抛错或被 catch 成空结果 ⇒ 空 items ⇒ 若同时出账则**账本被误删**） | **G1 store 当场读 + try/catch 失败不写账本**；**G2 扫描失败/异常一律不出账** |
| 2.5 | 账本读-改-写并发 | `#3573-3593` 全同步（单 tick 内完成） | 低 | 两轮 settle 理论上可交叠：`DREAM_TRACK` 90 分钟孤儿判定（`#22378-22390`）会把超时在途当残留放行，旧 run 完成后的 settle 与新 run 的 settle 可能先后进入 | 账本操作保持**全同步**（禁止在 read 与 write 之间 `await`）；**G7 出账加时间条件**（见 5.5） |
| 2.6 | 账本 schema 升级的**写坏点** | 裁剪排序 `#3582`：`(next[b] \|\| 0) - (next[a] \|\| 0)`；`aged` `#3590`：`now - (prev[k] \|\| 0)` | **高（确定 bug）** | 条目变 `{f,s,n}` 后：①裁剪排序得 `NaN` ⇒ 比较器恒 0 ⇒ 保的是**插入序前 2000 条（最老）**、丢最新，与注释「保最新 2000 条」相反；②`aged` 得 `NaN` ⇒ 静默 0（若沿用旧算式）。另 `#3587` 裁剪分支硬编码 `aged: 0` | **G3 读写两侧统一 `entryOf(v)` 归一化**（`number ⇒ {f:v,s:v,n:0}`），裁剪比较器用 `entryOf(next[b]).f`，aged 用 `entryOf(prev[k]).f`；裁剪分支不许硬编码 aged |
| 2.7 | 账本文件增长 | 实测 864 条 = 52,028 B（全 `number`）；v2 每条约 3 倍 ⇒ 2000 条约 200 KB | 低 | 无功能影响 | 保持 2000 软上限；写入用 `writeFileAtomic`（仓内已有该工具，见 `#8978` 用法） |
| 2.8 | 事务深度 | `store.transactionDepth()` 存在（`memory-store.mjs#183`；`backend-sqlite.mjs#93`）；读路径不开事务（实测读后 depth=0）；`TOPICDB_HEALTH.txDepthLeak` 记录泄漏（`#8813-8816`） | 低 | 若某写路径泄漏事务深度（历史缺陷），全库读仍能读到「本连接未提交」的自身写入（SQLite 同连接可见），结果不脏但可能读到未提交态 | **G9 扫描前断言 `transactionDepth()===0`**，非 0 只 cwarn + 跳过 DB 版（回落 md），不要强行读 |
| 2.9 | 部署一致性 | 实测两份 memtopic sha 相同；`_gate-freeze-sync.mjs` 只比 index.js | 中 | 只改仓库 memtopic、忘了同步 profile ⇒ 运行时 `store.allSentences` 为 `undefined` ⇒ 若直接调用抛 TypeError（被 catch 成空结果 ⇒ 假阳性 + 可能触发误出账） | **G13 `typeof store.allSentences === "function"` 前置 + 失败回落 md 版**；部署清单显式写「index.js + memtopic/src/memory-store.mjs 两份」 |
| 2.10 | WAL 快照 | 真库有 4.6 MB `-wal`（未 checkpoint 页） | 低 | 只读方（审计/面板）若只拷 `mem.db` 会读到旧页；运行时同连接无此问题 | 与实现无关，仅提示审计/验证脚本要连 `-wal` 一起拷 |

---

## 表 3 · 边界场景（会发生什么 + 兜底）

| # | 边界 | 证据/实测 | 会发生什么 | 兜底（必须实现） |
|---|---|---|---|---|
| 3.1 | **DB 不可用 / flag 关** | `#8551-8592`、`#8598-8604` | 回落 md 版；md 源已冻结（`sessions/*.md` 最后内容档 10-30）⇒ 每轮仍报「300+（已达扫描上限）」且全是 8~9 月；账本继续积累旧条目。**若此时仍执行出账**：本轮 items 与账本几乎不重叠 ⇒ 864 条在 3 轮内被清空 | 文案标注 `源=md(已冻结)`（方案已列）；**G2：非 DB 轮不出账**；出账条件收紧为「store ready && scan ok && 未截断 && 原始侧句数>0」 |
| 3.2 | **空库**（迁移未完成/新装） | 实测 `topics=620`；空库时 `topics()=[]`、`allSentences()=[]` | 原始侧与已沉淀侧都空 ⇒ items=0 ⇒ 若「items 为空也调 updateDepositWatch」+ 出账 ⇒ **3 轮内清空账本**（真发生过的数据丢失形态） | **G2 + G8 双重**：`rawSentences===0` 视为「无观测」而非「全部已沉淀」，不推进 n |
| 3.3 | **>20000 主题守卫** | `topicDbSrcMap` 的守卫 `#8832`：`if (topics.length <= 20000)` 否则返回**空 Map**；注释称「安全方向」是针对 preview 语义 | 若 DB 版照搬该守卫：已沉淀侧为空 ⇒ **全部候选判未沉淀**（实测 841 条上限）⇒ 报告爆炸 + 出账误删。**空 Map 对「未沉淀清单」是危险方向**，与 preview 相反 | **G10**：`topics > 20000` 时**回落 md 版并标注降级**，绝不返回空已沉淀侧 |
| 3.4 | **cap 500 截断** | 实测：窗口内原始侧 904 句 / 446,378 字；去重候选 **841** 条（>500）；方案口径未沉淀 **422** 条；Lead 实测 849/423 | 当前 422 < 500，仅剩 15.6% 余量。一旦原始侧增长（笔记增量）或已沉淀判定变窄，立刻截断；截断后**尾部条目本轮不出现** ⇒ 若同时出账，3 轮后误删，再下轮又成「新增」 | **G2：truncated 时跳过出账**；**G11 候选按 src 日期倒序（或 note created_at 倒序）后再 cap**，让「最近的」优先入选；cap 建议提到 800（见 §5 建议） |
| 3.5 | **连续多轮 dream** | `integrateDays` 默认 7 天但 `integrateEnabled` **默认 false**（`#7808`、`#7886-7887`）⇒ 实际以**手动 `/dream`** 为主，可分钟级连发 | 「n≥3 删除」可能在一小时内走完 3 轮 ⇒ 因截断/抖动/库抖动暂时缺席的**仍有效条目被删**，之后回来算「新增」（滞龄清零、报告口径失真） | **G7 出账条件 = n≥3 且 `now - lastSeen >= 14 天窗口`（或 ≥7 天）**；只靠轮数不够 |
| 3.6 | 重启 | 账本落盘（`#3585/#3586/#3591`）；内存态只有 `TOPICDB_SRC_CACHE`（重启清空） | 正常：账本保留 n；重启后 store 重载；无内存态丢失问题 | 无需额外护栏；**但**重启后第一轮若库未就绪（`loading` 中）会走 md 兜底 ⇒ 受 3.1 约束 |
| 3.7 | 账本 2000 上限裁剪 | `#3580-3588` | ①v2 排序 bug（表2-2.6）；②裁剪丢的是**最老 firstSeen**（= 报告最关心的滞龄项），且被丢项下轮回来算「新增」（age 清零） | **G3 修比较器**；裁剪时**保留 n≥1 的条目优先**（待出账项不应被裁掉），或把上限提到 4000（文件 ~400 KB 可接受） |
| 3.8 | 出账（n≥3 删除）误删 | 方案 §1.2 | 误删路径共 4 类：DB 不可用（3.1）、空库（3.2）、截断（3.4）、连续多轮（3.5）。误删后果 = 滞龄历史丢失 + 下轮「新增」假高 | G2 + G7 + G8；**出账只删「本轮扫描确实覆盖到、且 n≥3」的条目**，扫描未覆盖（异常/截断/降级）一律不推进 |
| 3.9 | **archive / created_at 迁移污染** | 实测：`sessions/archive/*` 共 **4,299 句，created_at 全部 = 2026-10-29**（迁移导入时间）；若对 sessions/ 用 created_at 兜底 ⇒ 窗口内多出 4,299 句，**多出 411 条未沉淀候选**（cap 立刻截断） | 报告被 8~10 月旧档淹没，回到「换源前」的问题 | **G14 日期口径硬规则**：`^sessions/(archive/)?YYYY-MM-DD` 取 src 日期；**src 无日期 ⇒ 排除（禁止 created_at 兜底）**；`note:` 才用 created_at（实测 391 句 created_at 全在 11-05~11-11，无污染） |
| 3.10 | **`sessions/漏网补档-20260925.md`（无 ISO 日期的真实反例）** | 实测：该 src 101 句，created_at **全部 2026-10-29**（落在 14 天窗口内），主题「漏网会话补档（2026-09-25 归档，自 sessions/2026-09-25.md 下沉）[dormant]」 | 若按 created_at 兜底：101 条 **9 月 25 日**内容重新进入「原始侧」⇒ 假阳性（且该主题本身是**已下沉**的长期库主题） | G14（排除无日期 src）+ G15（分类改主题口径，见 4.2） |
| 3.11 | 字面量索引主题（`精确字面量索引`）体量 | 实测 3 个主题 / **7,776 句 / 430,630 字**，src=`knowledge/字面量.md` ⇒ 按方案口径算「已沉淀侧」 | 它是**字面量暂存区**（`index.js#418-452` 的 P5 通道），按「长期库可检索即已沉淀」成立；但会掩盖「只在会话里、只在字面量索引里」的字面量。方案 §3-1 已自认同类问题，**本审计确认该取舍成立但不做量化背书**（未测遮蔽量） | 文档写明该口径；若日后要更严，可把该主题单独列「暂存区」不计入已沉淀（**本期不建议**，会放大报告噪音） |
| 3.12 | 部分迁移（sessions 已导入、knowledge 未导入） | 结构性推断 | 已沉淀侧突然变窄 ⇒ 大量假阳性 + 若出账则误删 | G2/G8（扫描结果异常时不出账）；可加「已沉淀侧句数 < 1000 视为未迁移完成 ⇒ 只报告不出账」 |
| 3.13 | 账本写失败（磁盘满/权限） | `#3586/#3591` 均 `catch {}` 静默 | 本轮报告正常，账本未更新；下轮 fresh/aged 略偏 | 可接受（既有行为）；**建议**失败时 `cwarn` 带 errno（现在完全静默，无法事后定位） |

---

## 4. 正确性：src 分类口径的反例（本审计最重要发现）

### 4.1 实测数据（真库只读副本）

| 口径 | 句数 | 说明 |
|---|---|---|
| `^sessions/`（含 archive） | 709 + 4,299 = **5,008** | 与方案 §0.3 的 5,008 吻合 |
| `^note:` | **391** | created_at 2026-11-05 ~ 11-11（无迁移污染） |
| `knowledge/` / `projects/` / `tools/` | 25,929 / 608 / 1,473 | 已沉淀侧主体 |
| `topic:` / 空 src / 其他 | 277 / 416 / 67 | 其他含 `global.md`、`index.md`、`note-compact`(44)、`note-compact-rollback`(2)、`p25-migrate`(8)、`dream-review-merge`(10) |
| 原始侧（方案口径） | 5,399 句 | 窗口内 **904 句 / 446,378 字** |
| 已沉淀侧（方案口径） | 28,770 句 / **3,976,103 字** | includes 比对对象 |

### 4.2 **反例：`src` 是「导入来源」，不是「是否已沉淀」**

- 实测：`sessions/` 为 src、但落在**非 raw 味道主题**（即已进长期库的主题，如「省本级周报…」「MEMORY-徕卡一瞬-水印与会话门定案-20261010」）的句子有 **898 句 / 121 个主题**，其中 **356 句在 14 天窗口内**。
- 成因：迁移 `import.mjs#885` 用 `src: entry.rel` 记录**来源 md 路径**；之后 `splitTopic`/`mergeTopics`/改名/挂父都不改 src ⇒ 已沉淀内容仍带 `sessions/<date>.md`。
- 量化后果（实测）：841 条候选中，
  - 方案 src 口径判未沉淀 = **422 条**；
  - 改成「主题口径」（raw 味道主题 = `^\d{4}-\d{2}-\d{2}` 日摘要 / `会话检查点` / `^笔记·` / `子代理对话摘要` / `日摘要明细` / `精确字面量索引`）判未沉淀 = **354 条**；
  - **差集 87 条 = 方案口径的假阳性（20.6%）**。样例（都在已沉淀主题里，却因 src=sessions/ 被报未沉淀）：
    `memory-store.mjs:1729`、`mergeTopics:1758-1764`、`splitTopic:1816`、`docs/方案-4.5.7-主题演进.md`、`E:\工具\徕卡一瞬\.agents\worktrees\feat\rawout-src`、`FIX_43X_TWO_CANDIDATES_20261103.md`。
- 结论：**分类应改成「主题口径」（raw = 日摘要/检查点/笔记/子代理摘要/日摘要明细），src 只用于窗口日期**；或至少「主题口径 ∪ src 口径」取并集作原始侧。方案 §1.1-2 的 src 分类**必须修订**，否则验收判据 §4-2/3（正例/负例）会因口径混淆而不可执行。

### 4.3 其它口径反例

- **archive 无日期兜底**：见表3-9（+411 条假阳性）。
- **`sessions/漏网补档-20260925.md`**：见表3-10（101 句，已下沉主题，created_at 落在窗口）。
- **`note-compact` / `note-compact-rollback`**（44+2 句）：不匹配 `^note:` ⇒ 归已沉淀侧。它们是笔记收敛后的**指针行**（`#4539/#4581`），不含字面量正文，影响可忽略；但口径上属「派生物」而非「已沉淀」，建议在文档中注明。
- **空 src 416 句**：其中 143 句在 `子代理对话摘要`（archived）等主题里（实测分布），按 src 口径算已沉淀。若改主题口径，这些主题属 raw 味道但**无日期** ⇒ 必须用 `topic.created_at` 兜底并限定窗口，否则历史 143 句全部涌入。
- **`note:` 用 created_at**：本期实测无污染（391 句全在 11-05 之后），但 `note:` 只在运行时产生（`#20261/#20295`），未来导入路径若造出 `note:` src 则同样污染 ⇒ 建议加「note: 主题 created_at 与句子 created_at 差值 > 30 天 ⇒ 视为导入污染、按主题 created_at 计」的软护栏（可选，非阻塞）。
- **旧账本 `number → {f,s,n}` 兼容读**：读侧唯一入口是 `updateDepositWatch`（`#3576`），**没有第三方读者**（grep 全仓确认）；写坏点只有表2-2.6 两处算式。**结论：兼容读本身安全，但必须同时修裁剪排序与 aged 算式，否则「不报错、但静默算错」**。

---

## 5. 结论 · 必须加的护栏（14 条）

> 阻塞级 = 不加就不许合入（G1/G2/G3/G8）。其余为实现时逐条落实。

| # | 护栏 | 落点 | 为什么（对应证据） |
|---|---|---|---|
| **G1** | **store 就绪当场读 + 三态判定**：`const st = TOPICDB.enabled && TOPICDB.ready ? TOPICDB.store : null`，在调用点（`#22278` 处）现取，不跨 await 复用；`typeof st.allSentences === "function"` 再判一次；任一不满足 ⇒ 回落 md 版并标注 | `index.js#22278-22287` | 表2-2.4、表2-2.9；spawn 前快照 `#21807-21827` 跨整轮 dream 不可复用 |
| **G2** | **出账四前置**：仅当 `scan.ok === true && !truncated && rawSentences > 0 && storeReady` 才推进 `n`/删除；任一不满足 ⇒ 只报告、账本零变更 | `updateDepositWatch` 新增 `opts` | 表3-1/3.2/3.4/3.12：四类误删路径的公共闸 |
| **G3** | **账本条目归一化单源**：`entryOf(v) = typeof v === "number" ? {f:v,s:v,n:0} : {f:+v.f\|\|0,s:+v.s\|\|0,n:+v.n\|\|0}`；裁剪排序、aged、出账全部走它；**禁止**再出现 `next[b]-next[a]`、`now-(prev[k]\|\|0)` | `index.js#3573-3593`（尤其 `#3582`、`#3587`、`#3590`） | 表2-2.6（确定 bug：对象相减 = NaN） |
| **G4** | **耗时阈值 + 日志带值**：`ms` 写进返回对象与报告文案；`ms > 3000` ⇒ `cwarn` + `monitorEvent("undeposit", "slow ms=… cand=… depChars=…")`；`ms > 8000` ⇒ 本轮放弃 DB 版结果（回落 md，且不出账） | `scanUndepositedDb` 返回 `{ms}` | 表2-2.1；观测门 G-0 要求「日志带值」 |
| **G5** | **超大库降级**：`depText.length > 8MB`（今日 4.0 MB，2 倍余量）⇒ 跳过 includes 比对，返回 `{ok:false, why:"dep-too-large"}` + 如实标注，不出账 | `scanUndepositedDb` | 表2-2.1 最坏情况有界；也覆盖「库继续长大」 |
| **G6** | **不复用 `TOPICDB_SRC_CACHE`**：DB 版每次现读（203 ms 可接受），不新增第二个 TTL 缓存；若为了性能必须缓存，缓存键必须含「写代数」（`TOPICDB_HEALTH.lastWriteAt`），写后失效 | `#8793-8794/#8826-8848` 参照，不接线 | 表2-2.3：60 s 内刚沉淀仍报未沉淀 |
| **G7** | **出账双条件**：`n >= 3` **且** `now - lastSeen >= 7 天`（或 `>= 14 天窗口`）才删；`lastSeen` 语义 = 最近一次「本轮 items 中出现」的轮次时间 | `updateDepositWatch` | 表3-5：手动连发 3 轮即误删 |
| **G8** | **分类改「主题口径」（src 只做日期）**：raw = 日摘要/会话检查点/笔记/子代理摘要/日摘要明细主题（无日期主题用 `topic.created_at` 兜底并限窗）；deposited = 其余主题的**活句**（走 `_liveSentencesByTopic`，带墓碑过滤） | `scanUndepositedDb` | §4.2 实测 87/422 = 20.6% 假阳性；这是方案 §1.1-2 的实质修订 |
| **G9** | **事务深度前置**：扫描前 `store.transactionDepth() === 0`，否则 cwarn + 跳过 DB 版 | `index.js#22278` 前 | 表2-2.8；`TOPICDB_HEALTH.txDepthLeak` 已证明该缺陷出现过 |
| **G10** | **超大主题数安全方向**：`topics > 20000` ⇒ **回落 md 版并标注**，绝不返回空已沉淀侧（与 `#8832` preview 语义相反） | `scanUndepositedDb` | 表3-3 |
| **G11** | **cap 前排序 + 提高 cap**：候选按「src 日期 / created_at」倒序后再 `cap`；cap 300→500 建议 **800**（实测候选 841，500 只余 15.6%） | `scanUndepositedDb` | 表3-4 |
| **G12** | **取法 (a)**：`MemoryStore` 增公开 `allSentences()`（约 6 行，内部 `this._liveSentencesByTopic()` 摊平；**必须带墓碑过滤**，不要直接暴露 `be.listSentencesByTopic()` 的 34,169 物理行）；插件侧用 `store.topics()`（75 ms）取名字/状态做分类 | `memtopic/src/memory-store.mjs#485-501` 旁 | 表2-2.2 实测：203 ms vs 3,045 ms；墓碑过滤 506 行必须扣（否则被删句仍算已沉淀） |
| **G13** | **部署同步 + 版本门**：交付清单显式列「index.js + memtopic/src/memory-store.mjs（仓库与 `~/.dsh/profiles/web/plugins/memory/memtopic/` 两份）」；`_gate-freeze-sync.mjs` 增加 memtopic sha 一致性断言；版本三处对齐（`#635`/`version.txt`/`package.json`） | `_gate-freeze-sync.mjs#33-35` | 表2-2.9；当前两份同 sha（`DE2E7B94…`）说明**现在靠人肉同步** |
| **G14** | **日期口径硬规则**：`^sessions/(archive/)?(YYYY-MM-DD)` 取 src 日期；**src 无 ISO 日期 ⇒ 排除，禁止 created_at 兜底**；仅 `note:` 用 created_at | `scanUndepositedDb` | 表3-9（+411 假阳性）、表3-10（101 句反例） |
| **G15** | **兼容门**：①`updateDepositWatch(items)` 单参调用**保持旧行为**（默认不出账），出账只在显式 `opts` 下生效；②`export { scanUndeposited, updateDepositWatch }` 子串保持不变（新符号另起 export 行）；③md 版 `scanUndeposited` 一字不改（B9「必扫 archive」仍过） | `#3594`、`_test-fixed-removed.mjs#72/#96-111` | 表1-10/1-11；否则既有门红 |

### 5.1 对 Lead 三问的直接回答

**① 1.8 s 同步阻塞在 dream settle 是否可接受？**
**可接受，但必须带 G4/G5。** 依据：同进程同主线程已有同类同步先例——`store.exportMd()` 实测 **2,714 ms**，同步调用点在 `setTimeout` 回调里（`index.js#8963`、调度 `#9048-9051`）；settle 本身还做 md 扫描/笔记收敛/导出调度等重活。1.8 s 是**每次 dream 一轮一次**，不是每个工具调用一次；且它发生在 dream 子代理已结束之后（用户看到「整合完成」前后），不阻塞对话中的工具链。**不可接受的情形**：若实现选 (b)（+3.0 s ⇒ 合计 ~4.8 s）或未来库涨到 2 倍（includes 线性涨），则必须上 G5 降级。**建议**：不做异步分片（settle 是 async 函数但 store 全同步，分片只能靠 `await` 让出，反而引入 2.4 的 TOCTOU 与「半扫描快照」问题）。

**② 是否必须上 Aho-Corasick 或候选缓存？**
**都不必现在上。** 实测：841 条候选 × 4.0 MB 已沉淀串，`String.includes` **966 ms**（Lead 1,544 ms，差异来自串构造/候选数）；`Buffer.indexOf` **909 ms**（无实质收益）；整句 `Set` 判等 0 ms 但**语义变窄**（会把「嵌在长句里的字面量」判成未沉淀，与现 md 版口径不一致，不可用）。Aho-Corasick 单趟 4.6 MB / 849 模式估计可到 100~300 ms，但要 ~100 行新代码 + 新失败面（模式含中文/反斜杠/正则元字符），**收益 < 风险**。**结论：保持「拼一次串 + includes」+ G4 阈值 + G5 上限；只有当真实轮次 `ms > 3000` 连续出现时再考虑 AC（届时先测再上）。** 候选缓存不建议：原始侧每轮都在变，缓存键与失效比省下的时间更贵。

**③ `_liveSentencesByTopic()` 包装成公开 `allSentences()` 是否比插件侧 readTopic 循环更稳？**
**是，明显更稳，推荐方案 (a)。** 实测：`store._liveSentencesByTopic()` **203 ms**（33,663 活句，已扣 506 行墓碑）vs `store.topics()+readTopic()` **3,045 ms**；且 `_liveSentencesByTopic` 的墓碑过滤与 `readTopic` **同源**（`memory-store.mjs#485-501` 调 `_deletedSentenceIds`），插件侧循环则要自己承担视图/墓碑语义。三点注意：①公开方法必须是**薄包装**（`return [...this._liveSentencesByTopic().values()].flat()` 或返回 Map 由插件摊平），不要新造过滤逻辑；②**不要**直接暴露 `be.listSentencesByTopic()`（返回 34,169 物理行，含 506 条墓碑句，会让「已删除的句仍算已沉淀」）；③ledger 后端同样有 `listSentencesByTopic`（`backend-ledger.mjs#156`），包装对两种后端都成立。

### 5.2 影响面结论

| 面 | 是否波及 | 依据 |
|---|---|---|
| **核心功能**（记忆读写/检索/dream 整合） | **否** | 全部在 `try/catch` 内、只读、不进 health（`#22275`、`#22287`）；方案 §2 明确不改提取器/转播通道/health |
| **dream 结算** | **是（时间 + 失败面）** | settle 增加 ~1.8 s 同步阻塞；若实现有 bug（G1/G2 未落实）可能反向影响账本文件。必须保证「扫描异常不影响结算主流程」（现有 `catch` `#22287` 已满足，但**出账逻辑不得在 catch 外推进 n**） |
| **主题库读写** | **只读**，但 **API 面 +1** | 仅新增 `MemoryStore.allSentences()`（G12）；不新增写路径、不开事务；需部署两份 + G13 |
| **性能** | **是（+1.8 s/轮）** | 取库 203 ms + 分类 39 ms + includes 966~1,544 ms；对照先例 exportMd 2,714 ms |
| **启动** | **否** | 惰性加载不变（`topicDbEnsure` 仍只在需要时）；settle 时才读 |
| **数据一致性** | **账本文件层（是）；DB 层（否）** | DB 只读；`.deposit-watch.json` schema v1→v2（G3/G7/G15）；`.integrate.json` 仅既有 `progress.dangling` 通道写报告文本（无新增字段、无覆盖风险，实测其顶层无 deposit 键） |
| **产出物（G-9 判据，供审计 B 复核）** | **是** | ①报告文本（`.integrate.json` progress.dangling / notice / 日志）会变；②`.deposit-watch.json` 会变（schema+出账）；③DB 内容**不应变**（只读）；④导出视图 `_export/` 不应因本改动变化（但 `topicDbScheduleAutoExport` 在写路径触发，与本改动无关） |

### 5.3 建议的验收判据补强（供审计 B/实现使用）

1. 正例：`memory_note` 注入唯一字面量 → 下轮报告出现；**且**把同一字面量 `memory_dream_patch` 写进某 **knowledge 主题**（不是 sessions/ 来源主题）→ 下轮**不再出现**（这才是真正的负例；若写进「sessions/ 来源的已沉淀主题」，按方案口径仍会误报，正是 G8 要拦的形态）。
2. 口径反例回归：构造「已沉淀主题（src=sessions/2026-11-xx.md）+ 唯一字面量」→ DB 版**不得**报未沉淀（G8 鉴别用例；方案现状会 FAIL）。
3. 账本：旧 864 条 number 条目读入后，连续 3 轮空 items + `opts.allowOutAccount` 缺省 ⇒ **条目数不得减少**（G2/G15）；显式开启且 `rawSentences>0` 时 3 轮后按 G7 时间条件删除。
4. 降级：`TOPICDB.ready=false` / `topics=20001` / `depText>8MB` / `transactionDepth≠0` 四注入用例，均须「回落 md 或跳过 + 文案标注 + 账本零变更」。
5. 性能：`ms` 字段必须出现在返回与 monitorEvent 中；门断言阈值分支存在（源码级）。

---

## 6. 诚实记录（读了什么 / 没读什么 / 哪些是推断）

**已读（全文或成段）**
- 方案文档全文（96 行）。
- `index.js`：`#3400-3660`（scan/账本/周边）、`#8480-8660`（TOPICDB/ensure/sync）、`#8780-8920`（SRC_CACHE/topicDbSrcMap/导出）、`#8935-9064`（autoExport/调度）、`#10090-10170`（cache 复位/统计）、`#14080-14320`（dream patch → DB 写路径/`src` 形态）、`#20230-20320`（memory_note 写 `note:<sid8>`）、`#21425-21464`（DREAM_PATCH/dreamProgressPatch）、`#21900-21970`（settleDream 头部）、`#22150-22410`（settle 尾部/未沉淀接线/转播/互斥）、`#400-480`（字面量通道）。
- `memtopic/src/memory-store.mjs#370-530`（topics/_liveSentencesByTopic/_liveSentenceStatsByTopic）、`#2637-2651`（exportMd）；`memtopic/src/backend-sqlite.mjs#1-100`（事务/schema）、`#130-220`（listSentences*/insert 等）。
- `_test-fixed-removed.mjs#60-140`（A24/B8-B13 门断言）；`_gate-freeze-sync.mjs#1-45`；`_gate-plugin-load.mjs` grep（仅 PLUGIN_VERSION 用途）。
- 实测脚本：6 个只读探针（副本 DB + 真 `MemoryStore`）。

**没读（明确未覆盖，结论中如涉及均为推断）**
- `index.js` 其余约 2.2 万行（尤其 P2.5 检查点写入细节、`p25-topics.js`、`curation*.mjs`、`import.mjs` 全文、其余 24 个 `_test-*.mjs`、`_gate-*.mjs` 其余门）。
- 未跑真实 dream 轮（会写库，只读约束下不允许）；未验证 `settleListener` 真机送达、未验证 `.integrate.json` 并发写路径。
- 未量化「字面量索引主题」对已沉淀判定的遮蔽量（探针3 该段有实现 bug：`all` 查询未取 `topic_id` 导致遮蔽量恒 0，**该数不可引用**；报告未使用）。
- 未测 ledger 与 DB 候选的 firstSeen 重叠率（「首轮新增 ~422」是推断：864 条来自 md 时代 8~9 月条目，DB 候选来自近期笔记/检查点，重叠大概率很低）。
- 未测 ledger backend（`backend-ledger.mjs`）上的 `listSentencesByTopic` 行为（只确认方法存在 `#156`）。
- 事件循环/主线程判定是**代码结构推断**（`run.result.then` + 全同步 store 调用），未做 runtime profiling。

**实测环境与偏差**
- DB 快照 = `mem.db` + `-wal` + `-shm` 复制件（2026-11-11 22:2x），与真库可能有秒级差异；`-wal` 未 checkpoint 页已随副本一起读入。
- 与 Lead 数据的差异：原始侧我 904 句 / Lead 990 句；候选我 841 / Lead 849；includes 我 966 ms / Lead 1,544 ms；未沉淀我 422 / Lead 423。差异主要来自 ①窗口 cutoff 取整（我 `now-14d` 精确到毫秒、按 src 日期字符串比较）、②Lead 疑似把 `sessions/漏网补档-20260925.md`（101 句）按 created_at 兜底计入原始侧（这正是 G14 要拦的形态）、③串构造方式。**结论方向一致，不改变任何判定**。
- 临时产物：`E:\工具\插件开发调整\_tmp_audit_a\`（`probe.mjs`/`probe2.mjs`/`probe3.mjs`/`probe4.mjs`/`probe5.mjs`/`probe6.mjs` + DB 副本 + 账本副本）**已在本报告写完后删除**；真库与真账本未被写入（真库目录仅读）。

---

## 7. 附：关键实测数字速查

| 指标 | 值 |
|---|---|
| 主题数 / 句数（物理 / 活） | 620 / 34,169 / 33,663（墓碑 506） |
| `store.topics()` | 75 ms |
| `topics()+readTopic()` 循环 | **3,045 ms** |
| `store.exportMd()` | 2,714 ms |
| `be.listSentencesByTopic()` / `store._liveSentencesByTopic()` | 174 ms / **203 ms** |
| 窗口（cutoff 2026-10-28）原始侧 | 904 句 / 446,378 字 |
| 候选字面量（去重） | 841（>cap 500） |
| 已沉淀侧（src 口径） | 28,770 句 / 3,976,103 字 |
| `includes` × 841 | 966 ms（我）/ 1,544 ms（Lead） |
| 端到端（Lead） | **1,778 ms**；未沉淀 423 |
| 方案口径未沉淀 vs 主题口径未沉淀 | 422 vs 354 ⇒ **假阳性 87（20.6%）** |
| `sessions/archive/*` 句数 / created_at | 4,299 / 全部 2026-10-29（+411 假阳性风险） |
| `sessions/漏网补档-20260925.md` | 101 句，created_at 全 2026-10-29，主题 dormant（已下沉） |
| `note:` 句数 / created_at 范围 | 391 / 2026-11-05 ~ 11-11（无污染） |
| `.deposit-watch.json` | 864 条、全 `number`、52,028 B、age 12~54 天、>21 天 800 |
| `.integrate.json` | 382,598 B，34 个顶层键，**无 deposit 字段** |
| 部署 memtopic vs 仓库 | sha256 相同（`DE2E7B94…`），独立副本 |
