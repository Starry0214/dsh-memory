#!/usr/bin/env node
import { createHttpMemoryServer } from "../src/http-server.mjs";

const app = createHttpMemoryServer();

const addr = await app.start();
process.stderr.write(`[memory-server] listening on http://${addr.host}:${addr.port}\n`);

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  process.stderr.write("[memory-server] shutting down...\n");
  await app.close();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
