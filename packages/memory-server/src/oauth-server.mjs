import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS oauth_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id                  TEXT PRIMARY KEY,
  client_secret_hash         TEXT DEFAULT '',
  client_name                TEXT DEFAULT '',
  redirect_uris_json         TEXT NOT NULL,
  grant_types_json           TEXT NOT NULL,
  response_types_json        TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none',
  scope                      TEXT DEFAULT 'mcp:tools mcp:read mcp:write',
  source                     TEXT NOT NULL DEFAULT 'dcr',
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash             TEXT PRIMARY KEY,
  client_id             TEXT NOT NULL,
  redirect_uri          TEXT NOT NULL,
  code_challenge        TEXT DEFAULT '',
  code_challenge_method TEXT DEFAULT '',
  scope                 TEXT DEFAULT '',
  resource              TEXT DEFAULT '',
  identity_json         TEXT NOT NULL,
  expires_at            INTEGER NOT NULL,
  used_at               INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash    TEXT PRIMARY KEY,
  token_kind    TEXT NOT NULL,
  family_id     TEXT NOT NULL,
  client_id     TEXT NOT NULL,
  identity_json TEXT NOT NULL,
  scope         TEXT DEFAULT '',
  resource      TEXT DEFAULT '',
  expires_at    INTEGER NOT NULL,
  revoked_at    INTEGER,
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_client ON oauth_tokens(client_id);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_family ON oauth_tokens(family_id);
`;

const SUPPORTED_SCOPES = ["mcp:tools", "mcp:read", "mcp:write"];
const BLOCKED_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str), "utf8").digest("hex");
}

function sha256Base64Url(str) {
  return crypto.createHash("sha256").update(String(str), "ascii").digest("base64url");
}

function safeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function escHtml(str) {
  return String(str == null ? "" : str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase();
  return LOOPBACK_HOSTS.has(h);
}

function isPrivateOrLoopbackIp(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h === "0.0.0.0") return true;
  if (/^127\./.test(h)) return true;
  if (/^10\./.test(h)) return true;
  if (/^192\.168\./.test(h)) return true;
  if (/^169\.254\./.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (/^(fc|fd|fe80)/i.test(h)) return true;
  return false;
}

export function isValidRedirectUriTemplate(uri) {
  const raw = String(uri || "").trim();
  if (!raw || raw.length > 512) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (BLOCKED_SCHEMES.has(proto)) return false;
  if (proto === "https:") {
    return Boolean(parsed.hostname);
  }
  if (proto === "http:") {
    return isLoopbackHost(parsed.hostname);
  }
  // Allow native app custom URI schemes (e.g. cursor://, vscode://)
  return /^[a-z][a-z0-9+.-]*:$/.test(proto);
}

export function matchesRedirectUri(registeredList, candidate) {
  const candStr = String(candidate || "").trim();
  if (!candStr || !Array.isArray(registeredList) || !registeredList.length) return false;
  let candUrl;
  try {
    candUrl = new URL(candStr);
  } catch {
    return false;
  }
  if (BLOCKED_SCHEMES.has(candUrl.protocol.toLowerCase())) return false;

  for (const reg of registeredList) {
    const regStr = String(reg || "").trim();
    if (!regStr) continue;
    if (regStr === candStr) return true;

    // Controlled wildcard suffix (e.g. https://oauth-redirect.googleusercontent.com/r/*)
    if (regStr.endsWith("/*") && regStr.startsWith("https://")) {
      try {
        const prefixUrl = new URL(regStr.slice(0, -1));
        if (
          candUrl.protocol === "https:" &&
          candUrl.origin === prefixUrl.origin &&
          candUrl.pathname.startsWith(prefixUrl.pathname)
        ) {
          return true;
        }
      } catch {
        // ignore invalid pattern
      }
    }

    // RFC 8252 §7.3 loopback ephemeral port flexibility
    try {
      const regUrl = new URL(regStr);
      if (
        regUrl.protocol === "http:" &&
        candUrl.protocol === "http:" &&
        isLoopbackHost(regUrl.hostname) &&
        isLoopbackHost(candUrl.hostname) &&
        regUrl.hostname.toLowerCase() === candUrl.hostname.toLowerCase() &&
        regUrl.pathname === candUrl.pathname
      ) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

function normalizeResourceUri(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    const p = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : u.pathname;
    return `${u.origin}${p === "/" ? "" : p}`;
  } catch {
    return s.replace(/\/+$/, "");
  }
}

function isValidCodeVerifier(v) {
  return typeof v === "string" && v.length >= 43 && v.length <= 128 && /^[A-Za-z0-9\-._~]+$/.test(v);
}

function decodeFormComponent(s) {
  return decodeURIComponent(String(s || "").replace(/\+/g, " "));
}

function parseClientSecretBasic(authHeader) {
  const hdr = String(authHeader || "").trim();
  const m = /^Basic\s+(.+)$/i.exec(hdr);
  if (!m) return null;
  try {
    const decoded = Buffer.from(m[1].trim(), "base64").toString("utf8");
    const idx = decoded.indexOf(":");
    if (idx < 0) return null;
    return {
      clientId: decodeFormComponent(decoded.slice(0, idx)),
      clientSecret: decodeFormComponent(decoded.slice(idx + 1)),
    };
  } catch {
    return null;
  }
}

export function resolvePublicBaseUrl(req, configuredBaseUrl = "") {
  const explicit = String(configuredBaseUrl || "").trim().replace(/\/+$/, "");
  if (explicit) return explicit;
  const xfProto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  const proto = xfProto === "https" || xfProto === "http" ? xfProto : req.socket?.encrypted ? "https" : "http";
  const xfHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const host = xfHost || String(req.headers.host || "127.0.0.1:3847").trim();
  return `${proto}://${host}`;
}

export function applyCorsHeaders(res, extraHeaders = {}) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id"
  );
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id");
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (v !== undefined && v !== null) res.setHeader(k, String(v));
  }
}

function sendOAuthJson(res, statusCode, payload, headers = {}) {
  const body = JSON.stringify(payload);
  applyCorsHeaders(res, headers);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    Pragma: "no-cache",
  });
  res.end(body);
}

function sendHtml(res, statusCode, html) {
  const body = String(html || "");
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'self'; frame-ancestors 'none'",
  });
  res.end(body);
}

function redirectWithParams(res, redirectUri, params) {
  const target = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      target.searchParams.set(k, String(v));
    }
  }
  res.writeHead(302, {
    Location: target.toString(),
    "Cache-Control": "no-store",
  });
  res.end();
}

async function readRawBody(req, maxBytes = 256 * 1024) {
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
  return Buffer.concat(chunks).toString("utf8");
}

async function readParamsBody(req) {
  const raw = (await readRawBody(req)).trim();
  if (!raw) return {};
  const ctype = String(req.headers["content-type"] || "").toLowerCase();
  if (ctype.includes("application/json") || raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      const err = new Error("Invalid JSON body");
      err.statusCode = 400;
      throw err;
    }
  }
  const sp = new URLSearchParams(raw);
  const out = {};
  for (const [k, v] of sp.entries()) {
    out[k] = v;
  }
  return out;
}

function loadStaticClients({ oauthClients = null, clientsFile = "", clientsJson = "" } = {}) {
  let raw = oauthClients;
  if (!raw && clientsJson) {
    raw = JSON.parse(clientsJson);
  } else if (!raw && clientsFile && fs.existsSync(clientsFile)) {
    raw = JSON.parse(fs.readFileSync(clientsFile, "utf8"));
  }
  const list = Array.isArray(raw) ? raw : [];
  const map = new Map();
  for (const item of list) {
    if (!item || typeof item !== "object" || !item.client_id) continue;
    const clientId = String(item.client_id).trim();
    const rawSecret = item.client_secret ? String(item.client_secret).trim() : "";
    const secretHash = rawSecret
      ? rawSecret.startsWith("sha256:")
        ? rawSecret.slice("sha256:".length).toLowerCase()
        : sha256Hex(rawSecret)
      : "";
    const redirectUris = Array.isArray(item.redirect_uris)
      ? item.redirect_uris.map((u) => String(u).trim()).filter(isValidRedirectUriTemplate)
      : [];
    if (!redirectUris.length) continue;
    const authMethod =
      String(item.token_endpoint_auth_method || (secretHash ? "client_secret_post" : "none")).trim() || "none";
    map.set(clientId, {
      client_id: clientId,
      client_secret_hash: secretHash,
      client_name: String(item.client_name || clientId),
      redirect_uris: redirectUris,
      grant_types: Array.isArray(item.grant_types) ? item.grant_types : ["authorization_code", "refresh_token"],
      response_types: Array.isArray(item.response_types) ? item.response_types : ["code"],
      token_endpoint_auth_method: authMethod,
      scope: String(item.scope || "mcp:tools mcp:read mcp:write"),
      source: "static",
      created_at: new Date(0).toISOString(),
    });
  }
  return map;
}

function renderAuthorizeHtml({
  baseUrl,
  clientName,
  clientId,
  redirectUri,
  scope,
  resource,
  state,
  codeChallenge,
  codeChallengeMethod,
  csrfToken,
  errorMessage = "",
  hasPassphrase = false,
}) {
  let redirectHost = redirectUri;
  try {
    redirectHost = new URL(redirectUri).origin;
  } catch {}
  const scopeLabel = scope || "mcp:tools（跟随令牌角色权限）";
  const errBanner = errorMessage
    ? `<div class="err-box">${escHtml(errorMessage)}</div>`
    : "";

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>授权接入 · DSH Memory Cloud MCP</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 20px;
      background:
        radial-gradient(circle at 20% 0%, rgba(200, 155, 60, 0.14), transparent 44%),
        radial-gradient(circle at 85% 100%, rgba(123, 30, 38, 0.10), transparent 46%),
        #f3ece0;
      color: #251d17;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      line-height: 1.55;
    }
    .card {
      width: 100%;
      max-width: 480px;
      background: #fffdf8;
      border: 1px solid #d9c8ae;
      border-radius: 8px;
      padding: 26px 26px 22px;
      box-shadow: 0 18px 48px rgba(37, 29, 23, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.9);
      position: relative;
    }
    .crest {
      display: inline-block;
      padding: 3px 10px;
      border-radius: 999px;
      background: rgba(169, 124, 43, 0.12);
      border: 1px solid #d9c8ae;
      color: #7b1e26;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.12em;
      margin-bottom: 10px;
    }
    h1 {
      margin: 0 0 6px;
      font-size: 20px;
      color: #251d17;
    }
    .sub {
      margin: 0 0 16px;
      font-size: 13px;
      color: #5a4939;
    }
    .meta {
      background: #faf6ee;
      border: 1px solid #e4d6c0;
      border-radius: 6px;
      padding: 12px 14px;
      margin-bottom: 16px;
      font-size: 12.5px;
    }
    .meta-row {
      display: flex;
      justify-content: space-between;
      gap: 10px;
      padding: 4px 0;
      border-bottom: 1px dashed rgba(191, 168, 134, 0.45);
    }
    .meta-row:last-child { border-bottom: none; }
    .meta-k { color: #86735e; flex-shrink: 0; }
    .meta-v {
      color: #251d17;
      font-weight: 600;
      text-align: right;
      word-break: break-all;
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 12px;
    }
    label {
      display: block;
      font-size: 12.5px;
      font-weight: 600;
      color: #5a4939;
      margin-bottom: 6px;
    }
    input[type="password"] {
      width: 100%;
      padding: 10px 12px;
      border: 1px solid #bfa886;
      border-radius: 6px;
      background: #fff;
      font-size: 14px;
      color: #251d17;
      outline: none;
    }
    input[type="password"]:focus {
      border-color: #7b1e26;
      box-shadow: 0 0 0 3px rgba(123, 30, 38, 0.12);
    }
    .hint {
      font-size: 12px;
      color: #86735e;
      margin: 6px 0 14px;
    }
    .err-box {
      background: rgba(123, 30, 38, 0.08);
      border: 1px solid rgba(123, 30, 38, 0.35);
      color: #7b1e26;
      padding: 9px 12px;
      border-radius: 6px;
      font-size: 13px;
      margin-bottom: 14px;
    }
    .actions {
      display: flex;
      gap: 10px;
      margin-top: 8px;
    }
    button {
      flex: 1;
      padding: 10px 14px;
      border-radius: 6px;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      border: 1px solid #bfa886;
    }
    .btn-primary {
      background: linear-gradient(180deg, #8b242d, #6d1820);
      color: #fff8eb;
      border-color: #5c131a;
    }
    .btn-secondary {
      background: #f3ece0;
      color: #5a4939;
    }
    .foot {
      margin-top: 14px;
      font-size: 11.5px;
      color: #86735e;
      text-align: center;
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="crest">TABULARIUM · OAUTH 2.1</div>
    <h1>授权接入云端记忆 MCP</h1>
    <p class="sub">外部 AI 客户端正在请求通过 OAuth 2.1 访问你的记忆库（<code>${escHtml(baseUrl)}/mcp</code>）。</p>
    ${errBanner}
    <div class="meta">
      <div class="meta-row"><span class="meta-k">应用名称</span><span class="meta-v">${escHtml(clientName || clientId)}</span></div>
      <div class="meta-row"><span class="meta-k">Client ID</span><span class="meta-v">${escHtml(clientId)}</span></div>
      <div class="meta-row"><span class="meta-k">回调域</span><span class="meta-v">${escHtml(redirectHost)}</span></div>
      <div class="meta-row"><span class="meta-k">授权范围</span><span class="meta-v">${escHtml(scopeLabel)}</span></div>
      ${resource ? `<div class="meta-row"><span class="meta-k">目标资源</span><span class="meta-v">${escHtml(resource)}</span></div>` : ""}
    </div>
    <form method="POST" action="/oauth/authorize">
      <input type="hidden" name="client_id" value="${escHtml(clientId)}" />
      <input type="hidden" name="redirect_uri" value="${escHtml(redirectUri)}" />
      <input type="hidden" name="state" value="${escHtml(state || "")}" />
      <input type="hidden" name="code_challenge" value="${escHtml(codeChallenge || "")}" />
      <input type="hidden" name="code_challenge_method" value="${escHtml(codeChallengeMethod || "")}" />
      <input type="hidden" name="scope" value="${escHtml(scope || "")}" />
      <input type="hidden" name="resource" value="${escHtml(resource || "")}" />
      <input type="hidden" name="csrf" value="${escHtml(csrfToken)}" />
      <label for="credential">验证凭据（输入 tokens.json 中的 Bearer Token${hasPassphrase ? " 或 OAuth 口令" : ""}）</label>
      <input id="credential" name="credential" type="password" autocomplete="current-password" placeholder="粘贴 gemini-web / remote-mcp / viewer 令牌" autofocus />
      <div class="hint">授权后的访问权限与所填令牌的角色一致（<code>cloud_agent</code> 可读写云端笔记；<code>readonly</code> 仅只读）。</div>
      <div class="actions">
        <button type="submit" name="action" value="deny" class="btn-secondary">拒绝</button>
        <button type="submit" name="action" value="approve" class="btn-primary">确认授权</button>
      </div>
    </form>
    <div class="foot">仅当回调域与你发起连接的 AI 平台一致时才点击确认</div>
  </div>
</body>
</html>`;
}

function renderAuthorizeErrorHtml(title, message) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escHtml(title)} · DSH Memory OAuth</title>
  <style>
    body { margin:0; min-height:100vh; display:grid; place-items:center; padding:20px; background:#f3ece0; color:#251d17; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif; }
    .card { max-width:460px; width:100%; background:#fffdf8; border:1px solid #d9c8ae; border-radius:8px; padding:24px; box-shadow:0 16px 40px rgba(37,29,23,0.14); }
    h1 { margin:0 0 8px; font-size:18px; color:#7b1e26; }
    p { margin:0; font-size:13.5px; color:#5a4939; word-break:break-word; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escHtml(title)}</h1>
    <p>${escHtml(message)}</p>
  </div>
</body>
</html>`;
}

export function createOAuthServer({
  dataDir,
  tokenRegistry,
  publicBaseUrl = "",
  oauthClients = null,
  clientsFile = "",
  clientsJson = "",
  passphrase = "",
  accessTtlSec = 3600,
  refreshTtlSec = 30 * 24 * 3600,
  allowLocalCimd = false,
  cimdFetcher = null,
  log = () => {},
} = {}) {
  if (!dataDir) throw new Error("createOAuthServer requires dataDir");
  if (!tokenRegistry) throw new Error("createOAuthServer requires tokenRegistry");

  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "oauth.db");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec(SCHEMA_SQL);

  // Load or initialize persistent HMAC secret for CSRF tokens
  let hmacSecret = "";
  const existingKeyRow = db.prepare("SELECT value FROM oauth_meta WHERE key = 'csrf_hmac_secret'").get();
  if (existingKeyRow && existingKeyRow.value) {
    hmacSecret = String(existingKeyRow.value);
  } else {
    hmacSecret = crypto.randomBytes(32).toString("hex");
    db.prepare("INSERT OR REPLACE INTO oauth_meta (key, value) VALUES ('csrf_hmac_secret', ?)").run(hmacSecret);
  }

  const staticClients = loadStaticClients({ oauthClients, clientsFile, clientsJson });
  const cleanPassphrase = String(passphrase || "").trim();
  const passphraseHash = cleanPassphrase ? sha256Hex(cleanPassphrase) : "";

  function signCsrfPayload(payload) {
    const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
    const sig = crypto.createHmac("sha256", hmacSecret).update(data).digest("base64url");
    return `${data}.${sig}`;
  }

  function verifyCsrfToken(token, expected) {
    const parts = String(token || "").split(".");
    if (parts.length !== 2) return false;
    const [data, sig] = parts;
    const expectedSig = crypto.createHmac("sha256", hmacSecret).update(data).digest("base64url");
    if (!safeEqualStr(sig, expectedSig)) return false;
    let parsed;
    try {
      parsed = JSON.parse(Buffer.from(data, "base64url").toString("utf8"));
    } catch {
      return false;
    }
    if (!parsed || Number(parsed.exp) < Date.now()) return false;
    return (
      String(parsed.client_id || "") === String(expected.client_id || "") &&
      String(parsed.redirect_uri || "") === String(expected.redirect_uri || "") &&
      String(parsed.state || "") === String(expected.state || "") &&
      String(parsed.code_challenge || "") === String(expected.code_challenge || "") &&
      String(parsed.resource || "") === String(expected.resource || "") &&
      String(parsed.scope || "") === String(expected.scope || "")
    );
  }

  function cleanupExpired() {
    const now = Date.now();
    try {
      db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(now - 60_000);
      db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)").run(
        now - 7 * 24 * 3600 * 1000,
        now - 7 * 24 * 3600 * 1000
      );
    } catch {
      // ignore background cleanup failures
    }
  }

  function getDbClient(clientId) {
    const row = db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(String(clientId || ""));
    if (!row) return null;
    return {
      client_id: row.client_id,
      client_secret_hash: row.client_secret_hash || "",
      client_name: row.client_name || row.client_id,
      redirect_uris: JSON.parse(row.redirect_uris_json || "[]"),
      grant_types: JSON.parse(row.grant_types_json || '["authorization_code","refresh_token"]'),
      response_types: JSON.parse(row.response_types_json || '["code"]'),
      token_endpoint_auth_method: row.token_endpoint_auth_method || "none",
      scope: row.scope || "mcp:tools mcp:read mcp:write",
      source: row.source || "dcr",
      created_at: row.created_at,
    };
  }

  async function fetchCimdClient(clientIdUrl) {
    let parsed;
    try {
      parsed = new URL(clientIdUrl);
    } catch {
      return null;
    }
    const isHttps = parsed.protocol === "https:";
    const isLocalTestHttp = allowLocalCimd && parsed.protocol === "http:" && isLoopbackHost(parsed.hostname);
    if (!isHttps && !isLocalTestHttp) return null;
    if (!allowLocalCimd && isPrivateOrLoopbackIp(parsed.hostname)) return null;

    const fetcher = cimdFetcher || fetch;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    try {
      const resp = await fetcher(clientIdUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: ctrl.signal,
      });
      if (!resp.ok) return null;
      const text = await resp.text();
      if (text.length > 64 * 1024) return null;
      const doc = JSON.parse(text);
      if (!doc || typeof doc !== "object" || doc.client_id !== clientIdUrl) return null;
      if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length) return null;
      const redirectUris = doc.redirect_uris.map((u) => String(u).trim()).filter(isValidRedirectUriTemplate);
      if (!redirectUris.length) return null;

      const nowIso = new Date().toISOString();
      const clientObj = {
        client_id: clientIdUrl,
        client_secret_hash: "",
        client_name: String(doc.client_name || parsed.hostname).slice(0, 120),
        redirect_uris: redirectUris.slice(0, 32),
        grant_types: Array.isArray(doc.grant_types) ? doc.grant_types : ["authorization_code", "refresh_token"],
        response_types: Array.isArray(doc.response_types) ? doc.response_types : ["code"],
        token_endpoint_auth_method: "none",
        scope: String(doc.scope || "mcp:tools mcp:read mcp:write"),
        source: "cimd",
        created_at: nowIso,
      };
      db.prepare(`
        INSERT INTO oauth_clients (
          client_id, client_secret_hash, client_name, redirect_uris_json,
          grant_types_json, response_types_json, token_endpoint_auth_method,
          scope, source, created_at, updated_at
        ) VALUES (?, '', ?, ?, ?, ?, 'none', ?, 'cimd', ?, ?)
        ON CONFLICT(client_id) DO UPDATE SET
          client_name = excluded.client_name,
          redirect_uris_json = excluded.redirect_uris_json,
          grant_types_json = excluded.grant_types_json,
          response_types_json = excluded.response_types_json,
          scope = excluded.scope,
          updated_at = excluded.updated_at
      `).run(
        clientObj.client_id,
        clientObj.client_name,
        JSON.stringify(clientObj.redirect_uris),
        JSON.stringify(clientObj.grant_types),
        JSON.stringify(clientObj.response_types),
        clientObj.scope,
        nowIso,
        nowIso
      );
      return clientObj;
    } catch (err) {
      log(`CIMD fetch failed for ${clientIdUrl}: ${err && err.message ? err.message : err}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function resolveClient(clientId, { allowCimdFetch = false } = {}) {
    const cid = String(clientId || "").trim();
    if (!cid) return null;
    if (staticClients.has(cid)) return staticClients.get(cid);
    const dbClient = getDbClient(cid);
    if (dbClient) return dbClient;
    if (allowCimdFetch && (cid.startsWith("https://") || (allowLocalCimd && cid.startsWith("http://")))) {
      return await fetchCimdClient(cid);
    }
    return null;
  }

  function registerClient({
    client_name = "",
    redirect_uris = [],
    grant_types = ["authorization_code", "refresh_token"],
    response_types = ["code"],
    token_endpoint_auth_method = "none",
    scope = "mcp:tools mcp:read mcp:write",
    source = "dcr",
  } = {}) {
    if (!Array.isArray(redirect_uris) || redirect_uris.length === 0) {
      return { ok: false, error: "invalid_redirect_uri", error_description: "redirect_uris must be a non-empty array" };
    }
    if (redirect_uris.length > 32) {
      return { ok: false, error: "invalid_redirect_uri", error_description: "redirect_uris exceeds max count (32)" };
    }
    const cleanUris = [];
    for (const u of redirect_uris) {
      const s = String(u || "").trim();
      if (!isValidRedirectUriTemplate(s)) {
        return { ok: false, error: "invalid_redirect_uri", error_description: `Invalid redirect_uri: ${s}` };
      }
      cleanUris.push(s);
    }

    const authMethod = String(token_endpoint_auth_method || "none").trim();
    if (!["none", "client_secret_post", "client_secret_basic"].includes(authMethod)) {
      return {
        ok: false,
        error: "invalid_client_metadata",
        error_description: `Unsupported token_endpoint_auth_method: ${authMethod}`,
      };
    }

    const cleanGrants = Array.isArray(grant_types) && grant_types.length
      ? grant_types.map((g) => String(g).trim())
      : ["authorization_code", "refresh_token"];
    const cleanResponses = Array.isArray(response_types) && response_types.length
      ? response_types.map((r) => String(r).trim())
      : ["code"];

    const clientId = `dshm_cid_${crypto.randomBytes(12).toString("hex")}`;
    const clientSecret = authMethod === "none" ? "" : `dshm_cs_${crypto.randomBytes(24).toString("hex")}`;
    const secretHash = clientSecret ? sha256Hex(clientSecret) : "";
    const cleanName = String(client_name || "MCP Client").trim().slice(0, 120) || "MCP Client";
    const cleanScope = String(scope || "mcp:tools mcp:read mcp:write").trim();
    const nowIso = new Date().toISOString();

    db.prepare(`
      INSERT INTO oauth_clients (
        client_id, client_secret_hash, client_name, redirect_uris_json,
        grant_types_json, response_types_json, token_endpoint_auth_method,
        scope, source, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      clientId,
      secretHash,
      cleanName,
      JSON.stringify(cleanUris),
      JSON.stringify(cleanGrants),
      JSON.stringify(cleanResponses),
      authMethod,
      cleanScope,
      source,
      nowIso,
      nowIso
    );

    const out = {
      ok: true,
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: cleanName,
      redirect_uris: cleanUris,
      grant_types: cleanGrants,
      response_types: cleanResponses,
      token_endpoint_auth_method: authMethod,
      scope: cleanScope,
    };
    if (clientSecret) {
      out.client_secret = clientSecret;
      out.client_secret_expires_at = 0;
    }
    return out;
  }

  function listClients() {
    const out = [];
    for (const c of staticClients.values()) {
      out.push({
        client_id: c.client_id,
        client_name: c.client_name,
        redirect_uris: c.redirect_uris,
        token_endpoint_auth_method: c.token_endpoint_auth_method,
        scope: c.scope,
        source: c.source,
        created_at: c.created_at,
        readonly: true,
      });
    }
    const rows = db.prepare("SELECT * FROM oauth_clients ORDER BY created_at DESC").all();
    for (const r of rows) {
      if (staticClients.has(r.client_id)) continue;
      out.push({
        client_id: r.client_id,
        client_name: r.client_name,
        redirect_uris: JSON.parse(r.redirect_uris_json || "[]"),
        token_endpoint_auth_method: r.token_endpoint_auth_method,
        scope: r.scope,
        source: r.source,
        created_at: r.created_at,
        readonly: false,
      });
    }
    const now = Date.now();
    const activeRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM oauth_tokens WHERE token_kind = 'access' AND revoked_at IS NULL AND expires_at > ?")
      .get(now);
    return {
      clients: out,
      activeAccessTokens: Number(activeRow?.cnt || 0),
    };
  }

  function deleteClient(clientId) {
    const cid = String(clientId || "").trim();
    if (!cid || staticClients.has(cid)) {
      return { ok: false, code: "CANNOT_DELETE", message: "静态配置或不存在的客户端不可删除" };
    }
    const now = Date.now();
    const info = db.prepare("DELETE FROM oauth_clients WHERE client_id = ?").run(cid);
    db.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE client_id = ? AND revoked_at IS NULL").run(now, cid);
    return { ok: true, deleted: Number(info.changes || 0) > 0 };
  }

  function verifyCredential(credential) {
    const raw = String(credential || "").trim();
    if (!raw) return { ok: false, message: "请输入有效的访问令牌。" };

    const bearerIdentity = tokenRegistry.verifyBearer(`Bearer ${raw}`);
    if (bearerIdentity) {
      if (bearerIdentity.role === "sync_daemon") {
        return {
          ok: false,
          message: "sync_daemon 令牌禁止用于 OAuth 浏览器授权，请使用 cloud_agent 或 readonly 令牌。",
        };
      }
      return { ok: true, identity: bearerIdentity };
    }

    if (passphraseHash && safeEqualStr(sha256Hex(raw), passphraseHash)) {
      const def = tokenRegistry.getDefaultCloudAgent();
      if (!def) {
        return { ok: false, message: "服务端未配置可用的 cloud_agent 或 readonly 令牌。" };
      }
      return { ok: true, identity: def };
    }

    return { ok: false, message: "凭据无效，请核对 tokens.json 中的令牌后重试。" };
  }

  function issueTokens({ clientId, identity, scope, resource, existingFamilyId = "" }) {
    cleanupExpired();
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const familyId = existingFamilyId || `fam_${crypto.randomBytes(10).toString("hex")}`;
    const accessToken = `dshm_at_${crypto.randomBytes(28).toString("hex")}`;
    const refreshToken = `dshm_rt_${crypto.randomBytes(28).toString("hex")}`;
    const accessExp = now + Number(accessTtlSec) * 1000;
    const refreshExp = now + Number(refreshTtlSec) * 1000;
    const identityJson = JSON.stringify(identity);
    const cleanScope = String(scope || "mcp:tools").trim() || "mcp:tools";
    const cleanResource = String(resource || "").trim();

    const ins = db.prepare(`
      INSERT INTO oauth_tokens (
        token_hash, token_kind, family_id, client_id, identity_json,
        scope, resource, expires_at, revoked_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `);
    ins.run(sha256Hex(accessToken), "access", familyId, clientId, identityJson, cleanScope, cleanResource, accessExp, nowIso);
    ins.run(
      sha256Hex(refreshToken),
      "refresh",
      familyId,
      clientId,
      identityJson,
      cleanScope,
      cleanResource,
      refreshExp,
      nowIso
    );

    return {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: Number(accessTtlSec),
      refresh_token: refreshToken,
      scope: cleanScope,
    };
  }

  function authenticateTokenClient(req, body, client) {
    const basic = parseClientSecretBasic(req.headers.authorization);
    const bodyClientId = body.client_id ? String(body.client_id).trim() : "";
    const bodySecret = body.client_secret ? String(body.client_secret).trim() : "";

    if (basic && bodyClientId && basic.clientId !== bodyClientId) {
      return { ok: false, error: "invalid_client", error_description: "Conflicting client_id in header and body" };
    }
    const presentedSecret = basic ? basic.clientSecret : bodySecret;

    if (client.token_endpoint_auth_method !== "none") {
      if (!presentedSecret || !client.client_secret_hash) {
        return { ok: false, error: "invalid_client", error_description: "Missing client_secret" };
      }
      if (!safeEqualStr(sha256Hex(presentedSecret), client.client_secret_hash)) {
        return { ok: false, error: "invalid_client", error_description: "Invalid client_secret" };
      }
    }
    return { ok: true };
  }

  function verifyAccessToken(authHeader, { expectedResource = "" } = {}) {
    const hdr = String(authHeader || "").trim();
    const m = /^Bearer\s+(.+)$/i.exec(hdr);
    if (!m) return null;
    const rawTok = m[1].trim();
    if (!rawTok.startsWith("dshm_at_")) return null;

    const row = db
      .prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND token_kind = 'access'")
      .get(sha256Hex(rawTok));
    if (!row) return null;
    if (row.revoked_at != null || Number(row.expires_at) <= Date.now()) return null;

    // Validate RFC 8707 resource audience if bound
    if (row.resource && expectedResource) {
      const boundNorm = normalizeResourceUri(row.resource);
      const expNorm = normalizeResourceUri(expectedResource);
      const expRoot = normalizeResourceUri(expectedResource.replace(/\/mcp\/?$/, ""));
      if (boundNorm !== expNorm && boundNorm !== expRoot) {
        return null;
      }
    }

    let baseId;
    try {
      baseId = JSON.parse(row.identity_json);
    } catch {
      return null;
    }

    // Scope narrowing: explicit mcp:read without mcp:write/mcp:tools downgrades cloud_agent to readonly
    const scopes = String(row.scope || "")
      .split(/\s+/)
      .filter(Boolean);
    let effectiveRole = baseId.role || "readonly";
    if (scopes.includes("mcp:read") && !scopes.includes("mcp:write") && !scopes.includes("mcp:tools")) {
      effectiveRole = "readonly";
    }

    return {
      tokenId: baseId.tokenId,
      role: effectiveRole,
      client: baseId.client,
      origin: "cloud",
      rateLimitPerHour: baseId.rateLimitPerHour || 120,
      oauthClientId: row.client_id,
      scope: row.scope || "",
    };
  }

  function buildWwwAuthenticateHeader(req, { error = "" } = {}) {
    const baseUrl = resolvePublicBaseUrl(req, publicBaseUrl);
    const metaUrl = `${baseUrl}/.well-known/oauth-protected-resource/mcp`;
    const parts = [`Bearer realm="dsh-memory"`];
    if (error) parts.push(`error="${error}"`);
    parts.push(`resource_metadata="${metaUrl}"`);
    return parts.join(", ");
  }

  async function handleRequest(req, res, urlObj) {
    const pathname = urlObj.pathname;
    const method = (req.method || "GET").toUpperCase();
    const baseUrl = resolvePublicBaseUrl(req, publicBaseUrl);

    // CORS preflight for discovery & OAuth endpoints
    if (
      method === "OPTIONS" &&
      (pathname.startsWith("/.well-known/") ||
        pathname.startsWith("/oauth/") ||
        pathname === "/mcp/.well-known/openid-configuration")
    ) {
      applyCorsHeaders(res);
      res.writeHead(204);
      res.end();
      return true;
    }

    // 1. RFC 9728 Protected Resource Metadata
    if (
      method === "GET" &&
      (pathname === "/.well-known/oauth-protected-resource" ||
        pathname.startsWith("/.well-known/oauth-protected-resource/"))
    ) {
      return sendOAuthJson(res, 200, {
        resource: `${baseUrl}/mcp`,
        authorization_servers: [baseUrl],
        bearer_methods_supported: ["header"],
        scopes_supported: SUPPORTED_SCOPES,
        resource_name: "DSH Memory Cloud MCP",
      });
    }

    // 2. RFC 8414 Authorization Server Metadata (+ OIDC fallback paths)
    if (
      method === "GET" &&
      (pathname === "/.well-known/oauth-authorization-server" ||
        pathname.startsWith("/.well-known/oauth-authorization-server/") ||
        pathname === "/.well-known/openid-configuration" ||
        pathname === "/mcp/.well-known/openid-configuration")
    ) {
      return sendOAuthJson(res, 200, {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/oauth/authorize`,
        token_endpoint: `${baseUrl}/oauth/token`,
        registration_endpoint: `${baseUrl}/oauth/register`,
        revocation_endpoint: `${baseUrl}/oauth/revoke`,
        scopes_supported: SUPPORTED_SCOPES,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
        code_challenge_methods_supported: ["S256"],
        client_id_metadata_document_supported: true,
        service_documentation: `${baseUrl}/`,
      });
    }

    // 3. RFC 7591 Dynamic Client Registration
    if (method === "POST" && pathname === "/oauth/register") {
      const body = await readParamsBody(req);
      const reg = registerClient({
        client_name: body.client_name,
        redirect_uris: body.redirect_uris,
        grant_types: body.grant_types,
        response_types: body.response_types,
        token_endpoint_auth_method: body.token_endpoint_auth_method,
        scope: body.scope,
        source: "dcr",
      });
      if (!reg.ok) {
        return sendOAuthJson(res, 400, { error: reg.error, error_description: reg.error_description });
      }
      const { ok: _ok, ...payload } = reg;
      return sendOAuthJson(res, 201, payload);
    }

    // 4. Authorization Endpoint (GET consent UI / POST approval)
    if (pathname === "/oauth/authorize" && method === "GET") {
      const sp = urlObj.searchParams;
      const clientId = String(sp.get("client_id") || "").trim();
      const redirectUri = String(sp.get("redirect_uri") || "").trim();
      const responseType = String(sp.get("response_type") || "").trim();
      const state = String(sp.get("state") || "");
      const codeChallenge = String(sp.get("code_challenge") || "").trim();
      const codeChallengeMethod = String(sp.get("code_challenge_method") || "").trim();
      const scope = String(sp.get("scope") || "").trim();
      const resource = String(sp.get("resource") || "").trim();

      const client = await resolveClient(clientId, { allowCimdFetch: true });
      if (!client) {
        sendHtml(res, 400, renderAuthorizeErrorHtml("无效的客户端 (invalid_client)", `未注册的 client_id：${clientId || "空"}`));
        return true;
      }
      if (!redirectUri || !matchesRedirectUri(client.redirect_uris, redirectUri)) {
        sendHtml(
          res,
          400,
          renderAuthorizeErrorHtml("回调地址不匹配 (invalid_redirect_uri)", "redirect_uri 未在客户端白名单中。")
        );
        return true;
      }

      if (responseType !== "code") {
        redirectWithParams(res, redirectUri, {
          error: "unsupported_response_type",
          error_description: "Only response_type=code is supported",
          state,
        });
        return true;
      }
      if (codeChallengeMethod && codeChallengeMethod !== "S256") {
        redirectWithParams(res, redirectUri, {
          error: "invalid_request",
          error_description: "Only code_challenge_method=S256 is supported",
          state,
        });
        return true;
      }
      if (client.token_endpoint_auth_method === "none" && !codeChallenge) {
        redirectWithParams(res, redirectUri, {
          error: "invalid_request",
          error_description: "PKCE code_challenge (S256) is required for public clients",
          state,
        });
        return true;
      }

      const csrfToken = signCsrfPayload({
        client_id: client.client_id,
        redirect_uri: redirectUri,
        state,
        code_challenge: codeChallenge,
        resource,
        scope,
        exp: Date.now() + 15 * 60 * 1000,
      });

      sendHtml(
        res,
        200,
        renderAuthorizeHtml({
          baseUrl,
          clientName: client.client_name,
          clientId: client.client_id,
          redirectUri,
          scope,
          resource,
          state,
          codeChallenge,
          codeChallengeMethod: codeChallenge ? codeChallengeMethod || "S256" : "",
          csrfToken,
          hasPassphrase: Boolean(passphraseHash),
        })
      );
      return true;
    }

    if (pathname === "/oauth/authorize" && method === "POST") {
      const body = await readParamsBody(req);
      const clientId = String(body.client_id || "").trim();
      const redirectUri = String(body.redirect_uri || "").trim();
      const state = String(body.state || "");
      const codeChallenge = String(body.code_challenge || "").trim();
      const codeChallengeMethod = String(body.code_challenge_method || "").trim();
      const scope = String(body.scope || "").trim();
      const resource = String(body.resource || "").trim();
      const action = String(body.action || "approve").trim();
      const csrf = String(body.csrf || "").trim();

      const client = await resolveClient(clientId, { allowCimdFetch: false });
      if (!client || !redirectUri || !matchesRedirectUri(client.redirect_uris, redirectUri)) {
        sendHtml(res, 400, renderAuthorizeErrorHtml("授权请求无效", "client_id 或 redirect_uri 校验失败。"));
        return true;
      }

      if (
        !verifyCsrfToken(csrf, {
          client_id: client.client_id,
          redirect_uri: redirectUri,
          state,
          code_challenge: codeChallenge,
          resource,
          scope,
        })
      ) {
        sendHtml(res, 400, renderAuthorizeErrorHtml("授权表单已过期", "CSRF 校验失败或页面超时，请重新从客户端发起授权。"));
        return true;
      }

      if (action === "deny") {
        redirectWithParams(res, redirectUri, {
          error: "access_denied",
          error_description: "The user denied the authorization request",
          state,
        });
        return true;
      }

      const authCheck = verifyCredential(body.credential);
      if (!authCheck.ok) {
        const freshCsrf = signCsrfPayload({
          client_id: client.client_id,
          redirect_uri: redirectUri,
          state,
          code_challenge: codeChallenge,
          resource,
          scope,
          exp: Date.now() + 15 * 60 * 1000,
        });
        sendHtml(
          res,
          401,
          renderAuthorizeHtml({
            baseUrl,
            clientName: client.client_name,
            clientId: client.client_id,
            redirectUri,
            scope,
            resource,
            state,
            codeChallenge,
            codeChallengeMethod,
            csrfToken: freshCsrf,
            errorMessage: authCheck.message,
            hasPassphrase: Boolean(passphraseHash),
          })
        );
        return true;
      }

      cleanupExpired();
      const code = `dshm_ac_${crypto.randomBytes(24).toString("hex")}`;
      db.prepare(`
        INSERT INTO oauth_codes (
          code_hash, client_id, redirect_uri, code_challenge,
          code_challenge_method, scope, resource, identity_json, expires_at, used_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(
        sha256Hex(code),
        client.client_id,
        redirectUri,
        codeChallenge,
        codeChallenge ? codeChallengeMethod || "S256" : "",
        scope || "mcp:tools",
        resource,
        JSON.stringify(authCheck.identity),
        Date.now() + 5 * 60 * 1000
      );

      redirectWithParams(res, redirectUri, { code, state });
      return true;
    }

    // 5. Token Endpoint (authorization_code & refresh_token)
    if (method === "POST" && pathname === "/oauth/token") {
      const body = await readParamsBody(req);
      const basic = parseClientSecretBasic(req.headers.authorization);
      const clientId = String(basic ? basic.clientId : body.client_id || "").trim();
      const grantType = String(body.grant_type || "").trim();

      if (!clientId) {
        return sendOAuthJson(res, 400, { error: "invalid_request", error_description: "client_id is required" });
      }
      const client = await resolveClient(clientId, { allowCimdFetch: false });
      if (!client) {
        return sendOAuthJson(res, 401, { error: "invalid_client", error_description: "Unknown client_id" });
      }
      const clientAuth = authenticateTokenClient(req, body, client);
      if (!clientAuth.ok) {
        return sendOAuthJson(
          res,
          401,
          { error: clientAuth.error, error_description: clientAuth.error_description },
          { "WWW-Authenticate": 'Basic realm="dsh-memory-oauth"' }
        );
      }

      if (grantType === "authorization_code") {
        const code = String(body.code || "").trim();
        const redirectUri = String(body.redirect_uri || "").trim();
        const codeVerifier = String(body.code_verifier || "").trim();
        const reqResource = String(body.resource || "").trim();

        if (!code) {
          return sendOAuthJson(res, 400, { error: "invalid_request", error_description: "code is required" });
        }

        const codeHash = sha256Hex(code);
        const now = Date.now();
        const row = db.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").get(codeHash);
        if (!row) {
          return sendOAuthJson(res, 400, { error: "invalid_grant", error_description: "Invalid authorization code" });
        }

        // Atomic single-use claim
        const upd = db.prepare("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL").run(now, codeHash);
        if (Number(upd.changes || 0) === 0 || Number(row.expires_at) <= now) {
          return sendOAuthJson(res, 400, {
            error: "invalid_grant",
            error_description: "Authorization code expired or already used",
          });
        }
        if (row.client_id !== client.client_id) {
          return sendOAuthJson(res, 400, { error: "invalid_grant", error_description: "client_id mismatch" });
        }
        if (row.redirect_uri !== redirectUri) {
          return sendOAuthJson(res, 400, { error: "invalid_grant", error_description: "redirect_uri mismatch" });
        }
        if (row.code_challenge) {
          if (!isValidCodeVerifier(codeVerifier)) {
            return sendOAuthJson(res, 400, {
              error: "invalid_grant",
              error_description: "Invalid or missing PKCE code_verifier",
            });
          }
          const computed = sha256Base64Url(codeVerifier);
          if (!safeEqualStr(computed, row.code_challenge)) {
            return sendOAuthJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          }
        }
        if (row.resource && reqResource && normalizeResourceUri(row.resource) !== normalizeResourceUri(reqResource)) {
          return sendOAuthJson(res, 400, { error: "invalid_target", error_description: "resource mismatch" });
        }

        const identity = JSON.parse(row.identity_json);
        const tokenResp = issueTokens({
          clientId: client.client_id,
          identity,
          scope: row.scope,
          resource: row.resource || reqResource,
        });
        return sendOAuthJson(res, 200, tokenResp);
      }

      if (grantType === "refresh_token") {
        const refreshTok = String(body.refresh_token || "").trim();
        if (!refreshTok) {
          return sendOAuthJson(res, 400, { error: "invalid_request", error_description: "refresh_token is required" });
        }
        const tokHash = sha256Hex(refreshTok);
        const now = Date.now();
        const row = db
          .prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND token_kind = 'refresh'")
          .get(tokHash);
        if (!row || row.revoked_at != null || Number(row.expires_at) <= now || row.client_id !== client.client_id) {
          return sendOAuthJson(res, 400, { error: "invalid_grant", error_description: "Invalid or expired refresh_token" });
        }

        // Rotate refresh token atomically
        const rev = db
          .prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL")
          .run(now, tokHash);
        if (Number(rev.changes || 0) === 0) {
          return sendOAuthJson(res, 400, { error: "invalid_grant", error_description: "refresh_token already rotated" });
        }

        const identity = JSON.parse(row.identity_json);
        const tokenResp = issueTokens({
          clientId: client.client_id,
          identity,
          scope: body.scope ? String(body.scope).trim() : row.scope,
          resource: body.resource ? String(body.resource).trim() : row.resource,
          existingFamilyId: row.family_id,
        });
        return sendOAuthJson(res, 200, tokenResp);
      }

      return sendOAuthJson(res, 400, {
        error: "unsupported_grant_type",
        error_description: `Unsupported grant_type: ${grantType}`,
      });
    }

    // 6. RFC 7009 Token Revocation
    if (method === "POST" && pathname === "/oauth/revoke") {
      const body = await readParamsBody(req);
      const token = String(body.token || "").trim();
      if (token) {
        const tokHash = sha256Hex(token);
        const row = db.prepare("SELECT family_id, token_kind FROM oauth_tokens WHERE token_hash = ?").get(tokHash);
        const now = Date.now();
        if (row) {
          if (row.token_kind === "refresh") {
            db.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL").run(
              now,
              row.family_id
            );
          } else {
            db.prepare("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL").run(
              now,
              tokHash
            );
          }
        }
      }
      return sendOAuthJson(res, 200, { ok: true });
    }

    return false;
  }

  return {
    handleRequest,
    verifyAccessToken,
    buildWwwAuthenticateHeader,
    registerClient,
    listClients,
    deleteClient,
    close() {
      try {
        db.close();
      } catch {}
    },
  };
}
