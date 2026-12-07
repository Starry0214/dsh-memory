import {
  resolveHookPaths,
  readMemoryConfig,
  readStdinUtf8,
  isMainModule,
} from "../lib/config.mjs";
import { issueTicket, readActiveLease } from "../lib/auth.mjs";
import { exportViewReadBlock, memoryWriteFileBlock } from "../lib/guards.mjs";
import { recordGateMetric } from "../lib/metrics.mjs";
import * as p25Topics from "../lib/p25-topics.mjs";

const READ_MEMORY_TOOLS = new Set([
  "memory_search",
  "memory_read",
  "memory_topics",
  "memory_export",
  "memory_size_preview",
  "memory_onboard",
  "session_search",
]);

const DREAM_WRITE_TOOLS = new Set([
  "memory_write",
  "memory_dream_patch",
  "memory_split_topic",
  "memory_move_sentences",
  "memory_review_topic",
  "memory_rename_topic",
]);

const NORMAL_WRITE_TOOLS = new Set([
  "memory_note",
  "memory_correct",
  "memory_forget",
]);

const KNOWN_MEMORY_TOOLS = new Set([
  ...READ_MEMORY_TOOLS,
  ...NORMAL_WRITE_TOOLS,
  ...DREAM_WRITE_TOOLS,
]);

const GUARDED_FILE_OR_CMD_TOOLS = new Set([
  "read",
  "read_file",
  "view_file",
  "grep",
  "grep_search",
  "glob",
  "find_by_name",
  "list_dir",
  "write",
  "write_file",
  "write_to_file",
  "edit",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
  "run_command",
  "bash",
  "shell",
]);

export function normalizeMemoryToolName(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  if (KNOWN_MEMORY_TOOLS.has(s)) return s;
  for (const known of KNOWN_MEMORY_TOOLS) {
    if (s.endsWith("_" + known) || s.endsWith(":" + known) || s.endsWith("/" + known)) {
      return known;
    }
  }
  s = s
    .replace(/^(?:mcp__[^_]+__|mcp_[^_]+_)/i, "")
    .replace(/^(?:dsh-memory[_:/-]+)+/i, "");
  return s;
}

export function unwrapMcpToolCall(rawToolName, rawArgs) {
  const outerName = String(rawToolName || "").trim();
  const outerLower = outerName.toLowerCase();
  const outerArgs = rawArgs && typeof rawArgs === "object" ? rawArgs : {};

  if (outerLower !== "call_mcp_tool" && outerLower !== "mcp_tool") {
    return {
      wrapped: false,
      toolName: normalizeMemoryToolName(outerName),
      args: outerArgs,
      outerArgsKey: null,
      wasString: false,
    };
  }

  const innerRawName = String(
    outerArgs.ToolName || outerArgs.toolName || outerArgs.tool_name || ""
  ).trim();
  const outerArgsKey =
    Object.prototype.hasOwnProperty.call(outerArgs, "Arguments")
      ? "Arguments"
      : Object.prototype.hasOwnProperty.call(outerArgs, "arguments")
        ? "arguments"
        : "Arguments";

  const rawInner = outerArgs[outerArgsKey];
  let innerArgs = {};
  let wasString = false;
  if (typeof rawInner === "string") {
    wasString = true;
    try {
      const parsed = rawInner.trim() ? JSON.parse(rawInner) : {};
      innerArgs = parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      innerArgs = {};
    }
  } else if (rawInner && typeof rawInner === "object" && !Array.isArray(rawInner)) {
    innerArgs = rawInner;
  }

  return {
    wrapped: true,
    toolName: normalizeMemoryToolName(innerRawName),
    args: innerArgs,
    outerArgsKey,
    wasString,
  };
}

function allowWithTicket(wrappedInfo, ticket) {
  if (!wrappedInfo.wrapped) {
    return {
      decision: "allow",
      overwrite: { _ctx: ticket },
    };
  }
  const merged = { ...wrappedInfo.args, _ctx: ticket };
  return {
    decision: "allow",
    overwrite: {
      [wrappedInfo.outerArgsKey]: wrappedInfo.wasString ? JSON.stringify(merged) : merged,
    },
  };
}

export function runPreToolUse(input, overrides = {}) {
  try {
    const toolCall = (input && input.toolCall) || {};
    const rawToolName = String(toolCall.name || "");
    const rawArgs = toolCall.args && typeof toolCall.args === "object" ? toolCall.args : {};
    const unwrapped = unwrapMcpToolCall(rawToolName, rawArgs);
    const toolName = unwrapped.toolName;

    // 1. Fast-path: read-only memory tools (or unrelated MCP servers via call_mcp_tool) pass through with zero disk I/O
    if (READ_MEMORY_TOOLS.has(toolName)) {
      return { decision: "allow" };
    }

    const isMemoryWrite = NORMAL_WRITE_TOOLS.has(toolName) || DREAM_WRITE_TOOLS.has(toolName);

    // 2. Fast-path: unrelated non-memory / non-guarded tools pass through with zero disk I/O
    if (
      unwrapped.wrapped && !isMemoryWrite
      || (!unwrapped.wrapped && !isMemoryWrite && !GUARDED_FILE_OR_CMD_TOOLS.has(toolName.toLowerCase()))
    ) {
      return { decision: "allow" };
    }

    const args = unwrapped.args;
    const paths = resolveHookPaths(overrides);

    // 3. Guard file reads/writes & commands; only read .config.json if a memory target matched
    if (!isMemoryWrite) {
      const readHit = exportViewReadBlock(toolName, args, paths.memoryRoot, true);
      if (readHit) {
        const cfg = readMemoryConfig(paths.memoryRoot);
        if (cfg.memoryTopicDbEnabled) {
          recordGateMetric(paths.pluginData, "exportViewBlocked");
          return {
            decision: "deny",
            reason: `EXPORT_VIEW_READONLY: 「${readHit.path}」是导出视图（真源在主题库）；请改用 memory_read 或 memory_search 按主题读取。global.md / index.md 与 _export/** 不受限。`,
          };
        }
      }

      const writeHit = memoryWriteFileBlock(toolName, args, paths.memoryRoot, true);
      if (writeHit) {
        if (writeHit.code === "EXPORT_VIEW_READONLY") {
          const cfg = readMemoryConfig(paths.memoryRoot);
          if (cfg.memoryTopicDbEnabled) {
            recordGateMetric(paths.pluginData, "exportViewBlocked");
            return { decision: "deny", reason: `${writeHit.code}: ${writeHit.reason}` };
          }
        } else {
          recordGateMetric(paths.pluginData, "dbWriteBlocked");
          return { decision: "deny", reason: `${writeHit.code}: ${writeHit.reason}` };
        }
      }

      return { decision: "allow" };
    }

    const convId = String((input && input.conversationId) || "");
    const cwd = String(
      (input && (input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]))) || ""
    );
    const activeLease = readActiveLease(convId, paths.pluginData);
    const isDream = Boolean(activeLease);

    // 4. memory_note / memory_correct / memory_forget
    if (NORMAL_WRITE_TOOLS.has(toolName)) {
      if (toolName === "memory_note" && isDream) {
        return {
          decision: "deny",
          reason: "SUBAGENT_SKIP: Dream 租约会话不写会话笔记（memory_note），请直接整理进长期主题。",
        };
      }
      if (toolName === "memory_note" && (!p25Topics.sid8Of(convId) || !p25Topics.normalizeWorkspace(cwd))) {
        return {
          decision: "deny",
          reason: `NO_SESSION: 无法获取可信 conversationId/cwd（convId=${convId || "empty"}, cwd=${cwd || "empty"}），fail-closed 拒写。`,
        };
      }
      const ticket = issueTicket({
        convId,
        cwd,
        role: isDream ? "dream" : "lead",
        toolName,
        args,
        pluginData: paths.pluginData,
      });
      return allowWithTicket(unwrapped, ticket);
    }

    // 5. Dream-only write tools
    if (DREAM_WRITE_TOOLS.has(toolName)) {
      if (!isDream) {
        const code = toolName === "memory_write" ? "WRITE_DREAM_ONLY" : "DREAM_ONLY";
        recordGateMetric(paths.pluginData, code === "WRITE_DREAM_ONLY" ? "writeDenied" : "dreamDenied");
        return {
          decision: "deny",
          reason: `${code}: ${toolName} 仅限授权的 Dream 租约会话调用；普通会话请改用 memory_note 记会话笔记（由 DSH / Dream 整合提炼）。`,
        };
      }
      const ticket = issueTicket({
        convId,
        cwd,
        role: "dream",
        toolName,
        args,
        pluginData: paths.pluginData,
      });
      return allowWithTicket(unwrapped, ticket);
    }

    return { decision: "allow" };
  } catch (err) {
    return {
      decision: "deny",
      reason: `PRE_TOOL_USE_FAIL_CLOSED: ${err && err.message ? err.message : String(err)}`,
    };
  }
}

if (isMainModule(import.meta.url)) {
  const raw = await readStdinUtf8();
  let input = {};
  try {
    input = raw ? JSON.parse(raw) : {};
  } catch {
    input = {};
  }
  const out = runPreToolUse(input);
  process.stdout.write(JSON.stringify(out));
}
