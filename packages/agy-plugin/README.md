# AGY Shared DSH Memory Plugin (`dsh-memory`)

Antigravity native plugin sharing DSH's SQLite topic memory database (`~/.dsh/memory/.memtopic/mem.db`) with exact permission parity to `dsh-memory` v4.5.37.

## Features
- **Shared WAL SQLite DB**: Connects with `PRAGMA busy_timeout = 5000` and transient lock retries without modifying DSH files or DSH runtime dotfiles.
- **Zero-Trust Permission Enforcement**: `PreToolUse` issues one-time HMAC-signed `_ctx` tickets bound to `(convId, cwd, role, toolName, argsHash)` and blocks unauthorized Dream writes (`WRITE_DREAM_ONLY` / `DREAM_ONLY`), export-view reads/writes (`EXPORT_VIEW_READONLY`), and direct `.memtopic/` mutations.
- **13 MCP Tools**: `memory_search`, `memory_read`, `memory_topics`, `memory_export`, `memory_size_preview`, `memory_onboard`, `session_search` (AGY + DSH), `memory_note`, `memory_write`, `memory_dream_patch`, `memory_split_topic`, `memory_review_topic`, `memory_rename_topic`.
- **Lifecycle Hooks**: `SessionStart` injection, `PreToolUse` gatekeeper, `PostToolUse` B/C error-loop tracking, `PreInvocation` reminders.

## Deploy
```powershell
powershell -ExecutionPolicy Bypass -File .\deploy.ps1
```

## Manage Dream Lease
```bash
node C:/Users/Starry/.gemini/config/plugins/dsh-memory/tools/dream-lease.mjs status
node C:/Users/Starry/.gemini/config/plugins/dsh-memory/tools/dream-lease.mjs grant --conv <conversationId> --ttl 30
node C:/Users/Starry/.gemini/config/plugins/dsh-memory/tools/dream-lease.mjs revoke
```
