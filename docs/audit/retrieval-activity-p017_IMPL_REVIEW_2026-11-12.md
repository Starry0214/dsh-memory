# 4.5.17 检索积极性 P0 四条：CRA 修复复核（IMPL REVIEW）

- 日期：2026-11-12
- 对应审计：`docs/audit/retrieval-activity-p017_AUDIT_2026-11-12.md`（判定 **阻断**，8 条护栏 G1~G8）
- 本文件：护栏 → 实现位置 → 门证据 逐条对照；门结果与遗留项
- 状态：**8 条护栏全部落实，门全绿（除 2 个已证基线红）；待版本/发布决策**

## 一、护栏落实对照

| # | CRA 护栏 | 实现 | 门证据 |
|---|---|---|---|
| G1 | brief 可发现性：每行硬截 160 字；截断时尾部列 `topic:<id>「名」` 清单；预算 1400–1600 | `TOPICDB_SEARCH_BUDGET_BRIEF=1400`（index.js#8654）；`topicDbRenderSearch` brief 分支重写（BRIEF_LINE_CAP=160、fullBlocks/restTopics 两阶段、hardCap=budget+600、brief 提示在截断后追加） | `test/_p017-activity-gate.mjs` B1–B8：brief=1499 字 / 可见主题 **8** vs detail=3635 字 / 可见主题 **3**；清单文案命中；⟪src⟫ 保留；detail 原行为不变（D1/D2） |
| G2 | 线索可达性：base ≤163(db)/≤155(md)，或 MAX 提 200；新增动态门 | RT base 压缩为 db=155/md=166（`RECALL_TEXT_DB/MD`）；后缀按剩余空间自适应截断名字（`recallTextOf`：room = MAX - base - 7，nameCap=min(10,room)） | `test/_test-recall-reminder.mjs` H8b/H8c（155/166）+ **H13a–d 动态门**：设领域 ⇒ RT len=**180** 含「相关领域」；其它会话无线索；clear 后无线索 |
| G3 | `_verifyNote` 解耦：独立 flag `verifyBeforeAct`；H10 双 flag；L4j 对照 | 四处 flag 落点（DEFAULT_CFG/SETTINGS_SCHEMA/normalizeCfg/WRITABLE）+ R2 head 改读 `PLUGIN_CFG.verifyBeforeAct` | H10（双 flag 关 sha16=31fb4a9f50217a4e 基线）+ H12c；`_test-rehydrate-learnings` L4j 恢复 **36/0**（total=6091 == four=6091） |
| G4 | LAST_HINT：写路径 String(sid)；TTL/清理；monitor hit/miss | 写路径 `String(sid)` 归一；value 改 `{name, at}` + `LAST_HINT_TTL_MS=30min`（读时过期即删）；RT inject 事件带 `clue=1` | H13c（per-sid 隔离）/H13d（清理）；静态 `LAST_HINT_TTL_MS` |
| G5 | 门版本化：`_test-search-commands.mjs` 移出 ignore 或搬进 test/ | 新增 `test/_p017-activity-gate.mjs`（常驻，不受 `/_*.mjs` ignore 影响），把 brief 可发现性/detail 归一/子代理全量固化为门 | 新门 16/0 |
| G6 | A2 精度：恢复精确断言 | `_alignment-discipline-selftest.mjs` A2 改为 `const hitLineOf = (x, lineCap) =>` + `x.src ? " ⟪"` 精确断言 | alignment 28/28 |
| G7 | detail 归一：`{query:{detail:true}}` 嵌套也全量 | execute 与 S3 包装层双处归一：`args.detail === true \|\| (args.query && args.query.detail === true)` | 新门 S5；命令层仍强制 detail:true |
| G8 | 发布纪律：版本三处同步/CHANGELOG/回滚包 | **待用户拍板**（见 §四） | — |

### CRA 影响面项的额外修复（未单列护栏但审计点名）

- **writer/子代理 brief 质量风险**：execute 与包装层均加「非顶层会话（子代理/插件子代理）强制全量」——`!isTopLevelSession(exec.agent) ⇒ _detail=true`（只有主会话默认 brief；命令层强制全量）。新门 S6。
- **brief 提示被截断切掉**：提示改在组装尾部追加（hardCap 预留 600 字），新门 B5 断言未触发硬截断。
- **brief 取首条非最高分行**：未改（检索层 `topicDbSearchTopics` 按 ord 顺序取前 3 条，改动会波及检索语义；留作后续优化项）。

## 二、门结果（2026-11-12 复跑）

| 门 | 结果 |
|---|---|
| `test/_test-recall-reminder.mjs` | **78 / 0**（含 H13a–d 动态线索门） |
| `test/_test-rehydrate-learnings.mjs` | **36 / 0**（L4j 已恢复） |
| `test/_p017-activity-gate.mjs` | **16 / 0**（新增常驻门） |
| `test/_memory-note-selftest.mjs` | 36 / 36 |
| `test/_alignment-discipline-selftest.mjs` | 28 / 28 |
| `test/_accept-p4.mjs` / `_accept-p1.mjs` | 98 / 0 · 49 / 0 |
| `test/_p3-cost-selftest.mjs` / `_note-remind-selftest.mjs` | 54 / 0 · 25 / 25 |
| `_test-size-warn-parity.mjs` / `_p3-readside-selftest.mjs` / `_search-perf-selftest.mjs` / `_rehydrate-gate-selftest.mjs` | 33/0 · 84/84 · 12/12 · 26/26 |
| `_test-search-commands.mjs` | FAIL 3 / PASS 11 —— 3 红全在 session-search CLI argv（**基线红**，审计独立复跑确认与 4.5.17 无关） |
| `_gate-plugin-load.mjs index.js` | FAIL 1 / PASS 111 —— 唯一红为 v2.6.7 旧「超限 NN B」文案（**基线红**） |

## 三、回滚方式

- 软回滚（逐条开关）：`recallPerTurn` / `rebuildLearnings` / `verifyBeforeAct`（已注册，可热更新）；brief 回滚需改回 `TOPICDB_SEARCH_BUDGET_BRIEF` 与 `_detail` 默认（无独立 flag，见遗留项）。
- 硬回滚：先把 4.5.16 单独提交（隔离 undeposit 改动），再 revert 4.5.17 提交；不要混装工作区 `git checkout -- index.js`。

## 四、遗留与待决策

1. **版本/CHANGELOG/发布**：`PLUGIN_VERSION`/`package.json`/`version.txt` 仍 4.5.16（行为已是 4.5.17）。发布需三处同步 4.5.17 + CHANGELOG 段 + `tools/sync-payload.mjs` 重建 manifest/payload + 3 profile 部署 + 重启 DSH。
2. **brief 无独立 flag**（CRA 建议 `memorySearchBrief`）：当前靠常量回滚；是否补 flag 待用户定。
3. **writer 子代理 brief 后的实际产出质量**未真机测（已用「子代理强制全量」规避）。
4. **前缀缓存**：工具 description/schema 变更 ⇒ 升级后每会话首请求一次性 miss（预期，CHANGELOG 需说明）。
5. **brief 首条命中行非最高分行**（检索层 ord 顺序）——后续优化项。
