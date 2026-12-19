import zlib from "node:zlib";
import {
  createCloudAuth,
  buildBootstrapPayload,
  collectSupersedeCounts,
  topicDbTriggers,
} from "../../memory-core/src/index.mjs";

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1MB for normal JSON APIs
const MAX_MIRROR_BODY_BYTES = 128 * 1024 * 1024; // 128MB for mirror upload

export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export function sendText(res, statusCode, text) {
  const body = String(text == null ? "" : text);
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export async function readBodyBuffer(req, maxBytes = MAX_JSON_BODY_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error(`Payload exceeds limit (${maxBytes} bytes)`);
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req) {
  const buf = await readBodyBuffer(req, MAX_JSON_BODY_BYTES);
  const raw = buf.toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch (err) {
    const e = new Error(`Invalid JSON body: ${err.message}`);
    e.statusCode = 400;
    throw e;
  }
}

function respondToolOutput(res, format, toolOut) {
  const text = String((toolOut && toolOut.text) ?? "");
  if (format === "text") {
    return sendText(res, 200, text);
  }
  try {
    const parsed = JSON.parse(text);
    return sendJson(res, 200, parsed);
  } catch {
    return sendJson(res, 200, { ok: !toolOut?.isError, text });
  }
}

export async function handleRestRequest(
  req,
  res,
  urlObj,
  identity,
  { core, inbox, mirror, tokenRegistry, enhancers, oauth }
) {
  const pathname = urlObj.pathname;
  const method = (req.method || "GET").toUpperCase();
  const format = urlObj.searchParams.get("format") || "json";

  // Helper: ensure mirror is loaded before read endpoints
  async function ensureMirrorReady() {
    const ctx = await mirror.getStoreContext();
    if (ctx) {
      core.swapStoreContext(ctx);
      return true;
    }
    return false;
  }

  // ── PANEL STRUCTURED APIs (authenticated, read-only views) ───────────────
  if (method === "GET" && pathname === "/api/panel/overview") {
    const mMeta = mirror.getMeta();
    const iStats = inbox.stats();
    const ready = await ensureMirrorReady();
    let topicStats = {
      total: 0,
      sentences: 0,
      chars: 0,
      byState: { active: 0, draft: 0, dormant: 0, needs_review: 0, archived: 0 },
      recentTopics: [],
    };
    if (ready) {
      const ctx = await mirror.getStoreContext();
      const all = ctx.store.topics() || [];
      topicStats.total = all.length;
      for (const t of all) {
        const st = String(t.state || "draft");
        topicStats.byState[st] = (topicStats.byState[st] || 0) + 1;
        topicStats.sentences += Number(t.sentences || 0);
        topicStats.chars += Number(t.chars || 0);
      }
      topicStats.recentTopics = all
        .filter((t) => t.state !== "archived")
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .slice(0, 8)
        .map((t) => ({
          id: t.id,
          name: t.name,
          state: t.state,
          sentences: Number(t.sentences || 0),
          chars: Number(t.chars || 0),
          updatedAt: t.updatedAt || 0,
        }));
    }
    return sendJson(res, 200, {
      ok: true,
      version: "5.1.0",
      identity: {
        tokenId: identity.tokenId,
        role: identity.role,
        client: identity.client,
        canWriteInbox: identity.role === "cloud_agent",
      },
      mirror: mMeta,
      topics: topicStats,
      inbox: iStats,
      enhancers: (enhancers && enhancers.enabledFlags) || {
        embedding: false,
        rerank: false,
        zeroHitRewrite: false,
      },
    });
  }

  if (method === "GET" && pathname === "/api/panel/topics") {
    const ready = await ensureMirrorReady();
    if (!ready) {
      return sendJson(res, 200, { ok: true, mirrorReady: false, total: 0, items: [] });
    }
    const ctx = await mirror.getStoreContext();
    const q = String(urlObj.searchParams.get("q") || "").trim().toLowerCase();
    const stateFilter = String(urlObj.searchParams.get("state") || "all").trim();
    const offset = Math.max(0, Number(urlObj.searchParams.get("offset") || 0) || 0);
    const limit = Math.min(200, Math.max(1, Number(urlObj.searchParams.get("limit") || 50) || 50));

    let rows = ctx.store.topics() || [];
    if (stateFilter && stateFilter !== "all") {
      rows = rows.filter((t) => String(t.state || "") === stateFilter);
    }
    if (q) {
      rows = rows.filter((t) => {
        const hay = [t.id, t.name, ...(t.aliases || []), ...topicDbTriggers(t)].join(" ").toLowerCase();
        return hay.includes(q);
      });
    }
    rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || (a.id < b.id ? -1 : 1));
    const total = rows.length;
    const page = rows.slice(offset, offset + limit).map((t) => ({
      id: t.id,
      name: t.name,
      state: t.state,
      sentences: Number(t.sentences || 0),
      chars: Number(t.chars || 0),
      triggers: topicDbTriggers(t).slice(0, 6),
      updatedAt: t.updatedAt || 0,
      parentId: t.parentId || null,
    }));
    return sendJson(res, 200, { ok: true, mirrorReady: true, total, offset, limit, items: page });
  }

  if (method === "GET" && pathname.startsWith("/api/panel/topic/")) {
    const ready = await ensureMirrorReady();
    if (!ready) {
      return sendJson(res, 503, { ok: false, code: "MIRROR_NOT_READY", message: "云端镜像尚未初始化" });
    }
    const topicRef = decodeURIComponent(pathname.slice("/api/panel/topic/".length)).trim();
    const offset = Math.max(0, Number(urlObj.searchParams.get("offset") || 0) || 0);
    const limit = Math.min(300, Math.max(1, Number(urlObj.searchParams.get("limit") || 120) || 120));
    const ctx = await mirror.getStoreContext();
    const t = ctx.store.readTopic(topicRef);
    const supCounts = collectSupersedeCounts(ctx.store, t.id);
    const allSents = Array.isArray(t.sentences) ? t.sentences : [];
    const pageSents = allSents.slice(offset, offset + limit).map((s) => ({
      id: s.id,
      text: s.text,
      src: s.src || "",
      createdAt: Number(s.createdAt) || 0,
      updatedAt: Number(s.updatedAt) || 0,
      supersedeCount: supCounts.get(Number(s.id)) || 0,
    }));
    return sendJson(res, 200, {
      ok: true,
      topic: {
        id: t.id,
        name: t.name,
        state: t.state,
        chars: Number(t.chars || 0),
        totalSentences: allSents.length,
        triggers: Array.isArray(t.triggers) ? t.triggers : [],
        aliases: Array.isArray(t.aliases) ? t.aliases : [],
        updatedAt: Number(t.updatedAt) || 0,
      },
      offset,
      limit,
      hasMore: offset + pageSents.length < allSents.length,
      sentences: pageSents,
    });
  }

  if (method === "GET" && pathname === "/api/panel/inbox") {
    const status = String(urlObj.searchParams.get("status") || "all");
    const client = String(urlObj.searchParams.get("client") || "");
    const limit = Number(urlObj.searchParams.get("limit") || 100);
    const items = inbox.listAll({ status, client, limit });
    return sendJson(res, 200, { ok: true, stats: inbox.stats(), items });
  }

  if (method === "GET" && pathname === "/api/panel/bootstrap") {
    const ready = await ensureMirrorReady();
    const ctx = ready ? await mirror.getStoreContext() : null;
    const bp = buildBootstrapPayload({
      store: ctx ? ctx.store : null,
      stableBundle: mirror.getStableBundle(),
      includeRegistry: true,
    });
    return sendJson(res, 200, {
      ok: true,
      mirrorReady: ready,
      globalMd: bp.globalMd,
      indexMd: bp.indexMd,
      registryText: bp.registryText,
      budgets: { global: 3000, index: 2000, registry: 1500 },
    });
  }

  // ── PANEL OAUTH CLIENT MANAGEMENT ────────────────────────────────────────
  if (oauth && method === "GET" && pathname === "/api/panel/oauth/clients") {
    return sendJson(res, 200, { ok: true, ...oauth.listClients() });
  }

  if (oauth && method === "POST" && pathname === "/api/panel/oauth/clients") {
    if (identity.role !== "cloud_agent") {
      return sendJson(res, 403, { ok: false, code: "FORBIDDEN", message: "仅限 cloud_agent 令牌管理 OAuth 客户端。" });
    }
    const body = await readJsonBody(req);
    const reg = oauth.registerClient({
      client_name: body.client_name || "Gemini Web Custom MCP",
      redirect_uris: body.redirect_uris,
      token_endpoint_auth_method: body.token_endpoint_auth_method || "client_secret_post",
      scope: body.scope || "mcp:tools mcp:read mcp:write",
      source: "manual",
    });
    if (!reg.ok) {
      return sendJson(res, 400, { ok: false, code: reg.error, message: reg.error_description });
    }
    return sendJson(res, 201, reg);
  }

  if (oauth && method === "DELETE" && pathname.startsWith("/api/panel/oauth/clients/")) {
    if (identity.role !== "cloud_agent") {
      return sendJson(res, 403, { ok: false, code: "FORBIDDEN", message: "仅限 cloud_agent 令牌管理 OAuth 客户端。" });
    }
    const clientId = decodeURIComponent(pathname.slice("/api/panel/oauth/clients/".length)).trim();
    const del = oauth.deleteClient(clientId);
    return sendJson(res, del.ok ? 200 : 400, del);
  }

  // ── SYNC ENDPOINTS (sync_daemon ONLY) ────────────────────────────────────
  if (pathname.startsWith("/api/sync/")) {
    if (identity.role !== "sync_daemon") {
      return sendJson(res, 403, {
        ok: false,
        code: "FORBIDDEN_SYNC_ROLE",
        message: "同步接口仅限 sync_daemon 角色 Token 调用。",
      });
    }

    if (method === "GET" && pathname === "/api/sync/inbox") {
      const limit = Number(urlObj.searchParams.get("limit") || 200);
      const items = inbox.listUnsynced({ limit });
      return sendJson(res, 200, { ok: true, count: items.length, items });
    }

    if (method === "POST" && pathname === "/api/sync/inbox/ack") {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      const out = inbox.ackSynced(items);
      return sendJson(res, 200, out);
    }

    if (method === "PUT" && pathname === "/api/sync/mirror") {
      const rawBuf = await readBodyBuffer(req, MAX_MIRROR_BODY_BYTES);
      const enc = String(req.headers["content-encoding"] || "").toLowerCase();
      const dbBuffer = enc === "gzip" ? zlib.gunzipSync(rawBuf) : rawBuf;
      const expectedSha256 = String(req.headers["x-content-sha256"] || "").trim();
      let stableBundle = null;
      const stableHdr = req.headers["x-stable-bundle-base64"];
      if (stableHdr && typeof stableHdr === "string") {
        try {
          stableBundle = JSON.parse(Buffer.from(stableHdr, "base64").toString("utf8"));
        } catch {
          return sendJson(res, 400, { ok: false, code: "BAD_STABLE_BUNDLE", message: "Invalid X-Stable-Bundle-Base64" });
        }
      }
      const resSwap = await mirror.atomicReplaceMirror({
        dbBuffer,
        expectedSha256,
        stableBundle,
      });
      const freshCtx = await mirror.getStoreContext();
      if (freshCtx) core.swapStoreContext(freshCtx);
      return sendJson(res, 200, resSwap);
    }

    return sendJson(res, 404, { ok: false, code: "NOT_FOUND", message: `Unknown sync route: ${method} ${pathname}` });
  }

  // Build per-request cloud auth adapter bound to verified Token
  const reqAuth = createCloudAuth({
    role: identity.role,
    client: identity.client,
    tokenId: identity.tokenId,
  });
  const callCtx = {
    authAdapter: reqAuth,
    stableBundle: mirror.getStableBundle(),
  };

  // ── READ ENDPOINTS ───────────────────────────────────────────────────────
  if (method === "GET" && pathname === "/api/bootstrap") {
    const ready = await ensureMirrorReady();
    if (!ready) {
      const sb = mirror.getStableBundle();
      const txt = [sb.globalMd, sb.indexMd].filter(Boolean).join("\n\n") || "（云端镜像尚未初始化，请先在本机运行 cloud-sync push）";
      return format === "text" ? sendText(res, 200, txt) : sendJson(res, 200, { ok: true, mirrorReady: false, text: txt });
    }
    const out = await core.callTool(
      "memory_bootstrap",
      { includeRegistry: urlObj.searchParams.get("registry") !== "0" },
      callCtx
    );
    return respondToolOutput(res, format, out);
  }

  if (method === "GET" && pathname === "/api/search") {
    const q = String(urlObj.searchParams.get("q") || "").trim();
    if (!q) return sendJson(res, 400, { ok: false, code: "BAD_ARG", message: "Query param q is required" });
    const detail = urlObj.searchParams.get("detail") === "1" || urlObj.searchParams.get("brief") === "0";
    const ready = await ensureMirrorReady();
    if (!ready) {
      const inboxHits = inbox.searchUnsynced(q);
      const txt = inboxHits.length
        ? `【云端待同步笔记（origin=cloud，${inboxHits.length} 条命中）】\n` +
          inboxHits.map((x) => `  - [cloud:${x.client}] ${x.content}`).join("\n")
        : "云端主库镜像尚未初始化，且云端收件箱未命中。";
      return format === "text" ? sendText(res, 200, txt) : sendJson(res, 200, { ok: true, mirrorReady: false, text: txt });
    }
    const out = await core.callTool("memory_search", { query: q, detail }, callCtx);
    return respondToolOutput(res, format, out);
  }

  if (method === "GET" && pathname.startsWith("/api/read/")) {
    const topicRef = decodeURIComponent(pathname.slice("/api/read/".length)).trim();
    const offset = Number(urlObj.searchParams.get("offset") || 0);
    const ready = await ensureMirrorReady();
    if (!ready) {
      return sendJson(res, 503, { ok: false, code: "MIRROR_NOT_READY", message: "云端镜像尚未初始化" });
    }
    const out = await core.callTool("memory_read", { topic: topicRef, offset }, callCtx);
    return respondToolOutput(res, format, out);
  }

  if (method === "GET" && pathname === "/api/topics") {
    const ready = await ensureMirrorReady();
    if (!ready) {
      return sendJson(res, 503, { ok: false, code: "MIRROR_NOT_READY", message: "云端镜像尚未初始化" });
    }
    const out = await core.callTool(
      "memory_topics",
      {
        like: urlObj.searchParams.get("like") || "",
        state: urlObj.searchParams.get("state") || "",
        offset: Number(urlObj.searchParams.get("offset") || 0),
        limit: Number(urlObj.searchParams.get("limit") || 50),
      },
      callCtx
    );
    return respondToolOutput(res, format, out);
  }

  // ── CLOUD WRITE ENDPOINTS (cloud_agent ONLY, routed to cloud_inbox) ──────
  if (method === "POST" && pathname === "/api/note") {
    if (identity.role !== "cloud_agent") {
      return sendJson(res, 403, { ok: false, code: "CLOUD_READONLY_TOKEN", message: "当前 Token 仅允许只读。" });
    }
    const rl = tokenRegistry.checkWriteRateLimit(identity);
    if (!rl.ok) return sendJson(res, 429, rl);
    const body = await readJsonBody(req);
    const out = await core.callTool(
      "memory_note",
      {
        text: body.text,
        kind: body.kind,
        workspace: body.workspace,
        topic_hint: body.topic_hint || body.topicHint,
      },
      callCtx
    );
    return respondToolOutput(res, format, out);
  }

  if (method === "POST" && pathname === "/api/proposal") {
    if (identity.role !== "cloud_agent") {
      return sendJson(res, 403, { ok: false, code: "CLOUD_READONLY_TOKEN", message: "当前 Token 仅允许只读。" });
    }
    const rl = tokenRegistry.checkWriteRateLimit(identity);
    if (!rl.ok) return sendJson(res, 429, rl);
    const body = await readJsonBody(req);
    const op = String(body.op || "correct_proposal");
    if (op === "correct_proposal") {
      const out = await core.callTool(
        "memory_correct",
        {
          topic: body.topic || body.topicHint || "未指定主题",
          oldSentenceId: body.targetSentenceId ?? body.oldSentenceId,
          oldText: body.oldText,
          newText: body.newText || body.content,
          reason: body.reason,
        },
        callCtx
      );
      return respondToolOutput(res, format, out);
    }
    if (op === "forget_proposal") {
      const out = await core.callTool(
        "memory_forget",
        {
          topic: body.topic || body.topicHint || "未指定主题",
          sentenceId: body.targetSentenceId ?? body.sentenceId,
          text: body.text || body.content,
          reason: body.reason,
        },
        callCtx
      );
      return respondToolOutput(res, format, out);
    }
    return sendJson(res, 400, { ok: false, code: "BAD_OP", message: "op 仅支持 correct_proposal 或 forget_proposal" });
  }

  return sendJson(res, 404, { ok: false, code: "NOT_FOUND", message: `Unknown route: ${method} ${pathname}` });
}
