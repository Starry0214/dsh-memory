#!/usr/bin/env node
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { createMemoryCore, createLocalStandardAuth, createEnvSearchEnhancers } from "../../memory-core/src/index.mjs";
import { handleMcpRequest } from "../src/mcp-router.mjs";

const home = os.homedir();
const dshHome = process.env.DSH_HOME || path.join(home, ".dsh");
const memoryRoot = process.env.DSH_MEMORY_ROOT || path.join(dshHome, "memory");
const dbPath = process.env.MEMTOPIC_DB || path.join(memoryRoot, ".memtopic", "mem.db");
const memtopicDir = process.env.MEMTOPIC_DIR || "";

function logErr(msg) {
  try {
    process.stderr.write(`[dsh-memory-mcp] ${msg}\n`);
  } catch {}
}

function sendFrame(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + "\n");
  } catch (err) {
    logErr(`sendFrame failed: ${err && err.message}`);
  }
}

const enhancers = createEnvSearchEnhancers(process.env, { memtopicDir });

const core = createMemoryCore({
  dbPath,
  memoryRoot,
  memtopicDir,
  mode: "local",
  authAdapter: createLocalStandardAuth(),
  semanticProvider: enhancers.semanticProvider,
  rerankProvider: enhancers.rerankProvider,
  zeroHitRewriteProvider: enhancers.zeroHitRewriteProvider,
  log: logErr,
});

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    sendFrame({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: `Parse error: ${err.message}` },
    });
    return;
  }

  const resp = await handleMcpRequest(req, {
    core,
    mode: "local",
    callCtx: { cwd: process.cwd() },
  });
  if (resp !== null) {
    sendFrame(resp);
  }
});

let shuttingDown = false;
function gracefulShutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try { core.close(); } catch {}
  process.exit(0);
}

rl.on("close", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);
process.on("uncaughtException", (err) => logErr(`Uncaught exception: ${err && err.stack ? err.stack : err}`));
process.on("unhandledRejection", (reason) => logErr(`Unhandled rejection: ${reason && reason.stack ? reason.stack : reason}`));
