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

const localApp = createLocalConsoleServer({
  memoryRoot: localMemRoot,
  dbPath: localDbPath,
  configPath,
  syncStatePath,
  host: "127.0.0.1",
  port: 0,
  fetchImpl: async (url, init) => {
    if (String(url).includes("/chat/completions")) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: `归纳回答：[${tid}] 本地控制台完全解耦 DSH 运行。` } }],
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
} finally {
  await localApp.close();
  await cloudApp.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
