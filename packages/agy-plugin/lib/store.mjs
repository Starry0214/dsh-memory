import { importCoreModule } from "./core-loader.mjs";

const core = await importCoreModule("store.mjs");

export const { isSqliteBusyError, withBusyRetry } = core;

/**
 * Thin AGY wrapper over @dsh-memory/core openMemoryStore.
 */
export async function openSharedStore(paths, opts = {}) {
  return core.openMemoryStore({
    dbPath: paths.dbPath,
    memtopicDir: paths.memtopicDir,
    createIfMissing: Boolean(opts.createIfMissing),
    readonly: Boolean(opts.readonly),
  });
}
