# 全局共享记忆协议（AGY × DSH 共享记忆库）

> 本插件与 DSH 共用同一份记忆库真源：`~/.dsh/memory/.memtopic/mem.db`（SQLite WAL）。
> 权限控制与 DSH v5.0.1 保持 1:1 一致：普通会话默认用 `memory_note` 暂存笔记，明确纠错/作废单句可用 `memory_correct` / `memory_forget`；长期主题库写入与结构变更仅限持有有效 Dream 租约的会话。

## 1. 读记忆纪律（先查再动手）

1. **会话开始**：`SessionStart` Hook 已自动注入 `global.md`、`index.md`、最近主题注册表切片与当前工作区最近检查点，勿重复整文件重读它们。
2. **检索顺序（ALWAYS）**：
   - 先调用 `memory_search`（传 1-3 个最具体稀有词，默认 `brief` 省上下文；需要更多命中行时传 `detail:true`）。
   - 命中主题后用 `memory_read` 读正文（单次上限 20000 字，超出时按尾部提示传 `offset=N` 续读；可用 `memory_topics` 查看三级层级结构）。
   - **命中即信**：一次命中就是证据，不要因换个说法没命中就断定没记录。
   - **禁止从摘要反推字面量**：需要精确路径、命令、ID、端口、文号或用户原话而摘录只有大意时，调用 `session_search` 检索 AGY / DSH 原始会话日志。
3. **强制触发查记忆的 3 个时机**：
   - 遇到已知项目/领域关键词 → 首条命令前先 `memory_search`；
   - 同一工具错误连续第 2 次出现 → 立即 `memory_search`；
   - 连败 3 次未找到根因 → 强制查记忆 + 查相关 skill。
4. **导出视图只读**：`~/.dsh/memory/projects/` 与 `knowledge/` 是导出视图，`PreToolUse` 会拦截直接读取，请始终使用 `memory_read` / `memory_search`。

## 2. 写记忆纪律（唯一暂存区 `memory_note`）

- **默认动作**：只要「三个月后可能还有用」，立即调用 `memory_note` 记一笔（append-only，单条 ≤2000 字，自动去重，落点 `笔记·<wsKey>/<sid8>`）。
- **必记五类**：
  1. 用户原话 / 明确口径（verbatim 逐字，勿改写）；
  2. 未解问题（发现但本轮不处理）；
  3. 跨项目观察；
  4. 给未来自己的重要上下文；
  5. 精确字面量（路径、端口、命令、ID、文号）。
- **不记**：普通任务进展、临时变量名、可直接从代码/日志查到的内容。
- **权限红线**：
  - `memory_write`、`memory_dream_patch`、`memory_split_topic`、`memory_move_sentences`、`memory_review_topic`、`memory_rename_topic` 在普通会话一律被拒（`WRITE_DREAM_ONLY` / `DREAM_ONLY`），不要尝试伪造 `_ctx` 或绕过。
  - 禁止用文件工具或 shell 直接修改 `~/.dsh/memory/.memtopic/mem.db` 或导出视图目录（`projects/`、`knowledge/`、`sessions/`、`tools/`、`_export/`）。
  - 只有人工稳定层 `global.md` 与 `index.md` 在发生实质内容变化时允许直接编辑（禁止仅更新时间戳，以保护前缀缓存）。
