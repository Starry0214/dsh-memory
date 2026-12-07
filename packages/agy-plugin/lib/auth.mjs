import fs from "node:fs";
import path from "node:path";
import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";

const DEFAULT_LIMITS = Object.freeze({ split: 2, review: 6, rename: 3 });
const TICKET_STALE_MS = 60_000;
const LOCK_STALE_MS = 45 * 60_000;
const LEASE_MUTEX_STALE_MS = 5_000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

/**
 * Write a file atomically via unique temp file + rename (with brief Windows lock retry).
 */
function writeFileAtomicSync(targetPath, content, mode = 0o600) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(tmp, targetPath);
        return;
      } catch (err) {
        const code = err && err.code;
        if ((code === "EPERM" || code === "EACCES" || code === "EBUSY") && attempt < 5) {
          sleepSync(10 + attempt * 15);
          continue;
        }
        throw err;
      }
    }
  } finally {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Serialize read-modify-write operations on dream-lease.json across concurrent processes.
 */
function withLeaseFileLock(pluginData, fn) {
  fs.mkdirSync(pluginData, { recursive: true });
  const lockPath = `${leaseFilePath(pluginData)}.lock`;
  const deadline = Date.now() + 3_000;
  let acquired = false;

  while (!acquired) {
    try {
      fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      acquired = true;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      try {
        const st = fs.statSync(lockPath);
        let dead = false;
        try {
          const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (parsed && parsed.pid && !isPidAlive(parsed.pid)) dead = true;
        } catch {
          // ignore partial/unreadable lock
        }
        if (dead || Date.now() - st.mtimeMs > LEASE_MUTEX_STALE_MS) {
          try {
            fs.unlinkSync(lockPath);
            continue;
          } catch {
            // another waiter won cleanup
          }
        }
      } catch {
        // lock vanished, retry immediately
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error("Timed out waiting for dream-lease.json lock");
      }
      sleepSync(12);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

function canonicalize(val) {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map(canonicalize);
  const out = {};
  for (const k of Object.keys(val).sort()) {
    if (k === "_ctx") continue;
    const v = val[k];
    if (v !== undefined) out[k] = canonicalize(v);
  }
  return out;
}

export function hashArgs(args) {
  const clean = canonicalize(args && typeof args === "object" ? args : {});
  return createHash("sha256").update(JSON.stringify(clean), "utf8").digest("hex").slice(0, 16);
}

export function ensureHookSecret(pluginData) {
  fs.mkdirSync(pluginData, { recursive: true });
  const secretFile = path.join(pluginData, ".hook-secret");
  try {
    return fs.readFileSync(secretFile, "utf8").trim();
  } catch {
    const secret = randomBytes(32).toString("hex");
    try {
      fs.writeFileSync(secretFile, secret, { encoding: "utf8", flag: "wx", mode: 0o600 });
      return secret;
    } catch (err) {
      if (err && err.code === "EEXIST") {
        return fs.readFileSync(secretFile, "utf8").trim();
      }
      throw err;
    }
  }
}

function signTicketPayload(secret, payload) {
  const body = [
    payload.id,
    payload.convId,
    payload.cwd,
    payload.role,
    payload.toolName,
    payload.argsHash,
    String(payload.exp),
  ].join("|");
  return createHmac("sha256", secret).update(body, "utf8").digest("hex").slice(0, 16);
}

function safeEqualHex(a, b) {
  const sa = String(a || "");
  const sb = String(b || "");
  if (!sa || sa.length !== sb.length) return false;
  try {
    return timingSafeEqual(Buffer.from(sa, "utf8"), Buffer.from(sb, "utf8"));
  } catch {
    return false;
  }
}

function pruneStaleTickets(ticketsDir, now = Date.now()) {
  try {
    const files = fs.readdirSync(ticketsDir);
    for (const f of files) {
      if (!f.endsWith(".json")) continue;
      const full = path.join(ticketsDir, f);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > TICKET_STALE_MS) fs.unlinkSync(full);
      } catch {
        // ignore race
      }
    }
  } catch {
    // ignore missing dir
  }
}

/**
 * Issue a one-time HMAC-signed ticket bound to (convId, cwd, role, toolName, argsHash).
 */
export function issueTicket({ convId, cwd, role, toolName, args, ttlMs = 15_000, pluginData }) {
  if (!pluginData) throw new Error("pluginData is required for issueTicket");
  const now = Date.now();
  const id = randomBytes(16).toString("hex");
  const payload = {
    id,
    convId: String(convId || ""),
    cwd: String(cwd || ""),
    role: String(role || "lead"),
    toolName: String(toolName || ""),
    argsHash: hashArgs(args),
    exp: now + ttlMs,
  };
  const secret = ensureHookSecret(pluginData);
  const sig = signTicketPayload(secret, payload);
  const ticketsDir = path.join(pluginData, "tickets");
  fs.mkdirSync(ticketsDir, { recursive: true });
  pruneStaleTickets(ticketsDir, now);
  writeFileAtomicSync(path.join(ticketsDir, `${id}.json`), JSON.stringify(payload), 0o600);
  return `${id}.${sig}`;
}

/**
 * Verify and atomically consume a one-time _ctx ticket.
 */
export function consumeTicket(token, { toolName, args, pluginData }) {
  if (!token || typeof token !== "string") {
    return {
      ok: false,
      code: "AUTH_REQUIRED",
      message: "Missing host authorization ticket (_ctx). Write tools must run through AGY PreToolUse hook.",
    };
  }
  const dot = token.indexOf(".");
  if (dot <= 0) {
    return { ok: false, code: "AUTH_INVALID", message: "Malformed authorization ticket (_ctx)." };
  }
  const id = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^[0-9a-f]{32}$/.test(id) || !/^[0-9a-f]{16}$/.test(sig)) {
    return { ok: false, code: "AUTH_INVALID", message: "Invalid authorization ticket format." };
  }

  const ticketFile = path.join(pluginData, "tickets", `${id}.json`);
  let raw;
  try {
    raw = fs.readFileSync(ticketFile, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: false, code: "AUTH_REPLAY", message: "Authorization ticket missing or already consumed (replay rejected)." };
    }
    return { ok: false, code: "AUTH_ERROR", message: `Cannot read ticket: ${err.message}` };
  }

  // Consume immediately (one-time) before verifying fields so failed probes cannot replay
  try {
    fs.unlinkSync(ticketFile);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: false, code: "AUTH_REPLAY", message: "Authorization ticket already consumed by concurrent call." };
    }
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { ok: false, code: "AUTH_INVALID", message: "Corrupted ticket payload." };
  }

  const secret = ensureHookSecret(pluginData);
  const expectedSig = signTicketPayload(secret, payload);
  if (!safeEqualHex(sig, expectedSig)) {
    return { ok: false, code: "AUTH_FORGED", message: "Authorization ticket HMAC mismatch." };
  }
  if (Date.now() > Number(payload.exp || 0)) {
    return { ok: false, code: "AUTH_EXPIRED", message: "Authorization ticket expired." };
  }
  if (String(payload.toolName) !== String(toolName)) {
    return { ok: false, code: "AUTH_TOOL_MISMATCH", message: "Ticket toolName mismatch." };
  }
  const actualArgsHash = hashArgs(args);
  if (String(payload.argsHash) !== actualArgsHash) {
    return { ok: false, code: "AUTH_ARGS_MISMATCH", message: "Ticket argsHash mismatch (arguments altered)." };
  }

  return {
    ok: true,
    convId: payload.convId,
    cwd: payload.cwd,
    role: payload.role,
  };
}

// ---------------------------------------------------------------------------
// Dream Lease & Cross-Process Lock (.dream.lock)
// ---------------------------------------------------------------------------

export function leaseFilePath(pluginData) {
  return path.join(pluginData, "dream-lease.json");
}

export function dreamLockPath(dbPath) {
  return path.join(path.dirname(dbPath), ".dream.lock");
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

export function readDreamLock(dbPath, now = Date.now()) {
  const lockFile = dreamLockPath(dbPath);
  try {
    const raw = JSON.parse(fs.readFileSync(lockFile, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { exists: true, lockFile, lock: null, stale: true };
    }
    const expNum = raw.expiresAt != null ? Number(raw.expiresAt) : NaN;
    const startNum = raw.startedAt != null ? Number(raw.startedAt) : NaN;
    const expired = Number.isFinite(expNum)
      ? now > expNum
      : !Number.isFinite(startNum) || now - startNum > LOCK_STALE_MS;
    const dead = raw.pid != null ? !isPidAlive(raw.pid) : true;
    return { exists: true, lockFile, lock: raw, stale: Boolean(expired || dead) };
  } catch (err) {
    if (err && err.code === "ENOENT") return { exists: false, lockFile, lock: null, stale: false };
    return { exists: true, lockFile, lock: null, stale: true };
  }
}

export function cleanupStaleDreamLock(dbPath, now = Date.now()) {
  const info = readDreamLock(dbPath, now);
  if (info.exists && info.stale) {
    try {
      fs.unlinkSync(info.lockFile);
      return { cleaned: true, lockFile: info.lockFile };
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  }
  return { cleaned: false, lockFile: info.lockFile };
}

export function readActiveLease(convId, pluginData, now = Date.now()) {
  if (!convId || !pluginData) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(leaseFilePath(pluginData), "utf8"));
    if (!raw || raw.conversationId !== convId) return null;
    if (!raw.expiresAt || now >= Number(raw.expiresAt)) return null;
    return {
      ...raw,
      limits: { ...DEFAULT_LIMITS, ...(raw.limits || {}) },
      used: { split: 0, review: 0, rename: 0, ...(raw.used || {}) },
    };
  } catch {
    return null;
  }
}

export function readAnyLease(pluginData) {
  try {
    return JSON.parse(fs.readFileSync(leaseFilePath(pluginData), "utf8"));
  } catch {
    return null;
  }
}

export function grantLease({ convId, ttlMin = 30, grantedBy = "user-cli", pluginData, dbPath, ownerPid = process.ppid || process.pid }) {
  if (!convId || !String(convId).trim()) {
    return { ok: false, code: "BAD_ARG", message: "conversationId is required" };
  }
  const now = Date.now();
  const ttlMs = Math.max(1, Math.min(240, Number(ttlMin) || 30)) * 60_000;
  const lockFile = dreamLockPath(dbPath);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });

  const curLock = readDreamLock(dbPath, now);
  if (curLock.exists && !curLock.stale) {
    const owner = curLock.lock || {};
    if (!(owner.host === "agy" && owner.conversationId === convId)) {
      return {
        ok: false,
        code: "DREAM_LOCKED",
        message: `Shared DB .dream.lock is held by host=${owner.host || "?"} pid=${owner.pid || "?"} conv=${owner.conversationId || "?"}`,
        lock: owner,
      };
    }
  } else if (curLock.exists && curLock.stale) {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // ignore
    }
  }

  const lockPayload = {
    host: "agy",
    pid: Number(ownerPid) || process.pid,
    conversationId: String(convId),
    startedAt: now,
    expiresAt: Math.min(now + ttlMs, now + LOCK_STALE_MS),
  };

  try {
    fs.writeFileSync(lockFile, JSON.stringify(lockPayload, null, 2), { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if (err && err.code === "EEXIST") {
      const again = readDreamLock(dbPath, now);
      if (again.stale) {
        try {
          fs.unlinkSync(lockFile);
          fs.writeFileSync(lockFile, JSON.stringify(lockPayload, null, 2), { encoding: "utf8", flag: "wx" });
        } catch {
          return { ok: false, code: "DREAM_LOCKED", message: "Concurrent .dream.lock creation detected." };
        }
      } else if (again.lock && again.lock.host === "agy" && again.lock.conversationId === convId) {
        writeFileAtomicSync(lockFile, JSON.stringify(lockPayload, null, 2), 0o600);
      } else {
        return { ok: false, code: "DREAM_LOCKED", message: "Concurrent .dream.lock creation detected." };
      }
    } else {
      throw err;
    }
  }

  const lease = {
    conversationId: String(convId),
    grantedBy: String(grantedBy),
    grantedAt: now,
    expiresAt: now + ttlMs,
    used: { split: 0, review: 0, rename: 0 },
    limits: { ...DEFAULT_LIMITS },
  };
  withLeaseFileLock(pluginData, () => {
    writeFileAtomicSync(leaseFilePath(pluginData), JSON.stringify(lease, null, 2), 0o600);
  });
  return { ok: true, lease, lock: lockPayload };
}

export function revokeLease({ pluginData, dbPath, force = false }) {
  const lf = leaseFilePath(pluginData);
  let hadLease = false;
  withLeaseFileLock(pluginData, () => {
    try {
      fs.unlinkSync(lf);
      hadLease = true;
    } catch (err) {
      if (!err || err.code !== "ENOENT") throw err;
    }
  });

  const lockInfo = readDreamLock(dbPath);
  let removedLock = false;
  if (lockInfo.exists) {
    const isAgy = lockInfo.lock && lockInfo.lock.host === "agy";
    if (isAgy || lockInfo.stale || force) {
      try {
        fs.unlinkSync(lockInfo.lockFile);
        removedLock = true;
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
    }
  }
  return { ok: true, hadLease, removedLock };
}

export function checkLeaseQuota(convId, kind, pluginData) {
  const lease = readActiveLease(convId, pluginData);
  if (!lease) {
    return { ok: false, code: "DREAM_ONLY", message: "No active Dream lease for this conversation." };
  }
  const used = Number(lease.used[kind] || 0);
  const limit = Number(lease.limits[kind] || DEFAULT_LIMITS[kind] || 0);
  if (used >= limit) {
    const code = kind === "rename" ? "RENAME_RATE_LIMITED" : "ROUND_LIMIT";
    return {
      ok: false,
      code,
      used,
      limit,
      message: `Dream round limit reached for ${kind} (${used}/${limit}).`,
    };
  }
  return { ok: true, lease, used, limit };
}

export function consumeLeaseQuota(convId, kind, pluginData) {
  return withLeaseFileLock(pluginData, () => {
    const chk = checkLeaseQuota(convId, kind, pluginData);
    if (!chk.ok) return chk;
    const lease = chk.lease;
    lease.used[kind] = Number(lease.used[kind] || 0) + 1;
    writeFileAtomicSync(leaseFilePath(pluginData), JSON.stringify(lease, null, 2), 0o600);
    return { ok: true, used: lease.used[kind], limit: chk.limit, lease };
  });
}
