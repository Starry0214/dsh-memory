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
  allowLocalCimd: true,
  cimdFetcher: async (url) => {
    if (url === "https://accountlinking.example.test/clientidmetadata/gemini.json") {
      return new Response(
        JSON.stringify({
          client_id: url,
          client_name: "Gemini CIMD Client",
          redirect_uris: ["https://vertexaisearch.cloud.google.com/oauth-redirect"],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response("Not Found", { status: 404 });
  },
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

  await runTest("T7: OAuth 2.1 Discovery (RFC 9728 / 8414), 401 WWW-Authenticate & CORS", async () => {
    const preflight = await fetch(`${baseUrl}/mcp`, { method: "OPTIONS" });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("access-control-expose-headers") || "", /WWW-Authenticate/);

    const unauthMcp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    assert.equal(unauthMcp.status, 401);
    const wwwAuth = unauthMcp.headers.get("www-authenticate") || "";
    assert.match(wwwAuth, /resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource\/mcp"/);

    const prm = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`).then((r) => r.json());
    assert.equal(prm.resource, `${baseUrl}/mcp`);
    assert.deepEqual(prm.authorization_servers, [baseUrl]);

    const asm = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`).then((r) => r.json());
    assert.equal(asm.issuer, baseUrl);
    assert.equal(asm.authorization_endpoint, `${baseUrl}/oauth/authorize`);
    assert.equal(asm.token_endpoint, `${baseUrl}/oauth/token`);
    assert.equal(asm.registration_endpoint, `${baseUrl}/oauth/register`);
    assert.deepEqual(asm.code_challenge_methods_supported, ["S256"]);
    assert.equal(asm.client_id_metadata_document_supported, true);

    // Reverse proxy headers (X-Forwarded-Proto / Host)
    const proxiedAsm = await fetch(`${baseUrl}/.well-known/openid-configuration`, {
      headers: { "X-Forwarded-Proto": "https", "X-Forwarded-Host": "mem.example.com" },
    }).then((r) => r.json());
    assert.equal(proxiedAsm.issuer, "https://mem.example.com");
    assert.equal(proxiedAsm.token_endpoint, "https://mem.example.com/oauth/token");
  });

  await runTest("T8: OAuth 2.1 DCR + PKCE (S256) + /mcp + Refresh Rotation + Revoke", async () => {
    const regResp = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Gemini Web Test",
        redirect_uris: [
          "https://vertexaisearch.cloud.google.com/oauth-redirect",
          "https://oauth-redirect.googleusercontent.com/r/*",
          "http://127.0.0.1:8888/callback",
          "http://localhost:9001/cb1",
          "http://localhost:9002/cb2",
          "http://localhost:9003/cb3",
        ],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(regResp.status, 201);
    const client = await regResp.json();
    assert.ok(client.client_id.startsWith("dshm_cid_"));
    assert.equal(client.redirect_uris.length, 6);

    const redirectUri = "https://vertexaisearch.cloud.google.com/oauth-redirect";
    const verifier = "verifier_" + crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
    const resource = `${baseUrl}/mcp`;
    const state = "st-" + crypto.randomBytes(6).toString("hex");

    // Invalid redirect_uri must return 400 HTML (no redirect)
    const badRedir = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent("https://evil.example.com/cb")}&code_challenge=${challenge}&code_challenge_method=S256`
    );
    assert.equal(badRedir.status, 400);

    // Fetch consent page and extract CSRF token (ensure CSP does not block cross-origin 302 redirect via form-action 'self')
    const authUrl = `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=${encodeURIComponent("mcp:tools")}&resource=${encodeURIComponent(resource)}`;
    const authGetResp = await fetch(authUrl);
    const authCsp = authGetResp.headers.get("content-security-policy") || "";
    assert.ok(!/form-action/i.test(authCsp), `CSP must not restrict form-action cross-origin OAuth redirect: ${authCsp}`);
    const authPage = await authGetResp.text();
    const csrfMatch = /name="csrf"\s+value="([^"]+)"/.exec(authPage);
    assert.ok(csrfMatch && csrfMatch[1], "CSRF token must be rendered on /oauth/authorize");
    const csrf = csrfMatch[1];

    // sync_daemon token must be rejected from OAuth browser login
    const syncReject = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: redirectUri,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "mcp:tools",
        resource,
        csrf,
        action: "approve",
        credential: TOK_SYNC,
      }),
    });
    assert.equal(syncReject.status, 401);

    // Approve with TOK_GEMINI -> 302 redirect with code
    const approveResp = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: client.client_id,
        redirect_uri: redirectUri,
        state,
        code_challenge: challenge,
        code_challenge_method: "S256",
        scope: "mcp:tools",
        resource,
        csrf,
        action: "approve",
        credential: TOK_GEMINI,
      }),
    });
    assert.equal(approveResp.status, 302);
    const loc = new URL(approveResp.headers.get("location"));
    assert.equal(loc.origin + loc.pathname, redirectUri);
    assert.equal(loc.searchParams.get("state"), state);
    const code = loc.searchParams.get("code");
    assert.ok(code && code.startsWith("dshm_ac_"));

    // Exchange code for access + refresh token
    const tokResp = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
        resource,
      }),
    }).then((r) => r.json());
    assert.ok(tokResp.access_token && tokResp.access_token.startsWith("dshm_at_"));
    assert.ok(tokResp.refresh_token && tokResp.refresh_token.startsWith("dshm_rt_"));
    assert.equal(tokResp.token_type, "Bearer");

    // Replaying same auth code must fail
    const replayResp = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        redirect_uri: redirectUri,
        code,
        code_verifier: verifier,
      }),
    });
    assert.equal(replayResp.status, 400);

    // Streamable HTTP /mcp notification -> 202, GET /mcp -> 405 with Allow header
    const notifResp = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokResp.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notifResp.status, 202);

    const getMcp = await fetch(`${baseUrl}/mcp`, {
      method: "GET",
      headers: { Authorization: `Bearer ${tokResp.access_token}` },
    });
    assert.equal(getMcp.status, 405);
    assert.match(getMcp.headers.get("allow") || "", /POST/);

    // Call memory_note over /mcp with OAuth access token
    const callNote = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokResp.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "memory_note", arguments: { text: "OAuth MCP 写入验证", topic_hint: "云端记忆" } },
      }),
    }).then((r) => r.json());
    const notePayload = JSON.parse(callNote.result.content[0].text);
    assert.equal(notePayload.ok, true);
    assert.equal(notePayload.client, "gemini-web");

    // Refresh token rotation
    const refreshResp = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: tokResp.refresh_token,
      }),
    }).then((r) => r.json());
    assert.ok(refreshResp.access_token && refreshResp.access_token !== tokResp.access_token);

    // Old refresh token cannot be reused
    const oldRefreshReuse = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: client.client_id,
        refresh_token: tokResp.refresh_token,
      }),
    });
    assert.equal(oldRefreshReuse.status, 400);

    // Revoke refresh family -> subsequent /mcp rejected with 401
    const revResp = await fetch(`${baseUrl}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: refreshResp.refresh_token }),
    });
    assert.equal(revResp.status, 200);

    const afterRev = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${refreshResp.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }),
    });
    assert.equal(afterRev.status, 401);
  });

  await runTest("T9: Panel OAuth Client (Basic auth + Google wildcard redirect), mcp:read scope & CIMD", async () => {
    // Create Gemini confidential client via panel API
    const created = await fetch(`${baseUrl}/api/panel/oauth/clients`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TOK_GEMINI}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Gemini Manual Client",
        token_endpoint_auth_method: "client_secret_basic",
        redirect_uris: ["https://oauth-redirect.googleusercontent.com/r/*"],
      }),
    }).then((r) => r.json());
    assert.equal(created.ok, true);
    assert.ok(created.client_secret && created.client_secret.startsWith("dshm_cs_"));

    const dynRedirect = "https://oauth-redirect.googleusercontent.com/r/gemini-12345";
    const page = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(created.client_id)}&redirect_uri=${encodeURIComponent(dynRedirect)}&scope=mcp:read&state=s9`
    ).then((r) => r.text());
    const csrf = /name="csrf"\s+value="([^"]+)"/.exec(page)[1];

    const redir = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: created.client_id,
        redirect_uri: dynRedirect,
        state: "s9",
        scope: "mcp:read",
        csrf,
        action: "approve",
        credential: TOK_GEMINI,
      }),
    });
    assert.equal(redir.status, 302);
    const code = new URL(redir.headers.get("location")).searchParams.get("code");

    const basicAuth = Buffer.from(`${encodeURIComponent(created.client_id)}:${encodeURIComponent(created.client_secret)}`).toString("base64");
    const tok = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${basicAuth}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        redirect_uri: dynRedirect,
        code,
      }),
    }).then((r) => r.json());
    assert.ok(tok.access_token);

    // Read tool succeeds, write tool blocked due to mcp:read scope narrowing
    const readCall = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 20, method: "tools/call", params: { name: "memory_search", arguments: { query: "云端" } } }),
    }).then((r) => r.json());
    assert.equal(readCall.result.isError, false);

    const writeCall = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "memory_note", arguments: { text: "blocked" } } }),
    }).then((r) => r.json());
    const writeErr = JSON.parse(writeCall.result.content[0].text);
    assert.equal(writeErr.ok, false);
    assert.equal(writeErr.code, "CLOUD_READONLY_TOKEN");

    // CIMD URL client_id resolution
    const cimdCid = "https://accountlinking.example.test/clientidmetadata/gemini.json";
    const cimdVer = "cimd_" + crypto.randomBytes(32).toString("base64url");
    const cimdChal = crypto.createHash("sha256").update(cimdVer, "ascii").digest("base64url");
    const cimdPage = await fetch(
      `${baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(cimdCid)}&redirect_uri=${encodeURIComponent("https://vertexaisearch.cloud.google.com/oauth-redirect")}&code_challenge=${cimdChal}&code_challenge_method=S256`
    );
    assert.equal(cimdPage.status, 200);
    const cimdHtml = await cimdPage.text();
    assert.match(cimdHtml, /Gemini CIMD Client/);

    // Delete panel client revokes its tokens
    const delRes = await fetch(`${baseUrl}/api/panel/oauth/clients/${encodeURIComponent(created.client_id)}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${TOK_GEMINI}` },
    }).then((r) => r.json());
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, true);

    const afterDel = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 22, method: "ping" }),
    });
    assert.equal(afterDel.status, 401);
  });
} finally {
  await app.close();
  seedCtx.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
