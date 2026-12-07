import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Resolve lightweight paths needed by lifecycle hooks without probing memtopic/CLI files on disk.
 */
export function resolveHookPaths(overrides = {}) {
  const home = os.homedir();
  const dshHome = overrides.dshHome || process.env.DSH_HOME || path.join(home, ".dsh");
  const memoryRoot = overrides.memoryRoot || process.env.DSH_MEMORY_ROOT || path.join(dshHome, "memory");
  const dbPath = overrides.dbPath || process.env.MEMTOPIC_DB || path.join(memoryRoot, ".memtopic", "mem.db");
  const pluginData =
    overrides.pluginData ||
    process.env.PLUGIN_DATA ||
    path.join(home, ".gemini", "antigravity", "plugin_data", "dsh-memory");

  return { home, dshHome, memoryRoot, dbPath, pluginData };
}

/**
 * Resolve shared DSH memory & AGY plugin paths from environment or standard defaults.
 * Never writes to DSH runtime dotfiles.
 */
export function resolvePaths(overrides = {}) {
  const base = resolveHookPaths(overrides);
  const { home, dshHome, memoryRoot, dbPath, pluginData } = base;

  const memtopicCandidates = [
    overrides.memtopicDir,
    process.env.MEMTOPIC_DIR,
    path.join(dshHome, "profiles", "web", "plugins", "memory", "memtopic"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "memtopic"),
  ].filter(Boolean);

  let memtopicDir = memtopicCandidates.find((d) => fs.existsSync(path.join(d, "src", "memory-store.mjs"))) || "";

  const cliCandidates = [
    overrides.sessionSearchCli,
    process.env.DSH_SESSION_SEARCH_CLI,
    path.join(dshHome, "profiles", "web", "plugins", "memory", "tools", "session-search.mjs"),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "tools", "session-search.mjs"),
  ].filter(Boolean);

  let dshSessionSearchCli = cliCandidates.find((f) => fs.existsSync(f)) || "";

  const agyBrainRoot =
    overrides.agyBrainRoot ||
    process.env.AGY_BRAIN_ROOT ||
    path.join(home, ".gemini", "antigravity", "brain");

  return {
    home,
    dshHome,
    memoryRoot,
    dbPath,
    pluginData,
    memtopicDir,
    dshSessionSearchCli,
    agyBrainRoot,
  };
}

/**
 * Read-only read of ~/.dsh/memory/.config.json (never writes to it).
 */
export function readMemoryConfig(memoryRoot) {
  const defaults = {
    memoryTopicDbEnabled: true,
    integrateEnabled: true,
  };
  try {
    const cfgFile = path.join(memoryRoot, ".config.json");
    if (!fs.existsSync(cfgFile)) return defaults;
    const raw = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    return {
      ...defaults,
      ...(raw && typeof raw === "object" ? raw : {}),
      memoryTopicDbEnabled: raw?.memoryTopicDbEnabled !== false,
    };
  } catch {
    return defaults;
  }
}

/**
 * Append a line to a rotated diagnostic log inside PLUGIN_DATA (256KB cap).
 */
export function rotateLog(logFile, message, maxBytes = 256 * 1024) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    let sz = 0;
    try {
      sz = fs.statSync(logFile).size;
    } catch {
      sz = 0;
    }
    if (sz > maxBytes) {
      try {
        fs.renameSync(logFile, `${logFile}.1`);
      } catch {
        // ignore rotation race
      }
    }
    const line = `${new Date().toISOString()} ${message}\n`;
    fs.appendFileSync(logFile, line, "utf8");
  } catch {
    // diagnostics must never crash callers
  }
}

export function portablePath(p) {
  return String(p || "").replace(/\\/g, "/");
}

/**
 * Atomically write JSON to filePath using a same-directory temp file + rename.
 */
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`
  );
  try {
    fs.writeFileSync(tmp, JSON.stringify(data), "utf8");
    try {
      fs.renameSync(tmp, filePath);
    } catch (err) {
      if (process.platform === "win32" && err && (err.code === "EPERM" || err.code === "EBUSY")) {
        fs.renameSync(tmp, filePath);
      } else {
        throw err;
      }
    }
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Prune stale *.json state files older than maxAgeMs (default 7 days) and leftover *.tmp files.
 */
export function pruneHookStateDir(
  hookStateDir,
  { now = Date.now(), maxAgeMs = 7 * 24 * 60 * 60 * 1000, tmpMaxAgeMs = 60 * 60 * 1000, excludeFile = "" } = {}
) {
  let pruned = 0;
  try {
    const entries = fs.readdirSync(hookStateDir);
    const excludeBase = excludeFile ? path.basename(excludeFile) : "";
    for (const f of entries) {
      if (excludeBase && f === excludeBase) continue;
      const isJson = f.endsWith(".json");
      const isTmp = f.endsWith(".tmp");
      if (!isJson && !isTmp) continue;
      const full = path.join(hookStateDir, f);
      try {
        const st = fs.statSync(full);
        const limit = isTmp ? tmpMaxAgeMs : maxAgeMs;
        if (now - st.mtimeMs > limit) {
          fs.unlinkSync(full);
          pruned += 1;
        }
      } catch {
        // ignore concurrent deletion
      }
    }
  } catch {
    // ignore missing dir
  }
  return pruned;
}

/**
 * Read full UTF-8 stdin asynchronously (avoids Windows EAGAIN on fs.readFileSync(0)).
 */
export async function readStdinUtf8() {
  try {
    if (process.stdin.isTTY) return "";
    const chunks = [];
    for await (const chunk of process.stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    }
    return Buffer.concat(chunks).toString("utf8").replace(/^\uFEFF/, "");
  } catch {
    return "";
  }
}

/**
 * Windows-safe entrypoint check (handles drive-letter case differences and symlinks).
 */
export function isMainModule(importMetaUrl) {
  if (!process.argv[1]) return false;
  let argPath;
  let modPath;
  try {
    argPath = fs.realpathSync(process.argv[1]);
  } catch {
    argPath = path.resolve(process.argv[1]);
  }
  try {
    modPath = fs.realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    modPath = path.resolve(fileURLToPath(importMetaUrl));
  }
  if (process.platform === "win32") {
    return argPath.toLowerCase() === modPath.toLowerCase();
  }
  return argPath === modPath;
}
