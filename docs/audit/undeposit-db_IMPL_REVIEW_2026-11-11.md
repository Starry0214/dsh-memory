# CRA 步骤 5 · 独立实现复核（4.5.16 未沉淀清单换源与账本口径）

- 复核员：`undeposit-reviewer`（fresh、**只读**：未改任何代码、未构建、未部署、未写记忆库；只写本报告）
- 被复核实现：`index.js`（4.5.16：`scanUndepositedDb` / `depositEntryOf` / `depositWatchUpdate` / 调用点 / 导出）、`memtopic/src/memory-store.mjs`（`allSentences()`）、`_gate-freeze-sync.mjs`（①-d）、`test/_test-undeposit-db.mjs`、`_run-suite.mjs`（登记）
- 契约：`docs/方案-4.5.16-未沉淀清单换源与口径.md`（146 行）；护栏：审计 A（G1~G15，阻塞级 G1/G2/G3/G8）；失效路径/反例：审计 B（F1~F10、N1~N10）
- 基线：`payload/dsh-memory-4.5.15.zip`（解压至 `%TEMP%\undep-review\base`，仅用于 diff / 基线跑门，未改仓库）
- 复核时间：2026-11-11 22:48~23:2x（Asia/Shanghai）
- 证据口径：静态结论带 `文件#行号`；实测结论注明方法。所有库实测跑在**真库只读复制件**（`mem.db` 30,093,312 B + `mem.db-wal` 4,618,552 B + `-shm`，22:5x 复制到 `%TEMP%`）与**真账本复制件**上，未打开真库写、未写真账本、未写真库。

---

## 0. 结论

**可合入（无「当前运行路径」阻塞级缺口）；附 3 项建议合入前修的 P2（P2-1/P2-2/P2-3）与 2 处文档/数字更正（P3-9/P3-10）。**

- 阻塞级 G1/G3/G8 **实质落实**；G2 的四个前置在**唯一调用点等价落实**（`allowOutAccount` 仅 DB 轮为 true，蕴含 storeReady），但**函数层 `storeReady` 参数被传入却未参与判定**（死参数），属 P2（不是当前缺陷，是防未来调用方的自包含性缺口）。
- 账本 v2 的**主缺陷已修**：`entryOf` 单源归一化（旧 `next[b]-next[a]` / `now-(prev[k]||0)` 两处算式已删）、`aged` 口径 B、出账双条件、`truncated/rawSentences=0` 不推进、空 items 也进账本（出账不再永不触发）。实测升级首轮：864 条 v1 账本 → 1273 条（864 条 `n<0` + 409 条 v2），`fresh=409 / aged=2`，随后 3 个空轮**零删除**（7 天条件生效）。
- 存在 1 处**与方案 §1.2 相反的语义偏离**（v1 `number ⇒ n:-1` 永不出账，方案写 `n:0`）；实现者已在 CHANGELOG 声明为「已知行为」，需 Lead 裁决接受与否（P2-2）。
- 语义上「集合语义」确实修掉了一类漏报（实测 50/411 条旧 `includes` 会误判已沉淀），但引入了约 10 条（2.4%）「更长已沉淀字面量的前缀」噪声（如 `C:\Users\`、`E:/工具/徕卡一瞬`）；raw 主题名单**未覆盖主题命名变体**（`日摘要 · …（明细…` 等），实测遮蔽 4/501 候选（0.8%），影响可忽略但需在文档写明（P3）。
- **回归判定：无回归。** 四道门里三道存量 FAIL 与 4.5.15 基线**逐行一致**（R16 / v2.6.7 文案 / GR23b，均为同一断言同一原因），新增门 `_test-undeposit-db.mjs` 33 PASS / 0 FAIL；md 版行为等价由既有 B8~B13 行为门（真 md 夹具）在基线与工作副本**同为 PASS** 证明。

---

## 1. 复核方法（可复现）

| 项 | 做法 |
|---|---|
| 静态 | 读方案/审计 A/审计 B 全文；读 `index.js#3480-3741`（扫描+账本）、`#8624-8653`（TOPICDB）、`#22408-22439`（调用点）；读 `memtopic/src/memory-store.mjs#360-549`、`backend-sqlite.mjs#55-260`；读 `_gate-freeze-sync.mjs` 全文、`_run-suite.mjs#54-84`、`_test-fixed-removed.mjs#58-142`、`test/_test-undeposit-db.mjs` 全文；`git diff`（index.js 254 行、memory-store +11 行、CHANGELOG/manifest/版本） |
| 实测-门 | 工作副本跑 4 门；4.5.15 基线用**同一门脚本 + 基线 index.js**跑 3 门（`_gate-freeze-sync` 用假 `DSH_HOME`：基线 index.js/memtopic 三 profile 副本 + 真 CLI），逐行比对 FAIL 集合 |
| 实测-库 | 真库+WAL+SHM 复制件上构造 `MemoryStore(SqliteBackend)`，直调**实现导出的** `scanUndepositedDb` / `depositWatchUpdate` / `updateDepositWatch`；真账本复制件做升级首轮/空轮/裁剪/兼容模拟（探针 5 个，均在 `%TEMP%\undep-review\`，未入库） |
| 交付一致性 | `install-manifest.json` 的 4 个关键文件 sha256/字节 + zip sha256 与盘上实测逐一比对 |

---

## 2. G1~G15 逐条对照

> 判定：✅=落实且有证据；⚠️=落实但有一处需注意；❌=未落实。
> 行号均为**当前工作副本**实际行号（审计 A/B 的行号基于旧快照，有偏移，以本表为准）。

| # | 护栏要求 | 实现落点 | 实测/证据 | 判定 |
|---|---|---|---|---|
| **G1** | store 就绪**当场读** + 三态 + `typeof allSentences` 再判，失败回落 md 并标注 | `index.js#22419`（`TOPICDB.enabled && ready && store` 现取）、`#3597`（`typeof store.allSentences/topics`）、`#22422`（回落 md + `srcLabel="md(已冻结)"`） | 静态核对；新测试 B9（无 `allSentences` ⇒ `ok:false, why:"store-unavailable"`）PASS | ✅ |
| **G2** | 出账四前置：`scanOk && !truncated && rawSentences>0 && storeReady` 才推进 n/删除 | `index.js#3691`（`canOut = allowOutAccount===true && scanOk===true && !truncated && rawSentences>0`）、`#22425-22430`（调用点传 4 参） | 调用点等价成立（`allowOutAccount` 仅 `srcLabel==="db"` 为 true）；**但 `storeReady` 传入后未参与判定**（`#3691` 无该变量）——探针 L2：`allowOutAccount:true, storeReady:false` 仍删除条目 | ⚠️ **P2-1** |
| **G3** | `entryOf` 单源归一化；裁剪/aged/出账全走它；删两处旧算式；裁剪分支不得硬编码 `aged:0` | `index.js#3675-3679`（`depositEntryOf`）、`#3694`、`#3710-3716`（aged 口径 B）、`#3720`（排序用 `depositEntryOf(...).f`）、`#3725/#3728`（返回真实 aged） | grep：`next[b] || 0` / `prev[k] || 0` 在工作副本**已无匹配**；新测试 A3/C2b/C7b PASS | ✅ |
| **G4** | `ms` 进返回+文案；`>3000` cwarn+monitorEvent；`>8000` 弃 DB 结果回落 md | `index.js#3660-3665`（ms/阈值/monitorEvent）、`#3666`（返回含 ms）、`#22431`（文案含 ms）、`#22436`（monitorEvent 带 ms/cand/undep/fresh/aged） | 实测 ms=299~457（未触发 3 s）；新测试 B1b 断言 ms 为有限数 | ✅ |
| **G5** | `depText>8MB` ⇒ 跳过比对 `{ok:false, why:"dep-too-large"}` 不出账 | `index.js#3627-3639`（`depChars` 累加 + 超 8MB `fail("dep-too-large")`） | 实测 depChars=3,898,348（3.90 MB，未触发）；新测试**未覆盖**该分支（见 P3-11） | ✅ |
| **G6** | 不复用 `TOPICDB_SRC_CACHE`（60 s TTL） | `index.js#3576-3670` 全段无 `TOPICDB_SRC_CACHE` 引用（grep 命中仅在 `#8933/#8967/#8985/#10266` 自身） | 静态 grep | ✅ |
| **G7** | 出账双条件：`n>=3` **且** 距 lastSeen ≥7 天 | `index.js#3681-3682`（常量）、`#3699`（`e.n>=3 && now-(e.s||e.f)>=7d`） | 新测试 C3/C6 PASS；探针：首轮后 3 个空轮 ledger 稳定 1273（7 天条件拦住）；升级首轮 `s=now` | ✅ |
| **G8** | 分类改**主题口径**（raw=日摘要/检查点/笔记/子代理摘要/日摘要明细；src 只做日期），dep=其余主题活句 | `index.js#3583-3588`（`RAW_TOPIC_NAME_RES` 5 条 + `isRawTopicName`）、`#3606-3610`（raw 侧）、`#3629-3631`（dep 侧） | 实测 raw 主题 124 个 / raw 活句 4,691 / dep 活句 28,973；新测试 B2（src=sessions 的已沉淀主题不误报）PASS；**名单未覆盖命名变体**（见 §3.1） | ⚠️ |
| **G9** | 扫描前 `transactionDepth()===0`，否则跳过 DB 版 | `index.js#3598` | 实测 `store.transactionDepth()===0`（`memory-store.mjs#183`）；新测试 B7（depth=1 ⇒ `why:"tx-depth"`）PASS | ✅ |
| **G10** | `topics>20000` ⇒ 回落 md，**绝不返回空已沉淀侧** | `index.js#3600`（`fail("too-many-topics")` ⇒ 调用点回落 md） | 新测试 B8 PASS | ✅ |
| **G11** | 候选**按日期倒序后**再 cap（建议 800） | `index.js#3642`（`win.sort((a,b)=>b.d-a.d)`）、`#3659`（`undep.slice(0,cap)`）、`#3594`（cap 默认 2000）、`#22421`（调用点 cap:2000） | 实测 501 候选 / 411 未沉淀，`truncated=false`；新测试 B10（cap=2 ⇒ `truncated:true`）PASS。**cap 值与方案 §1.1-7 的 800 不一致（实现 2000，CHANGELOG 已声明）** | ⚠️ |
| **G12** | 取法 (a)：`MemoryStore.allSentences()` 薄包装 `_liveSentencesByTopic()`（带墓碑过滤） | `memtopic/src/memory-store.mjs#502-512`（注释+方法，`#510` 摊平 `values()`） | 实测：33,664 活句、行字段 `{topicId,text,src,createdAt,...}` 与实现消费一致（`#3607/#3615/#3619`）；非 `be.listSentencesByTopic` 直取 | ✅ |
| **G13** | 部署同步 + freeze 门加 memtopic sha；版本三处对齐 | `_gate-freeze-sync.mjs#59-74`（①-d：工作副本 + 三 profile memtopic sha16 一致性，缺文件判红）、`index.js#635`、`version.txt`、`package.json`、`install-manifest.json` | 门实测：①/①-d 全 PASS（工作副本 5C3F77A4B82AC072、memtopic 8B5EE7206C61E40A，三 profile 已同 sha）；manifest 4 文件 sha/字节 + zip sha **全部与盘上一致** | ✅ |
| **G14** | `^sessions/(archive/)?YYYY-MM-DD` 取 src 日期；**src 无 ISO 日期 ⇒ 排除（禁 created_at 兜底）**；`note:`/无日期 raw 主题用 created_at 限窗 | `index.js#3614-3623`（正则 → 无匹配且非 note:/非空 ⇒ `continue`） | 实测 raw 侧按 src 分桶：`sessions/DATE 232`、`archive/DATE 3,878`、`sessions 无日期 383`、`note: 7`、空 src 191；**窗口内 archive=0**（4,299 条 created_at 全 10-29 的污染被完全挡住）、`sessions/漏网补档-20260925.md` 101 句被排除；新测试 B3/B5 PASS | ✅ |
| **G15** | ①单参 `updateDepositWatch(items)` 保持旧行为（不出账）；②`export { scanUndeposited, updateDepositWatch }` 子串不变；③md 版一字不改（B9 必扫 archive） | `index.js#3731`（单参包装 → `depositWatchUpdate(items,null)`）、`#3732`（旧 export 行逐字保留）、`#3733`（新符号另起一行）、`#3489-3514`（常量提升）、`#3548`（md 主体只改引用） | 旧 export 行被 `_test-fixed-removed.mjs#72`（A24）逐字断言且 PASS；B8~B13 行为门（真 md 夹具）工作副本与基线**同为 PASS 44**；探针 L3：单参不删除条目（但会刷新 v2 条目的 `s/n`，见 §3.3） | ✅（细节见 P2-3/P3-3） |

---

## 3. 语义核对

### 3.1 raw 主题名单 vs 审计裁决

- 实现名单 = G8 正文/方案 §1.1-4 的 5 条：`/^\d{4}-\d{2}-\d{2}/`、`/会话检查点/`、`/^笔记·/`、`/子代理对话摘要/`、`/日摘要明细/`（`index.js#3583`）。
- 与审计 A **§4.2 括号内的一次枚举**（多列了「精确字面量索引」）不一致；但 G8 正文、方案 §1.1-4、审计 A §3.11（「字面量索引按长期库可检索即已沉淀，取舍成立」）都以**不含**为准 ⇒ **以 G8 为准，实现正确**。实测该主题 3 个 / 7,775 句在 dep 侧，遮蔽候选 7/501（1.4%，审计 A §3.11 已接受）。
- **缺口**：名单是**字面模式**，未覆盖实际主题命名变体。实测（探针 4）：
  | 变体组 | 主题数 | 句数 | 被遮蔽候选（/501） | 例子 |
  |---|---|---|---|---|
  | `^日摘要 · …（明细…`（archived） | 17 | 2,256 | 2 | 「日摘要 · 2026-10-13（明细，2026-10-22 容量治理下沉…）」 |
  | `子代理对话 · 明细`/`子代理对话` | 2 | 213 | 1 | 「子代理对话 · 明细 1」 |
  | `漏网…补档明细` 变体 | 21 | 466 | 1 | 「漏网会话补档明细」 |
  | （对照）`精确字面量索引` | 3 | 7,775 | 7 | 审计 A §3.11 已接受 |
  - 与方案 §5-1 的表述「`knowledge/MEMORY-日摘要-*-明细.md` 属 raw 主题（日摘要明细）⇒ 其内容算原始侧」**不一致**：实际这 17 个 archived 日摘要明细主题被算作 dep 侧。**但当前影响≈0**：其 src 日期在 10-12~10-27（14 天窗外）⇒ 即使算 raw 也进不了窗口；仅遮蔽 2 条候选。属 P3 文档/口径一致性问题，不阻塞。
- 窗口口径实测与审计 A 交叉吻合：审计 A §4.2 称「src=sessions/ 且在窗口内的非 raw 主题句 356 句」；本次实测 `sessions/DATE` 窗口内共 498 句，其中 raw 主题 142 句 ⇒ 差 356 句，**逐数吻合**，说明 G8 主题口径确按裁决生效。

### 3.2 已沉淀侧改「字面量集合」的漏报/误报（对照审计 B F3）

实测（探针 2，真库复制件，实现原样跑出 411 条 items）：

| 指标 | 值 | 解读 |
|---|---|---|
| 候选（raw 侧去重字面量） | 501 | — |
| 集合判定未沉淀 | 411 | 实现输出 |
| 其中「旧 `includes` 会判已沉淀」 | **50（12.2%）** | 即集合语义**修回**的漏报量（审计 B F3 方向确认） |
| 其中是「更长已沉淀字面量的前缀」 | 10 | 真误报类（如 `C:\Users\`、`E:/工具/徕卡一瞬`、`C:\Users\Starry\OneDr`）——旧 includes 被子串掩盖，集合语义暴露为碎片 |
| 其中是「嵌在已沉淀文本里的其它子串」 | 40 | 字面量边界不同（如 `patch_c3_wmhook.py` vs 已沉淀侧更长路径），多数可视为不同字面量，少数是噪声 |
| 纯数字 items | 4 | 数字类字面量在集合语义下更易进报告（旧 includes 易被子串命中） |
| 已沉淀侧字面量总量 | 6,264（构建 ~70 ms 量级） | 与审计 B S5 估的 6,471 同量级 |

结论：**漏报方向修对了（50 条回归报告）；误报方向新增约 10 条/2.4% 碎片噪声**，属「修漏报的代价」，建议后续对「纯路径前缀/纯数字」加边界或最长匹配归并（P3-5），本期不阻塞。

### 3.3 账本 v1 `n=-1` 永不出账 + 2000 上限的组合行为

实测（探针 5：真账本复制件 864 条全 `number` + 真库复制件）：

| 场景 | 结果 |
|---|---|
| 升级首轮（DB 轮，四前置满足） | `fresh=409, aged=2`；账本 864 → **1,273**（864 条 `n<0` + 409 条 v2）；与旧账本重叠仅 2 条 |
| 随后 3 个空 items 轮（canOut=true） | 账本**稳定 1,273 条、零删除**（v2 条目 n 递增但 `s=now` 未满 7 天 ⇒ G7 生效）；864 条 v1 全保留 |
| 显式 canOut 连打 4 轮（探针 L1） | v1 条目 2/2 保留（`n=-1` 分支 `#3695` 直接 `continue`） |
| 2000 上限裁剪（探针 L4/L5） | 2100 条时裁到 2000；**保最新 firstSeen**（`cap-lit-2099` 留、`cap-lit-0` 裁）；**v1 遗留条目（firstSeen 最老）先被裁掉**（`v1LegacySurvived=false`）；`n=1` 的待出账条目**未被优先保留**（`pendingOutSurvived=false`） |
| 单参兼容（探针 L3） | 不删除；但 v2 条目被刷新 `s=now, n=0`（旧实现完全不动已有条目 ⇒ G15① 的「旧行为」在**不删除**这一层成立，在「条目字节不变」这一层不成立） |

**回答任务问题**：不会无限增长（硬上限 2000，写入 ~120 KB 级）；v1 遗留「永不出账」的实际归宿是**超限时被按 firstSeen 最老裁掉**（CHANGELOG「保留为历史」在超限时不再成立）。当前 1,273 < 2000，暂不触发。与方案 §1.2 的 `number ⇒ {f,s,n:0}` **相反**（方案期望 v1 也能推进 n 并出账），实现以「防换源首轮 864 条全删（审计 B F2）」为由改成 `n=-1`，CHANGELOG 已声明为已知行为 ⇒ **需 Lead 裁决/方案同步（P2-2）**。

### 3.4 窗口与降级实测汇总（G14/G1/G4/G5/G9/G10）

| 项 | 实测 |
|---|---|
| 原始侧窗口句数 | **340** = `sessions/DATE 142` + `note: 7` + 空 src 191；`archive 0`、无日期 sessions src 383 全部排除 |
| 空 src 191 句的构成 | `子代理对话摘要` 系 143 + `日摘要明细` 20 + `2026-11-01` 25 + 其它 3；其所在 raw 主题 `createdAt` **全部在窗内**（`oldTopicCreatedAt=0`）⇒ 方案要求的「topic.createdAt 兜底」与实现的「句子 createdAt」当前**零差异**（P3-2） |
| items 的 src 构成 | `sessions/` 109、`note:` 2、空 src（子代理/日摘要）~300（字面量数，非句数）⇒ 报告内容重心从旧 md 版「8~9 月会话档」变为「近 14 天笔记/子代理摘要」，符合换源意图 |
| 降级四注入 | G1（无 allSentences）新测试 B9 PASS；G9/G10 新测试 B7/B8 PASS；G5 分支存在但**无测试**；`depChars` 3.90 MB 未触发 |
| 性能 | `scanUndepositedDb` 实测 **299~457 ms**（含 `topics()`+`allSentences()`+分类+集合+比对），未触发 3 s 告警；对照审计 B 的 S4 1,778 ms，提速约 4~6× |

---

## 4. 回归判定（FAIL 集合 vs 4.5.15 基线，逐行）

| 门 | 工作副本（4.5.16） | 4.5.15 基线（同脚本 + 基线 index.js） | 判定 |
|---|---|---|---|
| `node test/_test-undeposit-db.mjs` | **33 PASS / 0 FAIL**（exit 0） | 基线无此门（新增） | 新增门全绿 |
| `node _test-fixed-removed.mjs index.js` | **PASS 44 / FAIL 1**：`R16 pre-execute 处理器数 … 计数=0` | **PASS 44 / FAIL 1**：同一条 R16，同原因 | **FAIL 集合逐行一致 ⇒ 无回归** |
| `node _gate-plugin-load.mjs index.js` | **FAIL 1 / PASS 111**：`v2.6.7 旧「超限 NN B（阈值 NN B）」… 旧文案仍在` | **FAIL 1 / PASS 111**：同一条 v2.6.7 | **一致 ⇒ 无回归** |
| `node _gate-freeze-sync.mjs` | **FAIL 1 / PASS 16**：`④ GR23b … L10997 triggers: eff.map(String).slice(0, 12)`；①/①-d 全 PASS | **FAIL 1 / PASS 16**：`④ GR23b … L10858`（**同一断言同一处代码**，行号因 4.5.16 文件增长偏移） | **同一 FAIL ⇒ 无回归** |

补充：
- 基线跑 `_gate-freeze-sync` 的方法：假 `DSH_HOME`（基线 index.js + 基线 memtopic 三 profile 副本 + 真 CLI）+ 基线 index.js 工作副本 + ③ 清单文件，排除「profile 未同步」干扰；否则基线会多出 ①/①-d 的 3+3 条 FAIL（因三 profile 现已被实现者同步到 4.5.16）。
- `_gate-freeze-sync` ①/①-d 实测 PASS 说明**三 profile 已被同步到 4.5.16**（工作副本 sha 5C3F77A4B82AC072 / memtopic 8B5EE7206C61E40A）；本复核**未做任何部署动作**，仅观测。
- `_run-suite.mjs#79` 已登记 `"_test-undeposit-db"`（存在才加，映射 `test/_test-undeposit-db.mjs`）。
- 交付一致性：`install-manifest.json` 中 `index.js` / `memtopic/src/memory-store.mjs` / `package.json` / `version.txt` 的 sha256+字节，以及 `payload/dsh-memory-4.5.16.zip` 的 sha256+字节，与盘上实测**逐一相等**。

**md 版 `scanUndeposited` 等价性（G15③ / B8~B13）**：`git diff` 显示 md 版仅把局部 `RES`/`CMD_START`/`PS_CMD`/`isWorthyLiteral` 提升为模块级（`index.js#3489-3514`）并把引用改为 `LIT_RES`（`#3555`），主体逐字未改；行为门 B8（活跃日档命中）、B9（必扫 archive）、B10（已沉淀不入）、B11/B12（账本首轮/幂等）、B13（独立文件）在工作副本与基线**同为 PASS**。

---

## 5. 缺口清单（含 N1~N10 反例覆盖）

### 5.1 缺口

| 编号 | 级别 | 缺口 | 证据 | 影响 / 建议 |
|---|---|---|---|---|
| P2-1 | 中 | **G2 函数层第 4 前置 `storeReady` 未参与 `canOut`**（传入即丢弃，死参数） | `index.js#3691` 无 `storeReady`；调用点 `#22428` 传入；探针 L2：`allowOutAccount:true, storeReady:false` ⇒ 条目被删 | 当前唯一调用点等价安全；未来第二个调用方若误传可绕过「DB 轮」闸 ⇒ 建议纳入 `canOut` 或删参并同步 CHANGELOG 措辞 |
| P2-2 | 中 | **v1 `number ⇒ n:-1` 与方案 §1.2（`n:0`）相反**；旧 864 条永不主动出账，只能被 2000 上限裁掉 | `index.js#3676`；探针 L1/L5；CHANGELOG「已知行为」 | 「账本永不出账」对旧条目未修；方向更安全（防 F2 批量误删）但属契约偏离 ⇒ 需 Lead 裁决并更新方案 §1.2（或改回 `n:0` + 首轮一次性迁移标记） |
| P2-3 | 中 | **方案 §1.2「裁剪时 `n>=1` 待出账条目优先保留」未实现** | `index.js#3717-3725` 仅按 firstSeen 排序；探针 L4 `pendingOutSurvived=false` | 账本触及 2000 时，待出账项可能先被裁 ⇒ 出账延后/永久丢失（当前 1,273 未触发） |
| P3-1 | 低 | raw 名单未覆盖主题命名变体（`日摘要 · …（明细…`、`子代理对话 · 明细`、`漏网…补档明细`），与方案 §5-1 表述不一致 | §3.1 表；`index.js#3583` | 实测遮蔽 4/501 候选（0.8%），窗口影响 0 ⇒ 文档写明或扩名单（如 `/日摘要|子代理对话/` + 非 `明细` 误伤评估） |
| P3-2 | 低 | 空 src 用**句子** `createdAt`（方案 §1.1-5 写 `topic.createdAt`） | `index.js#3619`；探针 `oldTopicCreatedAt=0` | 当前零差异；若未来老主题持续收新句，两者会分叉 |
| P3-3 | 低 | N5 噪音：`rawSentences=0` 轮仍打印「重要但未沉淀 0 条（… 扫描 0 句原始侧）」 | `index.js#3625` + `#22431` | 报告噪音；建议 raw=0 时不出该行或注明「窗口内无原始侧」 |
| P3-4 | 低 | md 回落轮文案「扫描 0 句原始侧 / 0ms」不准确（md 版返回 `scanned` 文件数、无 ms） | `index.js#22422/#22431`（`dw.rawSentences||0`、`dw.ms||0`） | 文案误导；建议按 `srcLabel` 条件化（md 轮不打印该两字段） |
| P3-5 | 低 | 集合语义引入碎片误报：50/411 中 10 条是更长已沉淀字面量的前缀（`C:\Users\`、`E:/工具/徕卡一瞬`），4 条纯数字 | §3.2；探针 2 | 约 2.4% 噪声；建议后续加边界/最长匹配归并 |
| P3-6 | 中低 | **审计 B F6 未处理**：`.deposit-watch.json` 仍无跨进程锁，v2 引入删除后并发可删对方刚写条目 | `index.js#3683-3728` 无锁；调用点在 settle 同步段 | 三 profile 并发概率未验证（推断）；建议进程内单飞标志或文件锁 |
| P3-7 | 中低 | **审计 B F7 未处理/未记录**：v2 账本回滚给 4.5.15 ⇒ `aged` NaN→0、裁剪排序 NaN | CHANGELOG 未写该已知限制 | 回滚失真且静默；建议补 CHANGELOG 已知限制 |
| P3-8 | 低 | 2000 上限裁剪在**非观测轮**（md 回落 / truncated）也会执行，与 G2「账本零变更」字面冲突 | `index.js#3718-3726`（canOut 之后、无条件） | 当前 1,273 未触发；建议裁剪也受 canOut 约束或单独说明 |
| P3-9 | 低 | CHANGELOG 数字与实测不符：`fresh「683」` vs 实测 **409**；`~200ms` vs 实测 **299~457 ms** | CHANGELOG v4.5.16 第 15/29 行；探针 5 | 诚实性/可复核性；建议更正为实测值+时点 |
| P3-10 | 低 | 方案文档未同步：状态仍「待审计 B 结论后定稿 → 实现」；§1.1-7 cap 800 与实现 2000 不一致；§1.2 v1 `n:0` 与实现相反 | 方案 #3/#55/#64-68 | 交付文档与代码分叉；建议定稿时同步 |
| P3-11 | 低 | 新测试覆盖缺口：无 G5（dep>8MB）、无 G4 ms 阈值、无「空 items 也进账本」调用点行为断言（A5 仅静态匹配 `depositWatchUpdate(dw.items,`）、无 `storeReady` 用例、无 md 回落不出账用例；且测试无条件读仓库 `_gate-freeze-sync.mjs`（交付 zip 不含 gate ⇒ 从 zip 侧跑会读文件失败） | `test/_test-undeposit-db.mjs#18/#34-35/#141-187` | 建议补 4 个用例 + gate 缺失时降级为跳过 |

### 5.2 审计 B N1~N10 覆盖

| N | 反例 | 实现护栏 | 覆盖判定 |
|---|---|---|---|
| N1 | 部署不同步（无 `allSentences`） | `index.js#3597` + `#22422` 回落 md + 报告标 `源=md(已冻结)`；新测试 B9 | ✅ 有 |
| N2 | store 未就绪（`ready=false`） | `index.js#22419-22422`；无专门单测（路径明确） | ✅ 有（无测试） |
| N3 | truncated 轮 | `#3691` `!truncated`；新测试 C4 | ✅ 有 |
| N4 | items=0 轮仍要走出账 | `#22423-22425` 空 items 也调账本（F9-B）；无行为单测（仅 A5 静态） | ✅ 有（测试弱） |
| N5 | 原始侧 0 句 | `#3625` 返回 ok+raw=0、`#3691` 不推进；**但报告仍打印 0 条** | ⚠️ 部分（P3-3） |
| N6 | DB 读异常 | `#3667-3669` catch→fail；调用点 `#22439` catch（不影响 settle） | ✅ 有 |
| N7 | 回滚 v2→4.5.15 | 无护栏、未记录 | ❌ 缺（P3-7） |
| N8 | 性能门 | 实测 299~457 ms；ms 进返回/文案/monitorEvent（`#3660-3666`、`#22431`、`#22436`） | ✅ 有 |
| N9 | 幂等（同批两轮 fresh=0） | 探针 L6 `fresh1=1, fresh2=0`；既有 B12 | ✅ 有 |
| N10 | 口径锁 `sessions/archive/*` | `#3617-3621`；实测 archive 3,878 句窗口内 0 句 | ✅ 有 |

---

## 6. 诚实记录

### 6.1 已读（全文或成段）
- 方案全文 146 行；审计 A 全文 209 行；审计 B 全文 312 行（三份文档逐字读完）。
- `index.js`：`#3480-3741`（扫描/账本/导出）、`#8624-8653`（TOPICDB 定义）、`#22408-22439`（调用点/转播）、`#6374-6390`（monitorEvent）、`#1779`（cwarn）、`#595/#635`。
- `memtopic/src/memory-store.mjs#360-549`（topics/墓碑/`_liveSentencesByTopic`/`allSentences`/`_liveSentenceStatsByTopic`）、`#173-183`（事务深度）；`memtopic/src/backend-sqlite.mjs#55-260`（schema/行映射/`listSentencesByTopic`）。
- `_gate-freeze-sync.mjs` 全文 168 行；`_run-suite.mjs#54-84`；`_test-fixed-removed.mjs#58-142`；`test/_test-undeposit-db.mjs` 全文 190 行。
- `git diff`：index.js（254 行改动）、memory-store（+11）、CHANGELOG（+26）、install-manifest、package.json、version.txt。
- 4.5.15 基线 zip 解压对比；基线 `PLUGIN_VERSION`、`scanUndeposited`/`updateDepositWatch` 旧实现（diff 上下文）。

### 6.2 实测清单（可复现）
- 4 门工作副本 + 3 门基线（`%TEMP%\undep-review\out\*.txt`）。
- 5 个只读探针（`probe.mjs`~`probe5.mjs`，`%TEMP%\undep-review\`）：真库+WAL+SHM 复制件上直调实现导出；真账本复制件模拟升级首轮/空轮/裁剪/兼容。
- manifest/zip sha 比对。

### 6.3 没读 / 未验证（明确缺口）
- `index.js` 其余约 2.3 万行未读（尤其 dream settle 其余段、P2.5、导入/迁移链、面板）；**未核** `settleDream` 内是否还有其它共享状态与本改动交互。
- `memtopic/src/` 其余模块（curation/import/upgrade/tree-apply 等）未读；未验证 import 侧 `src` 写入约定。
- `client/`、`install.ps1`/`install.sh`、`vendor/` 未读；「三 profile 如何同步」是从 freeze 门反推（门实测 PASS 证明已同步）。
- **未跑真实 dream 轮**（会写库/写账本，只读约束不允许）；**未在真机验证** settleListener 送达与报告文案对用户可见性。
- 未跑 `_run-suite.mjs` 全量（只核登记）；未验证 ledger 后端（`backend-ledger.mjs`）上的 `allSentences()` 行为（只确认包装对两种后端同源，属推断）。
- 未对真库执行任何写语句；真库/真账本只做文件复制。

### 6.4 属于推断（未实测）
- 「生产环境只有一个调用点」来自 `grep *.js/*.mjs/test`，未覆盖外部消费者（插件导出给宿主/CLI 的可能）。
- 三 profile 并发写账本（F6）概率为推断，未做双进程实测。
- 报告内容重心变化（8~9 月会话档 → 近期笔记/子代理摘要）对用户观感为推断。
- ms 数值受机器负载影响（本次 299~457 ms 波动），不代表线上稳态。
- 审计 A/B 与本次数字的差异（审计时 22:0x vs 本次 22:5x，活句 33,663 vs 33,664）已标注；差异不改变任何判定方向。

### 6.5 只读声明
未修改任何代码/测试/门/方案/审计文档；未构建、未部署、未安装、未写记忆库；未对真库或真账本执行写操作。唯一写入为 `%TEMP%` 下的探针/复制件与**本报告**。
