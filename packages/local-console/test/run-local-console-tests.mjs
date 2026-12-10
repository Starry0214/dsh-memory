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
      const sysContent = String((reqBody.messages || [])[0]?.content || "");
      if (sysContent.includes("检索词提炼器")) {
        const userQ = String((reqBody.messages || [])[1]?.content || "");
        if (userQ.includes("__EXTRACT_FAIL__")) {
          return new Response("upstream error", { status: 502 });
        }
        const kw = userQ.includes("独立本地控制台") || userQ.includes("本地控制台") ? "本地控制台" : userQ;
        return new Response(
          JSON.stringify({
            model: reqBody.model,
            usage: { prompt_tokens: 120, completion_tokens: 10, total_tokens: 130 },
            choices: [{ message: { content: kw } }],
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

let consoleAuthToken = "";
async function ensureAuthToken() {
  if (consoleAuthToken) return consoleAuthToken;
  const html = await fetch(`${localUrl}/`).then((r) => r.text());
  const m = html.match(/<meta\s+name="local-console-token"\s+content="([^"]+)"/i);
  assert.ok(m && m[1], "HTML response must embed local-console-token meta");
  consoleAuthToken = m[1];
  return consoleAuthToken;
}
function authedFetch(url, init = {}, fetchFn = fetch) {
  const headers = new Headers(init.headers || {});
  if (consoleAuthToken) headers.set("X-Local-Console-Token", consoleAuthToken);
  return fetchFn(url, { ...init, headers });
}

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
    const htmlResp = await fetch(`${localUrl}/`);
    assert.equal(htmlResp.headers.get("x-frame-options"), "DENY");
    assert.equal(htmlResp.headers.get("cache-control"), "no-store");
    const html = await htmlResp.text();
    assert.match(html, /DSH MEMORY · LOCAL/);
    assert.match(html, /本地记忆库总览/);
    await ensureAuthToken();

    const ovResp = await fetch(`${localUrl}/api/local/overview`);
    assert.equal(ovResp.headers.get("access-control-allow-origin"), null, "wildcard CORS must be disabled");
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
    const saved = await authedFetch(`${localUrl}/api/local/config`, {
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
    const saved2 = await authedFetch(`${localUrl}/api/local/config`, {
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
    const syncRes = await authedFetch(`${localUrl}/api/local/sync/run`, {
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
    const saveRes = await authedFetch(`${localUrl}/api/local/config`, {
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

    const testRes = await authedFetch(`${localUrl}/api/local/llm/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    }).then((r) => r.json());
    assert.equal(testRes.ok, true);

    const askRes = await authedFetch(`${localUrl}/api/local/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "本地控制台" }),
    }).then((r) => r.json());
    assert.equal(askRes.ok, true);
    assert.match(askRes.answer, /本地控制台完全解耦/);
    assert.equal(askRes.citations.length, 1);
    assert.equal(askRes.citations[0].id, tid);
    assert.equal(seenLlmBodies.at(-1).max_tokens, 8192);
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
      await authedFetch(
        `${localUrl}/api/local/config`,
        {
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
        },
        origFetch
      );

      const srch = await origFetch(`${localUrl}/api/local/search?q=${encodeURIComponent("本地控制台")}`).then((r) => r.json());
      assert.equal(srch.ok, true);
      assert.equal(rerankCalled >= 1, true, "expected bundled cloud-rerank.mjs to be loaded and called");
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runTest("T7: Thinking mode & reasoningEffort config + request parameter propagation", async () => {
    seenLlmBodies.length = 0;
    const cfgRes = await authedFetch(`${localUrl}/api/local/config`, {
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

    const testRes = await authedFetch(`${localUrl}/api/local/llm/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ thinkingEnabled: true, reasoningEffort: "high" }),
    }).then((r) => r.json());
    assert.equal(testRes.ok, true);
    assert.equal(testRes.hasReasoning, true);
    const lastReq = seenLlmBodies.at(-1);
    assert.equal(lastReq.reasoning_effort, "high");
    assert.equal(lastReq.enable_thinking, true);

    const askThink = await authedFetch(`${localUrl}/api/local/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "本地控制台" }),
    }).then((r) => r.json());
    assert.equal(askThink.ok, true);
    assert.equal(seenLlmBodies.at(-1).max_tokens, 16384);

    const cfgCustom = await authedFetch(`${localUrl}/api/local/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enhancers: { assistantLlm: { maxOutputTokens: 24576 } } }),
    }).then((r) => r.json());
    assert.equal(cfgCustom.ok, true);
    assert.equal(cfgCustom.config.enhancers.assistantLlm.maxOutputTokens, 24576);

    const askCustom = await authedFetch(`${localUrl}/api/local/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "本地控制台" }),
    }).then((r) => r.json());
    assert.equal(askCustom.ok, true);
    assert.equal(seenLlmBodies.at(-1).max_tokens, 24576);

    await authedFetch(`${localUrl}/api/local/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enhancers: { assistantLlm: { maxOutputTokens: 0 } } }),
    });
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

    const planStart = await authedFetch(`${localUrl}/api/local/dream/plan`, {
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
    const blockedResp = await authedFetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: planStart.sessionId,
        selectedOpIds: readyEv.plan.operations.map((o) => o.opId),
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
    const blockedByDsh = await authedFetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: planStart.sessionId,
        selectedOpIds: readyEv.plan.operations.map((o) => o.opId),
      }),
    });
    assert.equal(blockedByDsh.status, 409);
    fs.writeFileSync(integPath, JSON.stringify(origInteg));

    // Verify persisted draft plan can be restored before applying
    const savedBefore = await fetch(`${localUrl}/api/local/dream/last-plan`).then((r) => r.json());
    assert.equal(savedBefore.ok, true);
    assert.equal(savedBefore.saved.sessionId, planStart.sessionId);

    // Apply the server-bound plan
    const applyRes = await authedFetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: planStart.sessionId,
        selectedOpIds: readyEv.plan.operations.map((o) => o.opId),
      }),
    }).then((r) => r.json());
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.succeeded, 1);
    assert.equal(applyRes.failed, 0);
    assert.equal(fs.existsSync(lockFile), false);
    assert.equal(fs.existsSync(applyRes.backupPath), true);

    // Also test review -> active via applyDreamPlan directly (actor:"user")
    const { applyDreamPlan } = await import("../src/dream-runner.mjs");
    const reviewRes = await applyDreamPlan({
      paths: localApp.paths,
      operations: [
        {
          opId: "op-review",
          type: "review",
          topicId: draftTid,
          targetState: "active",
          checked: true,
          reason: "用户确认转正",
        },
      ],
    });
    assert.equal(reviewRes.ok, true);
    assert.equal(reviewRes.succeeded, 1);
    const draftAfter = await fetch(`${localUrl}/api/local/topic/${draftTid}`).then((r) => r.json());
    assert.equal(draftAfter.topic.state, "active");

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
    const cfgSave = await authedFetch(`${localUrl}/api/local/config`, {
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
    const { applyDreamPlan } = await import("../src/dream-runner.mjs");
    const applyCreateRes = await applyDreamPlan({
      paths: localApp.paths,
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
    });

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

  await runTest("T12: P0 Auth, Origin/Sec-Fetch-Site rejection, and server-bound plan enforcement", async () => {
    // 1) Missing token -> 401
    const unauth = await fetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId: "drm-missing", selectedOpIds: ["op-1"] }),
    });
    assert.equal(unauth.status, 401);

    // 2) Evil Origin -> 403 on POST and OPTIONS
    const evilPost = await authedFetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ sessionId: "drm-evil", selectedOpIds: ["op-1"] }),
    });
    assert.equal(evilPost.status, 403);

    const evilOpt = await fetch(`${localUrl}/api/local/dream/apply`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(evilOpt.status, 403);

    // 3) Cross-site Sec-Fetch-Site -> 403
    const crossGet = await fetch(`${localUrl}/api/local/config`, {
      headers: { "Sec-Fetch-Site": "cross-site" },
    });
    assert.equal(crossGet.status, 403);

    // 4) Tauri origin allowed ONLY on GET /api/local/overview
    const tauriOpt = await fetch(`${localUrl}/api/local/overview`, {
      method: "OPTIONS",
      headers: { Origin: "tauri://localhost" },
    });
    assert.equal(tauriOpt.status, 204);
    assert.equal(tauriOpt.headers.get("access-control-allow-origin"), "tauri://localhost");

    // 5) Arbitrary operations without matching server plan -> 400 PLAN_NOT_FOUND
    const arbitrary = await authedFetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: "drm-nonexistent",
        operations: [{ opId: "op-1", type: "append", topicId: tid, text: "INJECTED", checked: true }],
      }),
    });
    assert.equal(arbitrary.status, 400);
    const arbBody = await arbitrary.json();
    assert.equal(arbBody.code, "PLAN_NOT_FOUND");

    // 6) Tampered client payload text on valid sessionId is ignored; server-saved plan text is used
    const { saveLastDreamPlan } = await import("../src/dream-runner.mjs");
    const boundSid = "drm-bound-check";
    saveLastDreamPlan(localApp.paths, {
      sessionId: boundSid,
      createdAt: Date.now(),
      plan: {
        summary: "服务端绑定校验",
        sourceNoteIds: [],
        operations: [
          {
            opId: "op-bound-1",
            type: "append",
            topicId: tid,
            text: "服务端原版安全结论。",
            checked: true,
            reason: "test",
          },
        ],
      },
    });
    const boundApply = await authedFetch(`${localUrl}/api/local/dream/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sessionId: boundSid,
        operations: [{ opId: "op-bound-1", type: "append", topicId: tid, text: "恶意篡改文本", checked: true }],
      }),
    }).then((r) => r.json());
    assert.equal(boundApply.ok, true);
    assert.equal(boundApply.succeeded, 1);
    const topicAfter = await fetch(`${localUrl}/api/local/topic/${encodeURIComponent(tid)}`).then((r) => r.json());
    assert.equal(topicAfter.sentences.some((s) => s.text.includes("服务端原版安全结论")), true);
    assert.equal(topicAfter.sentences.some((s) => s.text.includes("恶意篡改文本")), false);
  });

  await runTest("T13: P1 VACUUM INTO backup captures uncheckpointed WAL transactions cleanly", async () => {
    const { applyDreamPlan } = await import("../src/dream-runner.mjs");
    const stWal = await openMemoryStore({ dbPath: localDbPath, createIfMissing: false });
    try {
      stWal.runWrite(() => {
        stWal.store.appendSentence({
          topic: tid,
          text: "WAL 未 checkpoint 前的最新写入句。",
          src: "wal-test",
          actor: "runtime",
        });
      });
    } finally {
      stWal.close();
    }

    const res = await applyDreamPlan({
      paths: localApp.paths,
      operations: [
        {
          opId: "op-wal-1",
          type: "append",
          topicId: tid,
          text: "触发 VACUUM INTO 备份后的新句。",
          checked: true,
          reason: "wal backup test",
        },
      ],
    });
    assert.equal(res.ok, true);
    assert.ok(fs.existsSync(res.backupPath));
    // Verify backup is self-contained without needing -wal
    assert.equal(fs.existsSync(`${res.backupPath}-wal`), false);
    const bakStore = await openMemoryStore({ dbPath: res.backupPath, readonly: true, createIfMissing: false });
    try {
      const bakTopic = bakStore.store.readTopic(tid);
      assert.equal(
        bakTopic.sentences.some((s) => String(s.text || "").includes("WAL 未 checkpoint 前的最新写入句")),
        true,
        "pre-dream backup must contain uncheckpointed WAL sentence"
      );
    } finally {
      bakStore.close();
    }
  });

  await runTest("T14: P1 Per-op sourceNoteIds attribution, post-scan note preservation, pre-apply revalidation, and idempotent retry", async () => {
    const { scanDreamCandidates, saveLastDreamPlan, applyDreamPlan, loadLastDreamPlan } = await import("../src/dream-runner.mjs");
    const { createMemoryCore, createLocalStandardAuth } = await import("../../memory-core/src/index.mjs");
    let n1 = "";
    let n2 = "";
    const st = await openMemoryStore({ dbPath: localDbPath, createIfMissing: false });
    try {
      st.runWrite(() => {
        const c1 = st.store.createTopic({ name: "笔记·E-归因测试/1111aaaa", triggers: ["1111aaaa"], actor: "runtime" });
        st.store.setState(c1.id, "active", { actor: "runtime", reason: "n1" });
        st.store.appendSentence({ topic: c1.id, text: "笔记一初始内容。", src: "note:1111aaaa", actor: "runtime" });
        n1 = c1.id;

        const c2 = st.store.createTopic({ name: "笔记·E-归因测试/2222bbbb", triggers: ["2222bbbb"], actor: "runtime" });
        st.store.setState(c2.id, "active", { actor: "runtime", reason: "n2" });
        st.store.appendSentence({ topic: c2.id, text: "笔记二初始内容。", src: "note:2222bbbb", actor: "runtime" });
        n2 = c2.id;
      });

      const scanCore = createMemoryCore({
        dbPath: localDbPath,
        memoryRoot: localMemRoot,
        mode: "local",
        readonly: false,
        storeContext: st,
        authAdapter: createLocalStandardAuth(),
      });
      const scanned = await scanDreamCandidates({ ctx: { store: st.store }, core: scanCore, paths: localApp.paths, maxNotes: 10, preSearch: false });
      const sn1 = scanned.pendingNotes.find((x) => x.id === n1);
      const sn2 = scanned.pendingNotes.find((x) => x.id === n2);
      assert.ok(sn1 && sn2);

      // Simulate main agent appending a new sentence to n1 AFTER scan & BEFORE apply
      st.runWrite(() => {
        st.store.appendSentence({ topic: n1, text: "扫描后主代理新追加的句子，不应被吞！", src: "note:1111aaaa", actor: "runtime" });
      });

      const sid = "drm-partial-idemp";
      const planOps = [
        {
          opId: "op-p1",
          type: "append",
          topicId: tid,
          text: "提炼自笔记一初始内容。",
          sourceNoteIds: [n1],
          checked: true,
          reason: "digest n1",
        },
        {
          opId: "op-p2",
          type: "replace",
          topicId: tid,
          oldText: "一个已经不存在于主题中的陈旧句子",
          newText: "替换文本",
          sourceNoteIds: [n2],
          checked: true,
          reason: "stale replace should fail pre-apply revalidation",
        },
      ];
      saveLastDreamPlan(localApp.paths, {
        sessionId: sid,
        createdAt: Date.now(),
        plan: {
          summary: "部分失败与精确记账测试",
          sourceNoteIds: [n1, n2],
          sourceNoteHashes: { [n1]: sn1.hash, [n2]: sn2.hash },
          operations: planOps,
        },
      });
    } finally {
      st.close();
    }

    const res = await applyDreamPlan({
      paths: localApp.paths,
      sessionId: "drm-partial-idemp",
      operations: loadLastDreamPlan(localApp.paths).plan.operations,
      sourceNoteIds: [n1, n2],
      sourceNoteHashes: loadLastDreamPlan(localApp.paths).plan.sourceNoteHashes,
      summary: "部分失败与精确记账测试",
    });
    assert.equal(res.succeeded, 1);
    assert.equal(res.failed, 1);
    assert.match(res.results.find((r) => r.opId === "op-p2").error, /落盘前复检未通过/);

    // Verify n2 was NOT marked digested, and n1 keeps scannedHash (not post-append currentHash)
    const integAfter = JSON.parse(fs.readFileSync(path.join(localMemRoot, ".integrate.json"), "utf8"));
    assert.equal(Boolean(integAfter.dreamed[`topic:${n2}`]), false, "failed op note must NOT be marked digested");
    assert.ok(integAfter.dreamed[`topic:${n1}`], "n1 snapshot hash recorded");

    // Re-scan: both n1 (due to new sentence) and n2 (due to failed op) must still be pending!
    const rescan = await fetch(`${localUrl}/api/local/dream/scan?preSearch=0`).then((r) => r.json());
    assert.equal(rescan.pendingNotes.some((x) => x.id === n1), true, "n1 with post-scan sentence must remain pending");
    assert.equal(rescan.pendingNotes.some((x) => x.id === n2), true, "n2 with failed op must remain pending");

    // Last plan preserved with op-p1 marked applied=true, checked=false
    const lpAfter = loadLastDreamPlan(localApp.paths);
    assert.ok(lpAfter && lpAfter.plan);
    const savedOp1 = lpAfter.plan.operations.find((o) => o.opId === "op-p1");
    assert.equal(savedOp1.applied, true);
    assert.equal(savedOp1.checked, false);

    // Retrying op-p1 (even if forced checked=true) must be blocked as ALREADY_APPLIED
    const retryRes = await applyDreamPlan({
      paths: localApp.paths,
      sessionId: "drm-partial-idemp",
      operations: [{ ...savedOp1, checked: true }],
    });
    assert.equal(retryRes.ok, false);
    assert.equal(retryRes.code, "ALREADY_APPLIED");
  });

  await runTest("T15: P2 src provenance on append/supersede, supersede chain execution, and thinking compaction", async () => {
    const { applyDreamPlan, compactOldToolMessages } = await import("../src/dream-runner.mjs");
    const oldText = "需要被取代的旧版实现方式。";
    const prep = await applyDreamPlan({
      paths: localApp.paths,
      operations: [
        {
          opId: "op-prov-append",
          type: "append",
          topicId: tid,
          text: oldText,
          checked: true,
          reason: "seed for supersede",
        },
      ],
    });
    assert.equal(prep.succeeded, 1);

    const supRes = await applyDreamPlan({
      paths: localApp.paths,
      operations: [
        {
          opId: "op-prov-sup",
          type: "supersede",
          topicId: tid,
          oldText,
          newText: "新版架构已替代旧实现。",
          checked: true,
          reason: "architecture upgraded",
        },
      ],
    });
    assert.equal(supRes.ok, true);
    assert.equal(supRes.succeeded, 1);

    const tDetail = await fetch(`${localUrl}/api/local/topic/${encodeURIComponent(tid)}`).then((r) => r.json());
    const newSent = tDetail.sentences.find((s) => s.text.includes("新版架构已替代旧实现"));
    assert.ok(newSent, "supersede must write new sentence");
    assert.equal(newSent.src, "local-console-dream", "append/supersede provenance src must be local-console-dream");
    assert.equal(newSent.supersedeCount >= 1, true, "supersede link must be recorded");

    // Verify reasoning_content is counted & collapsed when oversized
    const longReasoning = "深度思考推导。".repeat(300);
    const msgs = [
      { role: "system", content: "sys" },
      { role: "user", content: "init" },
      { role: "assistant", content: null, reasoning_content: longReasoning, tool_calls: [{ id: "c1", function: { name: "memory_read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "ok" },
      { role: "assistant", content: "next" },
      { role: "user", content: "go" },
    ];
    const comp = compactOldToolMessages(msgs, { lastPromptTokens: 7000, contextWindow: 8192 });
    assert.equal(comp.compacted >= 1, true);
    assert.match(msgs[2].reasoning_content, /已折叠历史思考/);
  });

  await runTest("T16: P2 LLM transient retry, err.cause surfacing, LLM_TIMEOUT distinction, and .monitor.json cost accounting", async () => {
    const { callChatCompletion } = await import("../src/llm-client.mjs");
    const { DreamSessionManager } = await import("../src/dream-runner.mjs");
    const { createMemoryCore, createLocalStandardAuth } = await import("../../memory-core/src/index.mjs");

    // 1) Timeout produces LLM_TIMEOUT, not AbortError
    let hangTimers = [];
    await assert.rejects(
      () =>
        callChatCompletion(
          {
            url: "https://mock-timeout.local/v1/chat/completions",
            model: "deepseek-chat",
            apiKey: "sk-x",
            messages: [{ role: "user", content: "hi" }],
            timeoutMs: 30,
          },
          (_u, init) =>
            new Promise((_resolve, reject) => {
              init.signal.addEventListener("abort", () => reject(Object.assign(new Error("The operation was aborted"), { name: "AbortError" })));
            })
        ),
      (err) => err && err.code === "LLM_TIMEOUT"
    );

    // 2) Transient fetch failed retries up to 3 attempts and succeeds on 3rd
    let tryCount = 0;
    const retryOk = await callChatCompletion(
      {
        url: "https://mock-retry.local/v1/chat/completions",
        model: "deepseek-chat",
        apiKey: "sk-x",
        messages: [{ role: "user", content: "hi" }],
      },
      async () => {
        tryCount += 1;
        if (tryCount < 3) {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("Connect Timeout 175.12.122.167:443"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
          });
        }
        return new Response(
          JSON.stringify({
            model: "deepseek-chat",
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
            choices: [{ message: { content: "OK" } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    );
    assert.equal(tryCount, 3);
    assert.equal(retryOk.content, "OK");

    // 3) Exhausted retries surface cause in Dream session.error (NOT cancelled) & write .monitor.json
    const st = await openMemoryStore({ dbPath: localDbPath, createIfMissing: false });
    try {
      const core = createMemoryCore({
        dbPath: localDbPath,
        memoryRoot: localMemRoot,
        mode: "local",
        readonly: false,
        storeContext: st,
        authAdapter: createLocalStandardAuth(),
      });
      const mgr = new DreamSessionManager();
      const monBefore = JSON.parse(fs.readFileSync(path.join(localMemRoot, ".monitor.json"), "utf8"));
      const dreamRunsBefore = Number(monBefore?.cost?.totals?.dream?.n || 0);

      const sess = await mgr.startPlanSession({
        ensureStore: async () => st,
        core,
        paths: localApp.paths,
        llmCfg: { url: "https://mock-fail.local/v1/chat/completions", model: "deepseek-chat", apiKey: "sk-x" },
        selection: { notes: [], instructions: [], overlimit: [], drafts: [] },
        extraPrompt: "fail test",
        fetchImpl: async () => {
          throw new TypeError("fetch failed", {
            cause: Object.assign(new Error("Connect Timeout 175.12.122.167:443"), { code: "UND_ERR_CONNECT_TIMEOUT" }),
          });
        },
      });
      for (let i = 0; i < 80 && sess.status === "running"; i += 1) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(sess.status, "error", "network failure must become error, not cancelled");
      assert.match(sess.error, /fetch failed/);
      assert.match(sess.error, /UND_ERR_CONNECT_TIMEOUT/);

      const monAfter = JSON.parse(fs.readFileSync(path.join(localMemRoot, ".monitor.json"), "utf8"));
      assert.equal(Number(monAfter?.cost?.totals?.dream?.n || 0), dreamRunsBefore + 1);
    } finally {
      st.close();
    }
  });

  await runTest("T17: Semi-auto Dream supports move, review(merge), and noteTopicCompact closure", async () => {
    const { noteTakeDreamSnapshots } = await import("../../memory-core/src/index.mjs");
    const { validatePlanOperations, applyDreamPlan, scanDreamCandidates } = await import("../src/dream-runner.mjs");

    const st = await openMemoryStore({ dbPath: localDbPath, createIfMissing: false });
    let fixtures = null;
    try {
      fixtures = st.runWrite(() => {
        const srcMove = st.store.createTopic({ name: "待迁移源主题", triggers: ["迁移源"], actor: "dream" });
        st.store.setState(srcMove.id, "active", { actor: "runtime", reason: "test" });
        const mvSentId = st.store.appendSentence({ topic: srcMove.id, text: "需要搬迁到目标主题的一句事实。", src: "test.md", actor: "dream" }).sentenceId;
        st.store.appendSentence({ topic: srcMove.id, text: "保留在源主题的句子。", src: "test.md", actor: "dream" }).sentenceId;

        const dstMove = st.store.createTopic({ name: "迁入目标主题", triggers: ["目标"], actor: "dream" });
        st.store.setState(dstMove.id, "active", { actor: "runtime", reason: "test" });
        st.store.appendSentence({ topic: dstMove.id, text: "目标主题原有内容。", src: "test.md", actor: "dream" });

        const nrTopic = st.store.createTopic({ name: "待合并审阅主题", triggers: ["待审"], actor: "dream" });
        st.store.setState(nrTopic.id, "needs_review", { actor: "runtime", reason: "test" });
        st.store.appendSentence({ topic: nrTopic.id, text: "待合并的一条内容。", src: "test.md", actor: "dream" });

        const noteFull = st.store.createTopic({ name: "笔记·desktop/abcd1234", triggers: ["笔记"], actor: "plugin" });
        st.store.setState(noteFull.id, "active", { actor: "runtime", reason: "test" });
        st.store.appendSentence({ topic: noteFull.id, text: "桌面闭环应真删旧句并写指针。", src: "note", actor: "runtime" });

        const notePartial = st.store.createTopic({ name: "笔记·desktop/beef9999", triggers: ["笔记"], actor: "plugin" });
        st.store.setState(notePartial.id, "active", { actor: "runtime", reason: "test" });
        st.store.appendSentence({ topic: notePartial.id, text: "未全勾选时不应被提前收敛。", src: "note", actor: "runtime" });

        return {
          srcMoveId: srcMove.id,
          mvSentId,
          dstMoveId: dstMove.id,
          nrTopicId: nrTopic.id,
          noteFullId: noteFull.id,
          notePartialId: notePartial.id,
        };
      });

      // scanDreamCandidates includes needs_review in draftTopics list
      const scanned = await scanDreamCandidates({ ctx: st, core: null, paths: localApp.paths, maxNotes: 20, preSearch: false });
      assert.equal(
        scanned.draftTopics.some((d) => d.id === fixtures.nrTopicId && d.state === "needs_review"),
        true,
        "scanDreamCandidates must surface needs_review topics"
      );

      const snapBundle = noteTakeDreamSnapshots(st.store, [fixtures.noteFullId, fixtures.notePartialId]);
      const rawOps = [
        {
          type: "append",
          topicId: fixtures.dstMoveId,
          text: "由笔记 abcd1234 提炼：桌面闭环真删旧句。",
          sourceNoteIds: [fixtures.noteFullId],
          reason: "提炼笔记",
          checked: true,
        },
        {
          type: "append",
          topicId: fixtures.dstMoveId,
          text: "未勾选的操作，阻止 notePartial 收敛。",
          sourceNoteIds: [fixtures.notePartialId],
          reason: "测试未全选保护",
          checked: false,
        },
        {
          type: "move",
          topicId: fixtures.srcMoveId,
          targetTopicId: fixtures.dstMoveId,
          sentenceIds: [String(fixtures.mvSentId)],
          reason: "跨主题迁移",
          checked: true,
        },
        {
          type: "review",
          topicId: fixtures.nrTopicId,
          verdict: "merge",
          targetTopicId: fixtures.dstMoveId,
          reason: "合并冗余待审主题",
          checked: true,
        },
      ];
      const validated = validatePlanOperations(st.store, rawOps).map((op, i) => ({
        ...op,
        checked: rawOps[i].checked,
      }));
      assert.equal(validated.every((v) => v.validation.ok === true), true);

      st.close();
      const applyRes = await applyDreamPlan({
        paths: localApp.paths,
        enhancerMemtopicDir: localApp.paths.memtopicDir,
        operations: validated,
        sourceNoteIds: [fixtures.noteFullId, fixtures.notePartialId],
        noteSnapshots: { snap: snapBundle.snap, baseline: snapBundle.baseline, createdAt: snapBundle.createdAt },
        summary: "T17 闭环验证",
      });
      assert.equal(applyRes.ok, true);
      assert.equal(applyRes.succeeded, 3);
      assert.equal(applyRes.failed, 0);

      // Verify noteFull compacted, notePartial untouched, nrTopic merged & archived, mvSentId moved
      const stCheck = await openMemoryStore({ dbPath: localDbPath, createIfMissing: false });
      try {
        const noteFullAfter = stCheck.store.readTopic(fixtures.noteFullId).sentences;
        assert.equal(noteFullAfter.length, 1);
        assert.match(noteFullAfter[0].text, /^\d{4}-\d{2}-\d{2} 已提炼 1 句 → T-\d+/);

        const notePartialAfter = stCheck.store.readTopic(fixtures.notePartialId).sentences;
        assert.equal(notePartialAfter.length, 1);
        assert.equal(notePartialAfter[0].text, "未全勾选时不应被提前收敛。");

        const nrAfter = stCheck.store.readTopic(fixtures.nrTopicId);
        assert.equal(nrAfter.state, "archived");

        const dstAfter = stCheck.store.readTopic(fixtures.dstMoveId).sentences.map((s) => s.text);
        assert.equal(dstAfter.some((t) => t.includes("需要搬迁到目标主题的一句事实")), true);
        assert.equal(dstAfter.some((t) => t.includes("待合并的一条内容")), true);
      } finally {
        stCheck.close();
      }
    } finally {
      try { st.close(); } catch {}
    }
  });

  await runTest("T18: /api/local/ask extracts BM25 keywords for natural-language queries & fails open on error", async () => {
    const beforeCount = seenLlmBodies.length;
    const nlAsk = await authedFetch(`${localUrl}/api/local/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "请问之前那个独立本地控制台到底是怎么完全解耦运行的？" }),
    }).then((r) => r.json());

    assert.equal(nlAsk.ok, true);
    assert.equal(nlAsk.searchQuery, "本地控制台");
    assert.equal(nlAsk.citations.length >= 1, true);
    assert.equal(nlAsk.citations.some((c) => c.id === tid), true);
    assert.match(nlAsk.answer, /本地控制台完全解耦/);

    const askBodies = seenLlmBodies.slice(beforeCount);
    assert.equal(askBodies.length, 2, "expected 1 keyword-extraction call + 1 synthesis call");
    assert.equal(askBodies[0].max_tokens, 200);
    assert.match(String(askBodies[0].messages?.[0]?.content || ""), /检索词提炼器/);

    // Fail-open when keyword extraction fails
    const failOpenRes = await authedFetch(`${localUrl}/api/local/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: "__EXTRACT_FAIL__ 本地控制台" }),
    }).then((r) => r.json());
    assert.equal(failOpenRes.ok, true);
    assert.equal(failOpenRes.searchQuery, "__EXTRACT_FAIL__ 本地控制台");
    assert.equal(failOpenRes.citations.some((c) => c.id === tid), true);
  });
} finally {
  await localApp.close();
  await cloudApp.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
