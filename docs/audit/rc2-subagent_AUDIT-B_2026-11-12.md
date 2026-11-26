# CRA 审计 B · dsh-memory 4.5.18（rc.2 子代理适配 + AGENTS 迁移 + 队友语义）· 方案对比 / 失效路径 / 产出物

> 审计员：`rc2-audit-b`（独立只读；任务板 task-5）
> 审计对象：`docs/方案-4.5.18-rc2子代理适配与队友语义.md`（**v2**：C 项零新增 flag / 不新增测试文件）
> 基线：工作副本与 3 个实目录 profile 均 4.5.17 / sha16 `206241B7E0A20CD6`；宿主 = 桌面 App **0.2.2-rc.2**
> 审计范围：CRA 8 项之 **6（方案对比）/ 8（影响面）** + G-9（产出物判据）+ 反面问题
> 日期：2026-11-12
> 结论：**方案方向正确，但 A 项不完整（P0）、C 项会使 2 个既有门必红（P0）**；建议本轮做 A+B，C 拆版或按 S3' 补齐后上。

---

## 0. 结论摘要

| 级别 | 发现 |
|---|---|
| **P0-1** | **A 项只提升 `parent` 不够**：rc.2 的 `startActivation` 还从 **spec 顶层**读 `agentPreset` 与 `maxDepth`（`dsh-subagent-lib.js#startActivation`、`#startLocalNamed`）。只修 parent ⇒ **P4-A mem-writer 精简 preset 静默失效**（成本/前缀回归）+ **dream 的 `maxDepth:2` 静默失效**（rc.2 传 undefined = 无深度上限）。证据见 §3.1。 |
| **P0-2** | **C 项会让 2 个既有门必红**：`test/_memory-note-selftest.mjs` A10/C14（断言 `isTopLevelSession` 闸 + 子代理被拒）、`test/_p25-write-guard-selftest.mjs` B11（断言 memory_write 文案含 `SUBAGENT_SKIP` 且不含「请用 memory_note」）。方案 v2 §4-6 只点名前者 ⇒ 验收判据「既有门 FAIL 集合与基线逐行一致」**不可达**。 |
| **P1-3** | **C 项实现顺序坑**：现闸在 `index.js#20470`，`sid` 在 `#20476` 才算 ⇒ 必须前移；且 `sid` 为空时 `isPluginSubagent("")=false` ⇒ **插件子代理漏拒**（自产 note → dream 候选膨胀）。 |
| **P1-4** | **C 无 flag ⇒ 回滚路径实际不可用**：退回 4.5.17 = A 未修状态（dream 全停）。只能前滚。建议留**常量 kill-switch**（非配置项）或拆版。 |
| **P1-5** | **parent 双写是 rc.2 必需、不只是 0.2.1 兼容**：rc.2 `startLocalNamed → resolveDirectory(spec)` 仍用 `request.parent` 解析 cwd（`workingDirectory.ensure(request.parent, …)`），删 request.parent 会炸。 |
| **P2-6** | 方案 §B 依据**准确**：installer 对「被改过的 v4 AGENTS.md」只保留不覆盖（`install.ps1#1057-1064`）；且**本机 AGENTS.md 与模板当前逐字相同**（sha16 `EF2516EF0263C698` / 9018B）⇒ 手术可等价为「整文件替换新模板」。 |
| **P2-7** | 0.2.1 兼容性：本机两份 asar（当前 + `app.asar.bak-reveal-20261112100237`）**都是 0.2.2-rc.2** ⇒ 0.2.1 **宿主**无法本机验证；但全局 npm CLI 里有 `@deepseek-ai/dsh-subagent@0.2.1-rc.5` 源码，可源码级佐证（§3.3），运行时未验证。 |

**推荐：S2 = 本轮只做 A+B，C 拆到 4.5.19（或按 S3' 补齐后上）**。理由见 §1。

---

## 1. 表4 · 方案对比（v2 语境：C 已无 flag）

| 方案 | 内容 | 改动面 | 收益 | 风险/代价 | 评级 |
|---|---|---|---|---|---|
| **S1** | 只做 A（rc.2 spawn 适配，含 §3.1 三字段） | 1 文件 ~6 行 | 恢复压缩/检查点/合并/dream 四链路（致命项） | B 仍教模型调不存在的 `spawn_teammate`；C 仍把 rc.2 队友当子代理拒（队友写不了笔记） | ★★★☆ 可用但留两处已知缺陷 |
| **S2（推荐）** | A + B（模板 + 本机 AGENTS.md 手术） | A 6 行 + 模板 1 段 + 本机文件 1 次 | 恢复四链路 + 修掉全局协议误导；**零运行时新逻辑**（B 只改人工层文本） | B 会破一次前缀缓存（一次性）；AGENTS.md 是人工层、需备份 | **★★★★★** |
| **S3** | v2 原样 A+B+C（C 复用 registry，无 flag、无新测试文件） | A 6 行 + B + C 1 闸 + 2 既有门更新 | 队友/普通子代理恢复写笔记（对齐旧语义） | 写入语义变更；2 个既有门必红（须同步改，方案只点名 1 个）；**无 kill-switch，回滚=前滚**；临时子代理 note 增量未观测 | ★★★ |
| **S3'** | A+B+C + 常量 kill-switch（如 `const NOTE_FROM_SUBAGENTS = true`，非配置项）+ 同步改 2 门 + sid 前移/空值保守拒 | S3 + 3 处小护栏 | 保留 C 收益且可热修回退 | 比 S2 多 ~15 行与 2 个门改动 | ★★★★（若必须本版做 C） |

**推荐理由（最小风险优先）**：
1. A 是唯一「不做就持续故障」的项（dream 全停已 1 天），必须本版修，且修法可源码级验证。
2. B 是**纯文本**改动、无运行时逻辑、收益明确（否则每个会话的系统提示都在教模型调不存在的工具）；成本只是一次性 cache miss。
3. C 是**语义扩张**（谁有权写记忆），与 A 的「恢复既有能力」性质不同：它引入 2 个门必红、无回滚开关、噪音未观测。拆到下一版可以先观察 1 周 note 主题增量再定。
4. 若 Lead 决定本版含 C，按 **S3'** 执行（补齐 §3.1 三字段、sid 前移 + 空值保守拒、改 2 个既有门、留常量 kill-switch）。

---

## 2. 表5 · 失效路径（G-9.2，≥3 条）

| # | 失效路径 | 触发条件 | 后果 | 证据 / 护栏 |
|---|---|---|---|---|
| **F1** | **A 只移 parent ⇒ preset 静默失效** | 只按方案 v2 改 parent | writer/检查点子代理拿不到 `mem-writer` preset，继承父会话 composed preset ⇒ 前缀从「1 万内」回到「34.8 万字符 ≈ 10 万 token」量级，缓存命中率波动；**无报错、无日志**（比崩溃更难发现） | rc.2 `childSessionMeta(..., spec.agentPreset)` / `composition:{agentPreset: spec.agentPreset}`；spawn provider `capabilities.agentPreset=true, inheritsParentContext=false`（`dsh-subagent-spawn-in-process/lib/index.js`）⇒ 可传。**A-G6：`agentPreset` 一并提升到 spec 顶层** |
| **F2** | **A 只移 parent ⇒ dream maxDepth 失效** | 同上 | `resolveChildDepth(parent, spec.maxDepth=undefined)` ⇒ **无深度上限**；dream 子代理可再拆更深层，成本/复杂度失控（原 `maxDepth:2` 设计被抹掉） | rc.2 `assertSubagentMaxDepth(spec.maxDepth)` / `resolveChildDepth(parent, maxDepth)`：`if (maxDepth !== void 0 && childDepth > maxDepth) throw`。**A-G7：`maxDepth` 一并提升** |
| **F3** | **删 request.parent 致 cwd 解析失败** | 实现者误以为「parent 只该在 spec」而清理 request | rc.2 `startLocalNamed` 内 `resolveDirectory(spec)` 仍 `workingDirectory.ensure(request.parent, signal)` ⇒ `ensure(undefined)` 抛错 | rc.2 lib `startLocalNamed` → `resolveDirectory` 片段。**A-G1 双写是必需的**（方案已写对，此处列反面防误删） |
| **F4** | **C 项既有门必红 → 验收不可达** | C 改 `#20470` 闸条件后未同步改门 | `_memory-note-selftest` A10（正则 `!isTopLevelSession\(ag\)`）、C14（期待 SUBAGENT_SKIP）红；`_p25-write-guard-selftest` B11（期待文案含 SUBAGENT_SKIP、不含「请用 memory_note」）红 ⇒ §4-6「FAIL 集合与基线一致」不成立 | `test/_memory-note-selftest.mjs#48-50,#112-115`；`test/_p25-write-guard-selftest.mjs#89-95`；`index.js#13456`（memory_write 文案硬编码「子代理…SUBAGENT_SKIP」） |
| **F5** | **C 项插件子代理漏拒** | `sid` 为空（`exec.agent.session.id` 缺失）或登记竞态（spawn 返回后、子代理首工具调用前） | `isPluginSubagent("")=false` ⇒ 放行；插件子代理写 `笔记·<ws>/<sid8>` ⇒ dream 候选自产自销、噪音累积 | `index.js#20470`（闸在 sid 前）/#20476/#2123；`#15226`/`#22170`（spawn 后才 mark）。**C-G6：sid 计算前移；sid 为空 ⇒ 保守拒绝** |
| **F6** | **C 无 flag，回滚=前滚** | C 上线后出现 note 噪音/候选膨胀，想回退 | 回退 4.5.17 = A 未修 ⇒ dream 全停；只能再发一版修 C。**运维上没有「一键关」** | 方案 v2 §3「C 项无 flag ⇒ 回滚靠代码回退」。**建议常量 kill-switch**（不是配置项，符合「零新增配置」） |
| **F7** | **AGENTS.md 手术被后续 installer 覆盖** | 手术时丢了 `<!-- dsh-memory-agents-template: v4 -->` marker，或文件被判 legacy | 丢 marker ⇒ 下次 installer 判 `user-modified`（仍保留，不会覆盖，行为安全但丢协议识别）；判 legacy 才会备份+覆盖（本机不会） | `install.ps1#1027-1041`（marker 判 v4 / 白名单 sha 判 legacy）、`#1057-1078`（v4 保留 / legacy 覆盖）。**护栏：手术必须保留 marker 行** |
| **F8** | **stale parent → UNAUTHORIZED 被当普通失败** | `pickSpawnParent` 与 `startActivation` 之间 parent 被 dispose（会话收尾/归档） | rc.2 抛 `UNAUTHORIZED`（不再是 TypeError）；现有 catch 只 `cwarn` 后 return null ⇒ 该轮检查点/压缩**静默跳过**（链路上仍停一次） | rc.2 `agents.get(spec.parent.id) !== spec.parent → UNAUTHORIZED`；`index.js#15214-15232`（preset 失败→无 preset 重试→仍失败 catch）。**A-G3 建议：UNAUTHORIZED 时重挑 parent 重试一次** |
| **F9** | **B 改模板但忘了本机 AGENTS.md** | 只改 `AGENTS.template.md`，以为 installer 会同步 | 本机每个会话的系统提示仍教 `spawn_teammate`（方案已识别，列此防实现遗漏） | `install.ps1#1057-1064`：v4 + sha≠模板 ⇒ `v4-older` **保留不动**；本机与模板现逐字相同（sha16 `EF2516EF0263C698`） |

---

## 3. 待审重点逐条回答（方案 §6）

### 3.1 A 项（P0 修订）
- **`startActivation` 还有哪些必填/顶层字段？** rc.2 从 spec 顶层读：`provider`、`parent`（**必填**，`spec.parent.id`）、`label`、`signal`、`delivery`、`childId`（可选）、`maxDepth`（可选）、`outputSchema`（可选）、`agentOptions`（可选）、**`agentPreset`**（可选）。`request` 里 rc.2 仍用 `request.parent`（cwd 解析）、`request.cwd`。
- **⇒ 方案 A 代码块须补两行**（建议实现形态）：
  ```js
  const parent = req.parent;
  const agentPreset = req.agentPreset; delete req.agentPreset;
  const maxDepth = req.maxDepth; delete req.maxDepth;
  const h = await s.startActivation({
    provider: "spawn", label, parent, ...(agentPreset===undefined?{}:{agentPreset}), ...(maxDepth===undefined?{}:{maxDepth}),
    request: Object.assign(req, { parent, ...(agentPreset===undefined?{}:{agentPreset}), ...(maxDepth===undefined?{}:{maxDepth}) }),
    signal, delivery: "caller"
  });
  ```
- **双写对 0.2.1 是否有副作用？** 0.2.1 只读 `spec.request.*`（`spec.request.parent/agentPreset/maxDepth`），`assertCapabilities(provider, {...spec.request, signal})` 只把 request 摊进去 ⇒ **多余 spec 顶层字段被忽略，无副作用**（源码级；运行时未验证，见 §6）。
- **`delivery:'caller'`** 语义未变（rc.2 `startLocalNamed` 仍 `spec.delivery === "caller"` 分支）。
- **异常路径是否阻塞 dream？** 否：两处 spawn 点（`#15214` 压缩/检查点、`#22155` dream）都在 try/catch 内，失败只 cwarn/monitor + 跳过（`#15232`、dream settle 的 catch）。**但注意 `markPluginSubagent(run.id)` 在 `run===null` 时会 TypeError——已被同一 catch 吞掉，可接受；A 修复后建议加 `if (run && run.id)` 守卫**。

### 3.2 B 项
- **installer 会覆盖吗？** 不会：`Get-AgentsState` 判 `v4`（有 marker）后，`Update-AgentsFile` 仅当 sha == payload 模板 sha 才 `current`；否则 `v4-older` **保留不动**（`install.ps1#1027-1034`、`#1057-1064`）。`user-modified` 同样保留（`#1040`、`#1077`）。
- **本机现状**：`~/.dsh/AGENTS.md` 与 `AGENTS.template.md` **逐字相同**（9018B / sha16 `EF2516EF0263C698`）⇒ 手术 = 用新模板整文件替换（比手工局部替换更不易漏），**前提保留 v4 marker**（模板本身含）。无 per-profile AGENTS.md（4 profile 目录均无）。
- **兜底是否足够？** 模板只影响**新装/legacy 升级**用户；已装且被改过的用户（本机）必须手术——方案已写，验收 §4-4 可执行。
- **前缀缓存**：AGENTS.md 属每会话注入的系统提示前缀，改动 ⇒ 所有会话下一次首请求一次 cache miss（一次性）。建议 CHANGELOG「已知成本」写明（4.5.15/4.5.17 均有同类条目，惯例一致）。
- **门影响**：`AGENTS.template.md` **不在冻结清单**（`docs/冻结清单-20260919.md` 24 条无此项）；`_upgrade-selfcheck-selftest#44` 只查 index.js 内 marker 字符串，不查模板内容/sha ⇒ 改模板不破门 ✔。payload zip/manifest 需重建（`tools/sync-payload.mjs`）。

### 3.3 C 项
- **`isPluginSubagent` registry 是否覆盖所有插件 spawn 点？** 覆盖：`startSubagentCompat` 仅 2 个调用点（`#15214/15225` 压缩+检查点/合并；`#22155` dream），两处成功后都 `markPluginSubagent(run.id)`（`#15226`、`#22170`）。`run.id` 来自适配层 `h.childId`；rc.2 `startLocalNamed` 返回 `{...receipt, childId, messageId}` ⇒ 非空（源码实证）。
- **`run.id` 为空后果**：`markPluginSubagent("")` no-op ⇒ 该插件子代理不被登记 ⇒ 若 C 已放开，它可写笔记。A 修复后 rc.2 恒有 childId；**建议仍加 `if (run && run.id)` 守卫 + `monitorEvent` 记 `empty-run-id`**。
- **临时子代理噪音量级**：子代理**收不到 note 提醒**（`index.js#6528 if (!isSub)` 内才提醒）⇒ 不会被动刷；噪音取决于模型主动调用（task-implement / workflow worker）。基线：note 主题 **37 个** / 534 句（审计时点，动态）；上线后建议看 1 周增量（方案已写）。
- **与 `hintKindOf`、A 类闸口径**：C 只改 `memory_note` 闸，`hintKindOf` 不变 ⇒ **两处口径分叉**（note 允许 normal 子代理；A 类提醒仍只给 top）。不冲突，但**必须在代码注释写清**「note 闸 ≠ 提醒类别闸」，否则后人误改（方案 C-G5 只说不改，未要求注释）。
- **「无 flag 回滚」是否可接受**：**不接受作为唯一手段**（F6）。建议常量 kill-switch（改常量重发即回滚，不新增配置面），或拆版。

---

## 4. G-9.1 · 产出物判据（变 / 不变 + 验证命令 + baseline）

> baseline 均为**审计时点（2026-11-12 ~20:2x）**实测；A 项首跑后多数 baseline 会变，验收应以「相对 baseline 的方向」判定。

| 项 | A | B | C | 验证命令 | baseline（审计时点） |
|---|---|---|---|---|---|
| 记忆库主题/句子 | **变**（dream 恢复写入） | 不变 | **变**（子代理 note 主题） | `node -e "…select count(*)…"`（见 §4.1） | topics **631** / sentences **34260** / noteTopics **37** / sessions-src **5011** |
| `.integrate.json` | **变**（lastSuccessAt/progress/dreamed） | 不变 | 不变（无新字段） | 读 `lastSuccessAt` + `progress.status` | `lastSuccessAt=2026-11-11 21:37:21`、`progress.status=done`（上一轮残留） |
| `.deposit-watch.json` | **变**（4.5.16 首跑：v1→v2） | 不变 | 不变 | 读 `v` / `at` / 条目数 | `v` 缺失（v1）、`at=2026-11-11 21:37:36`、entries **864** |
| `~/.dsh/AGENTS.md` | 不变 | **变**（人工层手术） | 不变 | `Select-String spawn_teammate`；sha16 对比 | sha16 **EF2516EF0263C698** / 9018B（= 模板） |
| `AGENTS.template.md` / payload | 不变 | **变**（zip/manifest sha） | 不变 | `node tools/sync-payload.mjs --check` | payload 最新 `dsh-memory-4.5.17.zip`（1,617,679B，17:58:11） |
| 报告文本（dangling） | **变**（出现「源=db，扫描 N 句」） | 不变 | 不变 | `Select-String -Path .integrate.json -Pattern '源=db'` | 无「源=db」命中（4.5.16 从未首跑） |
| 部署副本 sha | 变（4.5.18） | 变 | 变 | `Get-FileHash` ×3 实目录 + desktop junction | 3 实目录均 `206241B7E0A20CD6`（4.5.17）；desktop 为 junction |

### 4.1 可复用验证命令（只读）
```powershell
$m='C:\Users\Starry\.dsh\memory'
# A：dream 是否恢复 + 账本是否转 v2
(Get-Content "$m\.integrate.json" -Raw | ConvertFrom-Json).lastSuccessAt
(Get-Content "$m\.deposit-watch.json" -Raw | ConvertFrom-Json -AsHashtable)['v']
Select-String -Path "$m\.integrate.json" -Pattern '源=db' -AllMatches | Select -First 1
# B：AGENTS.md 迁移
Select-String -Path 'C:\Users\Starry\.dsh\AGENTS.md' -Pattern 'spawn_teammate|subagent_fork'
(Get-FileHash 'C:\Users\Starry\.dsh\AGENTS.md' -Algorithm SHA256).Hash.Substring(0,16)
# C：note 主题增量
node -e "const{DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('$m\\.memtopic\\mem.db',{readOnly:true});console.log(d.prepare(\"select count(*) c from topics where name like '笔记·%'\").get().c)"
```

---

## 5. 验收判据补强（方案 §4 逐条）

| §4 | 可执行性 | 问题 / 补强 |
|---|---|---|
| 1「重启后 ≤5 分钟出现压缩子代理成功」 | **不可执行** | 压缩子代理只在 T1 token 阈值触发、dream 只在定时/手动 ⇒ 5 分钟内不保证发生。改为：**手动 `/dream` 触发一轮**，观察 `≤1 个 dream 周期（实测 ~8 分钟）`内日志不再出现 `reading 'id'`，且出现「自动整合完成」 |
| 2 `.integrate.json` 更新 | 可执行（需触发 dream） | 明确「手动 /dream 触发」作为前置步骤；同时断言 `progress.status=done` 且 `startedAt` 为本轮 |
| 3 `.deposit-watch.json` v2 + 源=db | 可执行（同上） | 补：首轮预期 `v=2`、entries ≈ 864+~410（4.5.16 语义），**并核对 864 条 v1 未被删**（`n=-1` 保护） |
| 4 AGENTS.md 无 spawn_teammate | 可执行 | 补：断言**保留 v4 marker** `<!-- dsh-memory-agents-template: v4 -->`（否则后续 installer 判 user-modified，F7） |
| 5 队友调 memory_note 成功 / 插件子代理仍拒 | **门无法覆盖** | 改为两层：①单元级（`_memory-note-selftest`）：注入 fake agent（origin=subagent，sid 未登记）⇒ ok=true；用 `__markPluginSubagent`（`#10015` 导出）登记 fake sid ⇒ SUBAGENT_SKIP；②真机一次性人工：用 `subagent` 起一个子代理让它调 memory_note 一次 |
| 6 不新增测试文件 / 既有门一致 | **当前不可达** | 必须同步改 **2 个**既有门（方案只点名 1 个）：`_memory-note-selftest` A10/C14/C15 与 `_p25-write-guard-selftest` B11（memory_write 文案 `#13456` 会随 C-G4 变）。改完后才可断言「FAIL 集合与基线一致」 |
| 7 4 profile sha + 冻结清单 | 可执行 | 补：desktop 是 junction（无独立文件），核验应针对 3 个实目录 + junction 指向 |

**缺失反例（建议补入验收）**：
- R1 parent 为 stale agent（已 dispose）⇒ 期望 `UNAUTHORIZED` 被识别并**重挑 parent 重试一次**，仍失败才跳过（不得 TypeError）。
- R2 preset 名未注册（`writerPreset` 写错）⇒ 期望回落无 preset 成功，且 `monitorEvent("maint","preset-fallback …")` 有记录（现有逻辑 `#15214-15224` 已有，回归断言）。
- R3 `agentPreset` 传 spec 后被 spawn provider 接受（`capabilities.agentPreset=true`）⇒ 断言子会话 `agent-preset/selected` 事件/`agentPreset` 元数据存在。
- R4 C 项：`sid=""` ⇒ 期望**拒绝**（保守），且 `monitorEvent` 记一条。
- R5 B 项：手术后再跑一次 installer `-CheckOnly`/AGENTS 分支 ⇒ 期望 `v4-older/保留`，文件 sha 不变。

---

## 6. 影响面结论

| 面 | A | B | C | 依据 |
|---|---|---|---|---|
| 核心功能（记忆读写/检索/dream） | **是（恢复）** | 否 | **是（写入口扩张）** | A 修四链路；C 改 `memory_note` 闸 |
| dream 结算 | **是（恢复）** | 否 | **是（候选增多）** | A 恢复 spawn；C 子代理 note 进候选 |
| 子代理链路 | **是（直接修）** | 否 | 是（语义） | — |
| 记忆库内容 | **是（恢复写入）** | 否 | **是（新 note 主题）** | §4 baseline |
| 性能 | 否（无新增开销） | **一次性 cache miss** | 低（note 写入量小；dream 候选↑） | AGENTS.md 属前缀 |
| 启动 | 否 | 否 | 否 | 惰性加载不变 |
| 数据一致性 | **是**（账本 v2 首跑） | **是**（人工层文件） | 是（note 主题） | — |

---

## 7. 诚实记录缺口

- **未验证 0.2.1 运行时**：本机两份 asar（当前 + `app.asar.bak-reveal-20261112100237`）均为 **0.2.2-rc.2**（已按 Lead 更新）；0.2.1 仅从全局 npm CLI 的 `@deepseek-ai/dsh-subagent@0.2.1-rc.5` **源码**佐证（`spec.request.parent/agentPreset/maxDepth`），**未在 0.2.1 宿主真机跑过**。
- 未跑真 dream 轮、未跑真 rc.2 队友会话；C 项的噪音量级为**推断**（依据：子代理不收 note 提醒 `#6528`；note 主题基线 37）。
- 未读 `index.js` 其余约 2.3 万行（仅读 A/B/C 相关段与两处 spawn 点、note 闸、registry、memory_write 文案）。
- 未验证 `desktop` profile junction 的实际指向（installer 输出称 junction 指向主 profile）。
- 只读纪律：未改任何代码/未构建/未部署/未写记忆库；临时脚本（asar 解析/DB 计数）已删除，脚本内容见本报告命令。

---

## 8. 附：证据索引（文件#行号）

| 证据 | 位置 |
|---|---|
| rc.2 读 `spec.parent.id` / `spec.agentPreset` / `spec.maxDepth` | `C:\Users\Starry\AppData\Local\Temp\asar-team-dump\dsh-subagent-lib.js`（`startActivation`、`startLocalNamed`、`childSessionMeta`、`composition`） |
| rc.2 返回 `childId` | 同上 `startLocalNamed`：`return {...this.receipt(established), childId, messageId}` |
| spawn provider 能力 `agentPreset:true` | `dsh/node_modules/@deepseek-ai/dsh-subagent-spawn-in-process/lib/index.js`（`capabilities` 对象） |
| 0.2.1 读 `spec.request.*` | `C:\Users\Starry\AppData\Roaming\npm\node_modules\@deepseek-ai\dsh\node_modules\@deepseek-ai\dsh-subagent\lib\index.js`（`startActivation`） |
| 现 spawn 适配层 | `dsh-memory-plugin/index.js#15148-15171`（`request: req` 在 `#15163`） |
| 现 note 闸 / sid 顺序 | `index.js#20470`（闸）、`#20476`（sid） |
| registry | `index.js#2118/2123`、spawn 登记 `#15226`、`#22170`、测试钩子导出 `#10015` |
| `isTopLevelSession` | `index.js#14246` |
| note 提醒子代理关闭 | `index.js#6528`（`if (!isSub)`） |
| memory_write 文案硬编码 | `index.js#13448-13462`（`#13456` 文案） |
| 既有门断言 | `test/_memory-note-selftest.mjs#48-50,#112-115`；`test/_p25-write-guard-selftest.mjs#89-95` |
| installer AGENTS 逻辑 | `install.ps1#1018-1079`（`#1057-1064` v4-older 保留；`#1066-1075` legacy 覆盖） |
| AGENTS 模板段 | `AGENTS.template.md#96-110`（`#104` spawn_teammate） |
| 自检门只查 marker | `test/_upgrade-selfcheck-selftest.mjs#44` |
