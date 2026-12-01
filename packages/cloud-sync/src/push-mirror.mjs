import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";

function readTextOrEmpty(filePath) {
  try {
    return filePath && fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  } catch {
    return "";
  }
}

function readState(statePath) {
  try {
    if (statePath && fs.existsSync(statePath)) {
      return JSON.parse(fs.readFileSync(statePath, "utf8"));
    }
  } catch {}
  return {};
}

function writeState(statePath, obj) {
  if (!statePath) return;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, statePath);
}

/**
 * Create a consistent VACUUM INTO snapshot of local mem.db, gzip it,
 * and upload to remote PUT /api/sync/mirror with SHA-256 verification.
 * Skips upload if both snapshot SHA-256 and stable bundle SHA-256 are unchanged (unless force=true).
 */
export async function pushMirrorSnapshot({
  cloudUrl,
  syncToken,
  dbPath,
  memoryRoot = "",
  statePath = "",
  force = false,
  fetchImpl = fetch,
}) {
  const base = String(cloudUrl || "").replace(/\/+$/, "");
  if (!base || !syncToken) {
    throw new Error("pushMirrorSnapshot requires cloudUrl and syncToken");
  }
  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error(`Local mem.db not found: ${dbPath}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-mirror-snap-"));
  const snapPath = path.join(tmpDir, "mirror-snap.db");

  try {
    const db = new DatabaseSync(dbPath, { readOnly: false });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.exec(`VACUUM INTO '${snapPath.replace(/'/g, "''")}'`);
    } finally {
      db.close();
    }

    const rawBuf = fs.readFileSync(snapPath);
    const dbSha = crypto.createHash("sha256").update(rawBuf).digest("hex");

    const stableBundle = {
      globalMd: memoryRoot ? readTextOrEmpty(path.join(memoryRoot, "global.md")) : "",
      indexMd: memoryRoot ? readTextOrEmpty(path.join(memoryRoot, "index.md")) : "",
    };
    const stableJson = JSON.stringify(stableBundle);
    const stableSha = crypto.createHash("sha256").update(stableJson, "utf8").digest("hex");

    const prev = readState(statePath);
    if (!force && prev.lastDbSha === dbSha && prev.lastStableSha === stableSha) {
      return {
        ok: true,
        skipped: true,
        reason: "unchanged",
        sha256: dbSha,
        bytes: rawBuf.length,
      };
    }

    const gzBuf = zlib.gzipSync(rawBuf, { level: 6 });
    const stableB64 = Buffer.from(stableJson, "utf8").toString("base64");

    const resp = await fetchImpl(`${base}/api/sync/mirror`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${syncToken}`,
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "gzip",
        "X-Content-SHA256": dbSha,
        "X-Stable-Bundle-Base64": stableB64,
      },
      body: gzBuf,
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`Push mirror failed (HTTP ${resp.status}): ${body.slice(0, 200)}`);
    }
    const data = await resp.json();

    writeState(statePath, {
      lastDbSha: dbSha,
      lastStableSha: stableSha,
      lastPushedAt: new Date().toISOString(),
      rawBytes: rawBuf.length,
      gzipBytes: gzBuf.length,
    });

    return {
      ok: true,
      skipped: false,
      sha256: dbSha,
      rawBytes: rawBuf.length,
      gzipBytes: gzBuf.length,
      remote: data,
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}
