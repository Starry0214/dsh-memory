import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { resolvePaths } from "../lib/config.mjs";
import { openSharedStore } from "../lib/store.mjs";
import { grantLease, consumeTicket } from "../lib/auth.mjs";
import { runSessionStart, sectionAwareSlice, buildPendingSummaryLine } from "../hooks/session-start.mjs";
import { runPreToolUse, normalizeMemoryToolName, unwrapMcpToolCall } from "../hooks/pre-tool-use.mjs";
import { runPostToolUse, capErrorCounts } from "../hooks/post-tool-use.mjs";
import { runPreInvocation } from "../hooks/pre-invocation.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

function makeTempEnv(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `agy-hooks-test-${name}-`));
  const dshHome = path.join(root, ".dsh");
  const memoryRoot = path.join(dshHome, "memory");
  const dbPath = path.join(memoryRoot, ".memtopic", "mem.db");
  const pluginData = path.join(root, "plugin-data");
  const agyBrainRoot = path.join(root, "agy-brain");
  const cwd = path.join(root, "workspace", "hook-proj");

  fs.mkdirSync(path.join(memoryRoot, ".memtopic"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "projects"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "knowledge"), { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(agyBrainRoot, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  fs.writeFileSync(path.join(memoryRoot, ".config.json"), JSON.stringify({ memoryTopicDbEnabled: true }), "utf8");
  fs.writeFileSync(path.join(memoryRoot, "global.md"), "# Global\n- 偏好：严格验证\n", "utf8");
  fs.writeFileSync(path.join(memoryRoot, "index.md"), "# Index\n- 索引：核心模块\n", "utf8");

  return {
    root,
    cwd,
    paths: resolvePaths({ dshHome, memoryRoot, dbPath, pluginData, agyBrainRoot }),
  };
}

function cleanupEnv(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // ignore Windows file lock lag
  }
}

function runHookProcess(relScript, payload, paths, { viaCmd = false, prefixBom = false } = {}) {
  const env = {
    ...process.env,
    DSH_HOME: paths.dshHome,
    DSH_MEMORY_ROOT: paths.memoryRoot,
    MEMTOPIC_DB: paths.dbPath,
    PLUGIN_DATA: paths.pluginData,
    MEMTOPIC_DIR: paths.memtopicDir,
    AGY_BRAIN_ROOT: paths.agyBrainRoot,
  };
  const stdinStr = (prefixBom ? "\uFEFF" : "") + (typeof payload === "string" ? payload : JSON.stringify(payload));
  const res = viaCmd
    ? spawnSync("cmd", ["/c", "node", relScript], {
        cwd: PLUGIN_ROOT,
        env,
        input: stdinStr,
        encoding: "utf8",
        windowsHide: true,
      })
    : spawnSync(process.execPath, [path.join(PLUGIN_ROOT, relScript)], {
        cwd: PLUGIN_ROOT,
        env,
        input: stdinStr,
        encoding: "utf8",
        windowsHide: true,
      });

  assert.equal(res.status, 0, `${relScript} exited ${res.status}: ${res.stderr}`);
  assert.ok(res.stdout && res.stdout.trim().length > 0, `${relScript} produced empty stdout`);
  return JSON.parse(res.stdout);
}

async function runGroup(title, fn) {
  process.stdout.write(`Running ${title}... `);
  await fn();
  console.log("PASS");
}

// ---------------------------------------------------------------------------
// 1. SessionStart: section/line-aware truncation, prefix-cache, 1-line pending, zero DB writes
// ---------------------------------------------------------------------------
await runGroup("1. SessionStart truncation, prefix stability, 1-line pending & zero writes", async () => {
  const env = makeTempEnv("ss");
  try {
    // Test sectionAwareSlice on large global.md (>3000) with ## sections
    const sec1Lines = Array.from({ length: 30 }, (_, i) => `- 全局条目A_${i}: ` + "X".repeat(60));
    const sec2Lines = Array.from({ length: 30 }, (_, i) => `- 全局条目B_${i}: ` + "Y".repeat(60));
    const bigGlobal = [
      "# 全局记忆",
      "<!-- updated: 2026-11-25 -->",
      "最后更新：2026-11-25",
      "导语行保留完整",
      "## 用户画像",
      ...sec1Lines,
      "## 项目约束",
      ...sec2Lines,
    ].join("\r\n");
    fs.writeFileSync(path.join(env.paths.memoryRoot, "global.md"), bigGlobal, "utf8");

    // Test line-aware truncation on large index.md (>2000) without ## sections
    const idxLines = Array.from({ length: 60 }, (_, i) => `- 索引项_${i} -> doc_${i}.md（说明_${"Z".repeat(35)}）`);
    const bigIndex = ["# 记忆索引", ...idxLines].join("\r\n");
    fs.writeFileSync(path.join(env.paths.memoryRoot, "index.md"), bigIndex, "utf8");

    // Direct unit check on sectionAwareSlice: no mid-line slicing & within budget
    const slicedG = sectionAwareSlice(bigGlobal, 3000, "global.md");
    assert.ok(slicedG.length <= 3000, `sliced global length ${slicedG.length} > 3000`);
    assert.match(slicedG, /## 用户画像/);
    assert.match(slicedG, /## 项目约束/);
    assert.match(slicedG, /已按注入预算截断/);
    const origGlobalLines = new Set(bigGlobal.replace(/\r\n/g, "\n").split("\n"));
    for (const line of slicedG.split("\n")) {
      if (line.startsWith("…(") || line.startsWith("[注：")) continue;
      assert.ok(origGlobalLines.has(line), `Mid-line slice detected in global.md: ${line}`);
    }

    const slicedI = sectionAwareSlice(bigIndex, 2000, "index.md");
    assert.ok(slicedI.length <= 2000, `sliced index length ${slicedI.length} > 2000`);
    assert.match(slicedI, /已按注入预算截断/);
    const origIdxLines = new Set(bigIndex.replace(/\r\n/g, "\n").split("\n"));
    for (const line of slicedI.split("\n")) {
      if (line.startsWith("[注：")) continue;
      assert.ok(origIdxLines.has(line), `Mid-line slice detected in index.md: ${line}`);
    }

    // Seed DB with 5 draft/needs_review topics (different timestamps) + 1 active topic
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    ctx.backend.setMeta("schema_version", "1");
    const activeT = ctx.store.createTopic({ name: "活跃主题Alpha", triggers: ["alpha"], actor: "lead", state: "active" });
    ctx.store.appendSentence({ topic: activeT.id, text: "活跃主题句子", actor: "lead" });

    const createdPending = [];
    for (let i = 0; i < 5; i++) {
      const t = ctx.store.seedTopic({ name: `待整理_${i}`, triggers: [`trig_${i}`], actor: "plugin" });
      if (i % 2 === 1) ctx.store.setState(t.id, "needs_review", { actor: "runtime" });
      // Set deterministic created_at in DB so oldest order is exact: 0 < 1 < 2 < 3 < 4
      ctx.backend.db.prepare("UPDATE topics SET created_at = ?, updated_at = ? WHERE id = ?").run(
        1000 + i * 100,
        1000 + i * 100,
        t.id
      );
      createdPending.push(t);
    }
    const auditBefore = ctx.backend.db.prepare("SELECT COUNT(*) AS cnt FROM audit").get().cnt;
    const statesBefore = ctx.store.topics().map((t) => `${t.id}:${t.state}:${t.updatedAt}`).sort();
    ctx.close();

    // Run real child process SessionStart
    const ssOut = runHookProcess("hooks/session-start.mjs", { conversationId: "11223344-aaaa-bbbb-cccc-ddddeeeeffff", cwd: env.cwd }, env.paths);
    assert.ok(Array.isArray(ssOut.injectSteps) && ssOut.injectSteps.length === 1);
    const msg = ssOut.injectSteps[0].systemMessage.systemMessage;

    // Verify prefix stability: global.md first, index.md second, dynamic blocks after
    const posGlobal = msg.indexOf("【全局稳定记忆（global.md）】");
    const posIndex = msg.indexOf("【记忆索引（index.md）】");
    const posReg = msg.indexOf("【dsh-memory · 主题注册表】");
    const posPending = msg.indexOf("【dsh-memory · 待归类主题】");
    assert.ok(posGlobal === 0, "global.md must be at prefix index 0");
    assert.ok(posIndex > posGlobal, "index.md must follow global.md");
    assert.ok(posReg > posIndex, "dynamic registry must follow stable files");
    assert.ok(posPending > posReg, "pending summary must follow registry");

    // Verify 1-line pending summary lists 3 oldest + "等 2 条"
    const pendingLine = msg.split("\n").find((l) => l.startsWith("【dsh-memory · 待归类主题】"));
    assert.ok(pendingLine, "Pending summary line missing");
    assert.match(pendingLine, /共 5 条/);
    assert.match(pendingLine, /待整理_0/);
    assert.match(pendingLine, /待整理_1/);
    assert.match(pendingLine, /待整理_2/);
    assert.doesNotMatch(pendingLine, /待整理_3/);
    assert.match(pendingLine, /等 2 条/);

    // Verify prefix bytes stay identical when dynamic DB changes
    const ctx2 = await openSharedStore(env.paths, { createIfMissing: false });
    const extraT = ctx2.store.createTopic({ name: "新增动态主题", triggers: ["newdyn"], actor: "lead", state: "active" });
    ctx2.store.appendSentence({ topic: extraT.id, text: "动态句子", actor: "lead" });
    const auditAfterHook = ctx2.backend.db.prepare("SELECT COUNT(*) AS cnt FROM audit").get().cnt;
    // Note: before our extraT write, let's check auditBefore vs after sessionStart via a fresh check:
    ctx2.close();

    // Separate strict zero-write check: run sessionStart again and check audit count before/after
    const ctxCheck1 = await openSharedStore(env.paths, { createIfMissing: false });
    const a1 = ctxCheck1.backend.db.prepare("SELECT COUNT(*) AS cnt FROM audit").get().cnt;
    const s1 = ctxCheck1.store.topics().map((t) => `${t.id}:${t.state}:${t.updatedAt}`).sort();
    ctxCheck1.close();

    const ssOut2 = await runSessionStart({ conversationId: "11223344-aaaa-bbbb-cccc-ddddeeeeffff", cwd: env.cwd }, env.paths);
    const msg2 = ssOut2.injectSteps[0].systemMessage.systemMessage;
    assert.equal(msg.slice(0, posReg), msg2.slice(0, msg2.indexOf("【dsh-memory · 主题注册表】")), "Prefix cache bytes changed!");

    const ctxCheck2 = await openSharedStore(env.paths, { createIfMissing: false });
    const a2 = ctxCheck2.backend.db.prepare("SELECT COUNT(*) AS cnt FROM audit").get().cnt;
    const s2 = ctxCheck2.store.topics().map((t) => `${t.id}:${t.state}:${t.updatedAt}`).sort();
    ctxCheck2.close();
    assert.equal(a1, a2, "SessionStart must perform ZERO DB audit writes");
    assert.deepEqual(s1, s2, "SessionStart must NEVER mutate topic states or timestamps");
    assert.ok(auditAfterHook >= auditBefore);
    assert.ok(statesBefore.length >= 6);

    // Pure function edge check
    assert.equal(buildPendingSummaryLine([]), "");
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// 2. PostToolUse & PreInvocation: atomic write, 50-entry cap, 7d prune, B/C cooldown, 15-turn
// ---------------------------------------------------------------------------
await runGroup("2. PostToolUse & PreInvocation hardening", async () => {
  const env = makeTempEnv("postpre");
  try {
    const conv = "22334455-aaaa-bbbb-cccc-ddddeeeeffff";
    const sid8 = "22334455";
    const stateDir = path.join(env.paths.pluginData, "hook-state");
    fs.mkdirSync(stateDir, { recursive: true });

    // Create stale (8 days old) and fresh (1 day old) hook-state files
    const staleFile = path.join(stateDir, "dead0001.json");
    const freshFile = path.join(stateDir, "alive002.json");
    fs.writeFileSync(staleFile, JSON.stringify({ errors: {} }), "utf8");
    fs.writeFileSync(freshFile, JSON.stringify({ errors: {} }), "utf8");
    const now = 1_750_000_000_000;
    const eightDaysAgo = new Date(now - 8 * 24 * 60 * 60 * 1000);
    const oneDayAgo = new Date(now - 1 * 24 * 60 * 60 * 1000);
    fs.utimesSync(staleFile, eightDaysAgo, eightDaysAgo);
    fs.utimesSync(freshFile, oneDayAgo, oneDayAgo);

    // Trigger post-tool-use with mocked clock -> prunes staleFile, keeps freshFile, writes sid8.json atomically
    runPostToolUse(
      { conversationId: conv, toolCall: { name: "run_command" }, error: "ECONNREFUSED 127.0.0.1:8080" },
      env.paths,
      () => now
    );
    assert.equal(fs.existsSync(staleFile), false, "Stale >7d hook-state file should be pruned");
    assert.equal(fs.existsSync(freshFile), true, "Fresh <7d hook-state file should be kept");
    assert.equal(
      fs.readdirSync(stateDir).some((f) => f.endsWith(".tmp")),
      false,
      "No leftover .tmp files should remain after atomic rename"
    );

    // Verify B/C 10-min cross-signature cooldown
    // sigA 2nd failure at t=+1s -> B reminder fires
    runPostToolUse(
      { conversationId: conv, toolCall: { name: "run_command" }, error: "ECONNREFUSED 127.0.0.1:8080" },
      env.paths,
      () => now + 1000
    );
    const preB = await runPreInvocation({ conversationId: conv, invocationNum: 2 }, env.paths, () => now + 1500);
    assert.equal(preB.injectSteps.length, 1);
    assert.match(preB.injectSteps[0].systemMessage.systemMessage, /工具报错重复出现/);

    // sigB (different sig) fails twice within 10 min (t=+2min) -> SUPPRESSED by cooldown
    runPostToolUse(
      { conversationId: conv, toolCall: { name: "edit_file" }, error: "ENOENT no such file" },
      env.paths,
      () => now + 120_000
    );
    runPostToolUse(
      { conversationId: conv, toolCall: { name: "edit_file" }, error: "ENOENT no such file" },
      env.paths,
      () => now + 125_000
    );
    const preSuppressed = await runPreInvocation({ conversationId: conv, invocationNum: 3 }, env.paths, () => now + 130_000);
    assert.deepEqual(preSuppressed, {}, "Different signature within 10-min cooldown must be suppressed");

    // sigA 3rd failure within 10 min (t=+3min) -> same-sig escalation C STILL fires!
    runPostToolUse(
      { conversationId: conv, toolCall: { name: "run_command" }, error: "ECONNREFUSED 127.0.0.1:8080" },
      env.paths,
      () => now + 180_000
    );
    const preC = await runPreInvocation({ conversationId: conv, invocationNum: 4 }, env.paths, () => now + 185_000);
    assert.equal(preC.injectSteps.length, 1);
    assert.match(preC.injectSteps[0].systemMessage.systemMessage, /连续出现 3 次/);

    // sigC fails twice after 10 min from lastBcAt (t=+14min; lastBcAt was at t=+3min -> delta 11min >= 10min) -> B reminder fires!
    runPostToolUse(
      { conversationId: conv, toolCall: { name: "read_file" }, error: "EACCES permission denied" },
      env.paths,
      () => now + 14 * 60_000
    );
    runPostToolUse(
      { conversationId: conv, toolCall: { name: "read_file" }, error: "EACCES permission denied" },
      env.paths,
      () => now + 14 * 60_000 + 1000
    );
    const preAfterCd = await runPreInvocation({ conversationId: conv, invocationNum: 5 }, env.paths, () => now + 14 * 60_000 + 2000);
    assert.equal(preAfterCd.injectSteps.length, 1);
    assert.match(preAfterCd.injectSteps[0].systemMessage.systemMessage, /EACCES/);

    // Cap errors map at 50 entries, evicting lowest counts
    const errs = {};
    for (let i = 0; i < 49; i++) errs[`t:high_${i}`] = 5;
    errs["t:low_1"] = 1;
    errs["t:new_sig"] = 2;
    capErrorCounts(errs, "t:new_sig", 50);
    assert.equal(Object.keys(errs).length, 50);
    assert.equal(errs["t:low_1"], undefined, "Lowest-count error signature must be evicted");
    assert.equal(errs["t:new_sig"], 2);

    // Also test via runPostToolUse with 55 distinct errors
    const convCap = "66778899-aaaa-bbbb-cccc-ddddeeeeffff";
    for (let i = 0; i < 55; i++) {
      runPostToolUse(
        { conversationId: convCap, toolCall: { name: "run_command" }, error: `unique_err_${i}` },
        env.paths,
        () => now + i * 10
      );
    }
    const capState = JSON.parse(fs.readFileSync(path.join(stateDir, "66778899.json"), "utf8"));
    assert.equal(Object.keys(capState.errors).length, 50, "errors map must stay capped at 50");

    // 15-turn note reminder via real child process
    const p15 = runHookProcess("hooks/pre-invocation.mjs", { conversationId: conv, invocationNum: 15 }, env.paths);
    assert.equal(p15.injectSteps.length, 1);
    assert.match(p15.injectSteps[0].systemMessage.systemMessage, /memory_note/);
    const p15Dup = runHookProcess("hooks/pre-invocation.mjs", { conversationId: conv, invocationNum: 15 }, env.paths);
    assert.deepEqual(p15Dup, {}, "15-turn reminder must be idempotent per turn");

    // Dream session suppresses 15-turn reminder and post-tool-use
    const dreamConv = "77889900-aaaa-bbbb-cccc-ddddeeeeffff";
    grantLease({ convId: dreamConv, ttlMin: 30, pluginData: env.paths.pluginData, dbPath: env.paths.dbPath });
    const pDream15 = await runPreInvocation({ conversationId: dreamConv, invocationNum: 15 }, env.paths);
    assert.deepEqual(pDream15, {});

    // Real child process test for post-tool-use
    const postProc = runHookProcess(
      "hooks/post-tool-use.mjs",
      { conversationId: conv, toolCall: { name: "run_command" }, error: "spawn test error" },
      env.paths
    );
    assert.deepEqual(postProc, {});
    const finalState = JSON.parse(fs.readFileSync(path.join(stateDir, `${sid8}.json`), "utf8"));
    assert.equal(finalState.errors["run_command:spawn test error"], 1);
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// 3. PreToolUse: Windows cmd /c stdin/stdout, AGY MCP prefixes, fast-path
// ---------------------------------------------------------------------------
await runGroup("3. PreToolUse Windows cmd /c, AGY prefixes & fast-path", async () => {
  const env = makeTempEnv("ptu");
  try {
    const conv = "33445566-aaaa-bbbb-cccc-ddddeeeeffff";

    // Prefix normalization variants
    assert.equal(normalizeMemoryToolName("mcp_dsh-memory_dsh-memory_memory_write"), "memory_write");
    assert.equal(normalizeMemoryToolName("dsh-memory_dsh-memory_memory_dream_patch"), "memory_dream_patch");
    assert.equal(normalizeMemoryToolName("mcp_dsh-memory_memory_split_topic"), "memory_split_topic");
    assert.equal(normalizeMemoryToolName("memory_note"), "memory_note");
    assert.equal(normalizeMemoryToolName("mcp_dsh-memory_dsh-memory_session_search"), "session_search");
    assert.equal(normalizeMemoryToolName("dsh-memory_dsh-memory_memory_future_v2"), "memory_future_v2");

    // Real Windows `cmd /c node hooks/pre-tool-use.mjs` with UTF-8 BOM + AGY double prefix
    const denyWrite = runHookProcess(
      "hooks/pre-tool-use.mjs",
      {
        conversationId: conv,
        cwd: env.cwd,
        toolCall: { name: "mcp_dsh-memory_dsh-memory_memory_write", args: { topic: "t1", text: "x" } },
      },
      env.paths,
      { viaCmd: true, prefixBom: true }
    );
    assert.equal(denyWrite.decision, "deny");
    assert.match(denyWrite.reason, /WRITE_DREAM_ONLY/);

    const denyDreamPatch = runHookProcess(
      "hooks/pre-tool-use.mjs",
      {
        conversationId: conv,
        cwd: env.cwd,
        toolCall: { name: "dsh-memory_dsh-memory_memory_dream_patch", args: { patches: [] } },
      },
      env.paths,
      { viaCmd: true }
    );
    assert.equal(denyDreamPatch.decision, "deny");
    assert.match(denyDreamPatch.reason, /DREAM_ONLY/);

    // memory_note via cmd /c issues _ctx ticket
    const allowNote = runHookProcess(
      "hooks/pre-tool-use.mjs",
      {
        conversationId: conv,
        cwd: env.cwd,
        toolCall: { name: "mcp_dsh-memory_dsh-memory_memory_note", args: { text: "Windows cmd 测试笔记" } },
      },
      env.paths,
      { viaCmd: true }
    );
    assert.equal(allowNote.decision, "allow");
    assert.ok(allowNote.overwrite && typeof allowNote.overwrite._ctx === "string" && allowNote.overwrite._ctx.includes("."));

    // Read-only memory tool allowed via cmd /c
    const allowSearch = runHookProcess(
      "hooks/pre-tool-use.mjs",
      {
        conversationId: conv,
        cwd: env.cwd,
        toolCall: { name: "dsh-memory_dsh-memory_session_search", args: { query: "abc" } },
      },
      env.paths,
      { viaCmd: true }
    );
    assert.equal(allowSearch.decision, "allow");

    // AGY call_mcp_tool / mcp_tool wrapper unwrapping
    const denyWrappedWrite = runPreToolUse(
      {
        conversationId: conv,
        cwd: env.cwd,
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "dsh-memory_dsh-memory",
            ToolName: "memory_write",
            Arguments: { topic: "T-0001", op: "append", text: "x" },
          },
        },
      },
      env.paths
    );
    assert.equal(denyWrappedWrite.decision, "deny");
    assert.match(denyWrappedWrite.reason, /WRITE_DREAM_ONLY/);

    // PascalCase Arguments object -> _ctx injected inside Arguments and consumable
    const noteObjArgs = { text: "wrapped object note", kind: "literal" };
    const allowWrappedObj = runPreToolUse(
      {
        conversationId: conv,
        cwd: env.cwd,
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "dsh-memory_dsh-memory",
            ToolName: "memory_note",
            Arguments: noteObjArgs,
          },
        },
      },
      env.paths
    );
    assert.equal(allowWrappedObj.decision, "allow");
    assert.ok(allowWrappedObj.overwrite && allowWrappedObj.overwrite.Arguments && allowWrappedObj.overwrite.Arguments._ctx);
    const cObj = consumeTicket(allowWrappedObj.overwrite.Arguments._ctx, {
      toolName: "memory_note",
      args: allowWrappedObj.overwrite.Arguments,
      pluginData: env.paths.pluginData,
    });
    assert.equal(cObj.ok, true);
    assert.equal(cObj.convId, conv);

    // camelCase arguments object -> _ctx injected inside arguments
    const allowWrappedCamel = runPreToolUse(
      {
        conversationId: conv,
        cwd: env.cwd,
        toolCall: {
          name: "mcp_tool",
          args: {
            serverName: "dsh-memory_dsh-memory",
            toolName: "memory_note",
            arguments: { text: "camel note" },
          },
        },
      },
      env.paths
    );
    assert.equal(allowWrappedCamel.decision, "allow");
    assert.ok(allowWrappedCamel.overwrite && allowWrappedCamel.overwrite.arguments && allowWrappedCamel.overwrite.arguments._ctx);
    const cCamel = consumeTicket(allowWrappedCamel.overwrite.arguments._ctx, {
      toolName: "memory_note",
      args: allowWrappedCamel.overwrite.arguments,
      pluginData: env.paths.pluginData,
    });
    assert.equal(cCamel.ok, true);

    // JSON-string Arguments -> _ctx injected into serialized JSON string
    const allowWrappedStr = runPreToolUse(
      {
        conversationId: conv,
        cwd: env.cwd,
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "dsh-memory_dsh-memory",
            ToolName: "memory_note",
            Arguments: JSON.stringify({ text: "stringified note" }),
          },
        },
      },
      env.paths
    );
    assert.equal(allowWrappedStr.decision, "allow");
    assert.equal(typeof allowWrappedStr.overwrite.Arguments, "string");
    const parsedStrArgs = JSON.parse(allowWrappedStr.overwrite.Arguments);
    assert.ok(parsedStrArgs._ctx);
    const cStr = consumeTicket(parsedStrArgs._ctx, {
      toolName: "memory_note",
      args: parsedStrArgs,
      pluginData: env.paths.pluginData,
    });
    assert.equal(cStr.ok, true);

    // Unrelated MCP tool via call_mcp_tool -> fast-path allow without overwrite
    const allowOtherMcp = runPreToolUse(
      {
        conversationId: conv,
        cwd: env.cwd,
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "other-server",
            ToolName: "some_other_tool",
            Arguments: { foo: "bar" },
          },
        },
      },
      env.paths
    );
    assert.deepEqual(allowOtherMcp, { decision: "allow" });
    assert.equal(unwrapMcpToolCall("call_mcp_tool", { ToolName: "memory_search", Arguments: { query: "x" } }).toolName, "memory_search");

    // Non-memory file path fast-path (works even with missing .config.json and runs sub-ms in-process)
    const fastEnv = makeTempEnv("fast");
    try {
      fs.unlinkSync(path.join(fastEnv.paths.memoryRoot, ".config.json"));
      const t0 = performance.now();
      for (let i = 0; i < 200; i++) {
        const res = runPreToolUse(
          {
            conversationId: conv,
            cwd: fastEnv.cwd,
            toolCall: { name: "read_file", args: { Path: `E:\\unrelated-repo\\src\\file_${i}.ts` } },
          },
          fastEnv.paths
        );
        assert.equal(res.decision, "allow");
      }
      const elapsed = performance.now() - t0;
      assert.ok(elapsed < 250, `200 non-memory fast-path calls took too long: ${elapsed.toFixed(1)}ms`);
    } finally {
      cleanupEnv(fastEnv.root);
    }
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// 4. deploy.ps1 clean deployment + JSON manifest validation
// ---------------------------------------------------------------------------
await runGroup("4. deploy.ps1 clean deployment & JSON verification", async () => {
  const tmpDeploy = fs.mkdtempSync(path.join(os.tmpdir(), "agy-deploy-test-"));
  const targetDir = path.join(tmpDeploy, "deployed-dsh-memory");
  try {
    // Seed stale junk files (top-level & nested) to verify clean deployment wipes stale files
    fs.mkdirSync(path.join(targetDir, "rules"), { recursive: true });
    fs.writeFileSync(path.join(targetDir, "stale-leftover.txt"), "old", "utf8");
    fs.writeFileSync(path.join(targetDir, "rules", "stale-rule.md"), "old", "utf8");

    const psExe = fs.existsSync("C:\\Program Files\\PowerShell\\7\\pwsh.exe") ? "pwsh" : "powershell";
    const dep = spawnSync(
      psExe,
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(PLUGIN_ROOT, "deploy.ps1"), "-TargetDir", targetDir],
      { cwd: PLUGIN_ROOT, encoding: "utf8", windowsHide: true }
    );
    assert.equal(dep.status, 0, `deploy.ps1 failed (${dep.status}):\n${dep.stdout}\n${dep.stderr}`);
    assert.equal(fs.existsSync(path.join(targetDir, "stale-leftover.txt")), false, "Stale file should be cleaned on deploy");
    assert.equal(fs.existsSync(path.join(targetDir, "rules", "stale-rule.md")), false, "Stale nested file should be cleaned on deploy");

    for (const f of ["hooks.json", "plugin.json", "mcp_config.json", "package.json"]) {
      const parsed = JSON.parse(fs.readFileSync(path.join(targetDir, f), "utf8"));
      assert.ok(parsed && typeof parsed === "object", `${f} must be valid JSON`);
    }
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(targetDir, "mcp_config.json"), "utf8"));
    const deployedServer = mcpCfg.mcpServers["dsh-memory"].args[0];
    assert.equal(path.isAbsolute(deployedServer), true, "mcp_config.json server path must be absolute");
    assert.equal(fs.existsSync(deployedServer), true, "mcp_config.json server.mjs must exist");
  } finally {
    cleanupEnv(tmpDeploy);
  }
});

console.log("\nALL 4 HOOK TEST GROUPS PASSED.");
