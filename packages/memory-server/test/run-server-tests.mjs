import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { openMemoryStore } from "../../memory-core/src/index.mjs";
import { createHttpMemoryServer } from "../src/http-server.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stdioBin = path.resolve(__dirname, "..", "bin", "stdio.mjs");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "memory-server-test-"));
const localMemDir = path.join(tmpRoot, "local-memory");
const localDbPath = path.join(localMemDir, ".memtopic", "mem.db");
const cloudDataDir = path.join(tmpRoot, "cloud-data");
fs.mkdirSync(localMemDir, { recursive: true });
fs.writeFileSync(path.join(localMemDir, "global.md"), "# 全局记忆\n- 称呼：starry\n", "utf8");
fs.writeFileSync(path.join(localMemDir, "index.md"), "# 记忆索引\n- 云端网关 -> T-0001\n", "utf8");

// Seed initial local DB to use as mirror v1
const seedCtx = await openMemoryStore({ dbPath: localDbPath, createIfMissing: true });
const seededTopicId = seedCtx.runWrite(() => {
  const cr = seedCtx.store.createTopic({
    name: "云端记忆网关设计",
    triggers: ["云端记忆", "mirror", "gemini-web"],
    actor: "dream",
  });
  seedCtx.store.setState(cr.id, "active", { actor: "runtime", reason: "seed" });
  seedCtx.store.appendSentence({
    topic: cr.id,
    text: "核心原则：本地为主库，云端采用 mirror.db + cloud_inbox.db 双库分离。",
    src: "docs/5.1.md",
    actor: "dream",
  });
  return cr.id;
});
// Create a clean single-file snapshot for mirror upload
const snapV1Path = path.join(tmpRoot, "snap-v1.db");
seedCtx.backend.db.exec(`VACUUM INTO '${snapV1Path.replace(/'/g, "''")}'`);

const TOK_GEMINI = "tok-secret-gemini-web-001";
const TOK_SYNC = "tok-secret-sync-daemon-001";
const TOK_RO = "tok-secret-readonly-001";
const TOK_RO_HASH = "sha256:" + crypto.createHash("sha256").update(TOK_RO).digest("hex");

const app = createHttpMemoryServer({
  dataDir: cloudDataDir,
  host: "127.0.0.1",
  port: 0,
  tokens: [
    { id: "gemini-1", token: TOK_GEMINI, role: "cloud_agent", client: "gemini-web", rateLimitPerHour: 100 },
    { id: "sync-1", token: TOK_SYNC, role: "sync_daemon", client: "local-sync" },
    { id: "viewer-1", token: TOK_RO_HASH, role: "readonly", client: "viewer" },
  ],
  log: () => {},
});

const addr = await app.start();
const baseUrl = `http://127.0.0.1:${addr.port}`;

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
  await runTest("T1: Health check, 401 unauthorized, and 403 RBAC enforcement (including sha256 hashed token)", async () => {
    const h = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.equal(h.ok, true);
    assert.equal(h.mirror.ready, false);

    // No token -> 401
    const unauth = await fetch(`${baseUrl}/api/search?q=mirror`);
    assert.equal(unauth.status, 401);

    // Readonly (hashed token) can hit bootstrap, cannot POST /api/note
    const roBoot = await fetch(`${baseUrl}/api/bootstrap?format=text`, {
      headers: { Authorization: `Bearer ${TOK_RO}` },
    });
    assert.equal(roBoot.status, 200);

    const roWrite = await fetch(`${baseUrl}/api/note`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_RO}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "should be blocked" }),
    });
    assert.equal(roWrite.status, 403);

    // cloud_agent cannot access /api/sync/*
    const badSync = await fetch(`${baseUrl}/api/sync/inbox`, {
      headers: { Authorization: `Bearer ${TOK_GEMINI}` },
    });
    assert.equal(badSync.status, 403);
  });

  await runTest("T2: Sync mirror upload (gzip + SHA-256 + stableBundle) & Gemini Web REST curl flow", async () => {
    const v1Buf = fs.readFileSync(snapV1Path);
    const v1Sha = crypto.createHash("sha256").update(v1Buf).digest("hex");
    const v1Gz = zlib.gzipSync(v1Buf);
    const stableB64 = Buffer.from(
      JSON.stringify({
        globalMd: "# 全局记忆\n- 称呼：starry（来自云端同步包）",
        indexMd: "# 记忆索引\n- 云端网关 -> T-0001",
      }),
      "utf8"
    ).toString("base64");

    // Wrong SHA-256 must fail
    const badPut = await fetch(`${baseUrl}/api/sync/mirror`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${TOK_SYNC}`,
        "Content-Encoding": "gzip",
        "X-Content-SHA256": "0000000000000000000000000000000000000000000000000000000000000000",
      },
      body: v1Gz,
    });
    assert.equal(badPut.status, 500);

    // Valid mirror push
    const okPut = await fetch(`${baseUrl}/api/sync/mirror`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${TOK_SYNC}`,
        "Content-Encoding": "gzip",
        "X-Content-SHA256": v1Sha,
        "X-Stable-Bundle-Base64": stableB64,
      },
      body: v1Gz,
    }).then((r) => r.json());
    assert.equal(okPut.ok, true);
    assert.equal(okPut.sha256, v1Sha);

    // Gemini Web GET /api/bootstrap?format=text
    const bootTxt = await fetch(`${baseUrl}/api/bootstrap?format=text`, {
      headers: { Authorization: `Bearer ${TOK_GEMINI}` },
    }).then((r) => r.text());
    assert.match(bootTxt, /称呼：starry（来自云端同步包）/);
    assert.match(bootTxt, /云端记忆网关设计/);

    // Gemini Web POST /api/note -> server stamps origin=cloud, client=gemini-web
    const noteRes = await fetch(`${baseUrl}/api/note`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_GEMINI}`, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "Gemini 任务实测：白泽星云接口延迟 42ms", topic_hint: "云端记忆" }),
    }).then((r) => r.json());
    assert.equal(noteRes.ok, true);
    assert.equal(noteRes.origin, "cloud");
    assert.equal(noteRes.client, "gemini-web");

    // Immediate search hits BOTH mirror.db and unsynced cloud_inbox.db
    const searchTxt = await fetch(
      `${baseUrl}/api/search?q=${encodeURIComponent("白泽星云")}&format=text`,
      { headers: { Authorization: `Bearer ${TOK_GEMINI}` } }
    ).then((r) => r.text());
    assert.match(searchTxt, /云端待同步笔记/);
    assert.match(searchTxt, /\[cloud:gemini-web\]/);
    assert.match(searchTxt, /白泽星云/);

    // Gemini Web POST /api/proposal -> lands in cloud_inbox as correct_proposal
    const propRes = await fetch(`${baseUrl}/api/proposal`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_GEMINI}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        op: "correct_proposal",
        topic: seededTopicId,
        newText: "补充：同步周期默认 15 分钟",
        reason: "gemini-web 补充",
      }),
    }).then((r) => r.json());
    assert.equal(propRes.ok, true);
    assert.equal(propRes.op, "correct_proposal");
    assert.equal(propRes.origin, "cloud");
  });

  await runTest("T3: Streamable HTTP MCP (/mcp) hides Dream tools and executes search/note", async () => {
    const initResp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_GEMINI}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-03-26" },
      }),
    }).then((r) => r.json());
    assert.equal(initResp.result.protocolVersion, "2025-03-26");

    const listResp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_GEMINI}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }).then((r) => r.json());
    const toolNames = listResp.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes("memory_bootstrap"));
    assert.ok(toolNames.includes("memory_search"));
    assert.ok(toolNames.includes("memory_note"));
    assert.ok(!toolNames.includes("memory_write"), "Dream tool memory_write must be hidden on cloud MCP");
    assert.ok(!toolNames.includes("memory_split_topic"), "Dream tool memory_split_topic must be hidden on cloud MCP");

    // Even if called directly, memory_write is rejected
    const forbiddenCall = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_GEMINI}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_write", arguments: { op: "append", topic: seededTopicId, text: "no" } },
      }),
    }).then((r) => r.json());
    const parsedErr = JSON.parse(forbiddenCall.result.content[0].text);
    assert.equal(parsedErr.ok, false);
    assert.equal(parsedErr.code, "CLOUD_DREAM_DISABLED");
  });

  await runTest("T4: Sync pull + ACK + mirror v2 hot-swap preserves unsynced cloud_inbox", async () => {
    // Pull unsynced items (should have 2 items from T2: 1 note + 1 proposal)
    const pull1 = await fetch(`${baseUrl}/api/sync/inbox?unsynced=1`, {
      headers: { Authorization: `Bearer ${TOK_SYNC}` },
    }).then((r) => r.json());
    assert.equal(pull1.ok, true);
    assert.equal(pull1.count, 2);

    // ACK only the first item, leave second unsynced
    const ackRes = await fetch(`${baseUrl}/api/sync/inbox/ack`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_SYNC}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        items: [{ id: pull1.items[0].id, local_topic_id: "T-9001", local_sentence_id: 101 }],
      }),
    }).then((r) => r.json());
    assert.equal(ackRes.ok, true);
    assert.equal(ackRes.acked, 1);

    // Append new sentence to local DB and push mirror v2
    seedCtx.runWrite(() => {
      seedCtx.store.appendSentence({
        topic: seededTopicId,
        text: "镜像热更新验证句：青鸾二号已上线。",
        src: "docs/v2.md",
        actor: "dream",
      });
    });
    const snapV2Path = path.join(tmpRoot, "snap-v2.db");
    seedCtx.backend.db.exec(`VACUUM INTO '${snapV2Path.replace(/'/g, "''")}'`);
    const v2Buf = fs.readFileSync(snapV2Path);
    const v2Sha = crypto.createHash("sha256").update(v2Buf).digest("hex");

    const putV2 = await fetch(`${baseUrl}/api/sync/mirror`, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${TOK_SYNC}`,
        "Content-Encoding": "gzip",
        "X-Content-SHA256": v2Sha,
      },
      body: zlib.gzipSync(v2Buf),
    }).then((r) => r.json());
    assert.equal(putV2.ok, true);

    // Search immediately sees mirror v2 content
    const v2Search = await fetch(
      `${baseUrl}/api/search?q=${encodeURIComponent("青鸾二号")}&format=text`,
      { headers: { Authorization: `Bearer ${TOK_GEMINI}` } }
    ).then((r) => r.text());
    assert.match(v2Search, /青鸾二号已上线/);

    // Unsynced item #2 is STILL intact in cloud_inbox.db after mirror replacement!
    const pull2 = await fetch(`${baseUrl}/api/sync/inbox?unsynced=1`, {
      headers: { Authorization: `Bearer ${TOK_SYNC}` },
    }).then((r) => r.json());
    assert.equal(pull2.count, 1);
    assert.equal(pull2.items[0].id, pull1.items[1].id);
  });

  await runTest("T5: Stdio MCP server child process end-to-end (initialize + tools/list + memory_search)", async () => {
    const child = spawn(process.execPath, [stdioBin], {
      env: {
        ...process.env,
        DSH_MEMORY_ROOT: localMemDir,
        MEMTOPIC_DB: localDbPath,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = [];
    let buf = "";
    const waitForCount = (n) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${n} stdio frames`)), 5000);
        const onData = (chunk) => {
          buf += chunk.toString("utf8");
          let idx;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (line) responses.push(JSON.parse(line));
            if (responses.length >= n) {
              clearTimeout(timer);
              child.stdout.off("data", onData);
              resolve();
            }
          }
        };
        child.stdout.on("data", onData);
      });

    const done3 = waitForCount(3);
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) + "\n"
    );
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "memory_search", arguments: { query: "青鸾二号" } },
      }) + "\n"
    );

    await done3;
    child.stdin.end();
    await new Promise((r) => child.once("close", r));

    assert.equal(responses[0].result.serverInfo.name, "dsh-memory");
    assert.equal(responses[1].result.tools.length, 17);
    assert.match(responses[2].result.content[0].text, /青鸾二号已上线/);
  });

  await runTest("T6: Roman Control Panel UI (/) and /api/panel/* structured APIs", async () => {
    const uiResp = await fetch(`${baseUrl}/`);
    assert.equal(uiResp.status, 200);
    assert.match(uiResp.headers.get("content-type") || "", /text\/html/i);
    const html = await uiResp.text();
    assert.match(html, /DSH MEMORY · CLOUD/);
    assert.match(html, /云端总览/);

    // Panel APIs require auth
    const unauthOv = await fetch(`${baseUrl}/api/panel/overview`);
    assert.equal(unauthOv.status, 401);

    const ov = await fetch(`${baseUrl}/api/panel/overview`, {
      headers: { Authorization: `Bearer ${TOK_GEMINI}` },
    }).then((r) => r.json());
    assert.equal(ov.ok, true);
    assert.equal(ov.identity.client, "gemini-web");
    assert.equal(ov.identity.canWriteInbox, true);
    assert.ok(ov.topics.total >= 1);

    const topics = await fetch(`${baseUrl}/api/panel/topics?q=${encodeURIComponent("云端记忆")}`, {
      headers: { Authorization: `Bearer ${TOK_GEMINI}` },
    }).then((r) => r.json());
    assert.equal(topics.ok, true);
    assert.ok(topics.items.length >= 1);

    const detail = await fetch(`${baseUrl}/api/panel/topic/${encodeURIComponent(seededTopicId)}`, {
      headers: { Authorization: `Bearer ${TOK_GEMINI}` },
    }).then((r) => r.json());
    assert.equal(detail.ok, true);
    assert.ok(detail.sentences.length >= 2);

    const inboxData = await fetch(`${baseUrl}/api/panel/inbox?status=all`, {
      headers: { Authorization: `Bearer ${TOK_GEMINI}` },
    }).then((r) => r.json());
    assert.equal(inboxData.ok, true);
    assert.ok(inboxData.items.length >= 2);

    const bp = await fetch(`${baseUrl}/api/panel/bootstrap`, {
      headers: { Authorization: `Bearer ${TOK_GEMINI}` },
    }).then((r) => r.json());
    assert.equal(bp.ok, true);
    assert.match(bp.globalMd, /starry/);
  });
} finally {
  await app.close();
  seedCtx.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
