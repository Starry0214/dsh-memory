import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openMemoryStore } from "../../memory-core/src/index.mjs";
import { createHttpMemoryServer } from "../../memory-server/src/http-server.mjs";
import { pullCloudInbox } from "../src/pull-inbox.mjs";
import { runSyncOnce } from "../src/sync-runner.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-sync-test-"));
const localMemRoot = path.join(tmpRoot, "local-memory");
const localDbPath = path.join(localMemRoot, ".memtopic", "mem.db");
const statePath = path.join(localMemRoot, ".memtopic", ".cloud-sync-state.json");
const cloudDataDir = path.join(tmpRoot, "cloud-data");

fs.mkdirSync(localMemRoot, { recursive: true });
fs.writeFileSync(path.join(localMemRoot, "global.md"), "# 全局记忆\n- 称呼：starry\n", "utf8");
fs.writeFileSync(path.join(localMemRoot, "index.md"), "# 记忆索引\n- 本地主库\n", "utf8");

// Seed local DB
const seedCtx = await openMemoryStore({ dbPath: localDbPath, createIfMissing: true });
const topicLocal = seedCtx.runWrite(() => {
  const cr = seedCtx.store.createTopic({
    name: "本地主库核心主题",
    triggers: ["本地主库", "cloud-sync"],
    actor: "dream",
  });
  seedCtx.store.setState(cr.id, "active", { actor: "runtime", reason: "seed" });
  seedCtx.store.appendSentence({
    topic: cr.id,
    text: "本地主库第一条结论：本机 DSH/AGY 始终直连本地 mem.db。",
    src: "docs/local.md",
    actor: "dream",
  });
  return cr.id;
});
seedCtx.close();

const TOK_GEMINI = "tok-sync-test-gemini";
const TOK_SYNC = "tok-sync-test-daemon";

const app = createHttpMemoryServer({
  dataDir: cloudDataDir,
  host: "127.0.0.1",
  port: 0,
  tokens: [
    { id: "gemini-1", token: TOK_GEMINI, role: "cloud_agent", client: "gemini-web" },
    { id: "sync-1", token: TOK_SYNC, role: "sync_daemon", client: "local-sync" },
  ],
  log: () => {},
});
const addr = await app.start();
const cloudUrl = `http://127.0.0.1:${addr.port}`;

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
  await runTest("T1: Full cycle Pull(note+proposal) -> Apply local 笔记·cloud/gemini-web -> ACK -> Push mirror", async () => {
    // Cloud client writes 1 note + 1 correct proposal
    const n1 = await fetch(`${cloudUrl}/api/note`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_GEMINI}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "云端 Gemini 发现：OpenAPI 导出需附带 format=text", topic_hint: "云端接口" }),
    }).then((r) => r.json());
    assert.equal(n1.ok, true);

    const p1 = await fetch(`${cloudUrl}/api/proposal`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_GEMINI}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        op: "correct_proposal",
        topic: topicLocal,
        newText: "修订建议：同步周期改为 10 分钟",
        reason: "gemini 建议",
      }),
    }).then((r) => r.json());
    assert.equal(p1.ok, true);

    const res = await runSyncOnce({
      cloudUrl,
      syncToken: TOK_SYNC,
      dbPath: localDbPath,
      memoryRoot: localMemRoot,
      statePath,
    });
    assert.equal(res.ok, true);
    assert.equal(res.pull.fetched, 2);
    assert.equal(res.pull.inserted, 2);
    assert.equal(res.pull.acked, 2);
    assert.equal(res.push.skipped, false);

    // Verify local mem.db has `笔记·cloud/gemini-web` with 2 sentences
    const checkCtx = await openMemoryStore({ dbPath: localDbPath, readonly: true });
    try {
      const noteTopic = checkCtx.store.topics().find((t) => t.name === "笔记·cloud/gemini-web");
      assert.ok(noteTopic, "local DB must contain 笔记·cloud/gemini-web");
      const rt = checkCtx.store.readTopic(noteTopic.id);
      assert.equal(rt.sentences.length, 2);
      assert.match(rt.sentences[0].text, /\[cloud:gemini-web\].*OpenAPI/);
      assert.match(rt.sentences[1].text, /\[cloud:gemini-web\]\[待Dream审核\]/);
    } finally {
      checkCtx.close();
    }

    // Verify cloud unsynced count is now 0 and cloud can search local topic
    const h = await fetch(`${cloudUrl}/api/health`).then((r) => r.json());
    assert.equal(h.inbox.unsynced, 0);
    assert.equal(h.mirror.ready, true);

    const searchTxt = await fetch(
      `${cloudUrl}/api/search?q=${encodeURIComponent("本地主库")}&format=text`,
      { headers: { Authorization: `Bearer ${TOK_GEMINI}` } }
    ).then((r) => r.text());
    assert.match(searchTxt, /本地主库核心主题/);
  });

  await runTest("T2: Repeat runSyncOnce is idempotent and skips unchanged mirror push", async () => {
    const res = await runSyncOnce({
      cloudUrl,
      syncToken: TOK_SYNC,
      dbPath: localDbPath,
      memoryRoot: localMemRoot,
      statePath,
    });
    assert.equal(res.pull.fetched, 0);
    assert.equal(res.push.skipped, true);
    assert.equal(res.push.reason, "unchanged");
  });

  await runTest("T3: Crash recovery when ACK fails -> re-pull deduplicates by inbox src and completes ACK", async () => {
    const n2 = await fetch(`${cloudUrl}/api/note`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_GEMINI}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "故障恢复幂等测试句：绝不能重复入库" }),
    }).then((r) => r.json());
    assert.equal(n2.ok, true);

    // Simulate network failure ONLY on ACK endpoint
    const flakyFetch = async (url, init) => {
      if (String(url).includes("/api/sync/inbox/ack")) {
        return new Response("simulated timeout", { status: 503 });
      }
      return fetch(url, init);
    };

    await assert.rejects(
      () =>
        pullCloudInbox({
          cloudUrl,
          syncToken: TOK_SYNC,
          dbPath: localDbPath,
          fetchImpl: flakyFetch,
        }),
      /ACK inbox failed/
    );

    // Retry with healthy fetch -> must deduplicate (0 inserted, 1 deduplicated, 1 acked)
    const recovered = await pullCloudInbox({
      cloudUrl,
      syncToken: TOK_SYNC,
      dbPath: localDbPath,
    });
    assert.equal(recovered.fetched, 1);
    assert.equal(recovered.inserted, 0);
    assert.equal(recovered.deduplicated, 1);
    assert.equal(recovered.acked, 1);

    const checkCtx = await openMemoryStore({ dbPath: localDbPath, readonly: true });
    try {
      const noteTopic = checkCtx.store.topics().find((t) => t.name === "笔记·cloud/gemini-web");
      const rt = checkCtx.store.readTopic(noteTopic.id);
      const matches = rt.sentences.filter((s) => s.text.includes("绝不能重复入库"));
      assert.equal(matches.length, 1, "sentence must exist exactly once");
    } finally {
      checkCtx.close();
    }
  });

  await runTest("T4: Local Dream/new topic update propagates to cloud mirror on next runSyncOnce", async () => {
    const rw = await openMemoryStore({ dbPath: localDbPath, readonly: false });
    try {
      rw.runWrite(() => {
        const cr = rw.store.createTopic({
          name: "本机新增同步验收主题",
          triggers: ["翡翠星河"],
          actor: "dream",
        });
        rw.store.setState(cr.id, "active", { actor: "runtime", reason: "test" });
        rw.store.appendSentence({
          topic: cr.id,
          text: "翡翠星河：本机新增内容已通过 cloud-sync 推送到云端镜像。",
          src: "docs/new.md",
          actor: "dream",
        });
      });
    } finally {
      rw.close();
    }

    const res = await runSyncOnce({
      cloudUrl,
      syncToken: TOK_SYNC,
      dbPath: localDbPath,
      memoryRoot: localMemRoot,
      statePath,
    });
    assert.equal(res.push.skipped, false);

    const searchTxt = await fetch(
      `${cloudUrl}/api/search?q=${encodeURIComponent("翡翠星河")}&format=text`,
      { headers: { Authorization: `Bearer ${TOK_GEMINI}` } }
    ).then((r) => r.text());
    assert.match(searchTxt, /本机新增同步验收主题/);
  });
} finally {
  await app.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
