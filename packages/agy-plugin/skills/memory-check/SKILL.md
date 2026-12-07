---
name: memory-check
description: Run a read-only diagnostic self-check on the shared DSH memory database, Dream lease/lock status, and session_search sources. Use when verifying plugin health or troubleshooting memory issues.
---

# Shared Memory Self-Check

Execute these non-mutating checks and report the summary clearly:

1. Call `memory_onboard` with `{"action": "selfcheck"}` to inspect:
   - Shared SQLite DB connectivity (`mem.db`), topic count, WAL mode, `busy_timeout`, and `schema_version`;
   - `memory_search` and `memory_read` responsiveness;
   - `memory_note` readiness (without writing any test sentence);
   - Dream lease & cross-process `.dream.lock` status;
   - `global.md` / `index.md` sizes and `session_search` source availability.
2. If you need full lease/lock details, run:
   ```bash
   node tools/dream-lease.mjs status
   ```
   (from the deployed plugin directory `%USERPROFILE%/.gemini/config/plugins/dsh-memory`).
3. To verify hook configuration or inspect hook state without mutating DB:
   - Validate `hooks.json`, `plugin.json`, and `mcp_config.json` parse as valid JSON.
   - Inspect `$PLUGIN_DATA/hook-state/` (read-only) if B/C reminders or 15-turn reminders appear unexpected.
4. Do NOT modify `mem.db` or any DSH dotfiles during self-check.
