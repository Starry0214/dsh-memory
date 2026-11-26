# 审计 A · 空间优化 C1（`_export` 保留策略）与 C5（运维清理）

> **审计员**：space-audit（独立只读）｜**日期**：2026-11-17｜**对象版本**：`index.js` 1,745,091 B / 24,293 行（read 工具口径；`version.txt` 4.5.29）
> **待审方案**：`docs/方案-空间与性能优化-20261117.md`（271 行，已完整读）
> **范围**：仅 **C1**（`_export` 保留策略）与 **C5**（运维清理）；C2/C3/C4 不在本报告。
> **方法**：静态读源码 + 只读探测真机 `~/.dsh/memory/_export`、仓库 `_verify/`、`install.ps1`、`install-manifest.json`、`docs/CHANGELOG.md`、`docs/audit/*`。**未改任何代码、未构建、未部署、未删除任何文件。**

---

## 0. 结论速览

| 判定 | 内容 |
|---|---|
| **是否建议按方案原样实施** | **不建议**。方案 C1 的方向正确、收益真实（653.8 MB），但 **4 项阻断级缺陷** 会引入 manifest 不一致 / 假失败 / 误删风险；且它选择的"删整日目录 + 只留 2 天"是**全部候选方案里历史损失最大、删除面最大**的一种，而收益只比更稳的替代多 16 MB。 |
| **推荐替代** | **方案 B（同日只留最新 1 份，保留全部 18 个日期）**：省 **538 MB（79% 的方案收益）**、**零历史损失**、**不删任何目录**（只删目录内文件）、**不新增递归删除路径**（因此不进入本仓 0 字节事故族）。详见 §8。 |
| **C5** | 大方向可执行，但 4 条判据需要收紧 + 补"删前自检/删后验证"；另有一处与 C1 的**顺序依赖**（C5 若先于 C1 手工删 `_export`，等于把 C1 的真机验收基线一起删掉）。 |
| **产出物（G-9）** | 导出 md **内容不变**；`_export/.manifest.json` 的 **`exports[]` 会变短**（schema 不变）；**面板/升级提醒里的"md 文件数"会变小**（`memoryMdStats` 把 `_export` 计入 `layers.other`）——方案漏声明该变化。 |
| **历史事故同族？** | **不是同族**（C1 按目录名排序、无 0 字节产物、面板不读 `_export`），但**方案若改走"只删文件不删目录"的变体就不再安全**——那正是 0 字节族原始形态。见 §7。 |

**阻断项计数**：4 阻断 / 6 需修 / 3 可接受。

---

## 1. 表1 · 调用链（谁写、谁读、删旧会破坏谁）

| # | 角色 | 位置 | 事实 | 删旧导出的影响 |
|---|---|---|---|---|
| 1 | **写方 A**：结构变更后调度 | `index.js:9481`（在 `topicDbHealthTick` 内：`if (ok) topicDbScheduleAutoExport("write")`） | **每一次成功写主题库**都会尝试调度导出；由 30 min 节流兜住（`L9548`） | — |
| 2 | **写方 B**：会话启动注入 | `index.js:13710`（`topicDbInjectionParts` 内 `topicDbMaybeAutoExport("session")`） | 额外 6 h 门槛（`L9549`） | — |
| 3 | **写方 C**：rename/merge 后 | `index.js:14058`（`topicDbScheduleAutoExport("rename")`） | 同上节流 | — |
| 4 | **调度器** | `index.js:9709-9724` | `pending` 内存去重 + `setTimeout(…, 25)` 异步执行（`L9718-9721`） | — |
| 5 | **执行体** | `index.js:9608-9706` `topicDbAutoExport` | `inFlight` 内存互斥（`L9615/L9630/L9704`）；`store.exportMd()` 全量快照（`L9633`）；写 `<day>/memory-export-HHMMSS-ms.md`（`L9646-9648`）、当日 `.manifest.json`（`L9656-9669`）、全局 `.manifest.json`（`L9671-9681`） | **这是唯一写 `_export` 的路径** |
| 6 | **读方 ①（业务）** | `index.js:9576-9602` `topicDbExportManifest` / `topicDbExportLastAt` | 只读 `_export/.manifest.json` 的 **`lastExportAt`**，用作**节流锚点**（跨进程重启） | 只要 `lastExportAt` 字段保留 ⇒ 无影响。**若 prune 重写 manifest 时丢掉该字段 ⇒ 节流失效、立刻再导出一次** |
| 7 | **读方 ②（导出 md 内容）** | — | **全仓无任何代码读取 `_export/*.md`**（grep `_export` 全量核对：`index.js` 内命中全部是写侧/路径常量/守卫白名单） | 无影响 |
| 8 | **读方 ③（面板）** | `index.js:17961-18013` `buildMemoryDocStatus` | 只列 `global.md/index.md/tools/*/projects/*/knowledge/*/sessions/*`；**不枚举 `_export`** | 无影响（这也解释了 CHANGELOG L1147-1149 的事故为何不会再从这里复发） |
| 9 | **读方 ④（md 文件数统计）** | `index.js:13445-13483` `memoryMdStats` → `L13474-13481`「其他顶层目录：只数，归 other」 | **`_export` 不以 `.` 开头 ⇒ 被递归 walk，115 个 md 计入 `layers.other` 与 `total`** | **有影响**：`computeUpgradeState().mdCount`（`L13561/L13563`）与面板「待迁移 N 个 md」（`L11172`）、升级提醒文案（`L13638`）的数字会下降 |
| 10 | **守卫 ①（写闸豁免）** | `index.js:5846` 注释「`_export/**`、global.md/index.md 不匹配」 | `_export` 对写工具**放行**（不属于受保护层） | prune 若放在该豁免之外实现，**不会被内容闸拦**——需自己造护栏 |
| 11 | **守卫 ②（读闸豁免）** | `index.js:20029/20041` | `_export/**` 不受「导出视图禁止读取」限制 | 无影响 |
| 12 | **守卫 ③（dream 裸路径闸）** | `index.js:15045-15053` | 只匹配 `projects|knowledge|sessions|tools/*.md`，**不含 `_export`** | 无影响 |
| 13 | **安装器** | `install.ps1:1156-1161` | `_export` 与 `node_modules/memory_backup/_backup/tmp` 同列 **skip 名单**（安装/遗留 md 统计时整树跳过） | **无打包耦合**；但注意与 #9 口径不一致（见 §11 缺口） |
| 14 | **`install-manifest.json`** | 全文件 | **无 `_export` 条目**；只登记 index.js/client/memtopic 等 | 无影响（但 C1 改 `index.js` ⇒ 打包时 manifest 需重算 sha；当前 manifest 已是旧版 4.5.23 vs 实际 4.5.29，属既有陈旧，不是 C1 引入） |
| 15 | **`payload/`** | `payload/dsh-memory-<ver>.zip` | 只有插件包，**不含 `_export`** | 无影响 |
| 16 | **测试夹具 ①** | `_verify/topicdb-p6-check.mjs:14-17, 29-31` | 用 `os.tmpdir()` 造 `DSH_HOME`/`DSH_MEMORY_ROOT` ⇒ **门跑在临时目录，不会碰真机 `_export`** | 安全；但该门 **断言了 manifest**（见下） |
| 17 | **测试夹具 ①'** | `_verify/topicdb-p6-check.mjs:48`（`exportFiles()` 递归列 `_export/**/*.md`）、`:109-112`、`:253-255` | **M01 断言 `gMan.exports.length === 1`、`dMan.exports.length === 1`；M08 断言 `man.exports.length >= 2`** | **C1 必须重跑此门**；当前门内所有导出都发生在同一天 ⇒ prune 若按"保留日期"裁剪，计数仍满足；但**门里没有任何 prune 断言** ⇒ C1 属"无门变更"，必须新增 |
| 18 | **测试夹具 ②** | `_verify/dream-nomd-check.mjs:84,169-175` | 手工造 `_export/2026-10-30/x.md` 夹具，断言**读 `_export` 不被拦**（D11） | 该门**不调用 AutoExport**��grep 确认）⇒ 无 prune 交互；若将来接入需注意夹具目录可能被 prune 删掉 |
| 19 | **测试夹具 ③** | `_verify/install-newuser-smoke.mjs:52` | 快照时**显式排除 `_export`** | 无影响 |

**调用链结论**：`_export` 是**纯写向的派生目录**——除"节流锚点 `lastExportAt`"与"md 计数"两个**弱读**外，无任何功能依赖。所以"删旧导出"在功能上**基本安全**；真正的风险全部集中在**写入侧的一致性**（表2）与**删除动作本身**（表3）。

---

## 2. 表2 · 状态 / 线程 / 锁 竞态（风险等级 + 护栏）

| # | 场景 | 事实（file:line） | 会发生什么 | 等级 | 必须的护栏 |
|---|---|---|---|---|---|
| R1 | **内存 manifest 复活已删条目** | 内存 `TOPICDB_EXPORT.manifest` 由 `L9671` 懒加载并缓存，`L9682` 被赋成 `nextGlobal`（含 `exports[]`）；下次导出 `L9678` 用 `(global.exports||[]).concat([entry])` 续写 | prune 若**另建对象**写盘（或只改磁盘），`TOPICDB_EXPORT.manifest` 仍是**裁剪前**的数组 ⇒ 下一次导出把**已被 prune 的条目原样写回** `.manifest.json` ⇒ 磁盘 manifest 长期指向已删文件。实测当前 manifest 50 条**全部存在**（0 悬空）且窗口为 11-03~11-16；按方案裁剪到 2 天后，其中约 **45/50** 条会指向已删文件，却因复活机制**无法自愈** | **阻断** | prune 结束时**必须**把裁剪结果回写到同一引用：`TOPICDB_EXPORT.manifest = trimmed`（并保持 `manifestLoaded = true`）；或彻底改为**按现存的 `file` 重建 `exports[]`**（自愈，推荐） |
| R2 | **`inFlight` 只是进程内布尔** | `L9615/9630/9704` | 同一进程内安全；两个 DSH 进程（desktop + web profile / 两个 App 实例）同时导出时，**全局 manifest 是读-改-写**，会丢条目（**这是既有缺陷，不是 C1 引入**）；prune 若也写该 manifest，则竞争面 +1 | 中 | ① 明确写进文档"假设单 Host 进程"；② 或加跨进程锁文件（`.export.lock`，`flag:'wx'`，与 `session-search.mjs` 的 `.build.lock` 同款先例）；③ prune 必须在**同一同步段**内完成"读→裁→写"，不留 await 间隙 |
| R3 | **prune 与导出交错（同进程）** | `L9618` 节流、`L9630` inFlight、`L9718` setTimeout 25 ms | 若 prune 被实现成**另一个 setTimeout / 另一次调度**，可能与下一次导出交错（导出正在写 day manifest 时 prune 删了该 day 目录） | 中 | prune 只允许作为 `topicDbAutoExport` 的**同步尾段**执行；**不得**另起定时器；不新增调度入口 |
| R4 | **异常污染 `res.ok`** | `L9697-9702`：任何抛错 ⇒ `res.ok=false` + `cwarn("自动导出失败")`；`L9695` 才写 `lastResult` | 若 prune 的 `rmSync` 抛错且**未用内层 try 包住**，则一次**成功的导出被判为失败**，日志语义反转，`lastResult` 与真机事实矛盾 | **阻断** | prune 整段（含目录枚举）必须**独立 try/catch**，异常只写自己的 `res.prune.error`；**绝不**让 `res.ok` 变 false；且必须在 `L9695` 之前完成（或在之后单独赋值，不覆盖 `res.ok`） |
| R5 | **导出失败仍执行 prune** | `L9697-9705`（catch → finally） | 库不可用/导出失败时若 prune 仍跑（例如放在 finally），会在"库状态坏"的时候把历史快照删掉，失去回看基线 | 中 | 只在 `res.ok === true` 分支调用 prune；**不得**放 finally |
| R6 | **`lastResult` 无人消费** | grep `lastResult` 全仓：仅 `L9559/L9695/L9701/L9799`（定义+赋值+复位），**无任何读取方**（面板 `renderStatsPage`/`buildMemoryDocStatus` 均不读；`monitorEvent` 不涉及） | 方案 §2.3-3 声称"可从既有日志看到"——**不成立**：`lastResult` 是只给测试钩子（`__topicdbExportState`，`L14120`）用的死状态。prune 若静默失败，**人看不见** | **阻断**（对"失败可观测"这一硬要求） | ① `cwarn` 一行（可进 `LOG_RING`→面板实时日志，`L1875-1889/L1891`）；② 或 `monitorEvent("export-prune", …)`（`L6780`，落 `.monitor.json`）；③ 至少其一，且**不得**只在 `lastResult` 里 |

---

## 3. 表3 · 边界（会发生什么 + 兜底）

| # | 边界 | 会发生什么（按方案原文实现） | 兜底要求 |
|---|---|---|---|
| E1 | `_export/` **不存在**（全新用户 / 被手工删） | `fs.readdirSync(_export)` 抛 `ENOENT` | 必须 try/catch 视为"无可裁剪"返回 `{kept:0,removed:[]}`；**不得**上抛 |
| E2 | 只有 **1** 个日目录 | `keepDays=2` ⇒ 保留该 1 个，删除 0 个 | 正确；需单测固定 |
| E3 | 日目录名**畸形**：`2026-13-45` | 正则 `^\d{4}-\d{2}-\d{2}$` **放行**；字典序 `"2026-13-45" > "2026-11-16"` ⇒ 被当成"最新"**保留**，而真实的 `2026-11-15` 被删 | **需修**：加语义校验（形状 + `new Date` 可解析 + `toISOString().slice(0,10)` 回写逐字相等）。同款 bug 本仓已有先例：`tools/session-search.mjs:935-940`（R-10 修复，专治 `2026-02-30` 这类"格式对、日历不存在"的值） |
| E4 | 日目录名 `20261101`（无横线） | 正则不匹配 ⇒ **永不删**，永久堆积 | 可接受（安全方向），但建议 prune 结果里返回 `ignored:[...]` 便于发现 |
| E5 | 非日期条目（`.manifest.json`、`evil/`、`.trash-x/`） | 按方案 §2.2-2 保留 | 正确；需单测固定（方案已列） |
| E6 | 日目录是**符号链接 / Windows junction** | 方案护栏写「父目录必须 `portable(MEMORY_ROOT)+"/_export"`（先 `path.resolve` 归一后比对）"。**`path.resolve` 不解析符号链接**，因此该断言**挡不住**"`_export/2026-11-01` 是指向别处的链接"。Node `rmSync(recursive)` 对 symlink 条目是 unlink（不跟随），对 junction 依平台实现而定，**本机未验证** | **需修**：① 用 `path.resolve` 拼路径 + `fs.realpathSync` 解析父目录后**再**比对；② 对每个候选先 `lstatSync`，`!isSymbolicLink() && isDirectory()` 才删；③ 显式断言 `basename` 不含分隔符（正则已保证） |
| E7 | `EBUSY` / `EPERM`（杀软、索引器、OneDrive 客户端占用） | `rmSync(..., {force:true})` 只吞 `ENOENT`，**`EBUSY/EPERM` 会抛**。方案说"逐个 try/catch，失败只记 cwarn 不中断" ⇒ 行为正确 | 补充：建议 `{recursive:true, force:true, maxRetries:3, retryDelay:150}`；单条失败**不得**中断其余目录；失败列表进 `cwarn` |
| E8 | `keepDays` = `0` / 负数 / `NaN` / `"2abc"` / `" 2 "` | 方案只写「`keepDays = Math.max(1, ...)`；绝不允许 0」。**`Math.max(1, NaN)` 仍是 `NaN`**。若实现是 `names.slice(0, len - keepDays)` ⇒ `len - NaN = NaN` ⇒ `slice(0, NaN)` = **空数组** ⇒ **全部删除**（含刚写的当次导出）；若是 `names.slice(-keepDays)` ⇒ `slice(-NaN)` = 全量 ⇒ 不删（恰好安全）。**方向取决于实现细节**，不能靠 `Math.max` 兜 | **阻断**：必须 `const k = Number(raw); if (!Number.isInteger(k) || k < 1) k = TOPICDB_EXPORT_KEEP_DAYS_DEFAULT;`（默认常量 ≥1，绝不回落到 0/NaN）；并加 `TOPICDB_EXPORT_KEEP_DAYS = Math.max(1, Number.isInteger(...) ? ... : 2)` 的单元断言（含 `0 / -1 / NaN / "2" / 2.5 / Infinity`） |
| E9 | prune **中途被杀**（用户关机 / 进程崩） | `rmSync` 递归非原子：某日目录可能"删了一半"，且该日 `.manifest.json` 可能已被删（若先删 `.manifest.json` 则更糟） | ① 删除顺序：**先删 md，最后删当日 `.manifest.json`，最后再 `rmdir`**；② 幂等：下次触发继续删残留；③ 全局 manifest 用"按现存文件重建"的写法自愈（同 R1） |
| E10 | 同一天有 **20** 个导出（11-02 实测 20 个 / 130.36 MB） | 方案只按**日**保留 ⇒ 当日内 19 个重复快照**全部保留**，直到该日过期 | 这是方案的最大浪费点，也是推荐方案 B 的收益来源（见 §8） |
| E11 | `topicDbExportDateStr` 用**本地时间**（`L9565-9568`: `getFullYear/getMonth/getDate`），而 manifest 的 `iso`/`at` 用 **UTC**（`L9650`） | 目录名 = 本地日，`entry.date` 也是本地日（`L9650` 传 `date`）⇒ 二者一致，**按名字排序可靠**。但**若 prune 用 UTC 算截止日**，跨 0 点会错一天 | prune 必须用**同一函数** `topicDbExportDateStr()` 生成比较基准，**不得**自造 `new Date().toISOString().slice(0,10)` |
| E12 | 迁移/备份还原把 `_export` 目录整体挪走再放回 | 不影响（无 mtime 依赖，按名排序） | — |

---

## 4. 表4 · 风险分级

### 阻断（不改不允许实施）

| 编号 | 项 | 证据 |
|---|---|---|
| **B1** | 内存 manifest 复活已删条目 ⇒ 永久悬空指针 | 表2 R1；`index.js:9671-9683` vs prune 调用点 |
| **B2** | prune 异常污染 `res.ok`，把成功导出标成失败 | 表2 R4；`index.js:9697-9702` |
| **B3** | `keepDays` 解析无强校验，`NaN` 在两个可能实现之一里会导致**全删** | 表3 E8；方案 §2.3-2 只写 `Math.max(1,…)` |
| **B4** | 产出物变化未声明：`memoryMdStats()` 把 `_export` 计入 `layers.other`/`total`（`L13474-13481`）⇒ prune 后 `computeUpgradeState().mdCount`（`L13561`）、面板「待迁移 N 个 md」（`L11172`）、升级提醒（`L13638`）数字都会变；G-9 必须显式声明并给基线 | 表1 #9 |

### 需修（可实施但必须补）

| 编号 | 项 | 证据 |
|---|---|---|
| **N1** | 日期名只校验形状、不校验日历合法性（`2026-13-45` 会被当最新保留） | 表3 E3；先例 `session-search.mjs:935-940` |
| **N2** | 路径逃逸护栏用 `path.resolve` 挡不住 symlink/junction；需 `realpath` + `lstat().isSymbolicLink()` | 表3 E6；方案 §2.3-1 |
| **N3** | **无 dry-run / 无人工入口**：方案 §2.3-3 明确「复用面板？**不改**」⇒ 用户无法先看"要删什么"。首次上线就会在**后台自动删 16 个目录 / 653.8 MB**，不可预览、不可撤销 | 方案 §2.2-「首次执行的迁移」+ §2.3-3 |
| **N4** | `_export` 不存在 / 空目录的 `ENOENT` 未处理 | 表3 E1 |
| **N5** | 失败不可观测（`lastResult` 无消费方） | 表2 R6 |
| **N6** | **P6 门无 prune 断言**：`_verify/topicdb-p6-check.mjs` 只断言导出（M01/M08，`:109-112`、`:253-255`），C1 属"新增行为零覆盖"；且该门跑在临时根（`:14-17`）⇒ **C1 的真机行为完全不被门覆盖** | 表1 #16/#17 |

### 可接受（记录即可）

| 编号 | 项 | 说明 |
|---|---|---|
| **A1** | 跨进程 manifest RMW 丢条目 | 既有缺陷（非 C1 引入）；单 Host 进程假设成立时无实际风险 |
| **A2** | prune 首次执行会在 `setTimeout(…,25)` 的同步段内删 16 个目录/115 文件（约 0.2–2 s 事件循环阻塞） | 一次性，可接受；建议分批（每日目录一次 `setImmediate`）或干脆用推荐方案 B（只删 97 个文件、不删目录） |
| **A3** | 历史快照不可再生 | 方案 §2.5 称"派生数据可随时重出"——**只对"当前状态"成立**，历史某日的库内容是**不可重建**的。这属于"产品取舍需用户签字"，不是技术缺陷（详见 §8） |

---

## 5. G-9 · 产出物判据

| 产出物 | 是否改变 | 证据 / 说明 |
|---|---|---|
| `_export/<day>/memory-export-*.md` **内容** | **否** | 内容只来自 `store.exportMd()`（`L9633`）+ `writeFileAtomic`（`L9648`），prune 不参与生成链 |
| `_export/<day>/.manifest.json` | **是（被删的日目录整体消失）**；保留日的当日 manifest **不变** | `L9656-9669` |
| `_export/.manifest.json` | **是**：`exports[]` 变短；`version/lastExportAt/lastExport/dir/updatedAt` **不变**（字段集合与类型不变） | `L9672-9681` |
| 面板「记忆文档状态」卡（md-only，默认隐藏） | **否** | `buildMemoryDocStatus`（`L17961-18013`）不读 `_export` |
| 面板「待迁移 N 个 md」/ 升级提醒文案 / `__topicdbStats().upgrade.mdCount` | **是**（数字变小） | `memoryMdStats`→`L13474-13481`；`L13561/L13563`；`L11172`；`L13638` |
| `.monitor.json`、`.integrate.json`、`mem.db` | **否** | prune 不触碰；**仅在**采纳 N5 建议后 `.monitor.json` 会新增事件行 |
| `session_search` / `memory_*` 工具结果 | **否** | 无交叉 |

### 可执行验证（只读，审计基线已取）

**基线样本（本文档写作时实测）**
```
_export/2026-11-15/memory-export-232713-249.md   bytes=8140640
  sha256=3a7613f4596682a44f135ce67b64f78975133f35f8f557ec1a30337b215769a8
_export/2026-11-16/memory-export-075450-901.md   bytes=8096744
  sha256=b959dc6272a11ec57266e82ea87bdf76412f260c678c501f7382941139d14626
_export/ 全局 manifest：exports=50，存在=50，悬空=0
_export/ 总量：18 个日目录 / 115 个文件 / 676.96 MB
```

1. **md 内容不变**
   ```powershell
   Get-FileHash 'C:\Users\Starry\.dsh\memory\_export\2026-11-16\memory-export-075450-901.md' -Algorithm SHA256
   ```
   期望：prune 前后 **`b959dc62…d14626` 逐字相同**。

2. **manifest 无悬空（自愈判据）**
   ```powershell
   $j = Get-Content 'C:\Users\Starry\.dsh\memory\_export\.manifest.json' -Raw | ConvertFrom-Json
   $j.exports | ForEach-Object { Test-Path (Join-Path 'C:\Users\Starry\.dsh\memory' ($_.file -replace '/','\')) } | Group-Object
   ```
   期望：**全为 `True`**（当前实测 50/50 True）。若出现 `False` ⇒ B1 未修好。

3. **节流锚点未丢**
   ```powershell
   (Get-Content 'C:\Users\Starry\.dsh\memory\_export\.manifest.json' -Raw | ConvertFrom-Json).lastExportAt
   ```
   期望：prune 前后**同一个毫秒数**（实测 `1794786890901`）。

4. **md 计数变化（声明项，不是 bug）**
   ```powershell
   node -e "const m=require('E:/工具/插件开发调整/dsh-memory-plugin/index.js');"   # 不可直跑；用门的口径代替
   ```
   替代：跑 `_verify/topicdb-p6-check.mjs` 或对照面板 md-only 卡片前后 `total` / `layers.other`，期望 **other 下降 ~113**。

---

## 6. 失效路径（≥3，落到 file:line）

1. **manifest 悬空复活**（最可能静默发生）
   prune 只写磁盘不回收内存对象 ⇒ `index.js:9671-9683` 在下次导出时把被删条目 `concat` 回去。**症状：导轨不报错、导出一切正常，`.manifest.json` 里 48/50 条指向不存在的文件**。任何"按 manifest 遍历导出"的后续功能（未来若做"快照回溯"UI）都会 404。
2. **成功导出被判失败**
   若 prune 调用点落在 `index.js:9632-9696` 的 try 块内、且内层无 try，`rmSync` 的 `EPERM`（杀软）会让 `L9697` 的 catch 执行：`res.ok=false` + `cwarn("自动导出失败")`。**症状：导出明明成功、日志报失败，且 `lastResult.ok=false` 覆盖真值** ⇒ 排障被带偏。
3. **`keepDays` 传入非法值 ⇒ 当次导出被自己删掉**
   若实现为 `names.slice(0, names.length - keepDays)`，`keepDays=NaN` ⇒ `slice(0, NaN)` = 空 ⇒ 目标集合 = **全部目录**（含刚写的今天）。**症状：导出成功后立刻消失，且 `lastExportAt` 指向的文件不存在**。方案只写了 `Math.max(1,…)`，挡不住 NaN。
4. **畸形日期名挤掉真实最新日**
   `2026-13-45` 通过正则（方案 §2.2-1）、字典序最大 ⇒ 进入"保留集"，真实 `2026-11-15/16` 进入"删除集"。**症状：最新两天的快照被删，反而留下一个手工/异常产生的假目录**。同族先例：`session-search.mjs:935-940`。
5. **`_export` 缺失时上抛 ⇒ 导出报错**
   `L9697` 的 catch 会把 `ENOENT` 变成"自动导出失败"，而导出本身其实已成功（因为 prune 在写完之后）。**症状：全新环境/手工清理过的机器上，每次导出都打一条假失败日志**。
6. **`detectUpgradeState` 数字漂移**
   `L13585`：`if (libraryEmpty && md.total > 0) return "not_migrated"`。极端情形（库空 + `_export` 是唯一 md 来源）下 prune 把 `md.total` 压到 0 ⇒ 状态从 `not_migrated` 翻转成别的分支，**升级提醒消失**。本机不触发（knowledge/projects 仍有 326 个 md），但属于可编程失效面。
7. **C5 先于 C1 执行 ⇒ 毁掉 C1 的真机验收基线**
   C5 表格第 1 行就是"手工先删 `_export` 旧日目录"。若先手工删，则 C1 上线时 `_export` 只剩 2 天，**"首次触发删 16 个"的真实场景永远无法验证**，且方案 §2.4 的真机验收（"改完触发一次导出 → 只剩 2 个日目录"）失去意义。**顺序必须 C1 在前、C5 在后**（方案 §8 已这样排，但 §6 又写"或手工先做一次"，两者矛盾）。

---

## 7. 历史事故搜索与同族判定

**检索范围**：`docs/CHANGELOG.md`、`docs/audit/*.md`、全仓脚本；关键词 `_export` / `prune` / `轮转` / `清空` / `0 字节` / `mtime`。

| 事故 | 出处 | 机制 | 与 C1 同族？ |
|---|---|---|---|
| **面板把 0 字节文件当最新** | `CHANGELOG.md:1147-1150` | ①面板只列"今日+最近 3 份"；②按 **mtime** 排序；③**30 天轮转把文件复制进 `archive/` 后清空原文件 ⇒ mtime 被刷新** ⇒ 0 字节文件占满名额 | **不是同族**。C1 ①按**目录名**排序（显式规避 mtime，方案 §2.2-1 已吸取该教训）；②产物只有"整目录"或"完整文件"，**不产生 0 字节文件**；③面板 `buildMemoryDocStatus` **根本不读 `_export`**（`L17961-18013`）。**但**：若把方案改成"只删目录内文件、保留目录"的变体（见 §8 方案 C'），一旦某日删空 ⇒ **空日目录 + 未来若有人枚举 `_export` 就会精确复现该族**。这就是我推荐"同日保留 1 份"而**不是**"删光某日文件"的原因：保留份保证目录永不为空。 |
| **轮转副本未校验 ⇒ 原文变 867 B 空壳** | `CHANGELOG.md:1050-1051`；`index.js:18138-18180`（含 v2.6.8 修复：复制前后 sha 比对、hash 必须在清空**之前**取） | 复制失败仍清空源 | **不是同族**（C1 无复制步骤，是纯删除派生数据）。但它确立了本仓对"删除/轮转类改动"的验收范式：**先校验副本/替代物，再动源**。C1 的可类比范式 = **先确保全局 manifest 与保留集合一致，再删目录**（即先写新 manifest、后删；顺序反了就会在崩溃窗口留下悬空） |
| **`_export` 快照字节不减** | `docs/audit/digest-retire_AUDIT_2026-11-05.md:111, 261, 304` | 已归档主题仍全量进快照 ⇒ 每天 10~19 份 / 67~130 MB | **同源但不同族**：那次是"接受快照不减"的既定语义；C1 正是在改这条既定语义。**审计意见**：该文档已把"_export 每天 10~19 个文件、67~130 MB"列为**已知且被接受**的事实——C1 若要改，应在 CHANGELOG 里显式写"推翻 2026-11-05 接受的 R6 语义"，否则后人会以为是回归 |
| **导出是"全量快照、无单主题入口"** | `docs/audit/457-topic-evolution_CRA_2026-11-09.md:113-114, 203` | `store.exportMd()` 每次 2.3–3.3 s 全量 | 说明"保留策略"只能按"快照"粒度做，**不可能按主题做差量** ⇒ 支持 C1 方向，但同时说明**历史快照不可重建**（方案 §2.5 的说法需修正） |
| 其它 `prune` 命中 | `docs/audit/454-checkpoint-quality_CRA_2026-11-08.md`（p25 会话主题 prune）、`docs/audit/457-*`（alias FIFO 上限） | 均为**主题库内容**的裁剪，与 `_export` 目录无关 | 无关；但可借用其"**只删写前读到的集合**（`#8619`）"纪律 → C1 对应纪律 = **只删本轮 `readdir` 刚列出的集合**，不用缓存名单 |

**结论**：C1 **不是** 2026-08 那次 0 字节/mtime 事故的同族复发；但它踩在同一条"**删除派生数据**"的经验曲线上，必须继承该血统的两条纪律：① **永不产生空壳/0 字节产物**；② **先确认替代物（这里 = manifest 一致性）再删**。

---

## 8. 方案对比（含 ≥2 个更小更稳的替代）

> 实测基线：`_export` = 18 个日目录 / 115 个文件 / **676.96 MB**；每日文件数 2–20（11-02 最多 20 个 / 130.36 MB）；单份约 6.7–7.8 MB。

| 方案 | 做法 | 省 | 历史损失 | 删除面 | 新增风险面 | 代码量 | 评定 |
|---|---|---|---|---|---|---|---|
| **A（方案原文）** | 保留最近 **2 个日目录**，其余**整目录 `rmSync`** | **653.8 MB**（677 − 15.46 − 7.72） | **16/18 天全丢**（只剩最近 2 天） | **16 个目录 / 110 个文件** 递归删（保留 11-15 的 3 份 + 11-16 的 2 份） | manifest 复活（B1）、rmSync 递归非原子（E9）、symlink/junction（E6）、EBUSY（E7） | 中 | 收益最高，但代价与风险面也最大 |
| **B（推荐）** | **同一天只留最新 1 份 md**（按文件名内 `HHMMSS` 排序），**保留全部日期目录**；暂不做天龄淘汰 | **538 MB**（677 − 18×7.7 ≈ 139） | **0（18 天日快照全保留）** | **97 个文件**，**不删任何目录** | 无递归删除 ⇒ E6/E7/E9 全部消失；manifest 只需按"现存文件"重建 ⇒ R1 反而更易修 | **小**（一个 `readdir + sort + unlink` 循环） | **推荐**。收益 = 方案的 82%，风险面显著更小 |
| **C** | **只按 manifest `exports[]` 白名单**删（删条目 ∨ 删文件），不扫目录 | 取决于窗口（当前 50 条上限 ⇒ 最多删到剩 50 个文件，约 300 MB） | 受 50 条上限约束，本想删的可能不在白名单 | 文件级 | 白名单本身可能悬空/过期 | 小 | 太保守，收益不稳定 |
| **C'（危险变体，仅对比）** | 只删目录内文件、保留空目录 | 同 B | 低 | 文件级 | **产生空日目录 ⇒ 精确复现 0 字节族** | 小 | **禁止** |
| **D** | 不改代码，只**手工清一次** | 一次 ~650 MB，之后**继续涨**（实测 18 天 677 MB ⇒ 约 37 MB/天） | 取决于手工删法 | 全人工 | 无 | 0 | 只能当 C1 未上线前的临时手段；**一年会长回 ~13 GB** |

### 推荐：**B**，理由（按重要性）

1. **零历史损失**：18 天的日快照全部保留（"上周库长什么样"仍可查），而 A 会砍到只剩 2 天。用户前提是"不影响使用"，A 实际砍掉了一项**不可再生**的能力。
2. **删除面最小**：只 `unlink` 97 个文件，**不删任何目录** ⇒ 不触发 `rmSync(recursive)` 的 symlink/junction/EBUSY/半删残留（表3 E6/E7/E9 全部不适用）。
3. **不会产生空目录**：每日至少保留 1 份 ⇒ 天然规避本仓 0 字节族（§7）。
4. **manifest 更易自愈**：既然只删文件，可以直接"**按 disk 上现存的 md 重建 `exports[]`**"，一次解决 B1（复活）与 E9（半删残留）。
5. **可增量演进**：先上 B（538 MB / 零风险），观察 2 周后再决定是否加"天龄淘汰"（那时才有必要碰"删整目录"，且只对 >30 天的老目录，风险窗口远离当前活跃数据）。
6. 若坚持要 A 的 653.8 MB：**至少在 A 之上叠加 B 的"同日去重"**（A 单独实施时，当日内 19 份重复快照也要等到该日过期才释放）。

---

## 9. 必须加的护栏清单（逐条编号）+ 方案缺失项

### 9.1 方案**已列**的护栏（本审计认可）

| 编号 | 方案原护栏 | 审计意见 |
|---|---|---|
| P1 | 只删精确匹配 `^\d{4}-\d{2}-\d{2}$` 的目录（§2.2-1） | 认可，但**不足**（见 M1） |
| P2 | 永不删 `.manifest.json` / `_export/` 本身 / 非日期条目（§2.2-2） | 认可 |
| P3 | 逐个 try/catch，失败只 `cwarn` 不中断（§2.2-3） | 认可，但**必须配合 M2**（不得污染 res.ok） |
| P4 | `keepDays ≥ 1`（§2.3-2） | **不足**（见 M3） |
| P5 | 异常吞掉、不中断导出（§2.3-4） | 认可 |

### 9.2 方案**缺失**、必须补的护栏

| 编号 | 护栏 | 针对 | 验收方式 |
|---|---|---|---|
| **M1** | **日期语义校验**：`^\d{4}-\d{2}-\d{2}$` + `new Date` 可解析 + `toISOString().slice(0,10)` 逐字回写相等；不合法 ⇒ 视为"非日期条目"**永不删** | E3 | 单测：造 `2026-13-45`、`2026-02-30`、`20261101`、`9999-99-99` ⇒ 断言全部不被删且被记入 `ignored[]` |
| **M2** | **prune 异常不得改变 `res.ok`**：prune 用独立 try/catch，结果只写 `res.prune`；且只在 `res.ok===true` 时执行（不得放 finally） | R4/R5 | 单测：注入一个必抛的 `rmSync`（权限/占位）⇒ 断言 `res.ok===true` 且 `res.prune.error` 非空 |
| **M3** | **`keepDays` 强校验**：`const k = Number(raw); if (!Number.isInteger(k) \|\| k < 1) k = DEFAULT(≥1)`；显式拒绝 `0/-1/NaN/Infinity/2.5/"2abc"`；默认常量单独导出供门断言 | E8 | 单测 6 组非法值 ⇒ 断言"至少保留 1 个（当次导出）" |
| **M4** | **路径逃逸双断言**：`path.resolve` 拼 + `fs.realpathSync` 解析父目录比对；每个候选 `lstatSync` 且 `!isSymbolicLink()`；`basename` 不含分隔符 | E6 | 单测：造 junction/symlink 指向外部目录 ⇒ 断言被跳过并记 `skippedUnsafe[]` |
| **M5** | **manifest 一致性**：裁剪后**按 disk 现存 `file` 重建 `exports[]`**，并**回写内存** `TOPICDB_EXPORT.manifest`（保持 `manifestLoaded=true`）；**保留 `lastExportAt`/`lastExport`/`version`/`dir` 原值** | B1/E9 | 门断言：prune 后立即再导出一次 ⇒ manifest 内 `exports.every(file exists)` 且 `lastExportAt` 单调递增未回退 |
| **M6** | **dry-run + 可预览**：`topicDbExportPrune({dryRun:true})` 返回 `{wouldRemove:[], bytesFreed}`；并提供一个**只读**入口（测试钩子 `__topicdbExportPrune` 即可，不必改面板） | N3 | 门：dry-run 后断言目录树**逐字节不变**（复用 `_verify` 的 snapshot 手法，但**要包含 `_export`**，不能像 `install-newuser-smoke.mjs:52` 那样排除） |
| **M7** | **失败可观测**：至少 `cwarn` 一行（进 `LOG_RING`→面板实时日志）；建议另发 `monitorEvent("export-prune", "kept=N removed=M failed=K")` | R6/N5 | 门：注入失败 ⇒ 断言 `LOG_RING` 有新 warn 行 / `.monitor.json` 有新事件 |
| **M8** | **无 `_export` / 空目录 / 单目录** 三态不抛错 | E1/E2 | 单测三态，断言 `{ok:true, removed:[], kept:N}` |
| **M9** | **删除顺序**：先 md → 再当日 `.manifest.json` → 最后目录（**仅当**未保留任何文件时）| E9 | 代码评审 + 半删模拟（删到一半抛错 ⇒ 下次触发可继续） |
| **M10** | **删除面白名单 = 本轮 `readdir` 刚列出的集合**（不得用缓存/历史名单） | §7 借用纪律 `454-CRA:132` | 代码评审 |
| **M11** | **新增 p6 门断言**（C1 是零覆盖行为）：①同日去重后目录数不变、文件数下降；②manifest 无悬空；③保留份 sha 不变；④`keepDays` 非法值安全 | N6 | 扩 `_verify/topicdb-p6-check.mjs`（它已跑在临时根，安全）|
| **M12** | **`memoryMdStats` 口径声明**：在 CHANGELOG 写明"`_export` 计入 `layers.other`，purge 后该数字下降"，或（更彻底）让 `memoryMdStats` 与 `install.ps1:1159` 对齐、把 `_export` 排除在这个"遗留 md"口径外 | B4 | 断言：`memoryMdStats()` 是否包含 `_export` 变成一个**显式**选择 |

### 9.3 C5 专项护栏（方案未覆盖）

| 编号 | 护栏 | 理由 |
|---|---|---|
| **C5-1** | **顺序**：C1 上线并验收**之后**再做 C5；删除 C5 表里"手工先删 `_export`"那一行（与 C1 的验收前提冲突，见失效路径 7） | 方案 §6 与 §8 自相矛盾 |
| **C5-2** | **删前自检**：每个目标先断言"确实是可再生数据"——`mem.db.bak-*` 至少留 **2 份**（一份 latest、一份用于跨 schema 回滚），并断言 **`mem.db` 本身存在且 `PRAGMA integrity_check` 可用**（只读检查），再删旧备份 | 方案只说"留最新 1 份"，未要求验证当前库可用；一旦当前库损坏又只剩它，回滚面归零 |
| **C5-3** | **`.restrict-debug.log.bak-*` 与 `.restrict-debug.log.1` 的差异确认**：先比对两者内容/时间（仅 stat+sha，只读），确认 `.bak` 确为 `.1` 的历史副本再删 | 方案称"是 `.log.1` 的历史副本"——**该判断方案未给证据**；删诊断日志属不可再生（虽价值低） |
| **C5-4** | **`.bak-slim-*`（97 MB）先确认 `session_slim` 目标会话日志完整性**：删前对该会话日志做一次可解压校验（读首帧+末帧），再删备份 | 它是"瘦身前的唯一回滚物"；若瘦身本身有问题，备份删了就无回退 |
| **C5-5** | **每条删除单独顶层命令 + 删前报体积 + 删后验证**：删后必须复跑 ①`_verify/topicdb-p6-check.mjs` ②`session-search --status`（确认缓存未被牵连）③面板加载一次 | `dsh-delete-guard` 要求单条可见删除（方案已提）；但方案缺"删后验证" |

---

## 10. 影响面结论

| 维度 | 结论 |
|---|---|
| **核心功能** | **不受影响**。`_export` 无业务读取方（表1 #7/#8），唯一弱读是节流锚点 `lastExportAt`（#6），只要 M5 保留该字段即无损。 |
| **相关子系统** | ①**导出子系统**：行为改变（新增删除动作），这是唯一实质变更面。②**升级/迁移状态机**：`mdCount`/`layers.other` 数字会变（B4），用途仅提醒/展示，不会改状态机判定（本机 knowledge/projects 仍有 326 个 md，`L13585` 不翻转）。③**面板**：doc-status 卡不读 `_export` ⇒ 无感知。④**安装器**：`_export` 在 skip 名单 ⇒ 无耦合。 |
| **性能** | **正向**：`memoryMdStats` 每次调用会 walk `_export`（115 文件 stat，无内容读）；prune 后该 walk 从 115 → ~18 文件，面板/升级探测略快（毫秒级，可忽略）。**反向**：首次 prune 同步删 97–113 个文件，事件循环阻塞 0.2–2 s（一次性）。 |
| **启动** | **无影响**：`topicDbAutoExport` 只在写库后/会话注入时**异步**调度（`setTimeout 25ms`），不在启动关键路径。 |
| **数据一致性** | **这是唯一真风险面**：manifest ↔ 磁盘 的一致性依赖 M5；不做 M5 必然悬空（R1）。**真源（`mem.db`）零接触**，所以最坏后果是"派生索引脏"，可整目录删除后自动重建（下一次导出会重建当天目录；历史快照不可回）。 |
| **可回滚性** | 代码可 revert；**被删的历史快照不可回滚**（这是方案 §2.5 的表述错误，见 A3）。C5 的 `.mem.db.bak-*` 与 `.bak-slim-*` 删除**不可回滚**（故 C5-2/C5-4 要求先验证）。 |

---

## 11. 诚实记录（缺口与推断）

**没读到 / 无法验证**
1. **未在真机执行 prune**（只读审计）：所有"会发生什么"均为**静态推导** + 现有代码/数据实测；`fs.rmSync` 在**Windows junction** 上的精确语义**未实测**（Node 版本差异存在），故 E6 给的是"必须显式 lstat 断言"而非"已知安全"。
2. **未验证跨进程场景**：假设单 Host 进程（未读到 DSH 允许多进程共用同一 `DSH_HOME` 的相反证据）。R2 按"假设成立"评为中风险。
3. **未读到 `TOPICDB_EXPORT.lastResult` 的任何消费方**——这是 grep 全仓（含 client/）的结论；若存在**动态**（字符串拼名）读取，本审计会漏。置信度：高（该字段只在 `L9559/9695/9701/9799/14120` 出现）。
4. **未读 `client/` 前端包**，只以 `index.js` 内 `renderStatsPage`/`buildMemoryDocStatus` 为准；若前端另有请求 `/dsh-memory/...` 拉 `_export` 列表，会绕过我的结论。已 grep `_export` 全仓（`*.mjs/*.ps1/*.json/*.yml/*.cjs`）未见。
5. **未核 `.memtopic/mem.db.bak-*` 各份的 schema 版本**（只看了体积/时间）——C5-2 要求"至少留 2 份"是基于通用回滚经验，不是基于这些备份的实际可打开性验证。
6. **`docs/audit/` 只检索了关键词命中**，未逐份通读 12 份近期审计（约 250 KB）；`_export` 的历史结论我引用了 3 份命中文档，其余可能还有相关段落未读。

**属推断（非实测）**
- "首次 prune 阻塞 0.2–2 s"：按 97–113 个文件、SSD、Defender 实时扫描估算，**未计时**。
- "一年长回 ~13 GB"（§8 方案 D）：按当前 37 MB/天线性外推，**未建模**（导出频率会随写入频率变化）。
- B4 的"面板数字会变"：基于 `memoryMdStats` 的代码路径推导；**未实际触发一次面板渲染前后对比**。

**与方案不一致但不构成缺陷的地方**
- 方案 §2.4 回归判据「`_export/.manifest.json` 的 `exports[]` 长度 == 保留日目录里所有 `.manifest.json` 的 `exports` 总和」：**只在"总导出数 ≤ 50"时成立**（全局 `maxEntries:50`，`L9553/L9680`；实测 11-02 单日就有 20 份，全量 115 > 50）。裁剪到 2 天后成立，但该判据必须先限定条件，否则在别的日期窗口会假红。
- 方案 §0.1 写"18 个日目录、115 个文件"✅ 与实测一致；§2.2-「首次删 16 个（~610 MB）」实际是 **653.8 MB**（偏保守，不是错误）。

---

## 12. 摘要（≤300 字）

按原文不建议。4 阻断：①内存 manifest 未回收（index.js:9671-9683），下次导出写回已删条目；②prune 异常落进 L9697 catch，成功导出被标 ok=false；③keepDays 挡不住 NaN 会全删；④memoryMdStats 计入 _export，purge 后面板与提醒数字变。另 6 需修见 §9.2。非 L1147-1149 零字节族，但只删文件留空目录的变体会复现。推荐 B：同日只留最新 1 份、保留 18 天，省 538MB、零历史损失、不删目录。C5 排在 C1 后。结论：补 M1–M12 并按 B 落地。

---

# §13 改动复核（第二轮 · CRA 第 5 步）

> **复核对象**：4.5.29 → **4.5.30** 的实际改动（`index.js` 1,753,280 B；新增 `tools/export-prune.mjs` 3,755 B、`test/_export-prune-selftest.mjs` 9,353 B）。
> **基线限制**：仓库**无 4.5.29 的 `index.js` 备份**（最近备份是 `index.js.bak-4.5.20`），故本轮是**按第一轮审计记录的旧行号/旧代码逐点比对 + 新代码通读**，不是 `git diff`。
> **只读**：未改任何插件文件、未运行门/CLI（遵守只读约束），所有断言以源码 + 真机只读探测为据。

## 13.1 逐条闭环核对

| 编号 | 原判 | 4.5.30 实现 | 判定 |
|---|---|---|---|
| **B1** manifest 复活 | 阻断 | `topicDbExportsAlive`（L9639-9650）按 `existsSync` 过滤+去重；日 manifest L9775、全局 L9788 都过；L9792 `TOPICDB_EXPORT.manifest = nextGlobal` 回写**裁剪后**对象 ⇒ 内存不再复活 | **自动路径闭环 ✓ / 人工路径未闭环 ✗**（见 13.2-①） |
| **B2** 污染 `res.ok` | 阻断 | prune 独立 try/catch（L9754-9761），结果只进 `res.prune`（L9799-9803）；外层 catch（L9812）不再被 prune 触发 | **闭环 ✓** |
| **B3** `keepDays` NaN | 阻断 | `numOr`（L9582-9585）：`Math.trunc(Number) && isFinite && >=1` 否则回落常量；`Infinity/0/-1/NaN/"abc"` 全部落到默认 | **闭环 ✓**（G6 门覆盖 6 组） |
| **B4** 产出物口径 | 阻断 | **未改**（作者选择保持现状并文档说明） | **可接受，但需 1 行补充**（Q5） |
| N1 日期语义 | 需修 | `topicDbIsRealDate`（L9566-9571）+ L9603 过滤 | ✓ |
| N2 路径逃逸 | 需修 | L9590-9597 `path.resolve` + `fs.realpathSync` 双侧归一 + `path.dirname(realRoot) !== realMemory`；L9606-9607 `lstat().isDirectory() && !isSymbolicLink()` | ✓（比要求更严） |
| N3 dry-run | 需修 | `tools/export-prune.mjs`：默认 dry-run、`--apply` 才真删、env 先于 import（L28-32）✓ | ✓（但**未分发**，见 13.2-④） |
| N4 `ENOENT` | 需修 | L9591 `!existsSync ⇒ ok:true, skipped:"no-export-root"` | ✓ |
| N5 失败可观测 | 需修 | 成功且有删除 → `clog`（L9757-9760，进 `LOG_RING`→面板）；`res.prune` 回传统计 | **部分闭环**（见 13.2-②） |
| N6 门零覆盖 | 需修 | `test/_export-prune-selftest.mjs` 覆盖 G0-G9（27 个 `ok(` 调用点，含 6 次循环 ⇒ 32 断言） | **基本闭环**，但**缺 3 条**（见 13.2-③） |

## 13.2 新发现（回答 Q1：**有漏项**）

**① 人工 CLI 路径不修 manifest ⇒ 真机当前 36+78 条悬空（B1 只闭环一半）**
`topicDbExportPrune` 只删文件、**不碰 manifest**；`tools/export-prune.mjs` 只调它（L52）。实测 `--apply` 之后：

```
_export/.manifest.json : exports=50  存在=14  悬空=36   lastExportAt=1794786890901（= 2026-11-16 07:54，未推进）
各日 .manifest.json    : 18 个文件合计 exports=96  存活=18  悬空=78
```

`topicDbExportsAlive` 只在 `topicDbAutoExport` 内（L9775/L9788）。⇒ 人工 `--apply` 后的一致性**依赖"下一次自动导出"兜底**；而**过去各日的 `.manifest.json` 永远不会被重写**（只有当日那份会被 `topicDbAutoExport` 覆盖），78 条悬空**永久留存**。
▶ 最小修法：`topicDbExportPrune` 在 `dryRun === false` 且 `removed.length > 0` 时，末尾对**全局 manifest** 做一次 `topicDbExportsAlive` + `topicDbExportWriteJson`（复用现有函数，约 6 行）；日 manifest 可只在全局里剔除即可（日 manifest 无任何消费者，可接受）。

**② prune 抛错时**完全没有日志**（N5 残留）**
L9754-9761：内层 `catch (eP)` 只把错误塞进 `pruneRes`，**没有 `cwarn`/`clog`**；而 `res.prune` 无消费方（第一轮已证 `lastResult` 无人读）。⇒ `topicDbExportPrune` 整体抛错时，**仍然完全静默**。
▶ 最小修法：`catch (eP)` 内加一行 `cwarn("[dsh-memory] [auto-export] 保留清理异常（忽略）:", ...)`；并在 `pruneRes.errors.length` 时也记一行。

**③ 门缺 3 条**
- 无"**当次导出不被自己删**"用例（Q3 的反例无门）；
- 无"**人工 --apply 后 manifest 一致**"用例（G8 只单测 `alive()`，不测 CLI 链路）；
- 无"**`lastExport` 悬空**"用例（见 ④）。

**④ `lastExport` 未过 `topicDbExportsAlive`（第 5 个真漏项）**
L9784 `lastExport: entry` 直接写，**未做存在性校验**，而 `exports[]` 过了。若当次文件因任何原因不存在（Q3 的时钟回拨；或用户/杀软删了刚写的文件），manifest 的 `lastExport` 就是**悬空指针**，且 `lastExportAt = now`（L9783）会让节流生效 30 分钟、期间不重试。
▶ 最小修法：prune 之后加 `if (!fs.existsSync(fileFull)) { res.ok=false; res.error="export-file-missing-after-prune"; cwarn(...); return res; }`（3 行，且能顺带覆盖 Q3）。

**⑤ 版本四处不一致（本轮引入的一半）**
`version.txt = 4.5.30` ✅ / `package.json = 4.5.29` ❌ / `index.js` `PLUGIN_VERSION = "4.5.23"`（L636）❌ / `install-manifest.json = 4.5.23` ❌。`PLUGIN_VERSION` 是**升级检查**（L810 `UPDATE_URL` 比对）与 `migrateNotice.version` 的真源 ⇒ 本轮改了 version.txt 却没同步它，升级检查会永远"本地更旧"。

**⑥ 新人工入口未分发**
`~/.dsh/profiles/web/plugins/memory/tools/export-prune.mjs` **不存在**；`install-manifest.json` 只登记了 `tools/session-search.mjs`（L121）。⇒ 在新机器/重装后，人工入口缺失（自动路径不受影响）。

**⑦ 宿主是否已加载 4.5.30 待确认**
部署副本 `~/.dsh/profiles/web/plugins/memory/index.js` 已是 4.5.30（1,753,280 B，mtime 16:11:44，含 `TOPICDB_EXPORT_KEEP`）；但**主宿主进程启动于 2026-11-16 07:54**，早于部署时刻 ⇒ 若未重启，内存里仍是 4.5.29，**自动清理与 manifest 自愈都未生效**。
▶ 验证：重启后等一次写库/会话启动，再跑 §5 检查 2 —— 悬空应为 **0**；仍为 36 则说明未加载。

## 13.3 回答 lead 的 5 个问题

**Q1 · 4 个阻断是否逐条闭环？有没有第 5 个？**
B2/B3 **完全闭环**；B1 **自动路径闭环、人工路径未闭环**（实测 36+78 悬空）；B4 **未改**（见 Q5）。**有第 5 个**：`lastExport` 未过 `alive`（L9784）⇒ 悬空指针 + 30 分钟不重试；另附 ②（prune 抛错静默）、⑤（版本四处不一致）、⑥（入口未分发）。

**Q2 · `topicDbExportsAlive` 的 N 次 `existsSync` 可接受吗？**
**可接受**。单次导出最多 2×50=100 次 `existsSync`（各 0.05–0.2 ms）≈ **5–20 ms**，而同一函数的 `exportMd()` 是 **2.3–3.3 s**（审计 457-CRA 实测）⇒ 占比 **<1%**；且导出被 30 min 节流（L9548），日均最多 48 次。**不需要缓存**（缓存反而引入失效面）。唯一注意：`existsSync` 对**目录**也返回 true，若某 `file` 指向目录条目会被保留 —— 无害，且实际命名带 `.md` 后缀，不会发生。

**Q3 · prune 在 `writeFileAtomic` 之后、manifests 之前，会不会删掉当次导出？**
**顺序是对的**（必须 prune 在前，manifest 才能按现存文件裁剪并自愈；若反过来，manifest 先写就会登记即将被删的文件，一致性问题更糟）。但**存在反例**：

- **反例：时钟回拨 / 改时区 / DST 回拨**。命名用**本地时间**（L9665-9668 `getHours` 等），排序是**文件名字典序**（L9620），保留是 `slice(0, len-keepN)` 即**留字典序最大**（L9623）。若系统时间或时区回退，新文件的 `HHMMSS-mmm` **小于**当日既有文件 ⇒ 新文件成为 `drop` 的第一个 ⇒ **当次导出被自己删掉**。
- 后果链：L9744 写入 → prune 删除 → L9774 push 的 entry 被 L9775 `alive` 过滤（自愈 ✓）→ 但 **L9784 `lastExport` 仍指向已删文件**（④），`lastExportAt=now` 让 30 min 内不重试 → `res.ok=true` 且 `res.file` 悬空（`_verify/topicdb-p6-check.mjs:96` 的 `fs.existsSync(r.file)` 断言会红）。
- ▶ 最小修法（比"再校验一次"更稳）：给 `topicDbExportPrune` 加 `protect` 参数（本次刚写的 `fileFull`），在 L9625 的循环里 `if (protect && full === protect) continue;` —— **一行**，从原理上保证"当次导出永不成为候选"。再配 ④ 的存在性断言做双保险。
- 说明：`keepDays/keepPerDay` 正常、时钟单调时（本机 18 天实测 78 份删除均正确），此反例**不会**触发。

**Q4 · `keepDays: 60` 只作目录上限、超龄日只清文件 ⇒ 空目录永久累积（+365/年），有更好的界限吗？**
确认会累积：L9622 `keepN = 0` ⇒ L9623 `drop = files`（全删），**目录不动**。空间可忽略（空目录 KB 级），但 `topicDbExportPrune` 每次都要 `readdir + lstat` 全部日目录（L9602-9609）⇒ 10 年后每次导出 3,650 次 syscall，且人看目录列表会迷惑。三个界限，按推荐排序：

1. **（推荐）自动路径维持"只删文件"，把目录回收放进人工 `--apply`**：`--apply` 时对"文件已清空"的超龄日，先删该日 `.manifest.json`（此时它已无意义）再 `fs.rmdirSync(dir)` —— **非递归**，非空必然 `ENOTEMPTY` 失败 ⇒ **天然安全，不可能递归误删**，同时保留"自动路径零目录删除"这一审计要求。
2. **加目录数硬上限**（如 400）：`dayDirs.length > 400` 时对最老的**空**目录逐个 `rmdirSync`（同样靠 `ENOTEMPTY` 兜底）。适合纯自动、无人工介入的场景。
3. 仅把 `keepDays` 提到 365/730 并接受累积：**最省事但不解决**，只能延后。

**Q5 · B4（产出物口径）是否必须一并改？最小改法？**
**不必在本轮改**（我的判断，与作者选择一致），理由：①`memoryMdStats` 的 `total`/`layers.other` 唯一出口是 `computeUpgradeState().mdCount`（L13561/13563），而 `mdCount` 只在 `state === "not_migrated"` 时渲染（L11172）与写进提醒文案（L13638）——**本机已迁库，不渲染**；②面板"记忆文档状态"卡（`buildMemoryDocStatus` L17961-18013）**不读 `_export`**；③变化方向是"变少"，使 `L13585` 的 `libraryEmpty && md.total > 0` 误报**更不可能**，属安全方向。
**但必须补一句口头判据**：在 CHANGELOG 写明"`memoryMdStats().total` 因 `_export` 同日去重而从 **115 → 18（-97）**"，避免后人把数字下降误判为文件丢失。
**若坚持要改，最小改法是一行**：`memoryMdStats` 的"其他顶层目录"循环（L13474-13481）里在 `walk(...)` 之前加 `if (name === TOPICDB_EXPORT_PATHS.dirRel) continue;`，与 `install.ps1:1159` 的 skip 名单对齐；随后需重取面板基线，且 `migrateLegacyStats`（L1202）的"旧 md 文件数"也会一起变。⇒ 建议作为**独立 C6**（口径修正）单独立项，不混进空间优化 commit。

## 13.4 真机复核（只读实测）

| 项 | 结果 | 与 lead 陈述 |
|---|---|---|
| `_export` 日目录数 | **18** | ✅ |
| 每日导出份数 | **各恰好 1 份**（10-30 ~ 11-16） | ✅ |
| 总量 | **131.5 MB**（677 → 131.5，-545 MB） | ✅（-545.4 MB 与 dry-run 预测一致） |
| 空目录 | **0 个**（18 < keepDays=60，尚未触发超龄清理） | — |
| 全局 manifest | exports=50，**悬空 36**，`lastExportAt` 仍 11-16 07:54 | ⚠️ **未闭环**（13.2-①⑦） |
| 各日 manifest | 合计 exports=96，**悬空 78** | ⚠️ 同上（永久留存） |
| 保留份 sha 不变 | 抽查 `2026-11-16/memory-export-075450-901.md` 仍在（就是第一轮基线文件） | ✅ 内容未变（沿用 §5 基线 `b959dc62…d14626`） |
| 门/CLI | **未执行**（只读约束） | 32 PASS 未独立复算（按 27 个 `ok(` 调用点 + 6 次循环推断一致） |

## 13.5 结论

**改动方向正确、实现质量高**：B 方案落地，B1(自动)/B2/B3/N1/N2/N4 已闭环，N3/N6 基本闭环；真机 677 → 131.5 MB、18 天各留 1 份、**零历史损失**、无空目录。

**必须补的最小集（建议 4.5.31 一并出，约 15 行）**

| 编号 | 项 | 位置 | 量级 |
|---|---|---|---|
| **P1** | 人工 `--apply` 后重写全局 manifest（消除 36 悬空；顺带解决 78 条只增不减） | `topicDbExportPrune` 末尾 | ~6 行 |
| **P2** | `protect` 本次刚写文件，永不进候选；并断言 `fileFull` 存在后置 `res.ok` | L9625 / L9745 | ~3 行 |
| **P3** | `lastExport` 也过 `topicDbExportsAlive`（或 P2 存在性断言已覆盖） | L9784 | 1 行 |
| **P4** | prune 抛错/部分失败必须 `cwarn`（N5 残留） | L9761 | 1 行 |
| **P5** | `PLUGIN_VERSION` 4.5.23 → 4.5.30；`package.json` 4.5.29 → 4.5.30；重生成 `install-manifest.json`（含 `tools/export-prune.mjs`） | L636 / package.json / install-manifest | 3 处 |
| **P6** | CHANGELOG 写明 `mdCount` 115→18 的口径变化（B4 的口头判据） | CHANGELOG | 1 行 |
| **P7**（可选） | 门补 3 条：当次导出不被删、`--apply` 后 manifest 零悬空、`lastExport` 不悬空 | 新门 | ~15 行 |

**不必须**：`memoryMdStats` 剔除 `_export`（建议独立 C6）；超龄空目录回收（18 < 60，属"今年不会发生"，可随 P1 一起在人工路径做 `rmdirSync`）。

**是否建议实施**：**建议按 P1–P6 收口后发布**；P1/P2/P5 属一致性/分发类**必须**，P5 尤其——否则升级检查与分发状态会与实际版本长期漂移。

## 13.6 摘要（≤200 字）

B 方案正确：B1(自动)/B2/B3/N1/N2/N4 闭环，677→131.5 MB。但人工 --apply 不修 manifest（全局悬空 36、各日 78）；lastExport 未过 alive（L9784）；prune 抛错静默；PLUGIN_VERSION 仍 4.5.23。Q3 顺序对但有回拨反例，建议加 protect。B4 可不改，仅需 CHANGELOG 标 115→18。

