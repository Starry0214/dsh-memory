import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { resolvePaths } from "../lib/config.mjs";
import { openSharedStore } from "../lib/store.mjs";
import {
  grantLease,
  revokeLease,
  readDreamLock,
  cleanupStaleDreamLock,
  consumeLeaseQuota,
  readAnyLease,
  dreamLockPath,
  issueTicket,
  consumeTicket,
} from "../lib/auth.mjs";
import { normalizeMemoryRel, exportViewReadBlock, memoryWriteFileBlock } from "../lib/guards.mjs";
import { createToolExecutor } from "../lib/tools-core.mjs";
import { runPreToolUse } from "../hooks/pre-tool-use.mjs";
import * as p25Topics from "../lib/p25-topics.mjs";

function makeTempEnv(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `agy-sec-test-${name}-`));
  const dshHome = path.join(root, ".dsh");
  const memoryRoot = path.join(dshHome, "memory");
  const dbPath = path.join(memoryRoot, ".memtopic", "mem.db");
  const pluginData = path.join(root, "plugin-data");
  const agyBrainRoot = path.join(root, "agy-brain");
  const cwd = path.join(root, "workspace", "sec-proj");

  fs.mkdirSync(path.join(memoryRoot, ".memtopic"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "projects"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "knowledge"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "sessions", "archive"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "_export"), { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(agyBrainRoot, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  fs.writeFileSync(path.join(memoryRoot, ".config.json"), JSON.stringify({ memoryTopicDbEnabled: true }), "utf8");
  fs.writeFileSync(path.join(memoryRoot, "global.md"), "# Global\n- Base preference\n", "utf8");
  fs.writeFileSync(path.join(memoryRoot, "index.md"), "# Index\n- Base index\n", "utf8");

  const paths = resolvePaths({ dshHome, memoryRoot, dbPath, pluginData, agyBrainRoot });
  return { root, cwd, paths };
}

function cleanupEnv(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    // ignore Windows file handle lag
  }
}

async function runGroup(title, fn) {
  process.stdout.write(`Running ${title}... `);
  await fn();
  console.log("PASS");
}

async function seedSecurityDb(paths, cwd) {
  const ctx = await openSharedStore(paths, { createIfMissing: true });
  ctx.backend.setMeta("schema_version", "1");

  const dom = ctx.store.createDomain("工程域", { triggers: ["工程"], actor: "lead" });
  const proj = ctx.store.createTopic({ name: "安全加固项目", triggers: ["安全", "加固"], actor: "lead", state: "active" });
  ctx.store.linkParent(proj.id, dom.id, { actor: "lead" });
  ctx.store.setLevel(proj.id, "project", { actor: "lead" });

  const det = ctx.store.createTopic({ name: "网关鉴权细节", triggers: ["鉴权", "hmac_guard"], actor: "lead", state: "active" });
  ctx.store.linkParent(det.id, proj.id, { actor: "lead" });
  ctx.store.appendSentence({ topic: det.id, text: "hmac_guard 第一条规则：所有写工具必须经过 PreToolUse 注入 _ctx 票据，不得绕过", actor: "lead" });
  ctx.store.appendSentence({ topic: det.id, text: "hmac_guard 第二条规则：ticket 为一次性消费，消费后立即删除防止重放攻击", actor: "lead" });
  ctx.store.appendSentence({ topic: det.id, text: "hmac_guard 第三条规则：dream-lease.json 与 tickets 采用原子 temp+rename 写入", actor: "lead" });

  // Extra details to verify <=3 per project line & <=60 char truncation
  const extraSpecs = [
    ["证书轮换自动化策略", "cert_rotate"],
    ["防火墙白名单同步机制", "fw_whitelist"],
    ["审计日志签名防篡改方案", "audit_sig"],
    ["密钥派生与轮转周期配置", "kdf_cycle"],
  ];
  for (let i = 0; i < extraSpecs.length; i++) {
    const [nm, trig] = extraSpecs[i];
    const d = ctx.store.createTopic({ name: nm, triggers: [trig], actor: "lead", state: "active" });
    ctx.store.linkParent(d.id, proj.id, { actor: "lead" });
    ctx.store.appendSentence({
      topic: d.id,
      text: `明细${i + 1}首句非常长用于测试六十字符截断行为` + "X".repeat(80),
      actor: "lead",
    });
  }

  const arch = ctx.store.createTopic({ name: "历史归档主题", triggers: ["归档测试"], actor: "lead", state: "active" });
  ctx.store.appendSentence({ topic: arch.id, text: "已归档只读内容", actor: "lead" });
  ctx.store.archiveTopic(arch.id, { actor: "lead", reason: "test", pointer: "archived" });

  const note = ctx.store.seedTopic({ name: "笔记·E-test/11223344", triggers: ["11223344"], actor: "plugin" });
  ctx.store.setState(note.id, "active", { actor: "runtime" });
  ctx.store.appendSentence({ topic: note.id, text: "[10:00] 待提炼笔记内容", actor: "runtime" });

  const idxTopic = ctx.store.createTopic({ name: "精确字面量索引", triggers: ["字面量"], actor: "lead", state: "active" });
  ctx.store.appendSentence({ topic: idxTopic.id, text: "索引测试行", actor: "lead" });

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
    text: p25Topics.buildCheckpointHeader({ compactionId: "aa11bb22", sessionId: "deadbeef-0000-0000-0000-000000000000", cwd }),
    actor: "runtime",
  });

  const dailyDate = ctx.store.seedTopic({ name: "2026-11-25", triggers: ["2026-11-25"], actor: "plugin" });
  ctx.store.linkParent(dailyDate.id, d8.id, { actor: "runtime" });
  ctx.store.setState(dailyDate.id, "active", { actor: "runtime" });
  ctx.store.appendSentence({ topic: dailyDate.id, text: "当日流水记录", actor: "runtime" });

  const nr = ctx.store.seedTopic({ name: "待裁决主题", triggers: ["待裁决"], actor: "plugin" });
  ctx.store.setState(nr.id, "needs_review", { actor: "runtime" });
  ctx.store.appendSentence({ topic: nr.id, text: "待裁决内容 1", actor: "runtime" });

  const big = ctx.store.createTopic({ name: "超限拆分测试", triggers: ["超限拆分"], actor: "lead", state: "active" });
  ctx.store.linkParent(big.id, dom.id, { actor: "lead" });
  ctx.store.setLevel(big.id, "project", { actor: "lead" });
  for (let i = 0; i < 7; i++) {
    ctx.store.appendSentence({ topic: big.id, text: `分段${i}: ` + "B".repeat(1600), actor: "lead" });
  }

  ctx.close();
  return {
    domId: dom.id,
    projId: proj.id,
    detId: det.id,
    archId: arch.id,
    noteId: note.id,
    idxId: idxTopic.id,
    d8Id: d8.id,
    cpLineId: cpLine.id,
    cpTopicId: cpTopic.id,
    dailyDateId: dailyDate.id,
    nrId: nr.id,
    bigId: big.id,
  };
}

// ---------------------------------------------------------------------------
// 1. lib/auth.mjs: atomic writes, concurrent consumeLeaseQuota, .dream.lock
// ---------------------------------------------------------------------------
await runGroup("1. auth.mjs atomic writes, concurrent quota & .dream.lock", async () => {
  const env = makeTempEnv("auth");
  try {
    const conv = "aaaa1111-2222-3333-4444-555566667777";
    const tArgs = { text: "atomic ticket test" };
    const tok = issueTicket({ convId: conv, cwd: env.cwd, role: "lead", toolName: "memory_note", args: tArgs, pluginData: env.paths.pluginData });
    const ticketsDir = path.join(env.paths.pluginData, "tickets");
    const leftovers = fs.readdirSync(ticketsDir).filter((f) => f.includes(".tmp."));
    assert.equal(leftovers.length, 0, "No .tmp. files left after issueTicket");
    assert.equal(consumeTicket(tok, { toolName: "memory_note", args: tArgs, pluginData: env.paths.pluginData }).ok, true);

    // Dead PID lock is marked stale and cleaned up by grantLease
    const lockFile = dreamLockPath(env.paths.dbPath);
    const deadChild = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await new Promise((r) => deadChild.on("exit", r));
    const deadPid = deadChild.pid;

    fs.writeFileSync(
      lockFile,
      JSON.stringify({ host: "dsh", pid: deadPid, conversationId: "dead-conv", startedAt: Date.now(), expiresAt: Date.now() + 600_000 }),
      "utf8"
    );
    const deadCheck = readDreamLock(env.paths.dbPath);
    assert.equal(deadCheck.exists, true);
    assert.equal(deadCheck.stale, true, "Dead PID lock must be treated as stale");

    // Expired lock with live PID is also stale
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ host: "dsh", pid: process.pid, conversationId: "exp-conv", startedAt: Date.now() - 100_000, expiresAt: Date.now() - 1000 }),
      "utf8"
    );
    assert.equal(readDreamLock(env.paths.dbPath).stale, true);

    // Corrupted/incomplete lock (missing pid & expiresAt) is stale
    fs.writeFileSync(lockFile, JSON.stringify({ host: "dsh" }), "utf8");
    assert.equal(readDreamLock(env.paths.dbPath).stale, true);
    assert.equal(cleanupStaleDreamLock(env.paths.dbPath).cleaned, true);
    assert.equal(fs.existsSync(lockFile), false);

    // Recreate dead PID lock, verify grantLease cleans it up automatically
    fs.writeFileSync(
      lockFile,
      JSON.stringify({ host: "dsh", pid: deadPid, conversationId: "dead-conv", startedAt: Date.now(), expiresAt: Date.now() + 600_000 }),
      "utf8"
    );
    const gr = grantLease({ convId: conv, ttlMin: 30, pluginData: env.paths.pluginData, dbPath: env.paths.dbPath });
    assert.equal(gr.ok, true, "grantLease must clean stale dead-PID lock and succeed");

    // Concurrent consumeLeaseQuota across 3 child processes (3 attempts each = 9 total, limit=6)
    const authUrl = new URL("../lib/auth.mjs", import.meta.url).href;
    const workerCode = `
      import { consumeLeaseQuota } from ${JSON.stringify(authUrl)};
      const conv = process.argv[1];
      const pd = process.argv[2];
      const results = [];
      for (let i = 0; i < 3; i++) {
        results.push(consumeLeaseQuota(conv, "review", pd));
      }
      process.stdout.write(JSON.stringify(results));
    `;
    const runWorker = () =>
      new Promise((resolve, reject) => {
        const ch = spawn(process.execPath, ["--input-type=module", "-e", workerCode, conv, env.paths.pluginData], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        ch.stdout.on("data", (d) => (out += d.toString()));
        ch.stderr.on("data", (d) => (err += d.toString()));
        ch.on("exit", (code) => {
          if (code === 0) resolve(JSON.parse(out));
          else reject(new Error(`Worker exited ${code}: ${err}`));
        });
      });

    const allRes = (await Promise.all([runWorker(), runWorker(), runWorker()])).flat();
    const okCount = allRes.filter((r) => r.ok === true).length;
    const limitCount = allRes.filter((r) => r.code === "ROUND_LIMIT").length;
    assert.equal(okCount, 6, "Exactly 6 review quotas should be granted across concurrent workers");
    assert.equal(limitCount, 3, "Remaining 3 attempts must hit ROUND_LIMIT");

    const finalLease = readAnyLease(env.paths.pluginData);
    assert.equal(finalLease.used.review, 6, "dream-lease.json must remain valid JSON with used.review === 6");
    assert.equal(
      fs.readdirSync(env.paths.pluginData).filter((f) => f.includes(".tmp.") || f.endsWith(".lock")).length,
      0,
      "No temp or lock files left in pluginData"
    );

    revokeLease({ pluginData: env.paths.pluginData, dbPath: env.paths.dbPath });
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// 2. lib/guards.mjs: Windows path normalization & run_command write detection
// ---------------------------------------------------------------------------
await runGroup("2. guards.mjs Windows path normalization & run_command hardening", async () => {
  const env = makeTempEnv("guards");
  try {
    const mr = env.paths.memoryRoot;
    const mrLower = mr.charAt(0).toLowerCase() + mr.slice(1);
    const mrUpper = mr.charAt(0).toUpperCase() + mr.slice(1);

    // Case-insensitive drive letter, mixed slashes, extended prefix, relative normalization
    assert.equal(normalizeMemoryRel(mrLower.replace(/\\/g, "/") + "/projects/a.md", mrUpper), "projects/a.md");
    assert.equal(normalizeMemoryRel("\\\\?\\" + mrUpper + "\\knowledge\\sub\\b.md", mrLower), "knowledge/sub/b.md");
    assert.equal(normalizeMemoryRel("./projects/a.md", mr), "projects/a.md");
    assert.equal(normalizeMemoryRel("projects/../.memtopic/mem.db", mr), ".memtopic/mem.db");
    assert.equal(normalizeMemoryRel("./memory/knowledge/k.md", mr), "knowledge/k.md");
    assert.equal(normalizeMemoryRel(".dsh/memory/projects/p.md", mr), "projects/p.md");
    assert.equal(normalizeMemoryRel("projects/x.md", mr, mr), "projects/x.md");

    // PreToolUse file guards with tricky Windows/relative paths
    const conv = "bbbb1111-2222-3333-4444-555566667777";
    for (const p of [
      mrLower.replace(/\\/g, "/") + "/projects/test.md",
      "\\\\?\\" + mrUpper + "\\knowledge\\test.md",
      "./projects/test.md",
    ]) {
      assert.equal(exportViewReadBlock("read_file", { Path: p }, mr, true)?.path ? true : false, true, `read block for ${p}`);
      assert.equal(memoryWriteFileBlock("edit_file", { Path: p }, mr, true)?.code, "EXPORT_VIEW_READONLY", `write block for ${p}`);
    }
    assert.equal(memoryWriteFileBlock("write_file", { Path: "projects/../.memtopic/mem.db" }, mr, true)?.code, "MEMDB_DIRECT_WRITE_DENIED");

    // run_command direct-DB & export-view write detection
    const dbFile = path.join(mr, ".memtopic", "mem.db");
    const expFile = path.join(mr, "projects", "a.md");
    const blockedCmds = [
      [`Set-Content -Path "${dbFile}" -Value "bad"`, "MEMDB_COMMAND_WRITE_DENIED"],
      [`"bad" | Out-File "${dbFile}"`, "MEMDB_COMMAND_WRITE_DENIED"],
      [`Remove-Item "${dbFile}"`, "MEMDB_COMMAND_WRITE_DENIED"],
      [`Move-Item "${dbFile}" "${dbFile}.bak"`, "MEMDB_COMMAND_WRITE_DENIED"],
      [`sqlite3 "${dbFile}" "UPDATE topics SET name='x';"`, "MEMDB_COMMAND_WRITE_DENIED"],
      [`sqlite3 "${dbFile}"`, "MEMDB_COMMAND_WRITE_DENIED"],
      [`node -e "import {DatabaseSync} from 'node:sqlite'; new DatabaseSync('${dbFile.replace(/\\/g, "/")}').exec('DELETE FROM topics')"`, "MEMDB_COMMAND_WRITE_DENIED"],
      [`node -e "require('fs').unlinkSync('${dbFile.replace(/\\/g, "/")}')"`, "MEMDB_COMMAND_WRITE_DENIED"],
      [`node tools/dream-lease.mjs status && sqlite3 "${dbFile}" "DELETE FROM topics;"`, "MEMDB_COMMAND_WRITE_DENIED"],
      [`Set-Content -Path "${expFile}" -Value "hack"`, "EXPORT_VIEW_READONLY"],
      [`Remove-Item "${expFile}"`, "EXPORT_VIEW_READONLY"],
      [`echo x > "${expFile}"`, "EXPORT_VIEW_READONLY"],
    ];

    for (const [cmd, expectedCode] of blockedCmds) {
      const hit = memoryWriteFileBlock("run_command", { CommandLine: cmd }, mr, true);
      assert.ok(hit, `Command must be blocked: ${cmd}`);
      assert.equal(hit.code, expectedCode, `Unexpected code for: ${cmd}`);
      const pre = runPreToolUse({ conversationId: conv, cwd: env.cwd, toolCall: { name: "run_command", args: { CommandLine: cmd } } }, env.paths);
      assert.equal(pre.decision, "deny");
    }

    // Allowed commands: dream-lease.mjs, read-only sqlite3/node/PowerShell, unrelated workspace tools/
    const allowedCmds = [
      `node tools/dream-lease.mjs status --db "${dbFile}"`,
      `node tools/dream-lease.mjs grant --conv ${conv} --ttl 30`,
      `sqlite3 "${dbFile}" "SELECT count(*) FROM topics;"`,
      `node -e "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync('${dbFile.replace(/\\/g, "/")}',{readOnly:true}); console.log(db.prepare('SELECT count(*) FROM topics').get())"`,
      `Get-Content "${dbFile}" -TotalCount 1`,
      `Remove-Item "tools/temp-artifact.md"`,
    ];
    for (const cmd of allowedCmds) {
      const hit = memoryWriteFileBlock("run_command", { CommandLine: cmd }, mr, true);
      assert.equal(hit, null, `Read-only/allowed command was falsely blocked: ${cmd}`);
    }
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// 3. lib/tools-core.mjs: allowDangling, [明细]+[主题卫生], Dream auto-detail, protected matrix
// ---------------------------------------------------------------------------
await runGroup("3. tools-core.mjs allowDangling, hierarchy preview, auto-detail & protected targets", async () => {
  const env = makeTempEnv("tools");
  try {
    const ids = await seedSecurityDb(env.paths, env.cwd);
    const exec = createToolExecutor(env.paths);
    const convA = "cccc1111-2222-3333-4444-555566667777";
    const convB = "dddd1111-2222-3333-4444-555566667777";

    // (a) memory_topics: [明细] (<=3 items per project, <=60 chars) + [主题卫生]
    const topicsOut = (await exec.callTool("memory_topics", {})).text;
    assert.match(topicsOut, /\[明细\]（折叠：每个项目线最多列 3 条标题\+首句/);
    assert.match(topicsOut, /安全加固项目」明细 5 条：/);
    assert.match(topicsOut, /（…另 2 条）/);
    const detailLine = topicsOut.split("\n").find((l) => l.includes("安全加固项目」明细 5 条："));
    assert.ok(detailLine);
    const firstSentenceMatches = [...detailLine.matchAll(/— 首句：([^；（]+)/g)];
    assert.equal(firstSentenceMatches.length, 3, "Must display at most 3 detail previews per project line");
    for (const m of firstSentenceMatches) {
      assert.ok(m[1].length <= 60, `Preview sentence exceeded 60 chars: ${m[1].length}`);
    }
    assert.match(topicsOut, /\[主题卫生\] 主题卫生：/);

    // (b) memory_search auto-enables detail:true only when active Dream lease matches session
    const sNormal = (await exec.callTool("memory_search", { query: "hmac_guard", conversationId: convA })).text;
    assert.match(sNormal, /（brief：每主题首条命中行/);
    assert.doesNotMatch(sNormal, /第三条规则/);

    const sExplicit = (await exec.callTool("memory_search", { query: "hmac_guard", detail: true, conversationId: convA })).text;
    assert.doesNotMatch(sExplicit, /（brief：/);
    assert.match(sExplicit, /第三条规则/);

    const granted = grantLease({ convId: convA, ttlMin: 30, pluginData: env.paths.pluginData, dbPath: env.paths.dbPath });
    assert.equal(granted.ok, true);

    const sDreamConvA = (await exec.callTool("memory_search", { query: "hmac_guard", conversationId: convA })).text;
    assert.doesNotMatch(sDreamConvA, /（brief：/);
    assert.match(sDreamConvA, /第三条规则/);

    const sDreamNoConv = (await exec.callTool("memory_search", { query: "hmac_guard" })).text;
    assert.doesNotMatch(sDreamNoConv, /（brief：/);
    assert.match(sDreamNoConv, /第三条规则/);

    const sOtherConvB = (await exec.callTool("memory_search", { query: "hmac_guard", conversationId: convB })).text;
    assert.match(sOtherConvB, /（brief：每主题首条命中行/);

    const callDream = async (toolName, args) => {
      const pre = runPreToolUse({ conversationId: convA, cwd: env.cwd, toolCall: { name: toolName, args } }, env.paths);
      assert.equal(pre.decision, "allow", `PreToolUse denied ${toolName}: ${pre.reason}`);
      const res = await exec.callTool(toolName, { ...args, ...(pre.overwrite || {}) });
      return JSON.parse(res.text);
    };

    // (c) allowDangling guard in memory_dream_patch on global.md / index.md
    const beforeGlobal = fs.readFileSync(path.join(env.paths.memoryRoot, "global.md"), "utf8");
    const danglingRes = await callDream("memory_dream_patch", {
      patches: [
        { topic: ids.detId, action: "append", content: "不应该被半批写入的句子" },
        { file: "global.md", action: "append", content: "- See knowledge/missing-target.md" },
      ],
    });
    assert.equal(danglingRes.ok, false);
    assert.equal(danglingRes.error, "DANGLING_POINTER");
    assert.equal(fs.readFileSync(path.join(env.paths.memoryRoot, "global.md"), "utf8"), beforeGlobal);
    const detTextAfterFail = (await exec.callTool("memory_read", { topic: ids.detId })).text;
    assert.doesNotMatch(detTextAfterFail, /不应该被半批写入的句子/);

    // Descriptive mention ("未落盘") is exempted
    const descRes = await callDream("memory_dream_patch", {
      patches: [{ file: "index.md", action: "append", content: "- 事故记录：knowledge/missing-target.md 未落盘" }],
    });
    assert.equal(descRes.ok, true);

    // Archived session pointer (sessions/archive/2026-01-01.md exists) is allowed
    fs.writeFileSync(path.join(env.paths.memoryRoot, "sessions", "archive", "2026-01-01.md"), "# 2026-01-01\n", "utf8");
    const archPtrRes = await callDream("memory_dream_patch", {
      patches: [{ file: "index.md", action: "append", content: "- 详见 sessions/2026-01-01.md" }],
    });
    assert.equal(archPtrRes.ok, true);

    // Existing file pointer is allowed
    fs.writeFileSync(path.join(env.paths.memoryRoot, "knowledge", "real-target.md"), "# Real\n", "utf8");
    const realPtrRes = await callDream("memory_dream_patch", {
      patches: [{ file: "global.md", action: "append", content: "- See knowledge/real-target.md" }],
    });
    assert.equal(realPtrRes.ok, true);

    // allowDangling: true explicitly bypasses
    const allowRes = await callDream("memory_dream_patch", {
      patches: [{ file: "global.md", action: "append", content: "- See knowledge/still-missing.md" }],
      allowDangling: true,
    });
    assert.equal(allowRes.ok, true);

    // (d) Protected target matrix across all 5 Dream write tools
    // 1. memory_write
    assert.equal((await callDream("memory_write", { topic: ids.cpTopicId, op: "append", text: "x" })).code, "P25_SESSION_TOPIC");
    assert.equal((await callDream("memory_write", { topic: ids.d8Id, op: "append", text: "x" })).code, "DAILY_MEMORY_READONLY");
    assert.equal((await callDream("memory_write", { topic: ids.cpLineId, op: "append", text: "x" })).code, "DAILY_MEMORY_READONLY");
    assert.equal((await callDream("memory_write", { topic: ids.dailyDateId, op: "append", text: "x" })).code, "DAILY_MEMORY_READONLY");
    assert.equal((await callDream("memory_write", { topic: ids.archId, op: "append", text: "x" })).code, "ARCHIVED_READONLY");
    assert.equal((await callDream("memory_write", { topic: ids.noteId, op: "append", text: "x" })).code, "NOTE_TOPIC_DREAM_FORBIDDEN");

    // 2. memory_dream_patch
    assert.equal((await callDream("memory_dream_patch", { patches: [{ file: "projects/foo.md", action: "append", content: "x" }] })).error, "EXPORT_VIEW_READONLY");
    assert.equal((await callDream("memory_dream_patch", { patches: [{ file: "_export/foo.md", action: "append", content: "x" }] })).error, "EXPORT_VIEW_READONLY");
    assert.equal((await callDream("memory_dream_patch", { patches: [{ topic: ids.cpTopicId, action: "append", content: "x" }] })).error, "P25_SESSION_TOPIC");
    assert.equal((await callDream("memory_dream_patch", { patches: [{ topic: ids.d8Id, action: "append", content: "x" }] })).error, "DAILY_MEMORY_READONLY");
    assert.equal((await callDream("memory_dream_patch", { patches: [{ topic: ids.dailyDateId, action: "append", content: "x" }] })).error, "DAILY_MEMORY_READONLY");
    assert.equal((await callDream("memory_dream_patch", { patches: [{ topic: ids.archId, action: "append", content: "x" }] })).error, "ARCHIVED_READONLY");
    assert.equal((await callDream("memory_dream_patch", { patches: [{ topic: ids.noteId, action: "append", content: "x" }] })).error, "NOTE_TOPIC_DREAM_FORBIDDEN");
    assert.equal((await callDream("memory_dream_patch", { patches: [{ topic: "笔记·nonexistent/aabbccdd", action: "append", content: "x" }] })).error, "NOTE_TOPIC_DREAM_FORBIDDEN");
    assert.equal((await callDream("memory_dream_patch", { patches: [{ topic: "2026-12-31", action: "append", content: "x" }] })).error, "DAILY_MEMORY_READONLY");

    // 3. memory_split_topic
    assert.equal((await callDream("memory_split_topic", { topic: ids.noteId, name: "拆分新名", sentence_texts: ["[10:00] 待提炼笔记内容"] })).code, "NOTE_TOPIC_DREAM_FORBIDDEN");
    assert.equal((await callDream("memory_split_topic", { topic: ids.cpTopicId, name: "拆分新名", sentence_texts: ["x"] })).code, "P25_SESSION_TOPIC");
    assert.equal((await callDream("memory_split_topic", { topic: ids.dailyDateId, name: "拆分新名", sentence_texts: ["当日流水记录"] })).code, "DAILY_MEMORY_READONLY");
    assert.equal((await callDream("memory_split_topic", { topic: ids.archId, name: "拆分新名", sentence_texts: ["已归档只读内容"] })).code, "BAD_STATE");

    // 4. memory_review_topic (merge into protected targets)
    assert.equal((await callDream("memory_review_topic", { topic: ids.nrId, verdict: "merge", into: ids.noteId })).code, "NOTE_TOPIC_DREAM_FORBIDDEN");
    assert.equal((await callDream("memory_review_topic", { topic: ids.nrId, verdict: "merge", into: ids.cpTopicId })).code, "P25_SESSION_TOPIC");
    assert.equal((await callDream("memory_review_topic", { topic: ids.nrId, verdict: "merge", into: ids.dailyDateId })).code, "DAILY_MEMORY_READONLY");
    assert.equal((await callDream("memory_review_topic", { topic: ids.nrId, verdict: "merge", into: ids.archId })).code, "BAD_TARGET");
    assert.equal((await callDream("memory_review_topic", { topic: ids.nrId, verdict: "merge", into: "不存在的目标主题xyz" })).code, "TARGET_NOT_FOUND");

    // 5. memory_rename_topic
    assert.equal((await callDream("memory_rename_topic", { topic: ids.noteId, new_name: "普通名1" })).code, "SYSTEM_TOPIC_READONLY");
    assert.equal((await callDream("memory_rename_topic", { topic: ids.cpTopicId, new_name: "普通名2" })).code, "SYSTEM_TOPIC_READONLY");
    assert.equal((await callDream("memory_rename_topic", { topic: ids.d8Id, new_name: "普通名3" })).code, "SYSTEM_TOPIC_READONLY");
    assert.equal((await callDream("memory_rename_topic", { topic: ids.cpLineId, new_name: "普通名4" })).code, "SYSTEM_TOPIC_READONLY");
    assert.equal((await callDream("memory_rename_topic", { topic: ids.dailyDateId, new_name: "普通名5" })).code, "SYSTEM_TOPIC_READONLY");
    assert.equal((await callDream("memory_rename_topic", { topic: ids.idxId, new_name: "普通名6" })).code, "SYSTEM_TOPIC_READONLY");
    assert.equal((await callDream("memory_rename_topic", { topic: ids.detId, new_name: "精确字面量索引2" })).code, "SYSTEM_TOPIC_READONLY");
    assert.equal((await callDream("memory_rename_topic", { topic: ids.archId, new_name: "普通名7" })).code, "ARCHIVED_READONLY");

    revokeLease({ pluginData: env.paths.pluginData, dbPath: env.paths.dbPath });
    exec.close();
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// 4. memory_topics max 40 readTopic cap for [明细]
// ---------------------------------------------------------------------------
await runGroup("4. memory_topics [明细] max 40 reads cap", async () => {
  const env = makeTempEnv("cap40");
  try {
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    ctx.backend.setMeta("schema_version", "1");
    const dom = ctx.store.createDomain("大域", { triggers: ["大域"], actor: "lead" });
    const projWords = [
      "Apollo", "Beacon", "Cipher", "Delta", "Ember",
      "Falcon", "Glacier", "Harbor", "Impulse", "Jasper",
      "Kestrel", "Lantern", "Mirage", "Nebula", "Onyx",
    ];
    const detWords = ["AuthEngine", "StoragePool", "RouterMesh"];
    for (let p = 0; p < 15; p++) {
      const pName = `${projWords[p]}平台模块`;
      const proj = ctx.store.seedTopic({ name: pName, triggers: [`proj_${projWords[p]}`], actor: "plugin" });
      ctx.store.setState(proj.id, "active", { actor: "runtime" });
      ctx.store.linkParent(proj.id, dom.id, { actor: "lead" });
      ctx.store.setLevel(proj.id, "project", { actor: "lead" });
      for (let d = 0; d < 3; d++) {
        const dName = `${projWords[p]}_${detWords[d]}`;
        const det = ctx.store.seedTopic({ name: dName, triggers: [`det_${projWords[p]}_${d}`], actor: "plugin" });
        ctx.store.setState(det.id, "active", { actor: "runtime" });
        ctx.store.linkParent(det.id, proj.id, { actor: "lead" });
        ctx.store.appendSentence({ topic: det.id, text: `内容${projWords[p]}_${d}`, actor: "lead" });
      }
    }
    ctx.close();

    const exec = createToolExecutor(env.paths);
    const out = (await exec.callTool("memory_topics", {})).text;
    const previewCount = (out.match(/— 首句：/g) || []).length;
    assert.equal(previewCount, 40, `Expected max 40 first-sentence reads, got ${previewCount}`);
    exec.close();
  } finally {
    cleanupEnv(env.root);
  }
});

console.log("\nALL 4 SECURITY TEST GROUPS PASSED.");
