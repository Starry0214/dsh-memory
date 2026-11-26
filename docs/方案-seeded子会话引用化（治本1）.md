# 方案：seeded 子会话「引用父日志 + 增量」（治本 #1）

> 状态：**设计稿（未实现）**。动因：2026-11-12 实测打开 100MB 会话时 host main **5,405MB**（合计 7,023MB），
> 查明 3 个 seeded 子会话各 **39.3MB 压缩 / 258.2MB 解压 / 10 万事件**，与父会话（95.7MB / 257.9MB / 100,314 事件）
> **几乎完全相同** ⇒ 打开父会话时 4 份全量历史同时进内存。
> 基线：DSH 0.2.2-rc.2；已打 L1 核心补丁（历史 header.tools 裁剪）与日志瘦身工具。

---

## 0. 现状（代码级实证）

seeding 全链路（`app.asar` 内实证）：

| 步骤 | 位置 | 行为 |
|---|---|---|
| ① 取父前缀 | `dsh-subagent` 的 `ForkInProcessProvider.prepareContinuable()` → `completedTurnPrefix(parent)` | `parent.session.snapshotEvents()` 取全部事件，找**最后一个 `turn/end`**，`slice(0, lastEnd.seq + 1)` ⇒ **从 seq 0 开始的连续前缀** |
| ② 建子会话 | `dsh-agent` 的 `createAgent({ seed, meta, inheritedEventCount })` | `seed` 作为子会话**自己的日志从 seq 0 开始**；`meta.isSeeded=true / parentSession / origin='subagent' / delegationDepth / agentPreset`；`inheritedEventCount = seed.length` |
| ③ 落盘 | `dsh-session-persistence-jsonl` | 子会话把 seed 事件**逐条写成自己的日志**（完整复制）⇒ 磁盘 2 份、内存 2 份 |
| ④ 投影 | `dsh-session-projection-*` | 各投影用 `inheritedEventCount` 跳过继承前缀（如 `actionCardProjection.apply`：`if (event.seq < state.inheritedEventCount) return state`）⇒ **投影侧已经假设「前缀是继承的」** |

关键事实：
- **seed 恒为「父会话 seq 0..K 的连续前缀」**（`seq === 数组下标` 是 append 契约）；
- 子会话自己的事件从 `seq = K+1` 开始；
- 已有 `inheritedEventCount` 字段贯穿（投影/恢复都用它），**只差「日志层」没有利用这个语义**；
- 旧日志（已复制的）不含任何引用标记 ⇒ 新旧必须共存。

实测重复率：父 100,314 事件 / 258MB；3 个子各 100,313 / 258MB ⇒ **3 × 258MB 是纯重复**。

---

## 1. 目标与非目标

**目标**
1. 子会话日志**不再复制父前缀**：磁盘只存增量（own events），内存只在读取时按需解析前缀。
2. 打开父会话（或子会话）时，**同一份父前缀最多解析/驻留一次**（多子会话共享）。
3. 保持现有语义：投影/上下文重建/统计/导出/删除/fork 全部与现状等价。
4. 旧日志零迁移可读；新日志在**同一版本**内自洽。

**非目标**
- 不改「会话恢复全量加载」本身（那是治本 #2，另一个改动）。
- 不改 seeding 的「取到最后一个 turn/end」策略。
- 不追求跨大版本双向兼容（只保证「旧→新可读」，新→旧明确拒绝并提示）。

---

## 2. 方案总览（三阶段，可独立落地）

| 阶段 | 内容 | 收益 | 风险 | 建议 |
|---|---|---|---|---|
| **P0** | **不再自动恢复 subagent 会话标签** + 父前缀内存共享 | 4 份→1~2 份，**−50~75%** | 低 | 先做 |
| **P1** | **磁盘引用化**（本方案主体）：子日志存 `seed-ref` + 增量 | 磁盘 4→1、内存解析量 4→1 | 中高 | 本设计 |
| **P2** | 上游正式格式（格式版本 + 迁移器 + 官方文档） | 根治且可持续 | 依赖上游 | 提 issue + 附本设计 |

> P0 能解决「当前事故」的 75%，P1 才是「结构上不再重复」。

---

## 3. P1 详细设计

### 3.1 数据模型

子会话日志新增**首事件**（必须是 seq 0，先于所有自身事件）：

```jsonc
{ "seq": 0, "type": "session/seed-ref", "ts": 1763..., "data": {
    "parentSession": "session-1b736c53-…",
    "parentPrefixCount": 100313,          // 继承事件数 K+1（= 子会话 inheritedEventCount）
    "parentPrefixHash": "sha256:…",       // 对父日志前 K+1 条事件「规范化序列化」的哈希
    "parentFormatVersion": 4,             // 父日志格式版本（防跨版本误读）
    "chainDepth": 1                       // 父本身也是引用型时为 2…；0=普通复制型（兼容）
}}
```

- 子会话 header 增加 `seedRef: { parentSession, parentPrefixCount, parentPrefixHash }`（便于**不解析日志**就能识别，如列表/删除检查）。
- `inheritedEventCount` 语义不变（= parentPrefixCount），继续供投影使用。
- 子会话自身事件仍从 `seq = parentPrefixCount` 开始（append 契约不变）。

**为什么用「首事件」而不是纯 header 字段**：header 只在文件开头、且旧 reader 会忽略未知字段；但恢复路径是「按行解析事件」——首事件能让 reader 在**读第一行时**就知道要拼接父前缀，且天然兼容「按帧流式读取」。

### 3.2 读取路径（核心）

在 `dsh-session-persistence-jsonl` 的读取管线插入「引用解析」：

```
readSessionLog(child) →
  ① 读子日志首帧；若 type === "session/seed-ref"：
       ref = 解析；parentEvents = readPrefix(parentSession, parentPrefixCount)
       校验 sha256(parentEvents 规范化) === ref.parentPrefixHash
       events = parentEvents.concat(子日志剩余事件)
     否则：events = 子日志全部事件（旧格式，零改动）
  ② 后续 validation / prepare(seed: events, inheritedEventCount) 完全不变
```

要点：
- **前缀读取复用现有 decoder**（`scanZstdFrames` + `createZstdFrameDecoder`，本身就是流式 generator），只取前 `parentPrefixCount` 条即停 ⇒ 不需要解压父日志全量（父日志可能 100MB+）。
- **哈希校验**：对「解码后事件 JSON 的规范化拼接」做 sha256（不含帧边界/压缩差异），保证父日志被重写/瘦身后能检测。
- **失败策略（fail-closed 优先）**：
  - 父日志不存在/损坏 → 子会话加载失败，错误信息明确指向 `parentSession`（提示「父会话被删除或归档」）；
  - 哈希不匹配 → **拒绝加载**（说明父前缀被改写），并给出修复命令（见 3.6 重写工具）；
  - 提供 `--allow-unverified-prefix` 逃生阀（仅调试）。
- **缓存**：同进程内按 `(parentSession, prefixCount, hash)` 缓存已解析前缀（LRU，1~2 份），多子会话共享 ⇒ 4 份变 1 份。

### 3.3 写入路径

- `sessions.prepare(id, { seed, meta, inheritedEventCount })`：当 `meta.isSeeded === true` 且提供 `seedRef` 时，**不把 seed 写盘**，只写 `session/seed-ref` 首事件 + 自身事件。
- 首个 `append` 前必须已写 `seed-ref`（与 header 同批，保证崩溃后不出现「无 ref 的孤儿增量」）。
- 崩溃一致性：`seed-ref` 与 header 同帧写入；若子日志只有 header 无 `seed-ref` ⇒ 按旧格式（空日志）处理。

### 3.4 一致性 / 失效处理

| 场景 | 处理 |
|---|---|
| 父会话继续追加 | 前缀是 seq 0..K 的**不可变前缀**（append-only），哈希不变 ⇒ 无需处理 |
| 父会话被**瘦身/重写**（我们的 slim 工具、L1 补丁不写盘） | 前缀字节变 ⇒ 哈希不匹配。**瘦身工具必须**：① 同步重算引用它的子会话 `parentPrefixHash`（并改 `seed-ref`）；或 ② 禁止重写「有引用子会话」的父日志 |
| 父会话被删除/归档 | 子会话加载失败。删除前检查 `seedRef` 反查表：若有子会话引用 ⇒ 拒绝删除或先**物化**（把前缀写回子日志，转回旧格式） |
| 子会话再被 fork（链式） | `chainDepth+1`；读取时递归解析（父前缀→祖父前缀…），带循环检测与深度上限（如 8） |
| 导出/备份 | `dsh-session-log-export` 必须**内联**前缀（导出物自包含） |
| 导入/迁移 | 导入旧日志（含完整副本）⇒ 保持旧格式；导入引用型日志而父不在 ⇒ 拒绝并提示 |
| 会话列表/统计 | 已有 `inheritedEventCount` 跳过继承事件 ⇒ 统计口径不变；列表大小显示改用「增量大小 + 父前缀大小」 |

### 3.5 兼容与迁移

- 新增 `SESSION_FORMAT_VERSION` 升到 5（或加 `capabilities: ["seed-ref"]`）：
  - **新读旧**：旧日志无 `seed-ref` ⇒ 走原路径（完整副本），零迁移。
  - **旧读新**：旧版本读到未知事件类型会报 corrupt —— 通过 header `formatVersion` 明确拒绝，并给升级提示（不做静默兼容）。
- 迁移是**惰性**的：不需要批量改写历史日志；只有「新产生的子会话」用引用格式。
- 提供可选批量工具：`tools/materialize-seed-refs.mjs`（把引用型转回复制型，用于降级/导出）。

### 3.6 修复/运维工具

1. `tools/seed-ref-audit.mjs`：扫描所有会话，输出「父→子引用图」、哈希一致性、孤儿引用、深度；只读。
2. `tools/seed-ref-rehash.mjs`：父日志被重写后，重算所有引用它的子会话哈希（或物化）。
3. `tools/materialize-seed-refs.mjs`：引用→复制（降级/导出用）。

### 3.7 改动清单（模块/函数级）

| 模块 | 改动 |
|---|---|
| `dsh-session-format` | 新增事件类型 `session/seed-ref`（schema + 校验 + 排序规则：必须 seq 0） |
| `dsh-session-format-v3-to-v4`（或新 v4→v5 编解码器） | 读时识别 `seed-ref`；版本能力声明 |
| `dsh-session-persistence-jsonl` | 读取管线拼接前缀 + 哈希校验 + 前缀 LRU 缓存；写入管线支持「只写 ref + 增量」 |
| `dsh-session` | `prepare({ seed, seedRef })`：`seedRef` 存在时**不把 seed 加入日志**（仅内存态用于首轮上下文）；`inheritedEventCount` 语义保持 |
| `dsh-agent` | `createAgent` 透传 `seedRef`（来自 provider 的 `prepareContinuable`） |
| `dsh-subagent` | `prepareContinuable` 返回 `{ seedRef: { parentSession, prefixCount, prefixHash } }`（**不再返回 seed 数组**，或两者并存由 host 选择） |
| `dsh-session-log-export` | 导出时内联前缀 |
| `dsh-session-query` / `-sqlite` | 列表/统计适配（继承前缀不计入子会话自身统计） |
| `dsh-session-title*` | 标题生成可能依赖前缀（现状可能已用 inheritedEventCount 跳过）——需核对 |
| 记忆插件（本仓） | 所有读日志处（`countZstdFrames` / `decodeSessionLog` / slim 工具）需解析 `seed-ref`；slim 工具遇到被引用父日志要联动 rehash |

### 3.8 收益量化（按本机实测）

| 指标 | 现状（父+3子） | P1 后 |
|---|---|---|
| 磁盘 | 95.7 + 3×39.3 = **213.6MB** | 95.7 + 3×增量（≈0）≈ **95.7MB** |
| 恢复时解码事件 | 4 × 10 万 = **40 万** | 父 10 万 + 3×增量 ≈ **10 万**（前缀共享 1 份） |
| 恢复峰值（估算） | 5,405MB | **~2.0–2.5GB**（配合 P0 更低） |

### 3.9 风险与回滚

| 风险 | 等级 | 缓解 |
|---|---|---|
| 父日志被改写 ⇒ 子会话无法加载 | **高** | 哈希 fail-closed + rehash 工具；slim 工具默认跳过「被引用父日志」 |
| 父删除 ⇒ 子丢失历史 | **高** | 删除前反查引用表：拒绝或先物化 |
| 链式引用循环/深度爆炸 | 中 | 深度上限 8 + 环检测 + 审计工具 |
| 旧版本读新日志报错 | 中 | 版本字段显式拒绝 + 提示升级 |
| 导出/备份丢前缀 | 中 | 导出强制内联 + 门测试 |
| 崩溃时写了一半 | 中 | `seed-ref` 与 header 同帧；孤儿增量按空日志处理 |
| 投影/统计口径漂移 | 低 | 已有 `inheritedEventCount` 语义，回归门覆盖 |

**回滚**：`materialize-seed-refs.mjs` 可把全部引用型会话物化回复制型（一次性），随后可安全降级。

---

## 4. P0（建议先落地，独立于 P1）

1. **不自动恢复 subagent 会话标签**：启动恢复时跳过 `header.origin === "subagent"` 的标签（用户手动打开仍可加载）。预期：本次事故 4 份→1 份。
2. **父前缀内存共享（可选）**：同进程内已加载父会话时，seeded 子会话的前缀事件**共享同一批对象**（事件已 deepFreeze，不可变 ⇒ 安全），仅当父已加载才生效。

> P0 改动量约 P1 的 1/10，能先把「日常打开大会话就 5GB」压到 ~2.5GB。

---

## 5. 验证计划

1. **离线单元**：构造 `seed-ref` 子日志 + 父日志 → 用 `dsh-session-format` 校验器/我们的 decoder 读取 → 事件数/seq/哈希一致。
2. **小样本真机**：用一个 2MB 级会话派生 seed 子会话 → 重启打开 → 能正常加载/继续对话/统计/导出。
3. **大会话真机**：100MB 会话 + 3 子会话 → 峰值对比（目标 <2.5GB）、无 crash。
4. **回归门**：`_run-suite.mjs` 基线 9 + 新增 seed-ref 门（格式/读取/哈希/失效/物化）。
5. **破坏性演练**：删父/改父/断链 → 均 fail-closed 且有明确错误与修复命令。

---

## 6. 工作量估计

| 阶段 | 内容 | 估时 |
|---|---|---|
| P0-1 | 跳过自动恢复 subagent 标签（核心补丁 + 验证） | 0.5 天 |
| P0-2 | 前缀内存共享 | 1 天 |
| P1 | 格式/持久化/agent/subagent/导出/统计 + 工具 + 门 | 5–8 天（单人） |
| P2 | 上游提案（本设计 + 实测数据） | 0.5 天 |

---

## 7. 开放问题（需拍板）

1. **父日志可被改写吗？** 若允许（我们的 slim 工具、L1 补丁都在改），则必须实现 rehash 联动；若禁止，则 slim 工具要跳过被引用父日志。
2. **父删除语义**：拒绝删除 / 先物化 / 允许断链（子会话标 corrupt）——建议「拒绝删除 + 提示先物化」。
3. **是否同时做 P0-1**（不自动恢复 subagent 标签）？它不依赖 P1，收益立竿见影。
4. **是否值得为单机场景做 P1**：P1 的复杂度主要在「父日志失效/删除/导出」，若采用「父日志永不删除、永不改写」纪律，可实现简化版（无 rehash、无物化）——风险与工作量减半。
