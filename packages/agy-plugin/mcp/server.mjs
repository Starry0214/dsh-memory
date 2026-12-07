import readline from "node:readline";
import path from "node:path";
import { resolvePaths, rotateLog } from "../lib/config.mjs";
import { TOOL_DEFINITIONS, createToolExecutor } from "../lib/tools-core.mjs";

const paths = resolvePaths();
const logFile = path.join(paths.pluginData, "mcp-server.log");

function logErr(msg) {
  try {
    rotateLog(logFile, msg);
  } catch {}
  try {
    process.stderr.write(`[agy-dsh-memory] ${msg}\n`);
  } catch {}
}

function sendFrame(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + "\n");
  } catch (err) {
    logErr(`sendFrame failed: ${err && err.message}`);
  }
}

const executor = createToolExecutor(paths, { log: logErr });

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

  if (!req || typeof req !== "object" || Array.isArray(req)) {
    sendFrame({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: expected a JSON object" },
    });
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
  const id = hasId ? req.id : null;
  const method = req.method;

  // JSON-RPC notifications have no id and expect no response
  if (!hasId) {
    return;
  }

  if (typeof method !== "string") {
    sendFrame({
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request: method must be a string" },
    });
    return;
  }

  try {
    if (method === "initialize") {
      const reqVer = req.params && req.params.protocolVersion;
      const protocolVersion =
        reqVer === "2025-03-26" || reqVer === "2024-11-05" ? reqVer : "2024-11-05";
      sendFrame({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: "dsh-memory", version: "1.0.0" },
        },
      });
      return;
    }

    if (method === "ping") {
      sendFrame({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      sendFrame({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOL_DEFINITIONS },
      });
      return;
    }

    if (method === "tools/call") {
      const name = req.params && req.params.name;
      const args = (req.params && req.params.arguments) || {};
      if (!name || typeof name !== "string") {
        sendFrame({
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: name is required and must be a string" },
        });
        return;
      }
      const out = await executor.callTool(name, args);
      sendFrame({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: String(out.text ?? "") }],
          isError: Boolean(out.isError),
        },
      });
      return;
    }

    sendFrame({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    logErr(`RPC error (${method}): ${err && err.stack ? err.stack : err}`);
    sendFrame({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: String((err && err.message) || err) },
    });
  }
});

let isShuttingDown = false;
function gracefulShutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  try {
    executor.close();
  } catch (err) {
    logErr(`Shutdown error: ${err && err.message}`);
  }
  process.exit(0);
}

rl.on("close", gracefulShutdown);
process.on("SIGINT", gracefulShutdown);
process.on("SIGTERM", gracefulShutdown);
process.on("uncaughtException", (err) => {
  logErr(`Uncaught exception: ${err && err.stack ? err.stack : err}`);
});
process.on("unhandledRejection", (reason) => {
  logErr(`Unhandled rejection: ${reason && reason.stack ? reason.stack : reason}`);
});
