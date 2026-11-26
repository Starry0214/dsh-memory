# 方案 — 会话原文检索「结果降噪」（seeded 副本排除 + 摘要降权 + 重复去重）

> 草案 v1（2026-11-16 11:5x）｜目标件：`dsh-memory-plugin/tools/session-search.mjs`（CLI v5.0.0 → v5.1.0）
> 上游：用户 2026-11-16「最近会话原文检索功能是不是不正常啊」→ 诊断结论（工具正常，索引滞后 6h + 结果噪声）→ 用户选定方案 C
> 流程：**设计 → 独立审计（A/B 双审）→ 实施 → 验收**

---

## 0. 问题与证据

### 0.1 用户感受

搜一个词，命中数动辄几千，前几条全是**摘要片段/注入块/子代理副本**，真正的原话埋在里面。

### 0.2 真机取数（本机，2026-11-16）

**同一个词 `就先这样吧` 的命中分布（`rg -c` 按 kind 统计）：**

| kind | 命中数 | 性质 |
|---|---|---|
| `user/message` | **2886** | 绝大多数是**重复注入块**（记忆注入/压缩回灌被记成 user/message），同一句话被放大几百倍 |
| `tool/call` | **1424** | 命令/补丁文本里引用了这句话 |
| `compaction/summary` | 26 | 压缩摘要里逐字引用「最近用户原话」 |
| `assistant/message` | 13 | 我的回复里引用 |
| `tool/result` | 0 | — |
| **合计** | **4349** | 与工具返回的 total 一致 |

**全库缓存段的事件分布（rg 全量计数）：**

```
tool/call          1,479,518
user/message         604,058
assistant/message    517,636
tool/result           20,672
compaction/summary     5,388
```

**会话 header 的 `isSeeded` 分布（扫 1270 个日志首帧）：**

```
total 1270 | subagent 828 | topLevel 188 | 无 header 254（v3/旧日志）
seeded 7（全部是 subagent）   ← 与主会话内容**逐字重复**的副本
```

seeded 副本实证（`ab87a34d`）：
```json
{"type":"session","id":"ab87a34d-…","cwd":"E:\\工具\\插件开发调整",
 "parentSession":"session-36c15752-…","isSeeded":true,"origin":"subagent","delegationDepth":1}
```
⇒ **有精确字段可判**，不需要启发式。seeded 只有 7 个 ⇒ 排除代价极小、收益确定（一个 100MB 级父会话的全文副本）。

### 0.3 当前实现为什么没有排序

`tools/session-search.mjs`：
- `cmdSearch`（`:488`）把扫描根交给 rg，`-m <cap>` 是**每文件**上限（`:556`），取回后 `rowsAll.slice(0, cap)`（`:566`）——**顺序 = rg 的目录遍历顺序**，没有任何排序/去重/过滤。
- 缓存里每条记录形如 `{"k":<kind>,"s":…,"f":…,"fr":…,"ln":…,"x":<文本>}`（`k` 在最前，`--kind` 依赖这个字段序）。
- manifest 目前**不记录**会话 header（`session` 事件在 build 时被 drop，见 manifest `dropped.session`）⇒ 搜索期无法判 seeded。

---

## 1. 目标与非目标

**目标**
- G1：**默认排除 seeded 子代理副本**（`--include-seeded` 可显式打开）。
- G2：**`compaction/summary` 降权**（排到最后，不删除）。
- G3：**重复片段去重**——同一段文本（含注入块重复）只列一条，`total` 仍报原始命中数（不冒充）。
- G4：**排序有确定语义**：原话优先（user > assistant > 其它 > summary），同级按日期新→旧。
- G5：全部可门断言；`--raw` 一键退回旧行为（逐字兼容）。

**非目标**
- 不改索引刷新节奏（6h 冷却）——那是方案 A 的事，本轮不做。
- 不改 `KEEP_KINDS`/解码器（CLI 与插件双副本的一致性约束 GR22 不受影响）。
- 不改 `--show`/`--replay`/`--list`。
- 不动记忆库、不动插件 A 类逻辑。

---

## 2. 设计

### 2.1 seeded 判定：build 期落 manifest + 侧车索引

- `buildOneSid`（`:461` 附近）已经逐帧解码日志；**首帧第一条必是 `{"type":"session", …}`**（已被 drop 出 seg）。
  在 build 时顺手解析该 header，写入：
  - `manifest.sess = { seeded: !!h.isSeeded, origin: h.origin || "", parent: h.parentSession || "" }`
  - 侧车 `CACHE_DIR/.sess-index.json`：`{ "<sid8>": {seeded:true|false, origin} }`（原子写，LRU 上限 5000）
- **回填**：新增 `--backfill-sess`：遍历已有 cache sid 目录，`manifest.sess` 缺失时读对应日志首帧补齐（只解首帧，1270 个约数秒）。
  实施时跑一次，之后 build 自动维护。
- 老日志无 header（254 个）⇒ `seeded:false`（不排除；宁可保留）。

### 2.2 搜索期排除（不拖慢、不影响 total 口径）

`cmdSearch` 在拼 rg 参数时追加 **neg-glob**（seeded 只有个位数，命令行长度无忧）：
```
--glob '!**/<sid8>/**'      # 每个 seeded sid 一条
```
- rg 的 glob 作用于**文件路径**，`<日>/<sid8>/seg-0001.jsonl` 与 `_units/<日>/<sid8>/…` 都能命中 ⇒ 两个源都覆盖。
- **`total` 与 `rows` 同源**：排除在 rg 层，所以命中数天然不含副本（口径一致，不虚报）。
- `--include-seeded` 时不加这些 glob。
- 返回体新增 `seededExcluded: N`，人类可读输出注明「已排除 N 个 seeded 副本（--include-seeded 可看）」。

### 2.3 降权 + 去重（后处理，`--raw` 关闭）

- 取回上限：`-m` 由 `cap` 提到 `max(cap, 60)`（每文件），再 `rowsAll` 全量后处理，最后 `slice(0, cap)`。
- **优先级**（`k`）：
  | 序 | kind | 理由 |
  |---|---|---|
  | 0 | `user/message` | 用户原话（契约核心） |
  | 1 | `assistant/message` | 回复 |
  | 2 | 其它（`tool/call` / `tool/result` / …） | 命令/补丁里引用 |
  | 3 | `compaction/summary` | 派生文本（引用原话），必须垫底 |
- **排序键**：`(priority, day desc, sid, line asc)`；day 从路径 `<日>/<sid>/seg` 取。
- **去重**：`key = 归一化(x).slice(0,80)`（压空白、去首尾）；同 key 只保留排序后第一条。
  - 去重**只影响列出**，不影响 `total`；返回体新增 `deduped: <被折叠条数>`。
  - 人类可读输出：「命中 4349 处（去重后 12 条，列出 10 条）」。
- `--raw`：跳过优先级/去重/`-m` 提升，完全退回 v5.0.0 行为（逐字兼容，供对照与回归）。

### 2.4 CLI 与插件联动

- `CLI_VERSION` → `5.1.0`（安装器/插件按版本择优，内置副本优先）。
- 插件侧 `session_search` 工具：
  - 新增入参 `raw`（默认 false）、`include_seeded`（默认 false），透传 `--raw` / `--include-seeded`；
  - 工具描述补一句默认行为（排除 seeded 副本、摘要降权、去重）。
- 同步更新用户本地副本 `~/.dsh/tools/session-search/session-search.mjs`（保持三处副本一致）。

---

## 3. 验收标准

**离线（可复现）**
1. `node tools/session-search.mjs 就先这样吧` → 前 10 条里 `compaction/summary` 为 0 条，重复片段为 0 条；`--raw` 输出与 v5.0.0 完全一致（条数与顺序）。
2. `node tools/session-search.mjs <某词> --sid <seeded 子会话 sid>` → 默认 **0 命中**并给出「该会话是 seeded 副本，已排除（--include-seeded）」提示；加 `--include-seeded` 有命中。
3. 排除前后 `total` 差值 = 该 seeded 副本的命中数（口径自洽）。
4. 非 seeded 的普通子代理（821 个）**不受影响**（回归：随机取 3 个普通子代理 sid，命中数与改前一致）。

**门**
- 新增 `_gate-session-search-denoise.mjs`：
  - A1 静态：`--include-seeded` / `--raw` / `--glob '!**/` / `sess-index` / 优先级表存在；
  - B1 行为：造 3 个假 cache sid（普通 / seeded / summary 密集），断言默认输出顺序与去重、`--raw` 退回、`total` 不变；
  - B2 行为：seeded 排除后 total 精确减少；
  - B3 回归：`--kind` 仍生效（v5.0.0 的 R-8 修复不回退）。
- 既有门全绿：`_test-fixed-removed`、`_test-p0-recall-reach`、`_test-recall-reminder`、`_gate-trigger-channel`。

**真机（验收）**
- 用今天这份真实语料跑一次：记录改前/改后的「前 10 条」对照，人工确认是原话而非摘要。

---

## 4. 成本 / 风险 / 回滚

| 项 | 评估 |
|---|---|
| 检索耗时 | 多一次 `-m 60`（每文件上限提高）⇒ 大文件命中多时 rg 输出变多，但仍在 64MB buffer 内；后处理 O(rows) 可忽略 |
| build 耗时 | 解析首帧 header ≈ 0；侧车写一次 JSON（<200KB） |
| 回填耗时 | 一次性扫 1270 个日志首帧（只解首帧）≈ 数秒~十几秒 |
| 风险①：误排真实会话 | seeded 由 header 精确字段判定，非启发式；无 header 的 254 个一律不排除 |
| 风险②：去重吃掉不同上下文 | 只折叠**文本前 80 字完全相同**的行；`--raw` 可看全量 |
| 风险③：`--kind` 前缀拼接失效 | 不改字段序（`k` 仍在最前）；门 B3 守 |
| 回滚 | CLI 单文件 + `--raw` 开关；版本回退到 v5.0.0 备份 |

---

## 5. 待裁决点

1. **去重键长度**：80 字（建议）还是 120 字？（越短折叠越多，可能误折叠"同前缀不同内容"）
2. **`tool/call` 是否也降权到 summary 同级**？（它占 1424/4349 的命中，但有时确实是唯一出处）
3. 默认排除 seeded 是否要**同时**排除"seeded 副本的父会话摘要块"？（本方案不做，靠去重解决）
4. 是否把「已排除 N 个 seeded 副本」写进 `.monitor.json` 事件（可观测）？建议写。

---

## 附：坐标

- `tools/session-search.mjs`：`cmdSearch` `:488`、rg 参数与 `-m` `:556`、截断 `:566`、`buildOneSid` `:461`、`writeManifestAtomic` `:260`、`readManifest` `:305`、`CLI_VERSION` `:49`
- 缓存记录字段序：`{"k","s","f","fr","ln","x"}`（`--kind` 前缀拼接依赖）
- 插件侧：`index.js` `session_search` 工具定义（`~:20458-20700`）、`resolveSessionSearchCli` `:1163`

---

## 6. 审计修订（v2，2026-11-16，A/B 双审后）

| # | 审计发现 | 修正 |
|---|---|---|
| B1 | **去重键 `slice(0,80)` 会折叠不同原话**（注入块前 80 字相同、真问句在后面） | 改为**先剥注入前缀、再对全文哈希**（`dedupeKeyOf`），不截断 |
| B2 | **唯一出处被排到 cap 之外**（只存在于 summary 时） | 加**每 kind 至少 1 条配额** + 候选池 kind 分布打印 + `--kind` 提示 |
| A1 | **neg-glob 顺序敏感**（放 include 之前静默失效，实测） | 固定追加在 include glob 之后；`--sid` 指名 seeded 时**入口短路**并给明确提示（避免"0 命中"误导） |
| A2 | `-m` 提高 + 64MB maxBuffer ⇒ **ENOBUFS 静默空结果** | maxBuffer 提到 256MB + 失败**降级重试** `-m cap` + 输出"候选池降级"提示 |
| A3 | 三处 CLI 调用要一起透传新开关 | 主检索 / units 回退（继承 sArgs）/ 多词回退（`tArgs`）全部补齐 |
| A4 | `--backfill-sess` 与 `--build` 抢写 | 共用 `.build.lock`；**不用 `process.exit()`**（它不执行 finally ⇒ 锁泄漏，实测踩到） |
| A5 | 回填成本估算错（整文件读 3.18GB） | 只读**前缀**解首帧 |
| A6 | `CACHE_VER` 不能升（升了会跳过全部旧缓存 ⇒ 搜索归 0） | 侧车 `.sess-index.json` 为主、manifest.sess 为辅，`CACHE_VER` 不变 |
| B3 | `tool/call` 排第 2 档不合理（命令字面量唯一出处） | 排序改为 `user/message > tool/call > assistant/message > 其它 > compaction/summary`；注入块（`【外部事实…】`/`## 当前状态` 等）压到 8 档 |
| B4 | 门要具鉴别性（`--raw` 需 golden） | 新增门用**临时假缓存**（manifest `ver=CACHE_VER` + 段行 `{k,s,f,fr,ln,x}`），断言 total/顺序/去重/配额/开关 |

**实施中额外踩到的坑（已修）**：CLI 的 `decompressFrameAt(buf, off)` **只有两个参数**（忽略帧尾）⇒ 读 1MB 前缀时尾部半截帧导致 `Z_BUF_ERROR`，
于是"读不出 header"被误判为"没有 header"——**seeded 数因此被低估成 7 个，实际 81 个**。修法：给该函数加 `end` 参数（与 index.js 同签名）。

---

## 7. 实施与验收（2026-11-16 12:1x，CLI v5.1.0 / 插件 4.5.29）

**改动**：`tools/session-search.mjs`（CLI v5.1.0）+ `index.js`（透传 `raw`/`include_seeded`、结果头补去重/排除信息、工具 schema 两参数）+ 新门 `_gate-session-search-denoise.mjs`（15 断言）+ 冻结清单/套件登记。

**真机验收（本机全库）**：

| 指标 | 改前（v5.0.0） | 改后（v5.1.0 默认） |
|---|---|---|
| `就先这样吧` total | 4349 | **4283**（差额 = 81 个 seeded 副本的命中） |
| 重复片段 | 全量列出 | 折叠 **1251** 条 |
| 前 5 条内容 | 摘要片段/注入块/副本混杂 | **4 条真原话 + 1 条命令**（`好吧没有复现了，就先这样吧` 等） |
| seeded 副本 | 参与检索 | 默认排除（`--include-seeded` 可看；`--raw` 完全退回旧行为） |
| 命令字面量 `schtasks /Create /TN` | 与噪声混排 | tool/call 优先命中（3275 处，前 4 条全是命令原文） |
| `--kind` 过滤 | 生效 | 生效（未回退） |

**门**：`_gate-session-search-denoise` **15/15**；`_gate-freeze-sync` **20/0**（含 GR23b 一处既有假阳性补登：`triggers: eff.map(String).slice(0, 12)` 与 sid 无关）；`_test-fixed-removed` 68/1（R16 既有）；`_test-p0-recall-reach` 37/37；`_test-recall-reminder` 81/81。

**生效条件**：CLI 是**每次调用独立子进程**⇒ 降噪**即时生效**（无需重启）；插件侧的 `raw`/`include_seeded` 入参与结果头文案需**重启 DSH** 后生效。
