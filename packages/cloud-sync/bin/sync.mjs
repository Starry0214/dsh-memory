#!/usr/bin/env node
import fs from "node:fs";
import { resolveSyncConfig, runSyncOnce } from "../src/sync-runner.mjs";

const args = process.argv.slice(2);
const cmd = args[0] || "run-once";
const forcePush = args.includes("--force");
const intervalIdx = args.indexOf("--interval");
const intervalSec =
  intervalIdx >= 0 && args[intervalIdx + 1]
    ? Math.max(30, Number(args[intervalIdx + 1]) || 900)
    : Number(process.env.MEMORY_SYNC_INTERVAL_SEC || 900);

function log(msg) {
  process.stderr.write(`[cloud-sync] ${new Date().toISOString()} ${msg}\n`);
}

if (cmd === "status") {
  const cfg = resolveSyncConfig();
  let state = null;
  try {
    if (fs.existsSync(cfg.statePath)) state = JSON.parse(fs.readFileSync(cfg.statePath, "utf8"));
  } catch {}
  console.log(
    JSON.stringify(
      {
        cloudUrl: cfg.cloudUrl || "(not set)",
        hasSyncToken: Boolean(cfg.syncToken),
        dbPath: cfg.dbPath,
        dbExists: fs.existsSync(cfg.dbPath),
        state,
      },
      null,
      2
    )
  );
  process.exit(0);
}

async function execCycle(mode) {
  const res = await runSyncOnce({
    pullOnly: mode === "pull",
    pushOnly: mode === "push",
    forcePush,
  });
  console.log(JSON.stringify(res, null, 2));
}

if (cmd === "run-once" || cmd === "pull" || cmd === "push") {
  try {
    await execCycle(cmd);
  } catch (err) {
    log(`ERROR: ${err && err.message ? err.message : err}`);
    process.exit(1);
  }
  process.exit(0);
}

if (cmd === "watch") {
  log(`starting watch mode (interval=${intervalSec}s)`);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const res = await runSyncOnce();
      log(
        `sync ok: pull(fetched=${res.pull?.fetched ?? 0}, inserted=${res.pull?.inserted ?? 0}, acked=${res.pull?.acked ?? 0}) ` +
          `push(skipped=${Boolean(res.push?.skipped)}, gzipBytes=${res.push?.gzipBytes ?? 0})`
      );
    } catch (err) {
      log(`sync failed (local DB untouched): ${err && err.message ? err.message : err}`);
    } finally {
      running = false;
    }
  };

  await tick();
  const timer = setInterval(tick, intervalSec * 1000);
  const stop = () => {
    clearInterval(timer);
    log("stopped");
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
} else {
  console.error("Usage: memory-cloud-sync <run-once|pull|push|watch|status> [--force] [--interval <sec>]");
  process.exit(2);
}
