import os from "node:os";
import path from "node:path";
import { pullCloudInbox } from "./pull-inbox.mjs";
import { pushMirrorSnapshot } from "./push-mirror.mjs";

export function resolveSyncConfig(overrides = {}) {
  const home = os.homedir();
  const dshHome = overrides.dshHome || process.env.DSH_HOME || path.join(home, ".dsh");
  const memoryRoot = overrides.memoryRoot || process.env.DSH_MEMORY_ROOT || path.join(dshHome, "memory");
  const dbPath = overrides.dbPath || process.env.MEMTOPIC_DB || path.join(memoryRoot, ".memtopic", "mem.db");
  const statePath =
    overrides.statePath ||
    process.env.MEMORY_SYNC_STATE ||
    path.join(memoryRoot, ".memtopic", ".cloud-sync-state.json");
  const cloudUrl = overrides.cloudUrl || process.env.MEMORY_CLOUD_URL || "";
  const syncToken = overrides.syncToken || process.env.MEMORY_SYNC_TOKEN || "";
  const memtopicDir = overrides.memtopicDir || process.env.MEMTOPIC_DIR || "";
  return { memoryRoot, dbPath, statePath, cloudUrl, syncToken, memtopicDir };
}

/**
 * Execute one full sync cycle: Pull cloud_inbox -> Apply local -> ACK -> Push mirror snapshot.
 */
export async function runSyncOnce(opts = {}) {
  const cfg = resolveSyncConfig(opts);
  const startedAt = new Date().toISOString();
  const pullOnly = Boolean(opts.pullOnly);
  const pushOnly = Boolean(opts.pushOnly);
  const forcePush = Boolean(opts.forcePush);

  let pull = null;
  let push = null;

  if (!pushOnly) {
    pull = await pullCloudInbox({
      cloudUrl: cfg.cloudUrl,
      syncToken: cfg.syncToken,
      dbPath: cfg.dbPath,
      memtopicDir: cfg.memtopicDir,
      storeContext: opts.storeContext || null,
      limit: opts.limit,
      fetchImpl: opts.fetchImpl,
    });
  }

  if (!pullOnly) {
    push = await pushMirrorSnapshot({
      cloudUrl: cfg.cloudUrl,
      syncToken: cfg.syncToken,
      dbPath: cfg.dbPath,
      memoryRoot: cfg.memoryRoot,
      statePath: cfg.statePath,
      force: forcePush || Boolean(pull && pull.inserted > 0),
      fetchImpl: opts.fetchImpl,
    });
  }

  return {
    ok: true,
    startedAt,
    finishedAt: new Date().toISOString(),
    pull,
    push,
  };
}
