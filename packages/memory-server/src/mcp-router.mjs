import { DREAM_ONLY_TOOLS, TOOL_DEFINITIONS } from "../../memory-core/src/index.mjs";

const SERVER_INFO = Object.freeze({
  name: "dsh-memory",
  version: "5.1.0",
});

/**
 * Shared JSON-RPC 2.0 MCP handler used by both stdio and Streamable HTTP transports.
 */
export async function handleMcpRequest(req, { core, mode = "local", callCtx = {} }) {
  if (!req || typeof req !== "object" || Array.isArray(req)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request: expected a JSON object" },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(req, "id") && req.id !== undefined;
  const id = hasId ? req.id : null;
  const method = req.method;

  // Notifications have no id and require no response
  if (!hasId) return null;

  if (typeof method !== "string") {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid Request: method must be a string" },
    };
  }

  try {
    if (method === "initialize") {
      const reqVer = req.params && req.params.protocolVersion;
      const protocolVersion =
        reqVer === "2025-03-26" || reqVer === "2024-11-05" ? reqVer : "2024-11-05";
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      const tools =
        mode === "cloud"
          ? TOOL_DEFINITIONS.filter((t) => !DREAM_ONLY_TOOLS.has(t.name) && t.name !== "session_search")
          : TOOL_DEFINITIONS;
      return {
        jsonrpc: "2.0",
        id,
        result: { tools },
      };
    }

    if (method === "tools/call") {
      const name = req.params && req.params.name;
      const args = (req.params && req.params.arguments) || {};
      if (!name || typeof name !== "string") {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: "Invalid params: name is required and must be a string" },
        };
      }
      const out = await core.callTool(name, args, callCtx);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: String((out && out.text) ?? "") }],
          isError: Boolean(out && out.isError),
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: String((err && err.message) || err) },
    };
  }
}
