import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openMemoryStore } from "../../memory-core/src/index.mjs";
import { createHttpMemoryServer } from "../../memory-server/src/http-server.mjs";
import { createLocalConsoleServer } from "../src/local-server.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "local-console-test-"));
const localMemRoot = path.join(tmpRoot, "memory");
const localDbPath = path.join(localMemRoot, ".memtopic", "mem.db");
const configPath = path.join(localMemRoot, ".local-console.json");
const syncStatePath = path.join(localMemRoot, ".memtopic", ".cloud-sync-state.json");
const cloudDataDir = path.join(tmpRoot, "cloud-data");

fs.mkdirSync(localMemRoot, { recursive: true });
fs.writeFileSync(path.join(localMemRoot, "global.md"), "# 全局记忆\n- 称呼：starry\n", "utf8");
fs.writeFileSync(path.join(localMemRoot, "index.md"), "# 记忆索引\n- 本地控制台\n", "utf8");

const seed = await openMemoryStore({ dbPath: localDbPath, createIfMissing: true });
const tid = seed.runWrite(() => {
  const cr = seed.store.createTopic({ name: "独立本地控制台验证", triggers: ["本地控制台"], actor: "dream" });
  seed.store.setState(cr.id, "active", { actor: "runtime", reason: "seed" });
  seed.store.appendSentence({ topic: cr.id, text: "本地控制台完全解耦 DSH 运行。", src: "test.md", actor: "dream" });
  return cr.id;
});
seed.close();

const TOK_SYNC = "tok-local-console-sync-123456";
const TOK_GEM = "tok-local-console-gem-123456";

const cloudApp = createHttpMemoryServer({
  dataDir: cloudDataDir,
  host: "127.0.0.1",
  port: 0,
  tokens: [
    { id: "sync", token: TOK_SYNC, role: "sync_daemon", client: "local-sync" },
    { id: "gem", token: TOK_GEM, role: "cloud_agent", client: "gemini-web" },
  ],
  log: () => {},
});
const cloudAddr = await cloudApp.start();
const cloudUrl = `http://127.0.0.1:${cloudAddr.port}`;

const seenLlmBodies = [];
const localApp = createLocalConsoleServer({
  memoryRoot: localMemRoot,
  dbPath: localDbPath,
  configPath,
  syncStatePath,
  host: "127.0.0.1",
  port: 0,
  fetchImpl: async (url, init) => {
    if (String(url).includes("/chat/completions")) {
      const reqBody = JSON.parse(String(init?.body || "{}"));
      seenLlmBodies.push(reqBody);
      if (Array.isArray(reqBody.tools) && reqBody.tools.length) {
        const hasToolMsg = (reqBody.messages || []).some((m) => m.role === "tool");
        if (!hasToolMsg) {
          return new Response(
            JSON.stringify({
              model: reqBody.model,
              usage: { prompt_tokens: 1200, completion_tokens: 180, total_tokens: 1380 },
              choices: [
                {
                  message: {
                    role: "assistant",
                    reasoning_content: "先用 memory_read 读取已有主题确认是否追加。",
                    content: "正在核查候选主题…",
                    tool_calls: [
                      {
                        id: "call-read-1",
                        type: "function",
                        function: {
                          name: "memory_read",
                          arguments: JSON.stringify({ topic: tid }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            model: reqBody.model,
            usage: { prompt_tokens: 1600, completion_tokens: 220, total_tokens: 1820 },
            choices: [
              {
                message: {
                  role: "assistant",
                  reasoning_content: "已确认目标主题内容，提交结构化整理计划。",
                  content: "",
                  tool_calls: [
                    {
                      id: "call-plan-1",
                      type: "function",
                      function: {
                        name: "submit_dream_plan",
                        arguments: JSON.stringify({
                          summary: "提炼测试笔记并追加到现有主题",
                          operations: [
                            {
                              type: "append",
                              topicId: tid,
                              text: "半自动 Dream 验证通过：微 Agent 只读探索 + 事务落盘。",
                              sourceNoteIds: [],
                              reason: "归并新产生的验证结论",
                            },
                          ],
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          model: reqBody.model,
          usage: { prompt_tokens: 500, completion_tokens: 80, total_tokens: 580 },
          choices: [
            {
              message: {
                reasoning_content: "已检索并核对原文。",
                content: `归纳回答：[${tid}] 本地控制台完全解耦 DSH 运行。`,
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return fetch(url, init);
  },
  log: () => {},
});
const localAddr = await localApp.start();
const localUrl = `http://127.0.0.1:${localAddr.port}`;

let passed = 0;
let failed = 0;
async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}

try {
  await runTest("T1: Local console UI HTML & overview/search/topics/topic/bootstrap APIs", async () => {
    const html = await fetch(`${localUrl}/`).then((r) => r.text());
    assert.match(html, /DSH MEMORY · LOCAL/);
    assert.match(html, /本地记忆库总览/);

    const ovResp = await fetch(`${localUrl}/api/local/overview`);
    assert.equal(ovResp.headers.get("access-control-allow-origin"), "*");
    const ov = await ovResp.json();
    assert.equal(ov.ok, true);
    assert.equal(ov.topics.total, 1);

    const srch = await fetch(`${localUrl}/api/local/search?q=${encodeURIComponent("本地控制台")}`).then((r) => r.json());
    assert.equal(srch.ok, true);
    assert.match(srch.text, /独立本地控制台验证/);

    const detail = await fetch(`${localUrl}/api/local/topic/${encodeURIComponent(tid)}`).then((r) => r.json());
    assert.equal(detail.ok, true);
    assert.equal(detail.sentences.length, 1);

    const bp = await fetch(`${localUrl}/api/local/bootstrap`).then((r) => r.json());
    assert.equal(bp.ok, true);
    assert.match(bp.globalMd, /starry/);
  });

  await runTest("T2: Save config masks secrets & keeps existing secret when empty string submitted", async () => {
    const saved = await fetch(`${localUrl}/api/local/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sync: { cloudUrl, syncToken: TOK_SYNC, autoSyncEnabled: false, intervalSec: 600 },
        enhancers: {
          embedding: { enabled: true, url: "https://example.com/v1", model: "emb-1", apiKey: "sk-secret-abcdef123456" },
        },
      }),
    }).then((r) => r.json());
    assert.equal(saved.ok, true);
    assert.equal(saved.config.sync.syncToken.hasSecret, true);
    assert.ok(!JSON.stringify(saved).includes(TOK_SYNC), "plaintext syncToken must never leak in API response");
    assert.ok(!JSON.stringify(saved).includes("sk-secret-abcdef123456"), "plaintext apiKey must never leak");

    // Re-saving with empty secret preserves existing secret
    const saved2 = await fetch(`${localUrl}/api/local/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sync: { cloudUrl, syncToken: "", autoSyncEnabled: false, intervalSec: 300 },
      }),
    }).then((r) => r.json());
    assert.equal(saved2.config.sync.syncToken.hasSecret, true);
    assert.equal(saved2.config.sync.intervalSec, 300);
  });

  await runTest("T3: One-click sync via POST /api/local/sync/run pulls cloud note and pushes mirror", async () => {
    // Cloud client posts a note
    const note = await fetch(`${cloudUrl}/api/note`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_GEM}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "来自云端的同步测试笔记" }),
    }).then((r) => r.json());
    assert.equal(note.ok, true);

    // Local console triggers one-click sync
    const syncRes = await fetch(`${localUrl}/api/local/sync/run`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: "both" }),
    }).then((r) => r.json());
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.pull.inserted, 1);
    assert.equal(syncRes.push.skipped, false);

    // Cloud search immediately sees local topic after push
    const cloudSearch = await fetch(`${cloudUrl}/api/search?q=${encodeURIComponent("本地控制台")}&format=text`, {
      headers: { Authorization: `Bearer ${TOK_GEM}` },
    }).then((r) => r.text());
    assert.match(cloudSearch, /独立本地控制台验证/);

    const hist = await fetch(`${localUrl}/api/local/sync/history`).then((r) => r.json());
    assert.equal(hist.items.length, 1);
    assert.equal(hist.items[0].ok, true);
  });

  await runTest("T4: GET /api/local/stats aggregates .monitor.json, .integrate.json, and mem.db", async () => {
    fs.writeFileSync(
      path.join(localMemRoot, ".monitor.json"),
      JSON.stringify({
        updatedAt: Date.now(),
        hints: { A: 12, B: 5, C: 2, D: 1, E: 0, W: 20, BRK: 0 },
        followed: 8,
        ignored: 12,
        capped: 3,
        queries: 25,
        byDomain: { "插件解耦": 9 },
        cost: {
          totals: {
            dream: { n: 2, ok: 2, inTokens: 10000, outTokens: 500, cacheReadTokens: 8000 },
            memorySearch: { n: 20, miss: 2, durMs: 2400 },
            checkpointWrite: { n: 4, fail: 0 },
          },
          daily: { "2026-12-01": { memorySearch: { n: 5 }, checkpointWrite: { n: 1 }, dream: { n: 1 } } },
        },
        events: [{ t: Date.now(), type: "tool", detail: { name: "memory_search" } }],
      }),
      "utf8"
    );
    fs.writeFileSync(
      path.join(localMemRoot, ".integrate.json"),
      JSON.stringify({ integrateCount: 7, lastSuccessAt: Date.now() }),
      "utf8"
    );

    const st = await fetch(`${localUrl}/api/local/stats`).then((r) => r.json());
    assert.equal(st.ok, true);
    assert.equal(st.reminders.A, 12);
    assert.equal(st.reminders.followRatePct, 40);
    assert.equal(st.dream.integrateCount, 7);
    assert.equal(st.dream.cacheHitPct, 80);
    assert.equal(st.dream.searchHitPct, 90);
    assert.equal(st.topDomains[0].name, "插件解耦");
    assert.equal(st.recentEvents.length, 1);
  });

  await runTest("T5: Universal LLM config + /api/local/llm/test + /api/local/ask RAG synthesis", async () => {
    const saveRes = await fetch(`${localUrl}/api/local/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enhancers: {
          assistantLlm: {
            enabled: true,
            url: "https://mock-llm.local/v1/chat/completions",
            model: "deepseek-chat",
            apiKey: "sk-llm-secret-123456",
          },
        },
      }),
    }).then((r) => r.json());
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.config.enhancers.assistantLlm.enabled, true);

    const testRes = await fetch(`${localUrl}/api/local/llm/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.equal(testRes.ok, true);

    const askRes = await fetch(`${localUrl}/api/local/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "本地控制台" }),
    }).then((r) => r.json());
    assert.equal(askRes.ok, true);
    assert.match(askRes.answer, /本地控制台完全解耦/);
    assert.equal(askRes.citations.length, 1);
    assert.equal(askRes.citations[0].id, tid);
  });

  await runTest("T6: Resolves bundled memtopic/src enhancers even when data .memtopic/src is absent", async () => {
    const seed2 = await openMemoryStore({ dbPath: localDbPath, createIfMissing: false });
    seed2.runWrite(() => {
      const cr2 = seed2.store.createTopic({ name: "本地控制台增强检索测试", triggers: ["本地控制台"], actor: "dream" });
      seed2.store.setState(cr2.id, "active", { actor: "runtime", reason: "seed2" });
      seed2.store.appendSentence({ topic: cr2.id, text: "第二条关于本地控制台的记忆，用于触发精排。", src: "test.md", actor: "dream" });
    });
    seed2.close();

    let rerankCalled = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/mock-rerank")) {
        const auth = init?.headers?.authorization || init?.headers?.Authorization || "";
        assert.equal(auth, "Bearer sk-rerank-mock", "expected rerank API key via credentials adapter");
        rerankCalled += 1;
        return new Response(
          JSON.stringify({
            results: [
              { index: 1, relevance_score: 0.99 },
              { index: 0, relevance_score: 0.5 },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return origFetch(url, init);
    };

    try {
      await origFetch(`${localUrl}/api/local/config`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enhancers: {
            rerank: {
              enabled: true,
              url: "https://mock-rerank.local/v1/rerank",
              model: "bge-reranker-v2-m3",
              apiKey: "sk-rerank-mock",
            },
          },
        }),
      });

      const srch = await origFetch(`${localUrl}/api/local/search?q=${encodeURIComponent("本地控制台")}`).then((r) => r.json());
      assert.equal(srch.ok, true);
      assert.equal(rerankCalled >= 1, true, "expected bundled cloud-rerank.mjs to be loaded and called");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runTest("T7: Thinking mode & reasoningEffort config + request parameter propagation", async () => {
    seenLlmBodies.length = 0;
    const cfgRes = await fetch(`${localUrl}/api/local/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enhancers: {
          assistantLlm: {
            enabled: true,
            url: "https://mock-llm.local/v1/chat/completions",
            model: "qwen3-max",
            apiKey: "sk-llm-secret-123456",
            thinkingEnabled: true,
            reasoningEffort: "high",
            contextWindow: 64000,
          },
        },
      }),
    }).then((r) => r.json());
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.config.enhancers.assistantLlm.thinkingEnabled, true);
    assert.equal(cfgRes.config.enhancers.assistantLlm.reasoningEffort, "high");
    assert.equal(cfgRes.config.enhancers.assistantLlm.contextWindow, 64000);

    const testRes = await fetch(`${localUrl}/api/local/llm/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thinkingEnabled: true, reasoningEffort: "high" }),
    }).then((r) => r.json());
    assert.equal(testRes.ok, true);
    assert.equal(testRes.hasReasoning, true);
    const lastReq = seenLlmBodies.at(-1);
    assert.equal(lastReq.reasoning_effort, "high");
    assert.equal(lastReq.enable_thinking, true);
  });

  await runTest("T8: Semi-auto Dream scan -> SSE micro-agent plan (2M cap) -> apply & lock guard", async () => {
    const seedNote = await openMemoryStore({ dbPath: localDbPath, createIfMissing: false });
    let noteTid = "";
    let pointerNoteTid = "";
    let draftTid = "";
    try {
      seedNote.runWrite(() => {
        const cr = seedNote.store.createTopic({ name: "笔记·E-测试/abc12345", triggers: ["abc12345"], actor: "runtime" });
        seedNote.store.setState(cr.id, "active", { actor: "runtime", reason: "seed-note" });
        seedNote.store.appendSentence({
          topic: cr.id,
          text: "半自动 Dream 需要实时对话界面，单轮上限 200 万 tokens。",
          src: "note:abc12345",
          actor: "runtime",
        });
        noteTid = cr.id;

        const ptr = seedNote.store.createTopic({ name: "笔记·E-已提炼/def67890", triggers: ["def67890"], actor: "runtime" });
        seedNote.store.setState(ptr.id, "active", { actor: "runtime", reason: "seed-ptr" });
        seedNote.store.appendSentence({
          topic: ptr.id,
          text: `2026-12-02 已提炼 2 句 → ${tid}（原文 session_search sid8=def67890 可查）`,
          src: "note:def67890",
          actor: "runtime",
        });
        pointerNoteTid = ptr.id;

        const dr = seedNote.store.createTopic({ name: "待转正测试主题", triggers: ["待转正"], actor: "runtime" });
        seedNote.store.appendSentence({
          topic: dr.id,
          text: "一个等待人工点击确认转正的候选主题。",
          src: "test.md",
          actor: "runtime",
        });
        seedNote.store.setState(dr.id, "draft", { actor: "runtime", reason: "keep-draft" });
        draftTid = dr.id;
      });
    } finally {
      seedNote.close();
    }

    const scanRes = await fetch(`${localUrl}/api/local/dream/scan?preSearch=0`).then((r) => r.json());
    assert.equal(scanRes.ok, true);
    const scannedNote = scanRes.pendingNotes.find((n) => n.id === noteTid);
    assert.ok(scannedNote, "pending note should be scanned");
    assert.equal(scannedNote.charCount > 0, true, "note charCount must be > 0");
    assert.equal(scanRes.pendingNotes.some((n) => n.id === pointerNoteTid), false, "refined pointer note must be skipped");
    assert.equal(scanRes.stats.refinedNotesSkipped >= 1, true);
    const scannedDraft = scanRes.draftTopics.find((d) => d.id === draftTid);
    assert.ok(scannedDraft && scannedDraft.charCount > 0, "draft topic with sentences/chars should be listed");

    const planStart = await fetch(`${localUrl}/api/local/dream/plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ noteIds: [noteTid], preSearch: false }),
    }).then((r) => r.json());
    assert.equal(planStart.ok, true);
    assert.equal(planStart.maxTokens, 2_000_000);

    const sseText = await fetch(`${localUrl}/api/local/dream/stream?id=${encodeURIComponent(planStart.sessionId)}`).then((r) => r.text());
    const events = sseText
      .split(/\r?\n\r?\n/)
      .filter((blk) => blk.startsWith("data: "))
      .map((blk) => JSON.parse(blk.slice(6)));
    assert.equal(events.some((e) => e.type === "session_start"), true);
    assert.equal(events.some((e) => e.type === "llm_response" && e.reasoning), true);
    assert.equal(events.some((e) => e.type === "tool_result" && e.toolName === "memory_read"), true);
    const readyEv = events.find((e) => e.type === "plan_ready");
    assert.ok(readyEv && readyEv.plan && readyEv.plan.operations.length === 1);
    assert.equal(readyEv.plan.operations[0].checked, true);

    // Simulate active .dream.lock from DSH and verify 409 lock protection
    const lockFile = path.join(path.dirname(localDbPath), ".dream.lock");
    fs.writeFileSync(lockFile, JSON.stringify({ holder: "dsh-dream-subagent", pid: 999999, startedAt: Date.now() }));
    const blockedResp = await fetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: planStart.sessionId,
        sourceNoteIds: [noteTid],
        operations: readyEv.plan.operations,
      }),
    });
    assert.equal(blockedResp.status, 409);
    fs.rmSync(lockFile, { force: true });

    // Also simulate active DSH in-process Dream via .integrate.json progress.status=running
    const integPath = path.join(localMemRoot, ".integrate.json");
    const origInteg = JSON.parse(fs.readFileSync(integPath, "utf8"));
    fs.writeFileSync(
      integPath,
      JSON.stringify({
        ...origInteg,
        progress: {
          status: "running",
          startedAt: Date.now(),
          updatedAt: Date.now(),
          finishedAt: Date.now() - 60_000,
          steps: 9,
          lastTool: "memory_read",
        },
      })
    );
    const lockPoll = await fetch(`${localUrl}/api/local/dream/lock`).then((r) => r.json());
    assert.equal(lockPoll.lockStatus.locked, true);
    assert.equal(lockPoll.lockStatus.source, "dsh-integrate");
    const blockedByDsh = await fetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: planStart.sessionId,
        sourceNoteIds: [noteTid],
        operations: readyEv.plan.operations,
      }),
    });
    assert.equal(blockedByDsh.status, 409);
    fs.writeFileSync(integPath, JSON.stringify(origInteg));

    // Verify persisted draft plan can be restored before applying
    const savedBefore = await fetch(`${localUrl}/api/local/dream/last-plan`).then((r) => r.json());
    assert.equal(savedBefore.ok, true);
    assert.equal(savedBefore.saved.sessionId, planStart.sessionId);

    // Also include a review -> active op to verify actor:"user" setState succeeds
    const opsWithReview = [
      ...readyEv.plan.operations,
      {
        opId: "op-2",
        type: "review",
        topicId: draftTid,
        targetState: "active",
        checked: true,
        reason: "用户确认转正",
      },
    ];

    // Now apply cleanly
    const applyRes = await fetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: planStart.sessionId,
        sourceNoteIds: [noteTid],
        operations: opsWithReview,
      }),
    }).then((r) => r.json());
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.succeeded, 2);
    assert.equal(applyRes.failed, 0);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(fs.existsSync(applyRes.backupPath), true);

    // Draft plan should be cleared once all operations succeed
    const savedAfter = await fetch(`${localUrl}/api/local/dream/last-plan`).then((r) => r.json());
    assert.equal(savedAfter.saved, null);

    // Verify new sentence is searchable & .integrate.json recorded noteTid
    const topicAfter = await fetch(`${localUrl}/api/local/topic/${tid}`).then((r) => r.json());
    assert.equal(topicAfter.sentences.some((s) => s.text.includes("半自动 Dream 验证通过")), true);
    const integrateJson = JSON.parse(fs.readFileSync(path.join(localMemRoot, ".integrate.json"), "utf8"));
    assert.ok(integrateJson.dreamed[`topic:${noteTid}`]);
  });

  await runTest("T9: Auto-compacts old tool messages when exceeding 70% of configured contextWindow", async () => {
    const { compactOldToolMessages } = await import("../src/dream-runner.mjs");
    const longToolBody = "长主题内容片段。".repeat(200);
    const msgs = [
      { role: "system", content: "sys" },
      { role: "user", content: "init" },
      { role: "assistant", content: null, tool_calls: [{ id: "1" }] },
      { role: "tool", tool_call_id: "1", content: longToolBody },
      { role: "assistant", content: "mid" },
      { role: "user", content: "next" },
    ];
    // contextWindow=8192 -> 70% = 5734. Below threshold: no compaction.
    const rLow = compactOldToolMessages(msgs, { lastPromptTokens: 5000, contextWindow: 8192 });
    assert.equal(rLow.thresholdTokens, 5734);
    assert.equal(rLow.compacted, 0);

    // Above 70% threshold (6000 >= 5734): collapses older tool output cleanly.
    const rHigh = compactOldToolMessages(msgs, { lastPromptTokens: 6000, contextWindow: 8192 });
    assert.equal(rHigh.compacted, 1);
    assert.equal(rHigh.savedChars > 500, true);
    assert.match(msgs[3].content, /已自动折叠较早工具返回/);
  });

  await runTest("T10: Persists dream.maxTokens (20M) & retries truncated submit_dream_plan JSON instead of returning 0 ops", async () => {
    const cfgSave = await fetch(`${localUrl}/api/local/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dream: { maxTokens: 20_000_000, maxSteps: 32 } }),
    }).then((r) => r.json());
    assert.equal(cfgSave.ok, true);
    assert.equal(cfgSave.config.dream.maxTokens, 20_000_000);
    assert.equal(cfgSave.config.dream.maxSteps, 32);

    const { DreamSessionManager } = await import("../src/dream-runner.mjs");
    const mgr = new DreamSessionManager();
    let callNum = 0;
    const fakeFetch = async () => {
      callNum += 1;
      if (callNum === 1) {
        return new Response(
          JSON.stringify({
            model: "deepseek-chat",
            usage: { prompt_tokens: 800, completion_tokens: 4096, total_tokens: 4896 },
            choices: [
              {
                finish_reason: "length",
                message: {
                  role: "assistant",
                  tool_calls: [
                    {
                      id: "call-trunc",
                      type: "function",
                      function: {
                        name: "submit_dream_plan",
                        arguments: '{"summary":"被截断的方案","operations":[{"type":"append","topicId":"T-0001","text":"未写完',
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          model: "deepseek-chat",
          usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 },
          choices: [
            {
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                tool_calls: [
                  {
                    id: "call-ok",
                    type: "function",
                    function: {
                      name: "submit_dream_plan",
                      arguments: JSON.stringify({
                        summary: "重传完整方案",
                        operations: [{ type: "append", topicId: tid, text: "重传后成功解析", reason: "test" }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };

    const storeCtx = await openMemoryStore({ dbPath: localDbPath, createIfMissing: false });
    try {
      const { createMemoryCore, createLocalStandardAuth } = await import("../../memory-core/src/index.mjs");
      const testCore = createMemoryCore({
        dbPath: localDbPath,
        memoryRoot: localMemRoot,
        mode: "local",
        readonly: false,
        storeContext: storeCtx,
        authAdapter: createLocalStandardAuth(),
      });
      const sess = await mgr.startPlanSession({
        ensureStore: async () => storeCtx,
        core: testCore,
        llmCfg: { url: "https://mock.local/v1/chat/completions", model: "deepseek-chat", apiKey: "sk-x", thinkingEnabled: true },
        selection: { notes: [], instructions: [], overlimit: [], drafts: [] },
        extraPrompt: "整理测试",
        maxTokens: 20_000_000,
        fetchImpl: fakeFetch,
      });
      for (let i = 0; i < 40 && sess.status === "running"; i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(sess.status, "ready");
      assert.equal(sess.maxTokens, 20_000_000);
      assert.equal(callNum, 2);
      assert.equal(sess.events.some((e) => e.type === "tool_result" && e.isError === true), true);
      assert.equal(sess.plan.operations.length, 1);
      assert.equal(sess.plan.summary, "重传完整方案");
    } finally {
      storeCtx.close();
    }
  });

  await runTest("T11: applyDreamPlan create succeeds for active/draft and gray-zone confirm without actor:dream setState error", async () => {
    const applyCreateRes = await fetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        operations: [
          {
            opId: "op-create-active",
            type: "create",
            name: "半自动 Dream 新建主题验收",
            triggers: ["Dream新建主题"],
            text: "- 第一条长期结论\n- 第二条长期结论",
            checked: true,
            reason: "测试新建主题默认为 active",
          },
          {
            opId: "op-create-draft",
            type: "create",
            name: "离线草稿策略验证",
            triggers: ["离线草稿策略"],
            text: "仅保存为 draft 的结论。",
            targetState: "draft",
            checked: true,
            reason: "测试显式保留 draft",
          },
          {
            opId: "op-create-gray",
            type: "create",
            name: "独立式本地桌面控制台验证",
            triggers: ["控制台桌面核验"],
            text: "灰区确认后建为 draft 并正常落盘句子。",
            checked: true,
            reason: "测试灰区 confirm:true 建主题",
          },
        ],
      }),
    }).then((r) => r.json());

    assert.equal(applyCreateRes.ok, true);
    assert.equal(applyCreateRes.succeeded, 3);
    assert.equal(applyCreateRes.failed, 0);

    const activeItem = applyCreateRes.results.find((r) => r.opId === "op-create-active");
    const draftItem = applyCreateRes.results.find((r) => r.opId === "op-create-draft");
    const grayItem = applyCreateRes.results.find((r) => r.opId === "op-create-gray");
    assert.ok(activeItem?.ok && activeItem.topicId);
    assert.ok(draftItem?.ok && draftItem.topicId);
    assert.ok(grayItem?.ok && grayItem.topicId);

    const activeTopic = await fetch(`${localUrl}/api/local/topic/${encodeURIComponent(activeItem.topicId)}`).then((r) => r.json());
    assert.equal(activeTopic.topic.state, "active");
    assert.equal(activeTopic.sentences.length, 2);

    const draftTopic = await fetch(`${localUrl}/api/local/topic/${encodeURIComponent(draftItem.topicId)}`).then((r) => r.json());
    assert.equal(draftTopic.topic.state, "draft");
    assert.equal(draftTopic.sentences.length, 1);

    const grayTopic = await fetch(`${localUrl}/api/local/topic/${encodeURIComponent(grayItem.topicId)}`).then((r) => r.json());
    assert.equal(grayTopic.topic.state, "draft");
    assert.equal(grayTopic.sentences.length, 1);
  });
} finally {
  await localApp.close();
  await cloudApp.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
