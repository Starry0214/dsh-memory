import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolvePaths } from "../lib/config.mjs";
import { openSharedStore } from "../lib/store.mjs";
import { grantLease } from "../lib/auth.mjs";
import { matchProjectByCwd, loadProjectSlice } from "../lib/project-match.mjs";
import { latestCheckpointSlice } from "../lib/search-bm25.mjs";
import { loadHintTable, matchAClassHint, readLatestInputTokens, evaluateNoteReminder } from "../lib/reminders.mjs";
import { readMetrics } from "../lib/metrics.mjs";
import { createToolExecutor } from "../lib/tools-core.mjs";
import { runSessionStart, sectionAwareSlice } from "../hooks/session-start.mjs";
import { runPreToolUse } from "../hooks/pre-tool-use.mjs";
import { runPostToolUse } from "../hooks/post-tool-use.mjs";
import { runPreInvocation } from "../hooks/pre-invocation.mjs";
import * as p25Topics from "../lib/p25-topics.mjs";

function makeTempEnv(name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `agy-parity-${name}-`));
  const dshHome = path.join(root, ".dsh");
  const memoryRoot = path.join(dshHome, "memory");
  const dbPath = path.join(memoryRoot, ".memtopic", "mem.db");
  const pluginData = path.join(root, "plugin-data");
  const agyBrainRoot = path.join(root, "agy-brain");
  const cwd = path.join(root, "repos", "alpha-service");

  fs.mkdirSync(path.join(memoryRoot, ".memtopic"), { recursive: true });
  fs.mkdirSync(path.join(memoryRoot, "projects"), { recursive: true });
  fs.mkdirSync(pluginData, { recursive: true });
  fs.mkdirSync(agyBrainRoot, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });

  fs.writeFileSync(path.join(memoryRoot, ".config.json"), JSON.stringify({ memoryTopicDbEnabled: true }), "utf8");
  fs.writeFileSync(path.join(memoryRoot, "global.md"), "# Global\n- 全局偏好：验证先行\n", "utf8");
  fs.writeFileSync(path.join(memoryRoot, "index.md"), "# Index\n- alpha → projects/alpha.md\n", "utf8");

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
    // ignore cleanup lag
  }
}

async function runGroup(title, fn) {
  process.stdout.write(`Running ${title}... `);
  await fn();
  console.log("PASS");
}

// ---------------------------------------------------------------------------
// 1. Project-level matching, mem.db slice + md fallback, D8 isolation
// ---------------------------------------------------------------------------
await runGroup("1. Project-level injection & D8 checkpoint isolation", async () => {
  const env = makeTempEnv("proj");
  try {
    const subDir = path.join(env.cwd, "src", "api");
    fs.mkdirSync(subDir, { recursive: true });
    const otherProjDir = path.join(env.root, "other-place", "beta-portal");
    fs.mkdirSync(path.join(otherProjDir, "~dsh"), { recursive: true });
    fs.writeFileSync(path.join(otherProjDir, "~dsh", "project.json"), JSON.stringify({ key: "beta-portal" }), "utf8");
    const movedDir = path.join(env.root, "moved-drive", "gamma-alias");
    fs.mkdirSync(movedDir, { recursive: true });

    fs.writeFileSync(
      path.join(env.paths.memoryRoot, "projects", "_index.json"),
      JSON.stringify({
        version: 1,
        projects: [
          {
            key: "alpha-service",
            display: "Alpha 微服务",
            file: "alpha-service.md",
            workdirs: [env.cwd],
            aliases: ["alpha-api"],
          },
          {
            key: "beta-portal",
            display: "Beta 门户",
            file: "beta-portal.md",
            workdirs: [],
            aliases: ["beta"],
          },
          {
            key: "gamma-project",
            display: "Gamma 项目",
            file: "gamma.md",
            workdirs: ["Z:/old-path/gamma"],
            aliases: ["gamma-alias"],
          },
        ],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(env.paths.memoryRoot, "projects", "beta-portal.md"),
      "# Beta 门户\n## Rules\n- Beta 必须使用 HTTPS\n",
      "utf8"
    );

    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    const alphaTopic = ctx.store.createTopic({
      name: "项目：alpha-service",
      triggers: ["alpha-service", "网关熔断"],
      actor: "lead",
      state: "active",
    });
    ctx.store.appendSentence({ topic: alphaTopic.id, text: "Alpha 关键规则：网关熔断阈值 50ms", actor: "lead" });

    // D8 legacy checkpoint line with two projects' sentences
    const d8 = ctx.store.createDomain(p25Topics.D8_DOMAIN_NAME, { triggers: ["日记忆"], actor: "lead" });
    const legacyLine = ctx.store.seedTopic({ name: p25Topics.LEGACY_LINE_NAME, actor: "plugin" });
    ctx.store.linkParent(legacyLine.id, d8.id, { actor: "runtime" });
    ctx.store.setLevel(legacyLine.id, "project", { actor: "runtime" });
    ctx.store.setState(legacyLine.id, "active", { actor: "runtime" });
    const today = new Date();
    const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const d8Day = ctx.store.seedTopic({ name: day, actor: "plugin" });
    ctx.store.linkParent(d8Day.id, legacyLine.id, { actor: "runtime" });
    ctx.store.setState(d8Day.id, "active", { actor: "runtime" });
    ctx.store.appendSentence({ topic: d8Day.id, text: "beta-portal 今日完成了首页改版", actor: "runtime" });
    ctx.store.appendSentence({ topic: d8Day.id, text: "alpha-service 今日上线了熔断器配置", actor: "runtime" });

    // 1. Workdir containment match (subdir under workdir)
    const mAlpha = matchProjectByCwd(subDir, env.paths.memoryRoot);
    assert.equal(mAlpha.hits.length, 1);
    assert.equal(mAlpha.hits[0].key, "alpha-service");
    const sliceAlpha = loadProjectSlice(ctx.store, mAlpha.hits[0], env.paths.memoryRoot, sectionAwareSlice, 2000);
    assert.match(sliceAlpha, /网关熔断阈值 50ms/);

    // 2. Marker ~dsh/project.json match + md fallback
    const mBeta = matchProjectByCwd(otherProjDir, env.paths.memoryRoot);
    assert.equal(mBeta.hits[0].key, "beta-portal");
    const sliceBeta = loadProjectSlice(ctx.store, mBeta.hits[0], env.paths.memoryRoot, sectionAwareSlice, 2000);
    assert.match(sliceBeta, /Beta 必须使用 HTTPS/);

    // 3. Basename alias fallback
    const mGamma = matchProjectByCwd(movedDir, env.paths.memoryRoot);
    assert.equal(mGamma.hits[0].key, "gamma-project");

    // 4. Shallow root (C:\) must NOT hit any project
    const mShallow = matchProjectByCwd("C:\\", env.paths.memoryRoot);
    assert.equal(mShallow.hits.length, 0);

    // 5. D8 daily fallback isolates sentences by matched project
    const cpAlpha = latestCheckpointSlice(ctx.store, subDir, {
      projKey: "alpha-service",
      projAliases: ["alpha-api"],
    });
    assert.match(cpAlpha, /alpha-service 今日上线/);
    assert.doesNotMatch(cpAlpha, /beta-portal 今日完成/);
    ctx.close();

    // 6. SessionStart end-to-end injects 【项目记忆（Alpha 微服务）】 and records metric
    const ss = await runSessionStart({ conversationId: "aaaa1111-2222-3333-4444-555566667777", cwd: subDir }, env.paths);
    const injected = ss.injectSteps[0].systemMessage.systemMessage;
    assert.match(injected, /【项目记忆（Alpha 微服务）】/);
    assert.match(injected, /网关熔断阈值 50ms/);
    const metrics = readMetrics(env.paths.pluginData);
    assert.equal(metrics.injections.sessionStart, 1);
    assert.equal(metrics.injections.projectHits, 1);
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// 2. A-class keyword trigger & 15% context-occupancy memory_note reminder
// ---------------------------------------------------------------------------
await runGroup("2. A-class keyword hints & 15% context note reminder", async () => {
  const env = makeTempEnv("remind");
  try {
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    const t1 = ctx.store.createTopic({ name: "智检API鉴权坑", triggers: ["智检API", "kbguid"], actor: "lead", state: "active" });
    ctx.store.appendSentence({ topic: t1.id, text: "kbguid 必须传 32 位小写十六进制", actor: "lead" });
    const t2 = ctx.store.createTopic({ name: "OA签名流程", triggers: ["OA签名"], actor: "lead", state: "active" });
    ctx.store.appendSentence({ topic: t2.id, text: "OA签名用 HMAC-SHA256", actor: "lead" });
    ctx.close();

    const table = await loadHintTable(env.paths);
    assert.ok(table.length >= 2);

    // Hit on userSeq=1
    const st = { userSeq: 1, lastASeq: 0, seenATopics: [] };
    const hit1 = matchAClassHint("帮我查一下 kbguid 参数报错的原因", table, st);
    assert.ok(hit1);
    assert.equal(hit1.keyword, "kbguid");
    st.lastASeq = 1;
    st.seenATopics.push(hit1.topicId);

    // 2-turn cooldown blocks userSeq=2
    st.userSeq = 2;
    assert.equal(matchAClassHint("OA签名怎么算？", table, st), null);

    // userSeq=3 clears cooldown and hits t2, while already-seen t1 is deduped
    st.userSeq = 3;
    assert.equal(matchAClassHint("再问一次 kbguid", table, st), null);
    const hit2 = matchAClassHint("OA签名怎么算？", table, st);
    assert.ok(hit2);
    assert.equal(hit2.keyword, "OA签名");

    // Transcript tail-read + 15% / 30% / compaction reset
    const trFile = path.join(env.root, "transcript.jsonl");
    fs.writeFileSync(
      trFile,
      [
        JSON.stringify({ step_index: 1, input_tokens: 12000 }),
        JSON.stringify({ step_index: 2, input_tokens: 34000 }),
      ].join("\n"),
      "utf8"
    );
    const tok = readLatestInputTokens(trFile);
    assert.equal(tok.inputTokens, 34000);

    const nState = { lastMaxTokens: 0, noteLevel: 0, lastNoteAt: 0 };
    const baseNow = 1_750_000_000_000;
    // 34000 / 200000 = 17% -> level 1 triggers
    const r1 = evaluateNoteReminder({ inputTokens: 34000, invocationNum: 2, state: nState, now: baseNow, contextWindow: 200000 });
    assert.equal(r1.triggered, true);
    assert.equal(r1.mode, "tokens");
    assert.equal(r1.level, 1);

    // 65000 / 200000 = 32% within 60s cooldown -> suppressed
    assert.equal(
      evaluateNoteReminder({ inputTokens: 65000, invocationNum: 3, state: nState, now: baseNow + 10_000, contextWindow: 200000 }),
      null
    );

    // After 60s -> level 2 triggers
    const r2 = evaluateNoteReminder({ inputTokens: 65000, invocationNum: 4, state: nState, now: baseNow + 65_000, contextWindow: 200000 });
    assert.equal(r2.triggered, true);
    assert.equal(r2.level, 2);

    // Compaction drop: 65000 -> 18000 (<50%) resets level & fires compaction reminder
    const rCmp = evaluateNoteReminder({ inputTokens: 18000, invocationNum: 5, state: nState, now: baseNow + 70_000, contextWindow: 200000 });
    assert.equal(rCmp.triggered, true);
    assert.equal(rCmp.mode, "compaction");
    assert.equal(nState.noteLevel, 0);

    // End-to-end PreInvocation suppresses under Dream lease
    const conv = "bbbb2222-3333-4444-5555-666677778888";
    const resNormal = await runPreInvocation(
      { conversationId: conv, lastUserInput: "检查一下 智检API 鉴权", transcriptPath: trFile, invocationNum: 2 },
      env.paths,
      () => baseNow
    );
    assert.equal(resNormal.injectSteps.length, 2); // A-class + 15% note reminder

    const dreamConv = "cccc3333-4444-5555-6666-777788889999";
    grantLease({ convId: dreamConv, pluginData: env.paths.pluginData, dbPath: env.paths.dbPath });
    const resDream = await runPreInvocation(
      { conversationId: dreamConv, lastUserInput: "检查一下 智检API 鉴权", transcriptPath: trFile, invocationNum: 2 },
      env.paths,
      () => baseNow
    );
    assert.deepEqual(resDream, {});
  } finally {
    cleanupEnv(env.root);
  }
});

// ---------------------------------------------------------------------------
// 3. Telemetry & reminder conversion tracking + zero DSH dotfile writes
// ---------------------------------------------------------------------------
await runGroup("3. Telemetry, reminder conversion & zero DSH dotfile writes", async () => {
  const env = makeTempEnv("metrics");
  try {
    const ctx = await openSharedStore(env.paths, { createIfMissing: true });
    const t = ctx.store.createTopic({ name: "支付网关回调", triggers: ["回调验签"], actor: "lead", state: "active" });
    ctx.store.appendSentence({ topic: t.id, text: "验签字段按 ASCII 升序拼接", actor: "lead" });
    ctx.close();

    const conv = "dddd4444-5555-6666-7777-888899990000";
    const now = Date.now();

    // Trigger A-class + 15-turn note reminder in PreInvocation
    const trFile = path.join(env.root, "tr.jsonl");
    fs.writeFileSync(trFile, JSON.stringify({ step_index: 1, input_tokens: 35000 }) + "\n", "utf8");
    await runPreInvocation({ conversationId: conv, lastUserInput: "帮看下 回调验签", transcriptPath: trFile, invocationNum: 1 }, env.paths, () => now);

    // Trigger B-tier error reminder
    const errPayload = { conversationId: conv, toolCall: { name: "run_command" }, error: "ERR_SIG_FAIL" };
    runPostToolUse(errPayload, env.paths, () => now + 100);
    runPostToolUse(errPayload, env.paths, () => now + 200);
    await runPreInvocation({ conversationId: conv, invocationNum: 2 }, env.paths, () => now + 300);

    // Follow up with memory_search + memory_note
    const exec = createToolExecutor(env.paths);
    await exec.callTool("memory_search", { query: "回调验签" }, { conversationId: conv });
    await exec.callTool("memory_search", { query: "totally_missing_xyz_token" }, { conversationId: conv });
    const preNote = runPreToolUse(
      { conversationId: conv, cwd: env.cwd, toolCall: { name: "memory_note", args: { text: "新结论" } } },
      env.paths
    );
    await exec.callTool("memory_note", { text: "新结论", ...preNote.overwrite });

    // Gate block metric
    runPreToolUse(
      { conversationId: conv, cwd: env.cwd, toolCall: { name: "memory_write", args: { topic: t.id, op: "append", text: "x" } } },
      env.paths
    );

    const selfcheck = (await exec.callTool("memory_onboard", { action: "selfcheck" })).text;
    assert.match(selfcheck, /8\. 使用频率与转化率统计：PASS/);
    assert.match(selfcheck, /search=2次/);
    assert.match(selfcheck, /note=1/);

    const m = readMetrics(env.paths.pluginData);
    assert.equal(m.search.calls, 2);
    assert.equal(m.search.misses, 1);
    assert.equal(m.note.calls, 1);
    assert.equal(m.note.created, 1);
    assert.equal(m.reminders.aTriggered, 1);
    assert.equal(m.reminders.aFollowed, 1);
    assert.equal(m.reminders.bTriggered, 1);
    assert.equal(m.reminders.bFollowed, 1);
    assert.equal(m.reminders.noteTriggered, 1);
    assert.equal(m.reminders.noteFollowed, 1);
    assert.equal(m.gates.writeDenied, 1);

    // Ensure NO DSH runtime dotfiles were written in temp memoryRoot
    assert.equal(fs.existsSync(path.join(env.paths.memoryRoot, ".monitor.json")), false);
    assert.equal(fs.existsSync(path.join(env.paths.memoryRoot, ".integrate.json")), false);

    exec.close();
  } finally {
    cleanupEnv(env.root);
  }
});

console.log("\nALL 3 PARITY ENHANCEMENT TEST GROUPS PASSED.");
