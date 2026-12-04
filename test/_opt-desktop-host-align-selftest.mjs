// test/_opt-desktop-host-align-selftest.mjs —— 验证 DSH 宿主 index.js 与桌面端双向锁 + topic:* 账本保留对齐
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "..");

const base = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-host-align-"));
const home = path.join(base, "home");
const mem = path.join(home, "memory");
const dbDir = path.join(mem, ".memtopic");
const dbPath = path.join(dbDir, "mem.db");

fs.mkdirSync(dbDir, { recursive: true });
for (const d of ["sessions", "projects", "tools", "knowledge"]) {
  fs.mkdirSync(path.join(mem, d), { recursive: true });
}
fs.writeFileSync(path.join(mem, "global.md"), "# 全局记忆\n- 称呼：starry\n", "utf8");
fs.writeFileSync(path.join(mem, "index.md"), "# 记忆索引\n", "utf8");
fs.writeFileSync(path.join(mem, "sessions", "2026-12-03.md"), "# 2026-12-03\n- hello\n", "utf8");

process.env.DSH_HOME = home;
process.env.DSH_MEMORY_ROOT = mem;
process.env.MEMTOPIC_DB = dbPath;
process.env.DSH_MEMORY_RAW = "https://example.invalid/mirror";

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}

try {
  const ctxCommands = [];
  const ctx = {
    on() {},
    get(name) {
      if (name === "tools") return { register: () => () => {} };
      return undefined;
    },
    inject(_deps, fn) {
      try {
        fn({ settings: { register: () => ({ get: () => ({}), watch: () => {}, update: () => Promise.resolve() }) } });
      } catch {}
      return () => {};
    },
    commands: {
      register: (c) => {
        ctxCommands.push(c);
        return () => {};
      },
    },
    interval: () => () => {},
    fs: {},
    timer: {},
    skills: {},
  };

  const mod = await import(pathToFileURL(path.join(REPO_ROOT, "index.js")).href);
  mod.default.apply(ctx, {});
  await new Promise((r) => setTimeout(r, 150));

  const dreamCmd = ctxCommands.find((c) => c.name === "dream");
  assert.ok(dreamCmd, "/dream command must be registered");

  await check("H1: DSH /dream rejects when desktop .dream.lock is active", async () => {
    const lockPath = path.join(dbDir, ".dream.lock");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ holder: "local-console-dream", pid: 12345, startedAt: Date.now(), updatedAt: Date.now() }),
      "utf8"
    );
    const res = await dreamCmd.handler({ agent: null });
    assert.equal(res.kind, "error");
    assert.match(res.text, /外部 Dream 锁占用|已有一次整合在跑/);
    fs.rmSync(lockPath, { force: true });
  });

  await check("H2: DSH /dream allows stale (>40min) .dream.lock", async () => {
    const lockPath = path.join(dbDir, ".dream.lock");
    const oldAt = Date.now() - 45 * 60 * 1000;
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ holder: "local-console-dream", pid: 12345, startedAt: oldAt, updatedAt: oldAt }),
      "utf8"
    );
    const res = await dreamCmd.handler({ agent: null });
    // Should not be blocked by stale .dream.lock (proceeds to start pipeline)
    assert.equal(res.kind, "success");
    fs.rmSync(lockPath, { force: true });
  });

  await check("H3: recordDreamedHashes preserves desktop topic:* digests alongside md hashes", async () => {
    const idxSrc = fs.readFileSync(path.join(REPO_ROOT, "index.js"), "utf8");
    const m = idxSrc.match(/function recordDreamedHashes\(st0\) \{[\s\S]*?\n\}/);
    assert.ok(m, "recordDreamedHashes must exist in index.js");
    // Execute extracted function with real MEMORY_ROOT & sha256FileText semantics
    const crypto = await import("node:crypto");
    const sha256FileText = (p) => crypto.createHash("sha256").update(fs.readFileSync(p, "utf8"), "utf8").digest("hex");
    const portable = (p) => String(p).replace(/\\/g, "/");
    const fn = new Function("fs", "MEMORY_ROOT", "portable", "sha256FileText", `${m[0]}; return recordDreamedHashes;`);
    const recordFn = fn(fs, mem, portable, sha256FileText);

    const state = {
      dreamed: {
        "topic:T-0560": "sha-desktop-560",
        "topic:T-0812": "sha-desktop-812",
        "sessions/2026-12-01.md": "old-session",
      },
    };
    recordFn(state);
    assert.equal(state.dreamed["topic:T-0560"], "sha-desktop-560");
    assert.equal(state.dreamed["topic:T-0812"], "sha-desktop-812");
    assert.ok(state.dreamed["sessions/2026-12-03.md"], "new session md hash must also be recorded");
  });
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} PASS, ${failed} FAIL`);
process.exit(failed > 0 ? 1 : 0);
