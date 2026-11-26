# 审计 B · 4.5.16「未沉淀清单换源（md → mem.db）与账本口径修复」

> CRA 模式 A · 独立只读审计员 B（无实现上下文）
> 范围：CRA 8 项之 **6（方案对比）/ 8（影响面）** + **G-9.1 产出物判据** + **G-9.2 反面问题** + 方案 §3/§4 核对
> 待审对象：`docs/方案-4.5.16-未沉淀清单换源与口径.md`（96 行，状态「待 CRA 审计」）
> 日期：2026-11-11 · 基线 4.5.15（`version.txt` = 4.5.15，工作副本与三 profile 副本同 sha）
> 只读声明：未改任何代码/未构建/未部署/未写记忆库。所有实测跑在 **临时库副本** 上（见 §8 缺口）。

---

## 0. 一句话结论

**方案的方向（换源到 DB）是对的，但按现在的写法实施会同时踩三条硬伤：窗口口径未定义 → 实现分叉 5.3 倍；cap 500 仍截断（实测未沉淀 509 条）；`deposited.includes()` 过宽且是 1.5s 性能瓶颈。**
**推荐本轮（4.5.16）只做「S1 文案口径修正」，换源推迟到 4.5.17 并按 S5（公开只读 API + 字面量集合 + 截断轮不出账）实施。**

---

## 1. 审计方法与本轮实测口径

- 静态：读方案全文、`index.js` 相关段、`memtopic` 关键方法、门脚本、既有测试；
- 动态：把真库 `mem.db`（+`-wal`/`-shm`）与 `.deposit-watch.json` **复制到临时目录**后只读复算（不改真库、不加锁、不写盘到真库）；复刻 `scanUndeposited()` 的 5 组正则与 `isWorthyLiteral()`（逐字抄自 `index.js#3519-3544`）做端到端模拟；
- 对账：本审计的 990 句原始侧与 Lead 独立实测的 990 句**完全一致**，差异只出现在"窗口口径"上（见 §7.1）。

### 1.1 基线快照（2026-11-11 22:0x，真库只读）

| 对象 | 实测值 |
|---|---|
| `mem.db` | 34,169 句 / 5,092,968 字（+`-wal` 4.6 MB） |
| `sentences` 按 src | `knowledge/` 25,929 · `sessions/` 5,008 · `tools/` 1,473 · `projects/` 608 · 空 416 · `note:` 391 · `topic:` 277 · other 67 |
| `.deposit-watch.json` | 52,028 B / sha16 `D21D7D7C8D7BA4EB` / **864 条，全部为 number** / `at`=1794404256683 |
| 账本年龄 | min **12.37** 天 · median 45.02 · max 54.23 · **>21 天 = 812** |
| 主题总数 | 620（方案 §1.3 写 619，差 1，非实质） |
| 三 profile 副本 | `web` / `web-cc-test` / `web-test` 的 `index.js` 与 `memory-store.mjs` 与仓库**同 sha** |

---

## 2. 表 4 · 方案对比（含推荐）

> 判据：最小风险优先（改动面 × 新增失效面 × 部署面），同时看"是否解决用户真问题"。

| # | 方案 | 改动面 | 实测耗时（同步） | 解决什么 | 新增失效面 | 推荐度 |
|---|---|---|---|---|---|---|
| **S0** | **直接停用该报告**（删 `index.js#22278-22287` 调用块，或 `days` 设 0） | −10 行，1 文件 | 0 | 报告不再误导 | 无（但彻底丢可见性） | ★★☆ 兜底 |
| **S1** | **只修文案/口径，不换源**：报告前缀标 `源=md（已冻结于 2026-10-30，仅覆盖 8~9 月历史档）`；`aged` 口径改 B（只对本轮 items 算） | +2~4 行，1 文件 | 现版 **705 ms**（实测） | 报告不再"假装最新"；`812` 这个虚高滞龄消失 | 无（纯文案 + 纯统计口径） | **★★★★★ 本轮推荐** |
| **S2** | 换源但**不动 memtopic**：`store.topics()` + `store.readTopic()` 循环（方案 §1.3 (b)），异步分片 | 1 文件，但需引入分片状态机（跨 dream 轮续跑） | **3,597 ms**（实测：topics 97 ms + 循环 3,500 ms / 620 主题 / 33,663 句）；`exportMd()` 实测 **4,851 ms** | 换源 | ①分片状态机是新的跨轮状态（CRA 项 2 竞态）；②仍是 N+1 读，`_deletedSentenceIds()` 每主题重读一次 `deleted.index` | ★★☆ |
| **S3** | 换源且**不动 memtopic**：直接用 `store.be.listSentencesByTopic()`（后端已有，单条 SQL） | 0（仅 `index.js`），但走 store 的**半私有面** `store.be` | **444 ms**（实测；Lead 独立测 160 ms） | 换源，且零部署面 | **绕过 `_deletedSentenceIds()` 墓碑过滤 → 实测 506 条已删句会复活**（`deleted.index` 506 条全带 `sentenceId`）：原始侧误报 + 已沉淀侧掩盖 | ★★☆（仅当 S4/S5 被否） |
| **S4** | **方案原样**：memtopic 加 `allSentences()` + `deposited.includes()` + cap 500 + 账本 v2 出账 | 2 文件 + **3 副本部署同步** | 1,778 ms（Lead）/ 本审计 990 ms（`includes` 单步） | 换源 + 账本出账 | 见表 5（F1–F9），**至少 5 条** | ★☆☆ |
| **S5** | **改良版**：memtopic 加 `allSentences()`（内部复用 `_liveSentencesByTopic()`，含墓碑过滤）+ `deposited` 改**字面量集合** + cap 提到 2000 或按"未沉淀数"动态 + 账本 v2 **但截断轮不出账** | 2 文件 + 3 副本同步 | **~250 ms**（160 ms SQL + 39 ms 分类 + 71 ms 集合构建，实测分量） | 换源 + 提速 7× + 修掉子串误判 | 仅剩"公开 API +1 / 部署同步" | ★★★★ 下一版推荐 |

### 2.1 推荐结论与理由

**本轮推荐 S1，下一版推荐 S5。**

1. **S1 是本轮唯一"零新增失效面"的方案**：它不动扫描源、不动账本 schema、不动 memtopic、不需要 3 副本部署同步。它解决的是**当前最刺眼的问题**——报告用 `300+（已达扫描上限）` 加 `新增 0 / 滞龄 812` 这两组数字，把"源冻结"包装成"稳定"，这是**主动误导**（`index.js#22282` 拼串 + `.integrate.json` `progress.dangling` 已持久化该文案，见 §6）。改一行文案的收益/风险比远高于换源。
2. **S4 不推荐**：三处硬伤各自独立成立（§3），且方案 §4 的验收判据**全部为正例、无一条反例**（§5.2），按 G-1/G-9 的要求这种验收不能作为"可合入"依据。
3. **S2 不推荐**：实测 3.6~4.9 s 同步阻塞在 dream settle 尾部（`index.js#22278` 位于 settle 同步段内），而现有 md 版只要 705 ms；异步分片会引入跨轮状态机，风险与收益倒挂。
4. **S5 若实施，必须带 4 条护栏**：①`typeof store.allSentences === "function"` 前置守卫（否则部署不同步 → 整块被 `index.js#22287` 的 `catch` 吞掉，报告静默消失）；②`deposited` 用**字面量集合**而非 `includes`（实测 1.5 s → ~70 ms，且修掉 86 条误判）；③`truncated === true` 的轮次**不做出账**（否则截断外的条目 3 轮被删，见表 5 F2）；④窗口口径**写死** `sessions/archive/` 的处理（表 5 F1）。

> 一句话：**方案把"换源"和"账本出账"两件事绑在一版里，这两件事的风险量级不同。拆开做，本轮只做文案，是本审计的核心建议。**

---

## 3. 方案 §3 已知取舍 1/2/3 核对（逐条给实测）

| 取舍 | 是否成立 | 实测证据 | 审计意见 |
|---|---|---|---|
| **§3.1** `knowledge/MEMORY-日摘要-*-明细.md` 被归"已沉淀侧"会掩盖字面量 | **成立，且已量化** | 日摘要明细文件合计 **527,035 B**；在窗口内 849 个"值得沉淀"字面量中，**35 个**只出现在明细里、被 `deposited.includes()` 判成已沉淀 → 永不进报告。样本：`pwsh-9fea2443b52f48e8`、`docs\CHAIN_ALIGNMENT_LEDGER.md`、`:1191-1216` | 成立但**量级可控（35/849 = 4%）**，可接受；建议在报告脚注写明"已沉淀含日摘要明细" |
| **§3.2** 原始侧只覆盖 `sessions/` + `note:`，不含 `~/.dsh/sessions/**` jsonl | **成立** | `~/.dsh/sessions` 有 29 个子项（jsonl 原始日志），扫描面确实不含；旧 md 版扫的也是会话摘要（`index.js#3494-3505` 只读 `sessions/*.md` 与 `sessions/archive/*.md`） | 与旧口径等价，**不是本次引入的退步**；但"未沉淀"这个名字会让人以为是"原始日志级"覆盖，文案应点明"会话摘要级" |
| **§3.3** `note:` 用 `created_at`，迁移导入的老句子可能因 `created_at`=导入时间落入窗口 | **成立，且已经真实发生（不是假设）** | ①`sessions/archive/*` **4,400 句**的 `created_at` **全部 = 2026-10-29**（导入时间），其中 `archive/2026-08-31.md` 536 句、`archive/2026-09-29.md` 280 句；②`sessions/漏网补档-20260925.md` **101 句** `created_at`=10-29，内容是 9 月；③`sessions/` 里 **372 行** src 日期 ≠ `created_at` 日期，其中 **95 行**「src 日期在窗外、`created_at` 在窗内」 | **§3.3 不是边角，是主路径**：只要实现对 `sessions/archive/...` 用了 `created_at` 回落，14 天窗口立刻变 5,304 句（见 F1）。**必须加 src 白名单/黑名单**，而不是"需审计是否加" |

---

## 4. 表 5 · 失效路径（G-9.2 强制，9 条）

> 每条给：触发条件 → 机制 → 后果 → 可验证判据 → 护栏。

### F1 ★★★ 窗口口径分叉：`sessions/archive/` 走 `created_at` 回落 → 原始侧 990 → 5,304 句（5.3 倍）

- **触发条件**：实现按方案 §1.1 字面写"`sessions/YYYY-MM-DD...` 取 src 里的日期；`note:` 无日期 → 用 `created_at`"（方案#44）。`sessions/archive/2026-08-31.md` **不匹配** `^sessions/\d{4}-...`（多一层 `archive/`），于是落入"取不到日期"分支 → 用 `created_at`。
- **机制/实测**：`sessions/` 共 5,008 句，其中 `sessions/DATE` **608 句**、`sessions/OTHER` **4,400 句**（全是 archive + 漏网补档），后者 `created_at` 全 = 2026-10-29（导入日）。两种读法：
  - 严格（src 里**任意位置**取日期，取不到才回落）：原始侧 **990 句**（= 498 活跃日档 + 391 `note:` + 101 漏网补档）；
  - 朴素（正则锚定 `^sessions/`）：原始侧 **5,304 句**（多出 4,400 archive 句）。
- **后果**：①"值得沉淀"字面量从 849 → 数千，**必然触发 cap 截断**（本审计实测：朴素口径下扫到第 500 条即截断，且截断点仍是 `sessions/2026-10-29.md` —— 与旧 md 版"卡在 9 月底"同型，只是从 9 月挪到 10 月底）；②报告再次变成"500+ 全来自 8~10 月"，**回到起点**；③性能 3 倍化。
- **可验证判据**：`scanUndepositedDb()` 返回的 `rawSentences` 必须落在 **889 ≤ N ≤ 1,100**（严格口径 990）；若 >5,000 即命中本失效路径。
- **护栏**：`rawWindow` 判定函数**显式分支** `^sessions/archive/` → 按 `src` 内日期（不回落 `created_at`）；对 `created_at` 回落加 `src` 白名单（仅 `note:` 与 `sessions/漏网补档-*` 这类无日期档）。

### F2 ★★★ cap 截断 + `n>=3` 出账 → 截断外的未沉淀项被误删，滞龄信号永久失效

- **触发条件**：本轮未沉淀数 > cap（方案把 cap 定 500，方案#47）。实测：严格口径下**未沉淀 509 条 > 500**，即"提高 cap 之后仍然截断"。
- **机制/实测**：按方案 §1.2（方案#60）"本轮未出现的条目 `n+1`，`n>=3` 删除"。截断时 items 只有前 500，第 501~509 条**每轮都不出现** → 3 轮后 `n=3` → 被当作"已沉淀或已滑出窗口"删除。更严重的是**首轮换源**：旧账本 864 条全部来自 md 版（8~9 月档），与新 DB 版 500 条**集合几乎不相交** → 本审计模拟结果：**864/864（100%）** 在 3 轮内被删除，同时 509 条以"新增"身份写入。账本从"864 条历史 + 0 新增"翻转成"500 条全新 + aged=0"，`aged` 要等 21 天才重新有意义。
- **后果**：①滞龄（>21 天）这个**唯一抗漂移信号**在换源后 21 天内恒为 0；②截断外的条目 firstSeen 被重置，之后每次"进榜/出榜"都算新增 → **aged 永远长不大**；③用户看到"新增 509"然后连续 0，与"源冻结"的观感一样不可信。
- **可验证判据**：`truncated === true` 的轮次，账本键数**不得减少**；且 `fresh + aged` 不得等于 `items.length`（应有交集）。
- **护栏**：`updateDepositWatch(items, { truncated })` 增加参数：`truncated` 时**只增不删**（`n` 也不递增）；账本条目数下降只允许发生在 `truncated === false` 的轮次。

### F3 ★★ `deposited.includes(lit)` 子串语义过宽 → 86/849（10%）误判"已沉淀"

- **触发条件**：`index.js#3559` 的 `deposited.includes(lit)`（方案保留该判据，方案#46）。
- **机制/实测**：窗口内 849 个"值得沉淀"字面量：`includes()` 判 426 条已沉淀 / 423 未沉淀；改用"已沉淀侧用同 5 组正则抽出的字面量集合"判：340 条已沉淀 / **509 未沉淀** → **差 86 条（10%）**。其中 **9 条**连词边界都不成立（纯子串），样本：`:1600977`、`probe.log`、`WAR-ID_5_20240701175253`、`2026年11月3日`、`.bak-v4overload-20261103-0956`、`〔2024〕17号`、`C:\Users\Starry\AppData\Local\Temp\_liuy`。**14 个纯数字字面量里 8 个被判已沉淀**（数字子串极易命中文件大小/时间戳/其它编号）。
- **后果**：**系统性漏报**（把"未沉淀"误判成"已沉淀"→ 不报）。这不是"永远报 0"，而是**持续少报约 10%，且偏向短字面量/纯数字**——恰好是"精确字面量"里最有价值的一类（文号、项目编号）。
- **可验证判据**：对同一份 raw 侧，`includes` 与"集合 has"的未沉淀数差 ≤ 2%；且纯数字字面量必须做边界判定。
- **护栏**：`deposited` 侧改为 `Set<lit>`（构建实测 **71 ms**，含 6,471 个字面量），判定用 `has()`（实测 **0 ms**）；对纯数字要求两侧非 `[A-Za-z0-9_\-.]`。

### F4 ★★★ 空 `src` 416 句被归"已沉淀侧" → 473 个独有字面量永不入报告

- **触发条件**：方案 §1.1 第 2 条"已沉淀侧：其余全部（含 `knowledge/`、`projects/`、`tools/`、`topic:`、**空 src**）"（方案#45）。
- **机制/实测**：`sentences.src IS NULL OR ''` = **416 句 / 282,265 字**，`created_at` 全部落在 **2026-10-30 ~ 11-09（100% 在 14 天窗口内）**，归属主题是「子代理对话摘要」「日摘要明细」「2026-11-01」「MEMORY-长沙项目-知识库建设」等——**内容是会话摘要/子代理对话摘要**（样本："WiFi adb 连接口径（2026-10-30 实测）"、"白点语义定案（2026-10-30，用户拍板…）"）。这些句子里含 **568 个"值得沉淀"字面量，其中 473 个只出现在空 src 句里**（不出现于任何非空 src 的已沉淀侧）→ 按方案判据**永远不会出现在报告里**。
- **后果**：若这些句子属于"原始侧"（会话摘要/子代理摘要，看内容高度像），则这是**最大的一条系统性漏报**（473 条，是 F3 的 5 倍）；若按方案"长期库可检索即已沉淀"的定义，它们确实在库里、可被 `memory_search` 检索，则判定正确但**定义与用户直觉相反**（用户以为"未沉淀"= 没进长期库）。
- **可验证判据**：统计 `rawSentences` 里 `src` 为空的行数；期望 0（若定义为原始侧）或报告脚注写明"空 src 句计入已沉淀（实测 416 句/473 字面量）"。
- **护栏**：**必须先裁决**空 `src` 的归属；若归原始侧，用"主题名 ∈ {子代理对话摘要*, 日摘要*, MEMORY-*} 且 src 空"作为原始侧判定；若归已沉淀侧，报告必须写明该口径边界。

### F5 ★★ memtopic 部署不同步 → `allSentences is not a function` → 报告静默消失（且**不会**回落 md）

- **触发条件**：方案 §1.1 的回落条件只有 `TOPICDB.enabled && TOPICDB.ready && TOPICDB.store`（方案#51）。若部署树的 `memory-store.mjs` 没同步（新增方法只在仓库里），`store.allSentences` 为 `undefined` → TypeError。
- **机制/实测**：`store.allSentences` 当前 **不存在**（实测 `typeof === "undefined"`）；`TOPICDB.store` 由 `topicDbEnsure()` 从 `<dir>/src/memory-store.mjs` 动态 import（`index.js#8566`），目录候选为「插件同目录 → 仓库同级」（`index.js#8530-8534`）。异常会被 `index.js#22287` 的 `catch (eDW)` **吞成一行 cwarn** → `danglingLegacyTxt` 不含该报告 → 用户**看不到任何异常**，只看到报告"不见了"。而且**不会走 md 兜底**，因为 `TOPICDB.ready` 仍为 true。
- **后果**：①功能静默消失（G-3 能力可达性问题的反面）；②`_gate-freeze-sync.mjs` **只锁 `index.js` 的三 profile 副本（`_gate-freeze-sync.mjs#33,#46-47`），完全不管 `memtopic/`** → 这种分叉**没有任何门能拦住**；③`_freeze-manifest.mjs` 的 `ITEMS`（`_freeze-manifest.mjs#24-57`）也不含 memtopic。
- **可验证判据**：`node -e "import('<live>/memtopic/src/memory-store.mjs').then(m=>console.log(typeof m.MemoryStore.prototype.allSentences))"` 必须输出 `function`；三 profile 的 `memtopic/src/memory-store.mjs` 与仓库同 sha。
- **护栏**：①回落条件加 `typeof store.allSentences === "function"`；②把 `memtopic/src/*.mjs` 纳入 `_gate-freeze-sync.mjs` 与 `_freeze-manifest.mjs` 的 ITEMS（否则每次改 memtopic 都是"无门裸奔"）；③`catch` 里除 cwarn 外必须 `monitorEvent("sink","undeposit-db-fail")` 留痕（现 `monitorEvent` 已在方案 §1.1 用于成功路径，方案#53，失败路径反而没有）。

### F6 ★★ 跨进程并发写 `.deposit-watch.json` → v2 出账会删掉另一进程刚写入的条目

- **触发条件**：同一 `MEMORY_ROOT` 被多个 DSH profile 实例同时加载插件（`web` / `web-cc-test` / `web-test` 三份副本都存在，实测三份 `index.js` 与 `memory-store.mjs` 同 sha），两个 dream settle 并发。
- **机制/实测**：`updateDepositWatch()` 是**无锁 read-modify-write**（`index.js#3576` 读、`#3591` 整文件覆写），全仓只有 CLI 检索用 `.build.lock`（`index.js#19608`），账本无锁。旧版只"只增"，冲突最多丢一条 firstSeen；**v2 引入删除**后，A 进程按自己的 `prev` 快照算出 `n>=3` → 把 B 进程刚写入的条目删掉。
- **后果**：账本条目随机丢失 → firstSeen 重置 → aged 失真；极端情况两进程互相"出账"对方的条目。
- **可验证判据**：并发两进程各调 `updateDepositWatch` 100 轮后，键集合应为两批的并集。
- **护栏**：写前 `fs.openSync(file+".lock","wx")` + 失败重试（或 `rename` 原子写 + mtime 校验）；最简：**v2 出账只在"进程内单飞"标志为真时执行**。

### F7 ★★ 账本 v2 不向后兼容（回滚即失真）

- **触发条件**：4.5.16 升 schema 后回滚到 4.5.15（G-5 要求回滚包在手）。
- **机制**：旧代码 `index.js#3590` 的 `now - (prev[k] || 0) > 21*86400000`：`prev[k]` 变成对象 `{f,s,n}` → `number - object` = `NaN` → `NaN > x` = `false` → **`aged` 恒 0**；`index.js#3582` 的 `sort((a,b) => (next[b]||0) - (next[a]||0))` 同样 NaN → 超过 2000 条时的截断顺序不确定（随机丢账）。`fresh` 仍正确。
- **后果**：回滚后"滞龄"这一列永远 0，且不报错 —— 与本次要修的"数字失真"是同一类病。
- **可验证判据**：把 v2 账本喂给 4.5.15 的 `updateDepositWatch`，`aged` 应为 812 而非 0。
- **护栏**：方案#57 说"读到旧 `number` ⇒ 视为 `{f:v,s:v,n:0}`"，这只是**向前**兼容；必须补一句"**旧代码读新格式的行为**"并决定：或接受降级（写进 CHANGELOG 已知限制），或 v2 不改 value 形态、另开 `firstSeen` 旁路字段（旧代码忽略未知键）。

### F8 ★ `be.listSentencesByTopic()` 直取（S3）会复活 506 条墓碑句

- **触发条件**：为避开"改 memtopic"，在插件侧直接调 `store.be.listSentencesByTopic()`（`backend-sqlite.mjs#151-160`，实测存在且 444 ms）。
- **机制**：该后端方法**不做墓碑过滤**；过滤在 store 层的 `_liveSentencesByTopic()`（`memory-store.mjs#485-501`）里用 `_deletedSentenceIds()`（`memory-store.mjs#468-479`）完成。实测 `meta['deleted.index']` **506 条，全部带 `sentenceId`**。
- **后果**：①原始侧：已删的会话句被算回来 → 误报未沉淀；②已沉淀侧：已删的知识句仍算"已沉淀" → 掩盖（与 F3 同向叠加）。
- **护栏**：若走 S3，必须同时复制墓碑过滤（`store._deletedSentenceIds()` 是私有方法，属反直觉用法）；**因此 S3 只在 S4/S5 都被否时作为最后手段**。

### F9 ★ 「永远报 0」的两条结构性路径

- **路径 A（deposited 文本被污染）**：若 `depositedText` 误把原始侧（或 `note:` 侧）拼进去 → 每条候选都能在自己的来源句里找到自己 → **恒 0**。判据：`depositedText` 必须由 `isRaw === false` 的行构成，且断言 `depositedText.includes(任一 raw 侧独有字面量) === false`。
- **路径 B（账本永不出账）**：`index.js#22280` 的 `if (dw && dw.ok && dw.items.length)` 在 items 为空时**不调用** `updateDepositWatch` → 若某天真的全部沉淀完（items=0），账本 864 条**永远不会被清**，下次再出现时全是"新增"。
- **护栏**：items 为空时也要调用 `updateDepositWatch([], {truncated:false})` 走一遍出账；同时加"连续 N 轮 items=0 → 账本清零并记一条事件"。

### F10（附）`note-compact` 44 句被 `^note:` 漏掉

- 实测 `src='note-compact'` 44 句（`created_at` 2026-11-06~11-11，全在窗口内）**不匹配** `^note:` → 按方案落"已沉淀侧"。好消息：这 44 句里 **"值得沉淀"字面量 = 0**（内容形如"2026-11-06 已提炼 5 句 → T-0069（原文 session_search sid8=…）"），**当前无实害**。但这是口径隐患：同类新 src 前缀（`note-compact-rollback` 2 句）会重复踩坑。建议原始侧判定改成 `^note[-:]`。

---

## 5. 影响面结论（CRA 项 8）

| 维度 | 是否波及 | 依据 |
|---|---|---|
| **核心功能**（注入 / 检索 / 记忆写入 / dream 工具） | **否** | 报告只拼进 `danglingLegacyTxt` 这条**非阻塞**通道（`index.js#22274-22275` 注释、`#22285`），不进 `health`（`index.js#22302-22318` 三个分支都只把它拼到 `dangling`）；不注入、不写库、不改工具 schema。S1 更是不触碰任何逻辑 |
| **dream 结算** | **是（耗时 + 文本）** | ①`scanUndeposited` 调用点在 dream settle 同步段（`index.js#22278`），新实现 1.0~1.8 s 同步阻塞（现 md 版实测 **705 ms**，约 2~2.6 倍）；②`.integrate.json` 的 `progress.dangling` 内容会变（见 §6） |
| **主题库读写** | **读=是 / 写=否** | 读：新增一次全库读（34,169 行 / 160~444 ms）；写：实测读路径**无副作用**——`store.topics()` + `store.exportMd()` 前后 `sentences` 34,169→34,169、`meta` 6,029→6,029、`audit` 39,928→39,928，`transactionDepth()===0`。`topics()` 内部 `_metaOverride` 是"只读窗口内挂载、finally 恢复"（`memory-store.mjs#392-394,#453`） |
| **性能** | **是** | 净增 **+1.0~1.1 s**（1,778 − 705）；瓶颈 `deposited.includes()`（1,544 ms / 849 次 × 4.67 MB，方案侧实测；本审计副本 990 ms）。**可消除**：字面量集合构建 71 ms + `has` 0 ms → 整体降到 ~250 ms |
| **启动** | **否** | `topicDbEnsure()` 惰性加载（`index.js#8551-8555`），仅 dream settle 时才读库；不在 `apply` 阶段 |
| **数据一致性** | **是（两个点文件）** | ①`.deposit-watch.json` 形态变更（864 条 number → v2 对象）+ **出账删除**；②`.integrate.json` 的 `progress.dangling` 文本变更。mem.db 本身不被写 |
| **部署一致性** | **是（新增面）** | 若走 (a)/S5，需同步 **3 个 profile 副本** 的 `memtopic/src/memory-store.mjs`；而 `_gate-freeze-sync.mjs` **不覆盖 memtopic**（`#33,#46-47`）→ 无门拦截（F5） |

---

## 6. G-9.1 · 产出物判据（可执行验证 + baseline）

> 结论：**会改变 2 个产出物**（`.deposit-watch.json`、`.integrate.json` 的 `progress.dangling`）+ 1 个用户可见文本（报告）；**不应改变** mem.db、导出视图、`global.md`/`index.md`。

| # | 产出物 | 是否变 | baseline（本审计实测，2026-11-11 22:0x） | 验证命令 | 期望 |
|---|---|---|---|---|---|
| 1 | **mem.db 内容**（记忆库真源） | **否（只读）** | 34,169 句 / 5,092,968 字 / 620 主题 / `audit` 39,928 行 | `node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.env.MEMTOPIC_DB||'C:/Users/Starry/.dsh/memory/.memtopic/mem.db');console.log(d.prepare('SELECT COUNT(*) n,SUM(chars) c FROM sentences').get(), d.prepare('SELECT COUNT(*) n FROM audit').get())"` | 与 baseline **逐字相等**；`audit` 行数不变（**若 +N，说明读路径写了库**） |
| 2 | **`.deposit-watch.json`**（账本） | **是**（schema v2 + 出账） | 52,028 B / sha16 `D21D7D7C8D7BA4EB` / 864 条**全 number** / `at`=1794404256683 / >21 天=812 | `node -e "const j=require('C:/Users/Starry/.dsh/memory/.deposit-watch.json');const v=Object.values(j.items);console.log(v.length, v.filter(x=>typeof x==='number').length, v.filter(x=>x&&typeof x==='object').length)"` | 升级前 `864 864 0`；升级后首轮 `~500 0 ~500`，且**每条对象含 f/s/n 三键**；`at` 递增 |
| 3 | **`.integrate.json` → `progress.dangling`** | **是（报告文本）** | 336 字符，含 `重要但未沉淀 300+（已达扫描上限） 条（新增 0，滞龄 >21 天 812）`（本审计在真文件 offset 935 处定位） | `node -e "const j=require('C:/Users/Starry/.dsh/memory/.integrate.json');const s=j.progress.dangling||'';console.log(s.length, s.includes('未沉淀'), s.includes('源=db'), s.includes('本轮扫描'))"` | 改后含 `源=db` 与 `本轮扫描 N 句原始侧`；**不再含 `300+（已达扫描上限）`** |
| 4 | **导出视图** `knowledge/ projects/ tools/ sessions/ _export/` | **否** | knowledge 297 文件/5,562,123 B · projects 29/739,933 · tools 23/337,818 · sessions 110/681,950 · `_export` 1/21,963 | `Get-ChildItem C:\Users\Starry\.dsh\memory\knowledge -File \| Measure-Object Length -Sum` | 文件数与字节数不变（导出由 30 min 节流触发，与本次改动无关；若变，查 `TOPICDB_EXPORT` 而非本改动） |
| 5 | **`global.md` / `index.md`**（人工稳定层） | **否** | `12BFF39987D1D4AC` / 5,052 B · `FD51FAED71CE66E8` / 3,047 B | `Get-FileHash C:\Users\Starry\.dsh\memory\global.md -Algorithm SHA256` | sha 不变 |
| 6 | **报告文本**（用户可见） | **是（预期）** | 现文：`重要但未沉淀 300+（已达扫描上限） 条（新增 0，滞龄 >21 天 812）` | 见 #3 | 新文含 `源=db`、`本轮扫描 990 句原始侧（覆盖最近 14 天）`、ms |
| 7 | **`.memtopic/mem.db-wal`** | **否** | 4,618,552 B | `Get-Item ...\mem.db-wal` | 若增大且 `audit` 行数不变 → 可能是 SQLite 读检查点，非本次逻辑写入（用 #1 的 audit 计数为准） |

### 6.1 方案 §0.1 的一处事实错误（必须更正）

方案 §0.1 表格写 "`.deposit-watch.json` 独立点文件账本（**不碰 `.integrate.json`**）"（方案#16），`index.js#22276` 注释也这么写。
**实测不成立**：报告文本经 `DREAM_PATCH({ dangling: danglingLegacyTxt })`（`index.js#22305`、`#22313`、`#22316`）落进 `.integrate.json` 的 `progress.dangling`，真文件里已存在 `重要但未沉淀 300+（已达扫描上限） 条（新增 0，滞龄 >21 天 812）`。
**准确表述**应为："**账本**不碰 `.integrate.json`；**报告文本**经 `dangling` 字段持久化进 `.integrate.json`"。—— 这个区别决定 G-9.1 的第 3 行判据是否存在（存在）。

---

## 7. 验收判据补强（方案 §4 逐条裁决）

### 7.1 与 Lead 独立实测的对账（先统一口径）

| 量 | Lead | 本审计 | 对账结论 |
|---|---|---|---|
| 原始侧窗口内句数 | 990 | 990（严格口径） | **一致**。严格口径 = `sessions/DATE` 取 src 内日期（498）+ `note:` 391 + `sessions/漏网补档-*` 101 |
| 朴素口径 | — | **5,304** | 差 4,400 = `sessions/archive/*`（`created_at` 全 = 10-29）→ 这就是 **F1** |
| 值得沉淀字面量 | 849 | 849 | 一致 |
| 未沉淀 | 423 | 423（`includes`） | 一致 |
| `includes` 耗时 | 1,544 ms | 990 ms（副本） | 同量级；差异来自页缓存/WAL 重放，不影响结论 |
| 合计 | 1,778 ms | ~1.2 s | 一致 |

> **这个对账本身就是 F1 的证据**：同一份数据、同一天，两个独立实现只因"archive 的日期怎么取"就差了 5.3 倍。方案文本没定义，所以"实现分叉"不是假设。

### 7.2 §4 判据逐条可执行性

| §4 判据 | 可执行？ | 问题 |
|---|---|---|
| 1. `源=db`、`本轮扫描 N 句` 且 **N ≥ 600**，不再"300+ 全来自 8~9 月" | **部分** | ①N 完全取决于 F1 的口径（990 或 5,304 都 ≥600）→ **这条判据对 F1 无鉴别力**；②它不检查"是否仍截断"——实测 509 > 500 仍会打印 `500+（已达扫描上限）`，判据 1 照样通过 |
| 2. 注入唯一字面量 → 下轮报告出现（正例） | **可执行但危险** | "手工注入一条会话笔记"= 往**真库**写一条（`memory_note`）。审计/验收不应污染真库；应改用 `DSH_MEMORY_ROOT` + `MEMTOPIC_DB` 指向 fixture（既有先例：`_test-fixed-removed.mjs#84-87` 就是这么做的） |
| 3. 写入 knowledge 主题 → 下轮不再出现（负例） | **可执行，同上** | 同上；且需先确认"写 knowledge"是写库（`appendSentence`）而不是写 md 视图 |
| 4. 旧 864 条 number 正常兼容、不丢账；3 轮未出现被出账 | **可执行** | `scanUndeposited`/`updateDepositWatch` 已具名导出（`index.js#3594`），可直调 3 次；`DEPOSIT_WATCH_FILE` 在 import 时由 `MEMORY_ROOT` 定型 → 必须**在 import 前**设 `DSH_MEMORY_ROOT` |
| 5. `aged ≤ 本轮 items 数` | **不可执行（同义反复）** | `aged` 定义就是"items 中 firstSeen>21 天的条数"，**恒成立**，零信息量。应改为"`aged` 与手工清点的差 = 0"或"换源首轮 `aged` 必须为 0（因集合不相交）" |
| 6. `_gate-plugin-load.mjs` 与既有 selftest 全绿 | **会红，且方案没提** | ①`_gate-freeze-sync.mjs#33,#46-47` 要求 `index.js` 与 **3 个 profile 副本同 sha** → 必须同步 3 份；②`_freeze-manifest.mjs --check` 在 `index.js` 字节变化后**必红**，需重生成清单（`_freeze-manifest.mjs#68-80`）；③既有 `_test-fixed-removed.mjs#96-111`（B8–B13）测的是**旧 md 版**，方案"旧函数保留"→ 仍绿，但**新函数零覆盖** |

### 7.3 缺失的反例（方案 §4 全是正例，必须补）

| # | 反例（必须 FAIL 的输入） | 期望 |
|---|---|---|
| N1 | **部署不同步**：`store` 就绪但无 `allSentences` | 回落 md 版并标 `源=md(兜底)`，**不得静默消失**；`monitorEvent` 留痕 |
| N2 | **store 未就绪**：`TOPICDB.ready=false` | 同上，报告仍出（现版行为） |
| N3 | **truncated 轮**：注入 >cap 条未沉淀 | 报告标"已达扫描上限"；**账本键数不减少**（F2） |
| N4 | **items=0 轮** | 账本仍执行出账（F9-B），且报告不崩 |
| N5 | **原始侧 0 句**（窗口内无数据） | 报告不出现"未沉淀 0 条"噪音；账本不动 |
| N6 | **DB 读异常**（锁/损坏/空库） | 回落 md 或跳过；不抛到 dream settle |
| N7 | **回滚**：v2 账本喂给 4.5.15 | 明确记录降级行为（F7），或断言不降级 |
| N8 | **性能门**：`scanUndepositedDb` 耗时 | ≤ 400 ms（S5）或 ≤ 2,000 ms（S4），并在 `monitorEvent` 带 ms |
| N9 | **幂等**：同批连续两轮 | `fresh` 第二轮必须 0（既有 B12 断言可复用，`_test-fixed-removed.mjs#109`） |
| N10 | **口径锁**：`sessions/archive/*` | `rawSentences` 不含 `src` 日期在窗外的 archive 句（F1） |

### 7.4 建议的 fixture 执行模板（可直接照抄）

```
# 1) 起 fixture（不碰真库）
$T = "$env:TEMP\undeposit-fixture"; New-Item -ItemType Directory -Force $T | Out-Null
$env:DSH_HOME = $T; $env:DSH_MEMORY_ROOT = "$T\memory"
# 先建 sessions/ knowledge/ global.md index.md（照 _test-fixed-removed.mjs#80-83）
$env:MEMTOPIC_DB = "$T\mem.db"        # index.js#8578 支持
# 2) 直调已导出函数（index.js#3594），不经过 dream
node -e "import('<repo>/index.js').then(m=>{const r=m.scanUndepositedDb?m.scanUndepositedDb(...):null; console.log(JSON.stringify(r))})"
# 3) 三轮出账
node -e "…updateDepositWatch(items,{truncated:false}) ×3…"
```

---

## 8. 诚实记录：读了什么 / 没读什么 / 哪些是推断

### 8.1 已读（逐字）

- 方案全文 96 行（`docs/方案-4.5.16-未沉淀清单换源与口径.md`）；
- `index.js`：#594（`MEMORY_ROOT`）、#2991（`ROOT_FILES`）、#3440-3619（`scanUndeposited` / `updateDepositWatch` 全文）、#8485-8614（`TOPICDB` / `topicDbEnsure` / `topicDbSync`）、#11330-11369（vendor）、#19608、#22200-22339（调用点 / `danglingLegacyTxt` / `DREAM_PATCH` / `noticeSettle`）；
- `memtopic/src/memory-store.mjs`：#92-260（构造/审计/meta）、#380-541（`topics`/墓碑/`_liveSentencesByTopic`/`_liveSentenceStatsByTopic`）、#550-588（`searchSentencesByTokens`/`_liveSentences`/`_mergeViewIndex`）、#1500-1548（`readTopic`）、#2637-2651（`exportMd`）；
- `memtopic/src/backend-sqlite.mjs` **全文 259 行**（schema / `listSentencesByTopic` / `sentenceStatsByTopic` / 事务深度）；
- `_gate-freeze-sync.mjs` 全文、`_freeze-manifest.mjs` #1-80、`_gate-plugin-load.mjs` #1-40、`_test-fixed-removed.mjs` #80-139；
- 真库只读副本 `mem.db`（34,169 句）与 `.deposit-watch.json`、`.integrate.json` 的结构化探查。

### 8.2 没读（明确缺口）

- `memtopic/src/` 其余模块（`curation.mjs` 118 KB、`import.mjs` 74 KB、`upgrade.mjs` 97 KB、`tree-apply.mjs` 49 KB 等）**未读**——若换源需要与 import 侧 `src` 写入约定对齐，本审计**不覆盖**；
- dream settle 的完整上下文（`index.js` 22,000+ 行段）只读了报告插入点前后 140 行，**未核**该段是否还有其它共享状态（如 `DREAM_PATCH` 的写入时机、`settleListener` 生命周期）；
- `install.ps1` / `install.sh` 部署脚本**未读**——"3 副本如何同步"是从 `_gate-freeze-sync.mjs` 反推的；
- `docs/audit/undeposit-db_AUDIT-A_2026-11-11.md`（同批审计员 A 的产出，37 KB）**故意未读**，保持独立性；若 A 与 B 结论冲突，由 Lead 裁决；
- 导出视图（`knowledge/*.md` 等 297 个文件）只做 stat，**未读内容**。

### 8.3 属于推断（未实测验证）

1. "3 个 profile 会并发运行"——目录存在 + 同 sha 是实测；**是否真的同时跑 dream settle 未验证**（F6 的触发概率是推断）；
2. "用户看到 '新增 509' 会觉得不可信"——观感推断；
3. "空 `src` 416 句属于原始侧"——从主题名（子代理对话摘要/日摘要明细）与内容样本推断，**没有写入方代码证据**（未读 import/`recentSessionFacts` 写入口）；
4. "`monitorEvent` 能在失败路径留痕"——只确认了函数存在与成功路径用法（方案#53），**未核**其落点；
5. F2 中"截断顺序"依赖 SQL 返回顺序：`SELECT * FROM sentences` **无 `ORDER BY`**（本审计模拟脚本如此；方案未给 SQL），SQLite 实际按 rowid 返回但不保证——**顺序稳定性是推断**，这使"边界抖动"风险更高。

### 8.4 临时脚本处理

- 临时目录 `dsh-memory-plugin/_auditb_tmp/`（`probe.mjs`~`probe7.mjs` + `mem.db` 副本 + `deposit-watch.json` 副本 + `probe-out.txt`）**已在交付前删除**；
- 全程未对 `C:\Users\Starry\.dsh\memory\.memtopic\mem.db` 执行任何写语句（副本上只跑 `SELECT` + `store.topics()/readTopic()/exportMd()`，实测 `audit`/`meta`/`sentences` 计数不变、`transactionDepth()===0`）。

---

## 9. 对 Lead 三个问题的直接回答

**① 1,778 ms 是否改变 (a)/(b)/停用 的三选一推荐？**
不改变"**本轮不做换源**"的结论，但**改变了"若做，选哪个"**：
- 1,778 ms 中 **1,544 ms（87%）是 `deposited.includes()`**，是可消除成本（字面量集合：71 ms 建 + 0 ms 查）→ 换源真实成本只有 ~250 ms；
- 这让 **(a) 相对 (b) 的优势更大**：实测 (b) 的 `topics()+readTopic()` 循环 **3,597 ms**（620 主题 / 33,663 句），是 (a) 单条 SQL（160~444 ms）的 8~22 倍，且 `exportMd()` 实测 **4,851 ms** 远高于方案引用的 2,237 ms；
- 但 (a) 要动 vendored memtopic → **+3 副本部署同步 + 零门覆盖**（F5）。所以：**本轮 S1；下一版 (a)+集合语义（S5），并把 memtopic 纳入冻结门**。
- "停用"只在"连 S1 的 2 行文案都不想改"时才有意义；S1 已足够低风险。

**② `deposited.includes()` 是否过宽？会不会"永远报 0"或"误报已沉淀"？**
- **过宽，实测 86/849（10%）**：其中 9 条纯子串无词边界（`:1600977`、`probe.log`、`2026年11月3日`…），77 条被更长的字面量包含；**14 个纯数字字面量里 8 个被判已沉淀**。
- **"误报已沉淀"→ 漏报，成立且是主风险**（F3）。
- **"永远报 0"不是由 includes 直接造成**，而是两条结构路径：deposited 文本误含原始侧（F9-A）、items=0 时账本永不出账（F9-B）。若实现把"已沉淀侧 = 非 raw"写反，就会恒 0——建议加一条断言：`depositedText` 不得包含任何 raw 侧独有字面量。
- 建议：**改集合语义**（顺带把 1.5 s 降到 ~70 ms），并对纯数字加边界判定。

**③ 账本 schema 升级（number→{f,s,n}，n>=3 出账）是否会产生我列的失效路径？**
**会，命中 4 条**：
- **F2（最严重）**：截断轮 + 出账 → 截断外条目 3 轮被删；换源首轮因新旧集合不相交，**864/864 全被删**、509 条全算"新增"、`aged` 归 0（实测模拟）。
- **F6**：跨进程无锁 RMW + 删除 → 删掉别的进程刚写的条目。
- **F7**：v2 不向后兼容，回滚后 `aged` 恒 0 且不报错。
- **F9-B**：items=0 时不出账，账本永不清。
→ 若保留出账，**必须**加：`truncated` 轮不出账、跨进程锁（或"仅进程内单飞时出账"）、items=0 也走出账、以及回滚行为写进 CHANGELOG。

---

## 10. 交付摘要（给 Lead）

- **推荐**：本轮 **S1**（只修文案 + `aged` 口径改 B）；下一版 **S5**（memtopic 公开只读 `allSentences()` + 字面量集合 + 截断轮不出账 + 窗口口径写死）。**S4（方案原样）不推荐**。
- **三条硬伤**：F1 窗口口径分叉 990↔5,304；F2 cap 500 仍截断（509）+ 出账误删；F3 `includes` 过宽 86/849。
- **影响面**：核心功能否 / dream 结算是（+1.0~1.1 s，现 705 ms）/ 主题库读=是写=否（实测无写副作用）/ 性能是（可降到 ~250 ms）/ 启动否 / 数据一致性是（两个点文件）。
- **G-9.1**：变 2 个产出物（`.deposit-watch.json`、`.integrate.json` 的 `progress.dangling`）+ 报告文本；mem.db / 导出视图 / 人工稳定层**不应变**（已给 baseline 与命令）。
- **方案需更正**：§0.1「不碰 `.integrate.json`」不成立（报告文本经 `dangling` 持久化）；§4 判据 5 同义反复、判据 6 会红（3 副本 + 冻结清单），且全为正例缺 10 条反例。
