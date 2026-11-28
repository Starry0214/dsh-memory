# `index.js` 模块化拆解与仓库瘦身蓝图（v4.5.45+）

当前 `index.js` 约 25,647 行（1.85 MB），建议沿用 `p25-topics.js` / `p3-readside.js` 的纯模块模式分 6 步渐进拆解，每步保持零行为变化并过全量自测：

## 1. 推荐模块边界

| 目标文件 | 建议迁出职责 | 对应现有区域 | 依赖方式 |
| --- | --- | --- | --- |
| `src/topic-search.js` | `topicDbTokens`、`topicDbSearchTopics`、`topicDbRenderSearch`、`markTopicHits`、RRF 钩子 | `index.js` L9820–10250 | 注入 `store` 与 `monitorEvent` |
| `src/dream-runner.js` | Dream 预筛、超限治理拆分、熔断、settle 回调 | `index.js` L3430–3550, L5200–5850 | 注入 `store`、subagent runner、配置 |
| `src/checkpoint-runner.js` | 检查点阈值触发、预算裁切、去重与落库 | `index.js` L3670–4100, L7450–7600 | 复用 `p25-topics.js` / `p3-triggers.js` |
| `src/recall-inject.js` | A/B 类主动召回、启动注入装配、后压缩 Rehydrate | `index.js` L18250–20450 | 复用 `p3-readside.js` |
| `src/graph-http.js` | TopicDB 3D 图谱构建与本地 HTTP 端点 | `index.js` L12260–13100 | 注入 `store` |
| `src/tools-register.js` | `memory_search` / `memory_read` / `memory_note` / `memory_topics` 工具定义 | `index.js` L22590–23200 | 注入各子模块 handler |

> 注意：`tools/sync-payload.mjs` 需同步把 `src/*.js` 加入打包白名单，并保持 `install.sh` / `install.ps1` 备份清单包含 `src`。

## 2. 仓库瘦身命令（本地确认后执行）

```bash
# 1) 将 67 个一次性 _verify/*.mjs 排障脚本归档到独立 tag 后清理主分支
git tag archive/verify-scripts-4.5.44
git rm -r _verify/

# 2) 将历史 payload/dsh-memory-4.5.*.zip（仅保留最新 1-2 版）移至 GitHub Releases
# 示例：保留最新 zip，其余从主分支移除
```
