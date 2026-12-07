---
name: memory-dream
description: Controlled workflow to run a Dream memory consolidation session in Antigravity when explicitly requested by the user. Requires an explicit Dream lease and acquires the cross-process .dream.lock.
---

# Controlled Dream Consolidation Workflow

By default, Dream consolidation runs in DSH while AGY sessions record notes via `memory_note`. Only run this workflow when the user explicitly asks to consolidate memory from AGY.

## Step 1: Acquire Explicit User-Authorized Dream Lease

Ask the user for confirmation or have them grant a lease bound to the current `conversationId`:

```bash
node C:/Users/Starry/.gemini/config/plugins/dsh-memory/tools/dream-lease.mjs grant --conv <conversationId> --ttl 30
```

If `.dream.lock` is held by an active DSH `/dream` session (`DREAM_LOCKED`), **stop immediately** and wait until DSH finishes.

## Step 2: Inspect Pending Material (Read-Only)

1. Call `memory_topics` (without filters) to inspect the 3-level hierarchy, folded `[明细]` previews, `[主题卫生]` summary, unmapped count, and unrefined `笔记·*` counts.
2. Call `memory_topics` with `{"state": "needs_review"}` to check pending review topics.
3. Use `memory_read` on unrefined `笔记·*` topics or `needs_review` topics to read full sentences. `memory_search` automatically enables `detail: true` while the Dream lease is active.

## Step 3: Consolidate Within Strict Round Caps

- Promote valuable facts to formal topics using `memory_write` or `memory_dream_patch` (prefer `topic` addressing; never address bare export views `projects|knowledge|sessions|tools/*.md`). When editing `global.md` / `index.md`, newly added memory pointers must reference existing files unless `allowDangling: true` is explicitly passed for verbatim historical references.
- Resolve `needs_review` topics with `memory_review_topic` (`keep` or `merge`, max **6** per round).
- Split oversized topics (>9K main / >40K detail / >200K index) by semantic sentences using `memory_split_topic` (max **2** per round).
- Rename poorly named topics using `memory_rename_topic` (max **3** per round; never rename system/note/checkpoint/daily/index topics).
- Note: `memory_note` is blocked (`SUBAGENT_SKIP`) while a Dream lease is active.

## Step 4: Revoke Lease & Release Lock

Always release the lease and `.dream.lock` when finished:

```bash
node C:/Users/Starry/.gemini/config/plugins/dsh-memory/tools/dream-lease.mjs revoke
```
