import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { openMemoryStore } from "../../memory-core/src/index.mjs";

/**
 * Manages the cloud readonly mirror.db and stable-bundle.json with atomic hot-swap.
 */
export class MirrorManager {
  constructor({ dataDir, memtopicDir = "" }) {
    if (!dataDir) throw new Error("MirrorManager requires dataDir");
    this.dataDir = dataDir;
    this.memtopicDir = memtopicDir;
    this.mirrorPath = path.join(dataDir, "mirror.db");
    this.stablePath = path.join(dataDir, "stable-bundle.json");
    fs.mkdirSync(dataDir, { recursive: true });

    this.currentCtx = null;
    this.updatedAt = null;
    this.sha256 = null;
    this.stableBundle = this._loadStableBundleFromDisk();
  }

  _loadStableBundleFromDisk() {
    try {
      if (fs.existsSync(this.stablePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.stablePath, "utf8"));
        if (parsed && typeof parsed === "object") {
          if (parsed.updatedAt) this.updatedAt = parsed.updatedAt;
          return parsed;
        }
      }
    } catch {
      // ignore corrupted bundle
    }
    return { globalMd: "", indexMd: "", updatedAt: null };
  }

  getStableBundle() {
    return this.stableBundle;
  }

  hasMirror() {
    return fs.existsSync(this.mirrorPath);
  }

  async getStoreContext() {
    if (this.currentCtx) return this.currentCtx;
    if (!fs.existsSync(this.mirrorPath)) {
      return null;
    }
    this.currentCtx = await openMemoryStore({
      dbPath: this.mirrorPath,
      memtopicDir: this.memtopicDir,
      readonly: true,
    });
    if (!this.updatedAt) {
      try {
        this.updatedAt = fs.statSync(this.mirrorPath).mtime.toISOString();
      } catch {}
    }
    return this.currentCtx;
  }

  async atomicReplaceMirror({ dbBuffer, expectedSha256 = "", stableBundle = null }) {
    if (!Buffer.isBuffer(dbBuffer) || dbBuffer.length < 100) {
      throw new Error("Invalid mirror DB payload (too small)");
    }
    const actualSha = crypto.createHash("sha256").update(dbBuffer).digest("hex");
    if (expectedSha256 && actualSha.toLowerCase() !== String(expectedSha256).trim().toLowerCase()) {
      const err = new Error(`SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`);
      err.code = "SHA256_MISMATCH";
      throw err;
    }

    const tmpPath = path.join(this.dataDir, `mirror.db.incoming.${Date.now()}.${process.pid}`);
    fs.writeFileSync(tmpPath, dbBuffer);

    // Validate the incoming SQLite DB can be opened and queried before swapping
    let probeCtx = null;
    try {
      probeCtx = await openMemoryStore({
        dbPath: tmpPath,
        memtopicDir: this.memtopicDir,
        readonly: true,
      });
      probeCtx.store.topics();
      probeCtx.close();
      probeCtx = null;
    } catch (err) {
      if (probeCtx) {
        try { probeCtx.close(); } catch {}
      }
      try { fs.unlinkSync(tmpPath); } catch {}
      const vErr = new Error(`Incoming mirror DB validation failed: ${err.message}`);
      vErr.code = "INVALID_SQLITE_MIRROR";
      throw vErr;
    }

    // Close old handle before rename (required on Windows, also clean on Linux)
    const prevCtx = this.currentCtx;
    this.currentCtx = null;
    if (prevCtx) {
      try { prevCtx.close(); } catch {}
    }

    // Clean any stale WAL/SHM sidecars left from old mirror if present
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = this.mirrorPath + suffix;
      if (fs.existsSync(sidecar)) {
        try { fs.unlinkSync(sidecar); } catch {}
      }
    }

    fs.renameSync(tmpPath, this.mirrorPath);

    // Open fresh readonly handle immediately
    this.currentCtx = await openMemoryStore({
      dbPath: this.mirrorPath,
      memtopicDir: this.memtopicDir,
      readonly: true,
    });

    const now = new Date().toISOString();
    this.updatedAt = now;
    this.sha256 = actualSha;

    if (stableBundle && typeof stableBundle === "object") {
      const bundleObj = {
        globalMd: String(stableBundle.globalMd || ""),
        indexMd: String(stableBundle.indexMd || ""),
        updatedAt: now,
      };
      const tmpStable = `${this.stablePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmpStable, JSON.stringify(bundleObj, null, 2), "utf8");
      fs.renameSync(tmpStable, this.stablePath);
      this.stableBundle = bundleObj;
    }

    return {
      ok: true,
      bytes: dbBuffer.length,
      sha256: actualSha,
      updatedAt: now,
      hasStableBundle: Boolean(this.stableBundle.globalMd || this.stableBundle.indexMd),
    };
  }

  getMeta() {
    let bytes = 0;
    try {
      if (fs.existsSync(this.mirrorPath)) bytes = fs.statSync(this.mirrorPath).size;
    } catch {}
    return {
      hasMirror: fs.existsSync(this.mirrorPath),
      bytes,
      updatedAt: this.updatedAt,
      sha256: this.sha256,
    };
  }

  close() {
    if (this.currentCtx) {
      try { this.currentCtx.close(); } catch {}
      this.currentCtx = null;
    }
  }
}
