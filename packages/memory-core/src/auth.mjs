/**
 * Pluggable authorization adapters for memory-core.
 * Allows DSH (in-process lock), AGY (HMAC _ctx tickets), local MCP, and Cloud HTTP (Token)
 * to share the exact same tool execution pipeline without coupling.
 */

export const DREAM_ONLY_TOOLS = new Set([
  "memory_write",
  "memory_dream_patch",
  "memory_split_topic",
  "memory_move_sentences",
  "memory_review_topic",
  "memory_rename_topic",
]);

export const WRITE_TOOLS = new Set([
  "memory_note",
  "memory_correct",
  "memory_forget",
  ...DREAM_ONLY_TOOLS,
]);

/**
 * Local standard MCP adapter (e.g. Claude Code / Cursor / Codex via stdio).
 * Allows reads, memory_note, memory_correct, memory_forget; blocks Dream-only mutations.
 */
export function createLocalStandardAuth() {
  return {
    mode: "local",
    async authorize({ toolName }) {
      if (DREAM_ONLY_TOOLS.has(toolName)) {
        return {
          allowed: false,
          code: toolName === "memory_write" ? "WRITE_DREAM_ONLY" : "DREAM_ONLY",
          message: `工具 ${toolName} 仅限持有 Dream 租约的会话调用；普通会话请使用 memory_note 暂存笔记。`,
        };
      }
      return { allowed: true, actor: "local-mcp", role: "standard" };
    },
  };
}

/**
 * Cloud HTTP adapter bound to a verified Bearer Token.
 * - role "readonly": read-only tools only
 * - role "cloud_agent": read-only tools + cloud inbox append (memory_note / correct / forget proposals)
 * Dream-only tools are always rejected on cloud nodes.
 */
export function createCloudAuth({ role = "cloud_agent", client = "cloud", tokenId = "" } = {}) {
  return {
    mode: "cloud",
    role,
    client,
    tokenId,
    async authorize({ toolName }) {
      if (DREAM_ONLY_TOOLS.has(toolName)) {
        return {
          allowed: false,
          code: "CLOUD_DREAM_DISABLED",
          message: `云端节点禁止执行 ${toolName}（仅限本机主库 Dream 会话执行）。`,
        };
      }
      if (WRITE_TOOLS.has(toolName)) {
        if (role !== "cloud_agent") {
          return {
            allowed: false,
            code: "CLOUD_READONLY_TOKEN",
            message: `当前云端 Token 角色 (${role}) 仅允许只读操作，禁止调用 ${toolName}。`,
          };
        }
        return {
          allowed: true,
          actor: `cloud:${client}`,
          role,
          origin: "cloud",
          client,
          tokenId,
          routeToInbox: true,
        };
      }
      return {
        allowed: true,
        actor: `cloud:${client}`,
        role,
        origin: "cloud",
        client,
        tokenId,
      };
    },
  };
}

/**
 * Host-delegated adapter (for DSH in-process Dream state or AGY HMAC ticket + lease).
 * `checkDream` returns `{ allowed: boolean, code?, message?, actor?, convId?, cwd? }`.
 */
export function createHostAuth(checkFn) {
  if (typeof checkFn !== "function") {
    throw new Error("createHostAuth requires a checkFn");
  }
  return {
    mode: "local",
    async authorize(req) {
      return await checkFn(req);
    },
  };
}
