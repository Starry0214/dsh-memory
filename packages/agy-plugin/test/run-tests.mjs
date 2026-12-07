import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { resolvePaths } from "../lib/config.mjs";
import { openSharedStore } from "../lib/store.mjs";
import { grantLease, revokeLease, dreamLockPath } from "../lib/auth.mjs";
import { createToolExecutor, TOOL_DEFINITIONS } from "../lib/tools-core.mjs";
import { runSessionStart } from "../hooks/session-start.mjs";
import { runPreToolUse } from "../hooks/pre-tool-use.mjs";
import { runPostToolUse } from "../hooks/post-tool-use.mjs";
import { runPreInvocation } from "../hooks/pre-invocation.mjs";
import * as p25Topics from "../lib/p25-topics.mjs";
import { topicDbTokens } from "../lib/search-bm25.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function makeTempEnv(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `agy-mem-test-${name}-`));
  const dshHome = path.join(root, ".dsh");
  const memoryRoot = path.join(dshHome, "memory");
  const dbPath = path.join(memoryRoot, ".memtopic", "mem.db");
  const pluginData = path.join(root, "plugin-data");
  const agyBrainRoot = path.join(root, "agy-brain");
  const cwd = path.join(root, "workspace", "my-proj");

  fs.mkdirSync(path.join(memoryRoot, ".memtopic"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "projects"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "knowledge"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "_export"), { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(agyBrainRoot, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  fs.writeFileSync(path.join(memoryRoot, ".config.json"), JSON.stringify({ memoryTopicDbEnabled: true }), "utf8");
  fs.writeFileSync(
    path.join(memoryRoot, "global.md"),
    "# Global\n<!-- updated: 2026-11-25 -->\n最后更新：2026-11-25\n- 用户偏好：严格验证再汇报\n",
    "utf8"
  );
  fs.writeFileSync(path.join(memoryRoot, "index.md"), "# Index\n- 核心项目索引\n", "utf8");

  const basePaths = resolvePaths({ dshHome, memoryRoot, dbPath, pluginData, agyBrainRoot });
  return { root, cwd, paths: basePaths };
}

function cleanupEnv(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // ignore Windows file-handle cleanup lag
  }
}

async function seedBaseDb(paths, cwd) {
  const ctx = await openSharedStore(paths, { createIfMissing: true });
  ctx.backend.setMeta("schema_version", "1");

  const dom = ctx.store.createDomain("工程域", { triggers: ["工程"], actor: "lead" });
  const proj = ctx.store.createTopic({ name: "核心平台项目", triggers: ["平台", "网关"], actor: "lead", state: "active" });
  ctx.store.linkParent(proj.id, dom.id, { actor: "lead" });
  ctx.store.setLevel(proj.id, "project", { actor: "lead" });

  const det = ctx.store.createTopic({ name: "网关超时排查", triggers: ["超时", "nginx"], actor: "lead", state: "active" });
  ctx.store.linkParent(det.id, proj.id, { actor: "lead" });
  ctx.store.appendSentence({ topic: det.id, text: "网关 504 超时需调大 proxy_read_timeout 到 120s", actor: "lead" });

  const arch = ctx.store.createTopic({ name: "已归档旧方案", triggers: ["旧方案"], actor: "lead", state: "active" });
  ctx.store.appendSentence({ topic: arch.id, text: "旧方案包含 secret_arch_token_991", actor: "lead" });
  ctx.store.archiveTopic(arch.id, { actor: "lead", reason: "test-archive", pointer: "archived" });

  // D8 domain + P2.5 session checkpoint
  const d8 = ctx.store.createDomain(p25Topics.D8_DOMAIN_NAME, { triggers: ["日记忆"], actor: "lead" });
  const wsKey = p25Topics.normalizeWorkspace(cwd);
  const cpLine = ctx.store.seedTopic({ name: p25Topics.lineName(wsKey), triggers: [wsKey], actor: "plugin" });
  ctx.store.linkParent(cpLine.id, d8.id, { actor: "runtime" });
  ctx.store.setLevel(cpLine.id, "project", { actor: "runtime" });
  ctx.store.setState(cpLine.id, "active", { actor: "runtime" });

  const cpTopic = ctx.store.seedTopic({ name: p25Topics.sessionTopicName(wsKey, "deadbeef"), triggers: ["deadbeef"], actor: "plugin" });
  ctx.store.linkParent(cpTopic.id, cpLine.id, { actor: "runtime" });
  ctx.store.setState(cpTopic.id, "active", { actor: "runtime" });
  ctx.store.appendSentence({
    topic: cpTopic.id,
    text: p25Topics.buildCheckpointHeader({ compactionId: "aa11bb22", sessionId: "deadbeef-0000-0000-0000-000000000000", cwd }) + "\n\n## 本次目标\n完成测试基座",
    actor: "runtime",
  });

  // needs_review topic
  const nr = ctx.store.seedTopic({ name: "待审近重复主题", triggers: ["待审"], actor: "plugin" });
  ctx.store.setState(nr.id, "needs_review", { actor: "runtime" });
  ctx.store.appendSentence({ topic: nr.id, text: "待审唯一句子 alpha-1", actor: "runtime" });

  // Oversized topic (>9000 for main/project? Or >40000 for detail; let's make a project topic >9000)
  const bigProj = ctx.store.createTopic({ name: "超限测试项目", triggers: ["超限"], actor: "lead", state: "active" });
  ctx.store.linkParent(bigProj.id, dom.id, { actor: "lead" });
  ctx.store.setLevel(bigProj.id, "project", { actor: "lead" });
  for (let i = 0; i < 8; i++) {
    ctx.store.appendSentence({ topic: bigProj.id, text: `超限段落${i}: ` + "A".repeat(1600), actor: "lead" });
  }

  ctx.close();
  return { detId: det.id, archId: arch.id, cpTopicId: cpTopic.id, d8Id: d8.id, nrId: nr.id, bigProjId: bigProj.id, projId: proj.id };
}

async function runGroup(title, fn) {
  process.stdout.write(`Running ${title}... `);
  await fn();
  console.log("PASS");
}

// ---------------------------------------------------------------------------
// Group 1: Permission matrix, anti-spoofing, Dream lease & .dream.lock
// ---------------------------------------------------------------------------
await runGroup("1. Permission matrix & anti-spoofing", async () => {
  const env = makeTempEnv("perm");
  try {
    const ids = await seedBaseDb(env.paths, env.cwd);
    const exec = createToolExecutor(env.paths);
    const convA = "a1b2c3d4-1111-2222-3333-444455556666";

    // Normal session PreToolUse denies Dream-only tools (including double-prefixed AGY MCP names)
    for (const tool of ["memory_write", "memory_dream_patch", "memory_split_topic", "memory_review_topic", "memory_rename_topic"]) {
      for (const rawName of [`mcp_dsh-memory_${tool}`, `mcp_dsh-memory_dsh-memory_${tool}`]) {
        const pre = runPreToolUse(
          { conversationId: convA, cwd: env.cwd, toolCall: { name: rawName, args: { topic: ids.detId } } },
          env.paths
        );
        assert.equal(pre.decision, "deny", `${rawName} must be denied in normal session`);
        assert.match(pre.reason, /WRITE_DREAM_ONLY|DREAM_ONLY/);
      }
    }

    // Direct MCP call without _ctx or with fake/tampered/replayed _ctx is rejected
    const noCtx = JSON.parse((await exec.callTool("memory_note", { text: "hello" })).text);
    assert.equal(noCtx.ok, false);
    assert.equal(noCtx.code, "AUTH_REQUIRED");

    const fakeCtx = JSON.parse((await exec.callTool("memory_write", { topic: ids.detId, op: "append", text: "x", _ctx: "bad.token" })).text);
    assert.equal(fakeCtx.ok, false);
    assert.equal(fakeCtx.code, "AUTH_INVALID");

    // Issue real ticket for memory_note, then tamper args -> AUTH_ARGS_MISMATCH
    const noteArgs = { text: "real note text", kind: "literal" };
    const preNote = runPreToolUse(
      { conversationId: convA, cwd: env.cwd, toolCall: { name: "memory_note", args: noteArgs } },
      env.paths
    );
    assert.equal(preNote.decision, "allow");
    assert.ok(preNote.overwrite && preNote.overwrite._ctx);

    const tampered = JSON.parse(
      (await exec.callTool("memory_note", { text: "tampered text", kind: "literal", _ctx: preNote.overwrite._ctx })).text
    );
    assert.equal(tampered.ok, false);
    assert.equal(tampered.code, "AUTH_ARGS_MISMATCH");

    // Replaying the same ticket (even with original args) must fail -> AUTH_REPLAY
    const replay = JSON.parse((await exec.callTool("memory_note", { ...noteArgs, _ctx: preNote.overwrite._ctx })).text);
    assert.equal(replay.ok, false);
    assert.equal(replay.code, "AUTH_REPLAY");

    // Foreign .dream.lock blocks grantLease
    const lockFile = dreamLockPath(env.paths.dbPath);
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ host: "dsh", pid: process.pid, conversationId: "dsh-other", startedAt: Date.now(), expiresAt: Date.now() + 600_000 }),
      "utf8"
    );
    const lockedRes = grantLease({ convId: convA, pluginData: env.paths.pluginData, dbPath: env.paths.dbPath });
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.code, "DREAM_LOCKED");
    fs.unlinkSync(lockFile);

    // Grant Dream lease to convA
    const granted = grantLease({ convId: convA, ttlMin: 30, pluginData: env.paths.pluginData, dbPath: env.paths.dbPath });
    assert.equal(granted.ok, true);

    // Under Dream lease, memory_note is blocked (SUBAGENT_SKIP)
    const noteUnderDream = runPreToolUse(
      { conversationId: convA, cwd: env.cwd, toolCall: { name: "memory_note", args: { text: "x" } } },
      env.paths
    );
    assert.equal(noteUnderDream.decision, "deny");
    assert.match(noteUnderDream.reason, /SUBAGENT_SKIP/);

    // Helper to execute via PreToolUse -> MCP
    const callViaHook = async (toolName, args) => {
      const pre = runPreToolUse({ conversationId: convA, cwd: env.cwd, toolCall: { name: toolName, args } }, env.paths);
      assert.equal(pre.decision, "allow", `PreToolUse denied ${toolName}: ${pre.reason}`);
      const res = await exec.callTool(toolName, { ...args, ...(pre.overwrite || {}) });
      return JSON.parse(res.text);
    };

    // memory_write works under Dream, but guards P2.5 / archived / D8
    const wOk = await callViaHook("memory_write", { topic: ids.detId, op: "append", text: "Dream 提炼的一条结论" });
    assert.equal(wOk.ok, true);
    const wP25 = await callViaHook("memory_write", { topic: ids.cpTopicId, op: "append", text: "bad" });
    assert.equal(wP25.code, "P25_SESSION_TOPIC");
    const wArch = await callViaHook("memory_write", { topic: ids.archId, op: "append", text: "bad" });
    assert.equal(wArch.code, "ARCHIVED_READONLY");

    // memory_dream_patch guards: export view readonly & D8 readonly
    const pExp = await callViaHook("memory_dream_patch", {
      patches: [{ file: "projects/foo.md", action: "append", content: "x" }],
    });
    assert.equal(pExp.error, "EXPORT_VIEW_READONLY");

    const pD8 = await callViaHook("memory_dream_patch", {
      patches: [{ topic: ids.d8Id, action: "append", content: "x" }],
    });
    assert.equal(pD8.error, "DAILY_MEMORY_READONLY");

    // memory_dream_patch topic write works
    const pOk = await callViaHook("memory_dream_patch", {
      patches: [{ topic: ids.detId, action: "append", content: "Dream patch 追加内容" }],
    });
    assert.equal(pOk.ok, true);
    assert.equal(pOk.wrote, 1);

    // memory_split_topic limit = 2
    const s1 = await callViaHook("memory_split_topic", {
      topic: ids.bigProjId,
      name: "超限拆分段1",
      sentence_texts: [`超限段落0: ` + "A".repeat(1600)],
    });
    assert.equal(s1.ok, true);
    const s2 = await callViaHook("memory_split_topic", {
      topic: ids.bigProjId,
      name: "超限拆分段2",
      sentence_texts: [`超限段落1: ` + "A".repeat(1600)],
    });
    assert.equal(s2.ok, true);
    const s3 = await callViaHook("memory_split_topic", {
      topic: ids.bigProjId,
      name: "超限拆分段3",
      sentence_texts: [`超限段落2: ` + "A".repeat(1600)],
    });
    assert.equal(s3.code, "ROUND_LIMIT");

    // memory_review_topic works
    const rv = await callViaHook("memory_review_topic", { topic: ids.nrId, verdict: "keep", note: "unique" });
    assert.equal(rv.ok, true);
    assert.equal(rv.state, "active");

    // memory_rename_topic protects system topics and enforces limit 3
    const rnSys = await callViaHook("memory_rename_topic", { topic: ids.cpTopicId, new_name: "新名字" });
    assert.equal(rnSys.code, "SYSTEM_TOPIC_READONLY");
    for (let k = 1; k <= 3; k++) {
      const rn = await callViaHook("memory_rename_topic", { topic: ids.detId, new_name: `网关超时排查v${k}` });
      assert.equal(rn.ok, true);
    }
    const rn4 = await callViaHook("memory_rename_topic", { topic: ids.detId, new_name: "网关超时排查v4" });
    assert.equal(rn4.code, "RENAME_RATE_LIMITED");

    revokeLease({ pluginData: env.paths.pluginData, dbPath: env.paths.dbPath });
    assert.equal(fs.existsSync(lockFile), false);
    exec.close();
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// Group 2: memory_note naming, dedup, >2000 limit, archived revive
// ---------------------------------------------------------------------------
await runGroup("2. memory_note naming, dedup & archived revive", async () => {
  const env = makeTempEnv("note");
  try {
    await seedBaseDb(env.paths, env.cwd);
    const exec = createToolExecutor(env.paths);
    const conv = "12345678-aaaa-bbbb-cccc-ddddeeeeffff";

    const runNote = async (args) => {
      const pre = runPreToolUse({ conversationId: conv, cwd: env.cwd, toolCall: { name: "memory_note", args } }, env.paths);
      assert.equal(pre.decision, "allow");
      return JSON.parse((await exec.callTool("memory_note", { ...args, ...pre.overwrite })).text);
    };

    const r1 = await runNote({ text: "端口=53592，勿改动", kind: "literal" });
    assert.equal(r1.ok, true);
    assert.equal(r1.created, true);
    assert.equal(r1.topicName, `笔记·${p25Topics.normalizeWorkspace(env.cwd)}/12345678`);

    // Duplicate skipped
    const rDup = await runNote({ text: "端口=53592，勿改动", kind: "literal" });
    assert.equal(rDup.ok, true);
    assert.equal(rDup.duplicate, true);

    // >2000 chars rejected
    const rLong = await runNote({ text: "X".repeat(2001) });
    assert.equal(rLong.ok, false);
    assert.equal(rLong.code, "TOO_LONG");

    // Archive note topic manually, then write again -> auto revive!
    const storeCtx = await openSharedStore(env.paths);
    storeCtx.store.archiveTopic(r1.topicId, { actor: "lead", reason: "test-30d" });
    assert.equal(storeCtx.store.stateOf(r1.topicId), "archived");
    storeCtx.close();

    const r2 = await runNote({ text: "第二条有效笔记", kind: "quote" });
    assert.equal(r2.ok, true);
    assert.equal(r2.total, 2);

    const storeCtx2 = await openSharedStore(env.paths);
    assert.equal(storeCtx2.store.stateOf(r1.topicId), "active");
    storeCtx2.close();
    exec.close();
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// Group 3: PreToolUse export-view read & write guards
// ---------------------------------------------------------------------------
await runGroup("3. PreToolUse export-view & .memtopic file guards", async () => {
  const env = makeTempEnv("fileguard");
  try {
    const conv = "abcdef01-1111-2222-3333-444455556666";
    const mr = env.paths.memoryRoot;

    // Blocked reads
    for (const [tool, args] of [
      ["read_file", { Path: path.join(mr, "projects", "a.md") }],
      ["view_file", { AbsolutePath: path.join(mr, "knowledge", "b.md") }],
      ["grep_search", { SearchPath: path.join(mr, "projects") }],
      ["find_by_name", { SearchDirectory: path.join(mr, "knowledge") }],
    ]) {
      const r = runPreToolUse({ conversationId: conv, cwd: env.cwd, toolCall: { name: tool, args } }, env.paths);
      assert.equal(r.decision, "deny", `${tool} should block export-view`);
      assert.match(r.reason, /EXPORT_VIEW_READONLY/);
    }

    // Allowed reads
    for (const [tool, args] of [
      ["read_file", { Path: path.join(mr, "global.md") }],
      ["read_file", { Path: path.join(mr, "index.md") }],
      ["read_file", { Path: path.join(mr, "_export", "2026-11-25", "snap.md") }],
      ["read_file", { Path: path.join(mr, "sessions", "2026-11-25.md") }],
    ]) {
      const r = runPreToolUse({ conversationId: conv, cwd: env.cwd, toolCall: { name: tool, args } }, env.paths);
      assert.equal(r.decision, "allow", `${tool} should allow ${args.Path}`);
    }

    // Blocked writes
    for (const [tool, args] of [
      ["write_file", { Path: path.join(mr, ".memtopic", "mem.db") }],
      ["edit_file", { Path: path.join(mr, "projects", "a.md") }],
      ["replace_file_content", { TargetFile: path.join(mr, "knowledge", "b.md") }],
      ["run_command", { CommandLine: `sqlite3 "${path.join(mr, ".memtopic", "mem.db")}" "DELETE FROM topics;"` }],
    ]) {
      const r = runPreToolUse({ conversationId: conv, cwd: env.cwd, toolCall: { name: tool, args } }, env.paths);
      assert.equal(r.decision, "deny", `${tool} should block direct write`);
    }

    // Allowed writes to global.md / index.md and dream-lease.mjs
    assert.equal(
      runPreToolUse({ conversationId: conv, cwd: env.cwd, toolCall: { name: "edit_file", args: { Path: path.join(mr, "global.md") } } }, env.paths).decision,
      "allow"
    );
    assert.equal(
      runPreToolUse({ conversationId: conv, cwd: env.cwd, toolCall: { name: "run_command", args: { CommandLine: "node tools/dream-lease.mjs status --db mem.db" } } }, env.paths).decision,
      "allow"
    );
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// Group 4: BM25 search ranking, hierarchy, SessionStart read-only injection
// ---------------------------------------------------------------------------
await runGroup("4. BM25 ranking, hierarchy & SessionStart injection", async () => {
  const env = makeTempEnv("bm25");
  try {
    const ids = await seedBaseDb(env.paths, env.cwd);
    const exec = createToolExecutor(env.paths);
    const conv = "fedcba98-1111-2222-3333-444455556666";

    // Add a note topic mentioning the same rare token "proxy_read_timeout"
    const pre = runPreToolUse({ conversationId: conv, cwd: env.cwd, toolCall: { name: "memory_note", args: { text: "proxy_read_timeout 也出现在笔记里" } } }, env.paths);
    await exec.callTool("memory_note", { text: "proxy_read_timeout 也出现在笔记里", ...pre.overwrite });

    // Search "网关 超时": formal topic (detId) has name match (weight 3) and no 0.6 penalty -> #1
    const sBrief = (await exec.callTool("memory_search", { query: "proxy_read_timeout" })).text;
    assert.match(sBrief, new RegExp(`\\[${ids.detId}\\]`));
    const detPos = sBrief.indexOf(`[${ids.detId}]`);
    const notePos = sBrief.indexOf("笔记·");
    assert.ok(detPos >= 0 && (notePos === -1 || detPos < notePos), "Formal topic must rank ahead of note topic");

    // Archived topic excluded from memory_search, readable via memory_read
    const sArch = (await exec.callTool("memory_search", { query: "secret_arch_token_991" })).text;
    assert.match(sArch, /未找到匹配/);
    const rArch = (await exec.callTool("memory_read", { topic: ids.archId })).text;
    assert.match(rArch, /secret_arch_token_991/);

    // memory_topics 3-level hierarchy
    const topicsView = (await exec.callTool("memory_topics", {})).text;
    assert.match(topicsView, /\[域 → 项目线\]/);
    assert.match(topicsView, /工程域/);
    assert.match(topicsView, /核心平台项目/);

    // SessionStart injection strips timestamp lines and stays read-only
    const ss = await runSessionStart({ conversationId: conv, cwd: env.cwd }, env.paths);
    const injected = ss.injectSteps[0].systemMessage.systemMessage;
    assert.match(injected, /严格验证再汇报/);
    assert.doesNotMatch(injected, /最后更新：2026-11-25/);
    assert.match(injected, /主题注册表/);
    assert.match(injected, /最近检查点/);
    assert.match(injected, /待裁决\(needs_review\) 1 个/);

    exec.close();
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// Group 5: PostToolUse B/C error-loop reminders & PreInvocation injection
// ---------------------------------------------------------------------------
await runGroup("5. PostToolUse B/C reminders & PreInvocation", async () => {
  const env = makeTempEnv("hooks");
  try {
    const conv = "55667788-1111-2222-3333-444455556666";
    const errPayload = { conversationId: conv, toolCall: { name: "run_command" }, error: "ECONNREFUSED 127.0.0.1:9999" };

    // 1st error -> nothing queued
    runPostToolUse(errPayload, env.paths);
    assert.deepEqual(await runPreInvocation({ conversationId: conv, invocationNum: 2 }, env.paths), {});

    // 2nd error -> B-tier reminder queued & drained
    runPostToolUse(errPayload, env.paths);
    const p2 = await runPreInvocation({ conversationId: conv, invocationNum: 3 }, env.paths);
    assert.equal(p2.injectSteps.length, 1);
    assert.match(p2.injectSteps[0].systemMessage.systemMessage, /工具报错重复出现/);

    // 3rd error -> C-tier reminder queued & drained
    runPostToolUse(errPayload, env.paths);
    const p3 = await runPreInvocation({ conversationId: conv, invocationNum: 4 }, env.paths);
    assert.equal(p3.injectSteps.length, 1);
    assert.match(p3.injectSteps[0].systemMessage.systemMessage, /连续出现 3 次/);

    // 15th invocation -> 1-line note reminder (idempotent)
    const p15 = await runPreInvocation({ conversationId: conv, invocationNum: 15 }, env.paths);
    assert.equal(p15.injectSteps.length, 1);
    assert.match(p15.injectSteps[0].systemMessage.systemMessage, /memory_note/);
    assert.deepEqual(await runPreInvocation({ conversationId: conv, invocationNum: 15 }, env.paths), {});
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// Group 6: session_search against mock AGY transcript.jsonl
// ---------------------------------------------------------------------------
await runGroup("6. session_search (AGY transcript.jsonl)", async () => {
  const env = makeTempEnv("sesssearch");
  try {
    const sid = "99887766-1111-2222-3333-444455556666";
    const logDir = path.join(env.paths.agyBrainRoot, sid, ".system_generated", "logs");
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(
      path.join(logDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", created_at: "2026-11-25T10:00:00Z", content: "请核对合同号 HT-2026-88421" }),
        JSON.stringify({ step_index: 1, source: "MODEL", type: "RESPONSE", created_at: "2026-11-25T10:01:00Z", content: "已核对完毕，端口 54321" }),
      ].join("\n"),
      "utf8"
    );

    const exec = createToolExecutor(env.paths);
    const sRes = (await exec.callTool("session_search", { query: "HT-2026-88421", source: "agy" })).text;
    assert.match(sRes, /HT-2026-88421/);
    assert.match(sRes, /sid8=99887766/);

    const showRes = (await exec.callTool("session_search", { action: "show", sid: "99887766", step: 1, source: "agy" })).text;
    assert.match(showRes, /端口 54321/);

    const listRes = (await exec.callTool("session_search", { action: "list", source: "agy" })).text;
    assert.match(listRes, /99887766/);
    exec.close();
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// Group 7: Dual-process concurrent SQLite WAL write stress test
// ---------------------------------------------------------------------------
await runGroup("7. Dual-process concurrent SQLite WAL writes", async () => {
  const env = makeTempEnv("concurrency");
  try {
    await seedBaseDb(env.paths, env.cwd);
    const seedShared = await openSharedStore(env.paths);
    seedShared.runWrite(() => seedShared.store.createTopic({ name: "SharedConcurrentTopic", actor: "lead", state: "active" }));
    seedShared.close();

    const storeUrl = new URL("../lib/store.mjs", import.meta.url).href;

    const workerScript = `
      import { openSharedStore } from ${JSON.stringify(storeUrl)};
      const workerId = process.argv[1];
      const ownTopic = process.argv[2];
      const ctx = await openSharedStore({
        memtopicDir: ${JSON.stringify(env.paths.memtopicDir)},
        dbPath: ${JSON.stringify(env.paths.dbPath)},
      });
      ctx.runWrite(() => ctx.store.createTopic({ name: ownTopic, actor: "lead", state: "active" }));
      for (let i = 0; i < 15; i++) {
        ctx.runWrite(() => ctx.store.appendSentence({ topic: ownTopic, text: workerId + "-own-" + i, actor: "lead" }));
        ctx.runWrite(() => ctx.store.appendSentence({ topic: "SharedConcurrentTopic", text: workerId + "-shared-" + i, actor: "lead" }));
      }
      ctx.close();
    `;

    const runWorker = (id, ownTopic) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript, id, ownTopic], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let errTxt = "";
        child.stderr.on("data", (d) => (errTxt += d.toString()));
        child.on("exit", (code) => {
          if (code === 0) resolve();
          else reject(new Error(`Worker ${id} exited ${code}: ${errTxt}`));
        });
      });

    await Promise.all([
      runWorker("A", "AlphaConcurrencyTopic"),
      runWorker("B", "BetaPipelineNotes"),
    ]);

    const verifyCtx = await openSharedStore(env.paths);
    const tA = verifyCtx.store.readTopic("AlphaConcurrencyTopic");
    const tB = verifyCtx.store.readTopic("BetaPipelineNotes");
    const tShared = verifyCtx.store.readTopic("SharedConcurrentTopic");
    assert.equal(tA.sentences.length, 15);
    assert.equal(tB.sentences.length, 15);
    assert.equal(tShared.sentences.length, 30);
    verifyCtx.close();
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// Group 8: Full MCP stdio JSON-RPC end-to-end test
// ---------------------------------------------------------------------------
await runGroup("8. MCP stdio JSON-RPC E2E", async () => {
  const env = makeTempEnv("mcp");
  try {
    await seedBaseDb(env.paths, env.cwd);
    const serverFile = path.join(PLUGIN_ROOT, "mcp", "server.mjs");
    const child = spawn(process.execPath, [serverFile], {
      env: {
        ...process.env,
        DSH_HOME: env.paths.dshHome,
        DSH_MEMORY_ROOT: env.paths.memoryRoot,
        MEMTOPIC_DB: env.paths.dbPath,
        PLUGIN_DATA: env.paths.pluginData,
        MEMTOPIC_DIR: env.paths.memtopicDir,
        AGY_BRAIN_ROOT: env.paths.agyBrainRoot,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = new Map();
    let buf = "";
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const msg = JSON.parse(line); // asserts every stdout line is valid JSON-RPC
        if (msg.id !== undefined) responses.set(msg.id, msg);
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const t0 = Date.now();
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        const poll = setInterval(() => {
          if (responses.has(id)) {
            clearInterval(poll);
            resolve(responses.get(id));
          } else if (Date.now() - t0 > 5000) {
            clearInterval(poll);
            reject(new Error(`RPC timeout for ${method}`));
          }
        }, 15);
      });

    const init = await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {} });
    assert.equal(init.result.serverInfo.name, "dsh-memory");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const listed = await rpc(2, "tools/list");
    assert.equal(listed.result.tools.length, TOOL_DEFINITIONS.length);
    assert.equal(listed.result.tools.length, 17);

    const onboard = await rpc(3, "tools/call", { name: "memory_onboard", arguments: { action: "selfcheck" } });
    assert.match(onboard.result.content[0].text, /共享主题库可用：PASS/);

    const conv = "11223344-aaaa-bbbb-cccc-ddddeeeeffff";
    const pre = runPreToolUse(
      { conversationId: conv, cwd: env.cwd, toolCall: { name: "memory_note", args: { text: "E2E MCP 写入验证" } } },
      env.paths
    );
    const noted = await rpc(4, "tools/call", {
      name: "memory_note",
      arguments: { text: "E2E MCP 写入验证", ...pre.overwrite },
    });
    assert.equal(JSON.parse(noted.result.content[0].text).ok, true);

    const searched = await rpc(5, "tools/call", { name: "memory_search", arguments: { query: "E2E MCP" } });
    assert.match(searched.result.content[0].text, /E2E MCP 写入验证/);

    child.stdin.end();
    await new Promise((r) => child.on("exit", r));
  } finally {
    cleanupEnv(env.root);
  }
});

await runGroup("9. v5.0.1 parity (read budget/offset, correct/forget/move_sentences, Segmenter, stable header)", async () => {
  const env = makeTempEnv("v501");
  try {
    await seedBaseDb(env.paths, env.cwd);
    const convLead = "aaaa1111-2222-3333-4444-555566667777";
    const ctx = await openSharedStore(env.paths, { createIfMissing: false });
    const bigTopic = ctx.runWrite(() => {
      const t = ctx.store.createTopic({ name: "超长分页测试主题", actor: "dream" });
      for (let i = 1; i <= 40; i++) {
        ctx.store.appendSentence({
          topic: t.id,
          text: `第${i}条测试记录：` + "反重力记忆插件分页验证内容".repeat(45),
          actor: "dream",
        });
      }
      const dst = ctx.store.createTopic({ name: "目标子主题", actor: "dream" });
      ctx.store.appendSentence({ topic: dst.id, text: "目标已有内容", actor: "dream" });
      return { srcId: t.id, dstId: dst.id };
    });
    ctx.close();

    const exec = createToolExecutor(env.paths);
    try {
      // 1) memory_read 5.0.1 固定 20000 预算（忽略 maxChars）+ offset 续读
      const p1 = await exec.callTool("memory_read", { topic: bigTopic.srcId, maxChars: 999999 });
      const txt1 = p1.text;
      assert.ok(txt1.length <= 20300, `page1 should respect 20000 budget, got ${txt1.length}`);
      const mOff = /续读传 offset=(\d+)/.exec(txt1);
      assert.ok(mOff, "page1 must include offset continuation hint");
      const off = Number(mOff[1]);
      const p2 = await exec.callTool("memory_read", { topic: bigTopic.srcId, offset: off });
      assert.match(p2.text, new RegExp(`\\[续读\\] 从第 ${off + 1} 句起`));

      // 2) memory_correct（普通会话可用）
      const corrPre = runPreToolUse(
        {
          conversationId: convLead,
          cwd: env.cwd,
          toolCall: {
            name: "memory_correct",
            args: { topic: bigTopic.dstId, oldText: "目标已有内容", newText: "目标已更新结论" },
          },
        },
        env.paths
      );
      assert.equal(corrPre.decision, "allow");
      const corrRes = JSON.parse(
        (
          await exec.callTool("memory_correct", {
            topic: bigTopic.dstId,
            oldText: "目标已有内容",
            newText: "目标已更新结论",
            ...corrPre.overwrite,
          })
        ).text
      );
      assert.equal(corrRes.ok, true);
      const afterCorr = (await exec.callTool("memory_read", { topic: bigTopic.dstId })).text;
      assert.match(afterCorr, /目标已更新结论/);
      assert.doesNotMatch(afterCorr, /目标已有内容/);

      // 3) memory_forget（普通会话可用）
      const fgtPre = runPreToolUse(
        {
          conversationId: convLead,
          cwd: env.cwd,
          toolCall: { name: "memory_forget", args: { topic: bigTopic.dstId, text: "目标已更新结论" } },
        },
        env.paths
      );
      assert.equal(fgtPre.decision, "allow");
      const fgtRes = JSON.parse(
        (
          await exec.callTool("memory_forget", {
            topic: bigTopic.dstId,
            text: "目标已更新结论",
            ...fgtPre.overwrite,
          })
        ).text
      );
      assert.equal(fgtRes.ok, true);
      const afterFgt = (await exec.callTool("memory_read", { topic: bigTopic.dstId })).text;
      assert.doesNotMatch(afterFgt, /目标已更新结论/);

      // 4) memory_move_sentences（普通会话被拒，Dream 可用）
      const mvDeny = runPreToolUse(
        {
          conversationId: convLead,
          cwd: env.cwd,
          toolCall: {
            name: "memory_move_sentences",
            args: { source: bigTopic.srcId, target: bigTopic.dstId, sentence_ids: ["1"] },
          },
        },
        env.paths
      );
      assert.equal(mvDeny.decision, "deny");
      assert.match(mvDeny.reason, /DREAM_ONLY/);

      // 5) Intl.Segmenter 中文切词
      const tks = topicDbTokens("反重力记忆插件");
      assert.ok(tks.includes("反重力") || tks.includes("记忆") || tks.includes("插件"));

      // 6) SessionStart 稳定层优先级提示头
      const ss = await runSessionStart({ conversationId: convLead, cwd: env.cwd }, env.paths);
      const sysMsg = ss.injectSteps?.[0]?.systemMessage?.systemMessage || "";
      assert.match(sysMsg, /若会话历史中存在早期版本的同段注入且内容有冲突，以本段为准/);
    } finally {
      exec.close();
    }
  } finally {
    cleanupEnv(env.root);
  }
});

console.log("\nALL 8 TEST GROUPS PASSED.");
