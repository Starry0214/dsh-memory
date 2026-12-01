import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MEMTOPIC_DIR = path.resolve(__dirname, "..", "..", "..", "memtopic");

export const EXPECTED_SCHEMA_VERSION = 1;
const sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(sleepBuf, 0, 0, ms);
}

export function isSqliteBusyError(err) {
  if (!err) return false;
  if (typeof err === "object" && Number.isFinite(err.errcode) && (err.errcode & 0xff) === 5) {
    return true;
  }
  const msg =
    typeof err === "object"
      ? `${err.code || ""} ${err.errstr || ""} ${err.message || ""}`
      : String(err);
  return /SQLITE_BUSY|database is locked|database table is locked/i.test(msg);
}

export function withBusyRetry(fn, delays = [50, 150, 400]) {
  let lastErr;
  for (let i = 0; i <= delays.length; i++) {
    try {
      return fn();
    } catch (err) {
      lastErr = err;
      if (!isSqliteBusyError(err) || i === delays.length) {
        throw err;
      }
      sleepSync(delays[i]);
    }
  }
  throw lastErr;
}

export function resolveMemtopicDir(overrideDir = "") {
  const candidates = [
    overrideDir,
    process.env.MEMTOPIC_DIR,
    DEFAULT_MEMTOPIC_DIR,
  ].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "src", "memory-store.mjs"))) {
      return dir;
    }
  }
  throw new Error(`memtopic engine not found (checked: ${candidates.join(", ")})`);
}

/**
 * Open a MemoryStore backed by memtopic SQLite engine.
 * Supports local read-write mode (WAL + busy_timeout) and cloud readonly mirror mode.
 */
export async function openMemoryStore(opts = {}) {
  const dbPath = opts.dbPath || process.env.MEMTOPIC_DB;
  if (!dbPath) {
    throw new Error("openMemoryStore requires dbPath (or MEMTOPIC_DB env)");
  }
  const readonly = Boolean(opts.readonly);
  if (!readonly && !opts.createIfMissing && !fs.existsSync(dbPath)) {
    throw new Error(`Memory database does not exist: ${dbPath}`);
  }
  if (readonly && !fs.existsSync(dbPath)) {
    throw new Error(`Readonly memory mirror does not exist: ${dbPath}`);
  }
  if (!readonly) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const memtopicDir = resolveMemtopicDir(opts.memtopicDir);
  const [storeMod, sqliteMod, govMod] = await Promise.all([
    import(pathToFileURL(path.join(memtopicDir, "src", "memory-store.mjs")).href),
    import(pathToFileURL(path.join(memtopicDir, "src", "backend-sqlite.mjs")).href),
    import(pathToFileURL(path.join(memtopicDir, "src", "governance.mjs")).href),
  ]);

  const backend = withBusyRetry(
    () => new sqliteMod.SqliteBackend(dbPath, readonly ? { readonly: true } : undefined),
    [50, 100, 200, 400, 800]
  );

  try {
    withBusyRetry(() => {
      backend.db.exec("PRAGMA busy_timeout = 5000;");
      if (!readonly) {
        backend.db.exec("PRAGMA synchronous = NORMAL;");
      }
    });
  } catch (err) {
    try { backend.close(); } catch {}
    throw err;
  }

  const store = new storeMod.MemoryStore(backend);

  let schemaVersion = null;
  let schemaMismatch = false;
  try {
    const rawVer = backend.getMeta("schema_version");
    if (rawVer != null && String(rawVer).trim() !== "") {
      schemaVersion = Number(rawVer);
      if (Number.isFinite(schemaVersion) && schemaVersion !== EXPECTED_SCHEMA_VERSION) {
        schemaMismatch = true;
      }
    }
  } catch {
    // ignore metadata read issue
  }

  const assertWritable = () => {
    if (readonly) {
      throw new storeMod.MemError("READONLY_MIRROR", "Memory store is opened in readonly mode.");
    }
    if (schemaMismatch) {
      throw new storeMod.MemError(
        "SCHEMA_VERSION_MISMATCH",
        `Shared DB schema_version=${schemaVersion} != expected ${EXPECTED_SCHEMA_VERSION}; writes blocked (fail-closed).`
      );
    }
  };

  const runWrite = (fn) => {
    assertWritable();
    return withBusyRetry(() => {
      const res = store.runInTransaction(fn);
      if (typeof backend.assertDepth0 === "function") {
        backend.assertDepth0("memory-core-write");
      }
      return res;
    });
  };

  return {
    store,
    backend,
    memtopicDir,
    memErrorClass: storeMod.MemError,
    normalizeName: storeMod.normalizeName || govMod.normalizeName,
    governance: govMod,
    dbPath,
    readonly,
    schemaVersion,
    expectedSchemaVersion: EXPECTED_SCHEMA_VERSION,
    schemaMismatch,
    assertWritable,
    runWrite,
    close() {
      backend.close();
    },
  };
}
