import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createMemoryCore, createCloudAuth, createEnvSearchEnhancers } from "../../memory-core/src/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_INDEX_PATH = path.resolve(__dirname, "..", "ui", "index.html");
import { CloudInboxStore } from "./cloud-inbox.mjs";
import { loadTokenRegistry } from "./token-auth.mjs";
import { MirrorManager } from "./mirror-mgr.mjs";
import { handleMcpRequest } from "./mcp-router.mjs";
import { handleRestRequest, readJsonBody, sendJson } from "./rest-router.mjs";
import { createOAuthServer, applyCorsHeaders, resolvePublicBaseUrl } from "./oauth-server.mjs";

export function createHttpMemoryServer(opts = {}) {
  const dataDir = opts.dataDir || process.env.MEMORY_DATA_DIR || path.resolve(process.cwd(), "data");
  const memtopicDir = opts.memtopicDir || process.env.MEMTOPIC_DIR || "";
  const host = opts.host || process.env.HOST || "127.0.0.1";
  const port = opts.port !== undefined ? Number(opts.port) : Number(process.env.PORT || 3847);
  const log = opts.log || ((msg) => process.stderr.write(`[memory-server] ${msg}\n`));

  const tokenRegistry = loadTokenRegistry({
    tokens: opts.tokens,
    tokensFile: opts.tokensFile || process.env.MEMORY_TOKENS_FILE || "",
    tokensJson: opts.tokensJson || process.env.MEMORY_TOKENS_JSON || "",
  });

  const inbox = new CloudInboxStore(path.join(dataDir, "cloud_inbox.db"));
  const mirror = new MirrorManager({ dataDir, memtopicDir });
  const publicBaseUrl = opts.publicBaseUrl || process.env.MEMORY_PUBLIC_URL || "";
  const oauth = createOAuthServer({
    dataDir,
    tokenRegistry,
    publicBaseUrl,
    oauthClients: opts.oauthClients,
    clientsFile: opts.oauthClientsFile || process.env.MEMORY_OAUTH_CLIENTS_FILE || "",
    clientsJson: opts.oauthClientsJson || process.env.MEMORY_OAUTH_CLIENTS_JSON || "",
    passphrase: opts.oauthPassphrase || process.env.MEMORY_OAUTH_PASSPHRASE || "",
    accessTtlSec: opts.oauthAccessTtlSec || Number(process.env.MEMORY_OAUTH_ACCESS_TTL_SEC || 3600),
    refreshTtlSec: opts.oauthRefreshTtlSec || Number(process.env.MEMORY_OAUTH_REFRESH_TTL_SEC || 30 * 24 * 3600),
    allowLocalCimd: Boolean(opts.allowLocalCimd),
    cimdFetcher: opts.cimdFetcher || null,
    log,
  });

  const enhancers = createEnvSearchEnhancers(opts.env || process.env, { memtopicDir });

  const core = createMemoryCore({
    mode: "cloud",
    readonly: true,
    memtopicDir,
    getStableBundle: () => mirror.getStableBundle(),
    semanticProvider: enhancers.semanticProvider,
    rerankProvider: enhancers.rerankProvider,
    zeroHitRewriteProvider: enhancers.zeroHitRewriteProvider,
    cloudInboxSearcher: (q) => inbox.searchUnsynced(q),
    cloudSink: {
      appendNote: (entry) => inbox.appendNote(entry),
      appendProposal: (entry) => inbox.appendProposal(entry),
    },
    log,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = urlObj.pathname;
      const method = (req.method || "GET").toUpperCase();

      // Public Roman Control Panel UI (no memory data embedded; client authenticates with Bearer token)
      if (method === "GET" && (pathname === "/" || pathname === "/ui" || pathname === "/ui/")) {
        if (fs.existsSync(UI_INDEX_PATH)) {
          const html = fs.readFileSync(UI_INDEX_PATH, "utf8");
          res.writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": Buffer.byteLength(html),
            "Cache-Control": "no-cache",
          });
          res.end(html);
          return;
        }
      }

      // CORS preflight for Streamable HTTP MCP endpoint
      if (method === "OPTIONS" && pathname === "/mcp") {
        applyCorsHeaders(res);
        res.writeHead(204);
        res.end();
        return;
      }

      // Public OAuth 2.1 Discovery, DCR, Authorization, Token & Revocation endpoints
      if (await oauth.handleRequest(req, res, urlObj)) {
        return;
      }

      // Public health endpoint (no sensitive content exposed)
      if (method === "GET" && pathname === "/api/health") {
        const mMeta = mirror.getMeta();
        const iStats = inbox.stats();
        return sendJson(res, 200, {
          ok: true,
          version: "5.1.0",
          mode: "cloud",
          oauth: { enabled: true },
          mirror: {
            ready: mMeta.hasMirror,
            bytes: mMeta.bytes,
            updatedAt: mMeta.updatedAt,
          },
          inbox: iStats,
          enhancers: enhancers.enabledFlags,
        });
      }

      // All other routes require valid static Bearer Token OR OAuth 2.1 access token
      const resolvedBase = resolvePublicBaseUrl(req, publicBaseUrl);
      const expectedResource = pathname === "/mcp" ? `${resolvedBase}/mcp` : "";
      const authHeader = req.headers.authorization;
      const identity =
        tokenRegistry.verifyBearer(authHeader) ||
        oauth.verifyAccessToken(authHeader, { expectedResource });
      if (!identity) {
        const hadBearer = /^Bearer\s+/i.test(String(authHeader || ""));
        const wwwAuth = oauth.buildWwwAuthenticateHeader(req, {
          error: hadBearer ? "invalid_token" : "",
        });
        if (pathname === "/mcp") applyCorsHeaders(res);
        res.setHeader("WWW-Authenticate", wwwAuth);
        return sendJson(res, 401, {
          ok: false,
          code: "UNAUTHORIZED",
          message: "Missing or invalid Bearer token.",
        });
      }

      // Streamable HTTP MCP endpoint
      if (pathname === "/mcp") {
        applyCorsHeaders(res);
        if (method !== "POST") {
          res.setHeader("Allow", "POST, OPTIONS");
          return sendJson(res, 405, { ok: false, code: "METHOD_NOT_ALLOWED", message: "Use POST /mcp" });
        }
        const rpcReq = await readJsonBody(req);
        if (
          rpcReq &&
          rpcReq.method === "tools/call" &&
          identity.role === "cloud_agent" &&
          ["memory_note", "memory_correct", "memory_forget"].includes(rpcReq.params?.name)
        ) {
          const rl = tokenRegistry.checkWriteRateLimit(identity);
          if (!rl.ok) return sendJson(res, 429, rl);
        }

        const mirrorCtx = await mirror.getStoreContext();
        if (mirrorCtx) core.swapStoreContext(mirrorCtx);

        const reqAuth = createCloudAuth({
          role: identity.role,
          client: identity.client,
          tokenId: identity.tokenId,
        });
        const rpcResp = await handleMcpRequest(rpcReq, {
          core,
          mode: "cloud",
          callCtx: {
            authAdapter: reqAuth,
            stableBundle: mirror.getStableBundle(),
          },
        });
        if (rpcResp === null) {
          res.writeHead(202);
          res.end();
          return;
        }
        return sendJson(res, 200, rpcResp);
      }

      // REST API routes
      if (pathname.startsWith("/api/")) {
        return await handleRestRequest(req, res, urlObj, identity, {
          core,
          inbox,
          mirror,
          tokenRegistry,
          enhancers,
          oauth,
        });
      }

      return sendJson(res, 404, { ok: false, code: "NOT_FOUND", message: `Unknown path: ${pathname}` });
    } catch (err) {
      const code = Number(err && err.statusCode) || 500;
      log(`HTTP error (${req.method} ${req.url}): ${err && err.stack ? err.stack : err}`);
      if (!res.headersSent) {
        sendJson(res, code, {
          ok: false,
          code: (err && err.code) || "INTERNAL_ERROR",
          message: String((err && err.message) || err),
        });
      }
    }
  });

  return {
    server,
    inbox,
    mirror,
    core,
    oauth,
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({
            host: typeof addr === "object" && addr ? addr.address : host,
            port: typeof addr === "object" && addr ? addr.port : port,
          });
        });
      });
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => {
          core.close();
          mirror.close();
          inbox.close();
          oauth.close();
          resolve();
        });
      });
    },
  };
}
