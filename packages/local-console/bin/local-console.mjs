#!/usr/bin/env node
import { exec } from "node:child_process";
import { createLocalConsoleServer } from "../src/local-server.mjs";

const args = process.argv.slice(2);
const portIdx = args.indexOf("--port");
const port = portIdx >= 0 && args[portIdx + 1] ? Number(args[portIdx + 1]) : undefined;
const shouldOpen = args.includes("--open");

const app = createLocalConsoleServer({ port });
const addr = await app.start();
const url = `http://${addr.host}:${addr.port}/`;
process.stderr.write(`[local-console] DSH Memory 本地控制台已启动：${url}\n`);

if (shouldOpen) {
  const cmd = process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`;
  exec(cmd);
}

let stopping = false;
async function shutdown() {
  if (stopping) return;
  stopping = true;
  await app.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
