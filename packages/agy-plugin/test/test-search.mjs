import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { resolvePaths } from "../lib/config.mjs";
import { openSharedStore } from "../lib/store.mjs";
import { createToolExecutor } from "../lib/tools-core.mjs";
import * as p25Topics from "../lib/p25-topics.mjs";
import {
  topicDbSearchTopics,
  topicDbRenderSearch,
  latestCheckpointSlice,
} from "../lib/search-bm25.mjs";
import {
  capDshOutput,
  entryText,
  runUnifiedSessionSearch,
  DSH_CLI_MAX_CHARS,
} from "../lib/session-search.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function makeTempEnv(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `agy-search-test-${name}-`));
  const dshHome = path.join(root, ".dsh");
  const memoryRoot = path.join(dshHome, "memory");
  const dbPath = path.join(memoryRoot, ".memtopic", "mem.db");
  const pluginData = path.join(root, "plugin-data");
  const agyBrainRoot = path.join(root, "agy-brain");
  const cwd = path.join(root, "workspace", "proj-alpha");

  fs.mkdirSync(path.join(memoryRoot, ".memtopic"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "projects"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "knowledge"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "_export"), { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(agyBrainRoot, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  fs.writeFileSync(path.join(memoryRoot, ".config.json"), JSON.stringify({ memoryTopicDbEnabled: true }), "utf8");
  fs.writeFileSync(path.join(memoryRoot, "global.md"), "# Global\n- test\n", "utf8");
  fs.writeFileSync(path.join(memoryRoot, "index.md"), "# Index\n", "utf8");

  const basePaths = resolvePaths({ dshHome, memoryRoot, dbPath, pluginData, agyBrainRoot });
  return { root, cwd, paths: basePaths };
}

function cleanupEnv(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // Windows file lock delay
  }
}

async function runTest(name, fn) {
  process.stdout.write(`Testing: ${name}... `);
  await fn();
  console.log("PASS");
}

console.log("==================================================");
console.log("Starting test-search.mjs (BM25, SessionSearch, MCP)");
console.log("==================================================");

// ---------------------------------------------------------------------------
// 1. BM25 Parity & Weights
// ---------------------------------------------------------------------------
await runTest("BM25 weights: HEAD_WEIGHT_NAME=3 vs HEAD_WEIGHT_TRIGGER=1", async () => {
  const env = makeTempEnv("bm25-weights");
  try {
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    // Topic A has query token "quantum" in name
    const topA = ctx.store.createTopic({ name: "quantum-algo", triggers: ["misc"], actor: "lead", state: "active" });
    // Topic B has query token "quantum" ONLY in triggers
    const topB = ctx.store.createTopic({ name: "other-topic", triggers: ["quantum"], actor: "lead", state: "active" });

    ctx.store.appendSentence({ topic: topA.id, text: "general sentence without keyword", actor: "lead" });
    ctx.store.appendSentence({ topic: topB.id, text: "general sentence without keyword", actor: "lead" });

    const res = topicDbSearchTopics(ctx.store, "quantum");
    assert.ok(res.hits.length >= 2, "Expected at least 2 hits");
    assert.equal(res.hits[0].topic.id, topA.id, "Name match (x3) must rank higher than trigger-only match (x1)");
    assert.equal(res.hits[1].topic.id, topB.id);

    // Verify score ratio: name weight is 3, trigger weight is 1 -> score of A is ~3x score of B
    const ratio = res.hits[0].score / res.hits[1].score;
    assert.ok(Math.abs(ratio - 3.0) < 0.1, `Score ratio should be ~3.0, got ${ratio}`);

    ctx.close();
  } finally {
    cleanupEnv(env.root);
  }
});

await runTest("BM25 penalty: NOTE_TOPIC_SEARCH_PENALTY=0.6", async () => {
  const env = makeTempEnv("bm25-note-penalty");
  try {
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    // Regular topic
    const regTopic = ctx.store.createTopic({ name: "缓存高可用方案", triggers: ["cache"], actor: "lead", state: "active" });
    ctx.store.appendSentence({ topic: regTopic.id, text: "redis clustering setup with Sentinel", actor: "lead" });

    // Note topic with identical sentence content (seeded via seedTopic to match plugin note creation)
    const noteTopic = ctx.store.seedTopic({ name: "笔记·2026-11-25/deadbeef", triggers: ["deadbeef"], actor: "plugin" });
    ctx.store.appendSentence({ topic: noteTopic.id, text: "redis clustering setup with Sentinel", actor: "plugin" });

    const res = topicDbSearchTopics(ctx.store, "Sentinel");
    assert.equal(res.hits.length, 2);
    assert.equal(res.hits[0].topic.id, regTopic.id, "Regular topic must rank before penalized note topic");
    assert.equal(res.hits[1].topic.id, noteTopic.id);

    const ratio = res.hits[1].score / res.hits[0].score;
    assert.ok(Math.abs(ratio - 0.6) < 0.05, `Note topic score should be ~0.6x regular topic, got ${ratio}`);

    ctx.close();
  } finally {
    cleanupEnv(env.root);
  }
});

await runTest("BM25 filter: archived topics skipped and SEARCH_SCORE_FLOOR=0.15", async () => {
  const env = makeTempEnv("bm25-filters");
  try {
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    // Archived topic with high match
    const arch = ctx.store.seedTopic({ name: "已归档网关方案", triggers: ["旧方案"], actor: "plugin", state: "active" });
    ctx.store.appendSentence({ topic: arch.id, text: "gateway confidential token 12345", actor: "lead" });
    ctx.store.archiveTopic(arch.id, { actor: "lead", reason: "test", pointer: "archived" });

    // Active topic
    const act = ctx.store.createTopic({ name: "实时网关路由", triggers: ["网关路由"], actor: "lead", state: "active" });
    ctx.store.appendSentence({ topic: act.id, text: "gateway live routing configuration", actor: "lead" });

    const res = topicDbSearchTopics(ctx.store, "confidential");
    assert.equal(res.hits.length, 0, "Archived topic must be skipped even on exact match");

    const res2 = topicDbSearchTopics(ctx.store, "routing");
    assert.equal(res2.hits.length, 1);
    assert.equal(res2.hits[0].topic.id, act.id);

    ctx.close();
  } finally {
    cleanupEnv(env.root);
  }
});

await runTest("BM25: ⟪src⟫ tag preserved in search output", async () => {
  const env = makeTempEnv("bm25-src");
  try {
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    const top = ctx.store.createTopic({ name: "billing-service", triggers: ["billing"], actor: "lead", state: "active" });
    ctx.store.appendSentence({
      topic: top.id,
      text: "billing invoice generation uses Stripe API v2024",
      src: "src/billing/invoice.ts:45",
      actor: "lead",
    });

    const rendered = topicDbRenderSearch(ctx.store, "Stripe", { brief: true });
    assert.match(rendered, /⟪src\/billing\/invoice\.ts:45⟫/, "Expected src tag in rendered search output");

    ctx.close();
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// 2. latestCheckpointSlice & D8 Fallback
// ---------------------------------------------------------------------------
await runTest("latestCheckpointSlice: returns P2.5 checkpoint when available", async () => {
  const env = makeTempEnv("cp-p25");
  try {
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    const wsKey = p25Topics.normalizeWorkspace(env.cwd);
    const d8 = ctx.store.createDomain(p25Topics.D8_DOMAIN_NAME, { triggers: ["日记忆"], actor: "lead" });
    const line = ctx.store.seedTopic({ name: p25Topics.lineName(wsKey), triggers: [wsKey], actor: "plugin" });
    ctx.store.linkParent(line.id, d8.id, { actor: "runtime" });

    const cp = ctx.store.seedTopic({ name: p25Topics.sessionTopicName(wsKey, "11223344"), triggers: ["11223344"], actor: "plugin" });
    ctx.store.linkParent(cp.id, line.id, { actor: "runtime" });
    ctx.store.appendSentence({ topic: cp.id, text: "## 本次目标\nP2.5 会话检查点成功保存", actor: "runtime" });

    const res = latestCheckpointSlice(ctx.store, env.cwd, { currentSid8: "99887766" });
    assert.ok(res);
    assert.match(res, /11223344/);
    assert.match(res, /P2\.5 会话检查点成功保存/);

    // Current session is excluded
    const resSelf = latestCheckpointSlice(ctx.store, env.cwd, { currentSid8: "11223344" });
    assert.equal(resSelf, null, "Current session checkpoint must be excluded");

    ctx.close();
  } finally {
    cleanupEnv(env.root);
  }
});

await runTest("latestCheckpointSlice: falls back to D8 daily date topics under 会话检查点 (last 7 days, newest sentence first)", async () => {
  const env = makeTempEnv("cp-d8-fallback");
  try {
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    const d8 = ctx.store.createDomain(p25Topics.D8_DOMAIN_NAME, { triggers: ["日记忆"], actor: "lead" });
    // Legacy line "会话检查点"
    const legacyLine = ctx.store.seedTopic({ name: p25Topics.LEGACY_LINE_NAME, triggers: ["检查点"], actor: "plugin" });
    ctx.store.linkParent(legacyLine.id, d8.id, { actor: "runtime" });

    const now = new Date();
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, "0");
    const dd = String(now.getDate()).padStart(2, "0");
    const today = `${y}-${m}-${dd}`;

    // Create D8 topic for today under 会话检查点
    const dayTopic = ctx.store.seedTopic({ name: today, triggers: [today], actor: "plugin" });
    ctx.store.linkParent(dayTopic.id, legacyLine.id, { actor: "runtime" });

    // Append 3 sentences in chronological order
    ctx.store.appendSentence({ topic: dayTopic.id, text: "第一句（最早）：服务初始化", actor: "runtime" });
    ctx.store.appendSentence({ topic: dayTopic.id, text: "第二句（中间）：排查数据库连接池", actor: "runtime" });
    ctx.store.appendSentence({ topic: dayTopic.id, text: "第三句（最新）：修复并发死锁问题", actor: "runtime" });

    // Note: No P2.5 checkpoint topic exists for env.cwd
    const res = latestCheckpointSlice(ctx.store, env.cwd);
    assert.ok(res, "Expected D8 fallback result");
    assert.match(res, new RegExp(`【最近检查点（${today}）】`));

    // Verify newest sentence first ordering!
    const idx3 = res.indexOf("第三句（最新）：修复并发死锁问题");
    const idx2 = res.indexOf("第二句（中间）：排查数据库连接池");
    const idx1 = res.indexOf("第一句（最早）：服务初始化");

    assert.ok(idx3 >= 0 && idx2 >= 0 && idx1 >= 0, "All sentences must be present");
    assert.ok(idx3 < idx2, "Newest sentence must appear before middle sentence");
    assert.ok(idx2 < idx1, "Middle sentence must appear before earliest sentence");

    ctx.close();
  } finally {
    cleanupEnv(env.root);
  }
});

await runTest("latestCheckpointSlice: D8 topic older than 7 days returns null", async () => {
  const env = makeTempEnv("cp-d8-old");
  try {
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    const d8 = ctx.store.createDomain(p25Topics.D8_DOMAIN_NAME, { triggers: ["日记忆"], actor: "lead" });
    const legacyLine = ctx.store.seedTopic({ name: p25Topics.LEGACY_LINE_NAME, triggers: ["检查点"], actor: "plugin" });
    ctx.store.linkParent(legacyLine.id, d8.id, { actor: "runtime" });

    // 10 days ago
    const oldDate = new Date();
    oldDate.setDate(oldDate.getDate() - 10);
    const dayStr = `${oldDate.getFullYear()}-${String(oldDate.getMonth() + 1).padStart(2, "0")}-${String(oldDate.getDate()).padStart(2, "0")}`;

    const oldTopic = ctx.store.seedTopic({ name: dayStr, triggers: [dayStr], actor: "plugin" });
    ctx.store.linkParent(oldTopic.id, legacyLine.id, { actor: "runtime" });
    ctx.store.appendSentence({ topic: oldTopic.id, text: "十天前的旧记录", actor: "runtime" });

    const res = latestCheckpointSlice(ctx.store, env.cwd);
    assert.equal(res, null, "Topics older than 7 days should not be used as fallback");

    ctx.close();
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// 3. AGY Session Search & Transcripts
// ---------------------------------------------------------------------------
await runTest("session-search: transcript_full.jsonl lookup in show mode on truncated_fields", async () => {
  const env = makeTempEnv("sess-full-lookup");
  try {
    const sid = "a1b2c3d4-5555-6666-7777-888899990000";
    const logDir = path.join(env.paths.agyBrainRoot, sid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });

    // In transcript.jsonl, line 1 is normal, line 2 has truncated_fields: ["content"]
    fs.writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, source: "USER", type: "INPUT", created_at: "2026-11-25T12:00:00Z", content: "请排查网络错误" }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "RESPONSE",
          created_at: "2026-11-25T12:01:00Z",
          content: "诊断结果：... [truncated 5000 bytes] ...",
          truncated_fields: ["content"],
        }),
      ].join("\n"),
      "utf8"
    );

    // In transcript_full.jsonl, line 2 has the FULL unabridged content
    fs.writeFileSync(
      path.join(logDir, "transcript_full.jsonl"),
      [
        JSON.stringify({ step_index: 0, source: "USER", type: "INPUT", created_at: "2026-11-25T12:00:00Z", content: "请排查网络错误" }),
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "RESPONSE",
          created_at: "2026-11-25T12:01:00Z",
          content: "诊断结果：核心网关代理响应正常，关键合同号 SECRET-CONTRACT-XYZ-9988 状态已生效",
        }),
      ].join("\n"),
      "utf8"
    );

    // Run show mode
    const res = runUnifiedSessionSearch(env.paths, {
      action: "show",
      sid,
      step: 1,
      source: "agy",
    });

    assert.match(res, /SECRET-CONTRACT-XYZ-9988/, "Should retrieve untruncated content from transcript_full.jsonl");
    assert.doesNotMatch(res, /\[truncated 5000 bytes\]/);
  } finally {
    cleanupEnv(env.root);
  }
});

await runTest("session-search: indexes content, thinking, tool calls and results cleanly", async () => {
  const env = makeTempEnv("sess-index-payloads");
  try {
    const sid = "b2c3d4e5-1111-2222-3333-444455556666";
    const logDir = path.join(env.paths.agyBrainRoot, sid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });

    fs.writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({
          step_index: 1,
          source: "MODEL",
          type: "RESPONSE",
          created_at: "2026-11-25T10:00:00Z",
          thinking: "deep reasoning about quantum_encryption_key_443",
          tool_calls: [{ name: "check_health", args: { target_host: "gateway.internal.cluster", port: 9443 } }],
        }),
        JSON.stringify({
          step_index: 2,
          source: "MODEL",
          type: "TOOL_RESULT",
          created_at: "2026-11-25T10:01:00Z",
          tool_name: "check_health",
          tool_result: { status: "healthy", latency_ms: 12, auth_token: "AUTH_SECRET_TOKEN_77" },
        }),
      ].join("\n"),
      "utf8"
    );

    // Search thinking
    const r1 = runUnifiedSessionSearch(env.paths, { action: "search", query: "quantum_encryption_key_443", source: "agy" });
    assert.match(r1, /quantum_encryption_key_443/, "Should match inside thinking field");

    // Search tool call args
    const r2 = runUnifiedSessionSearch(env.paths, { action: "search", query: "gateway.internal.cluster", source: "agy" });
    assert.match(r2, /gateway\.internal\.cluster/, "Should match inside tool_calls arguments");

    // Search tool result payload
    const r3 = runUnifiedSessionSearch(env.paths, { action: "search", query: "AUTH_SECRET_TOKEN_77", source: "agy" });
    assert.match(r3, /AUTH_SECRET_TOKEN_77/, "Should match inside tool_result payload");
  } finally {
    cleanupEnv(env.root);
  }
});

await runTest("session-search: capDshOutput caps output to <= 12000 chars with notice", async () => {
  const shortText = "short output from DSH CLI";
  assert.equal(capDshOutput(shortText), shortText);

  const hugeText = "X".repeat(20000);
  const capped = capDshOutput(hugeText, DSH_CLI_MAX_CHARS);
  assert.ok(capped.length <= DSH_CLI_MAX_CHARS + 200);
  assert.ok(capped.startsWith("X".repeat(DSH_CLI_MAX_CHARS)));
  assert.match(capped, /\[注：DSH 输出已超 12000 字上限，已截断/);
});

// ---------------------------------------------------------------------------
// 4. MCP Server: JSON-RPC 2.0 Compliance & Framing Edge Cases
// ---------------------------------------------------------------------------
await runTest("MCP Server: stdio JSON-RPC 2.0 compliance, framing and graceful shutdown", async () => {
  const serverPath = path.join(PLUGIN_ROOT, "mcp", "server.mjs");
  const child = spawn(process.execPath, [serverPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const responses = [];
  let buffer = "";

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    const lines = buffer.split("\n");
    buffer = lines.pop(); // keep trailing incomplete line
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      // MUST be valid JSON
      try {
        const obj = JSON.parse(trimmed);
        responses.push(obj);
      } catch (err) {
        assert.fail(`MCP server emitted non-JSON line to stdout: ${line}`);
      }
    }
  });

  // Helper to wait until at least N responses are received
  const waitForResponses = async (targetCount, timeoutMs = 4000) => {
    const start = Date.now();
    while (responses.length < targetCount) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(`Timeout waiting for ${targetCount} responses, got ${responses.length}`);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  };

  // 1. Send empty line: should NOT emit any output
  child.stdin.write("\n   \n\r\n");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(responses.length, 0, "Empty lines must not emit responses");

  // 2. Send malformed JSON -> -32700 Parse error
  child.stdin.write("{ broken json \n");
  await waitForResponses(1);
  const parseErr = responses[responses.length - 1];
  assert.equal(parseErr.jsonrpc, "2.0");
  assert.equal(parseErr.error.code, -32700);

  // 3. Send non-object JSON -> -32600 Invalid Request
  child.stdin.write("[1, 2, 3]\n");
  await waitForResponses(2);
  const invReq = responses[responses.length - 1];
  assert.equal(invReq.jsonrpc, "2.0");
  assert.equal(invReq.error.code, -32600);

  // 4. Send unknown method -> -32601 Method not found
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 42, method: "nonexistent_tool" }) + "\n");
  await waitForResponses(3);
  const noMethod = responses[responses.length - 1];
  assert.equal(noMethod.jsonrpc, "2.0");
  assert.equal(noMethod.id, 42);
  assert.equal(noMethod.error.code, -32601);

  // 5. Send notification (no id) -> no response expected
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(responses.length, 3, "Notifications must not produce responses");

  // 6. Send initialize
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    }) + "\n"
  );
  await waitForResponses(4);
  const initRes = responses[responses.length - 1];
  assert.equal(initRes.id, 1);
  assert.equal(initRes.result.serverInfo.name, "dsh-memory");

  // 7. Send ping
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
  await waitForResponses(5);
  const pingRes = responses[responses.length - 1];
  assert.equal(pingRes.id, 2);
  assert.deepEqual(pingRes.result, {});

  // 8. Send tools/list
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) + "\n");
  await waitForResponses(6);
  const listRes = responses[responses.length - 1];
  assert.equal(listRes.id, 3);
  assert.ok(Array.isArray(listRes.result.tools));

  // 9. Send tools/call invalid params (missing name) -> -32602
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: {} }) + "\n");
  await waitForResponses(7);
  const toolParamErr = responses[responses.length - 1];
  assert.equal(toolParamErr.id, 4);
  assert.equal(toolParamErr.error.code, -32602);

  // 10. Close stdin -> verify graceful shutdown with exit code 0
  const exitCodePromise = new Promise((resolve) => {
    child.on("exit", (code) => resolve(code));
  });
  child.stdin.end();

  const exitCode = await exitCodePromise;
  assert.equal(exitCode, 0, "Server must exit cleanly with code 0 on stdin close");
});

console.log("\n==================================================");
console.log("ALL SEARCH & TRANSPORT TESTS PASSED SUCCESSFULLY!");
console.log("==================================================");
