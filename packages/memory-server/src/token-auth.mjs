import fs from "node:fs";
import crypto from "node:crypto";

function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str), "utf8").digest("hex");
}

function safeEqualHex(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Load token entries from array, JSON string, or file path.
 * Each entry: { id, token (plaintext or "sha256:<hex>"), role: "cloud_agent"|"sync_daemon"|"readonly", client, rateLimitPerHour? }
 */
export function loadTokenRegistry({ tokens = null, tokensFile = "", tokensJson = "" } = {}) {
  let raw = tokens;
  if (!raw && tokensJson) {
    raw = JSON.parse(tokensJson);
  } else if (!raw && tokensFile && fs.existsSync(tokensFile)) {
    raw = JSON.parse(fs.readFileSync(tokensFile, "utf8"));
  }
  const list = Array.isArray(raw) ? raw : [];
  const entries = list
    .filter((x) => x && typeof x === "object" && x.token)
    .map((x, idx) => {
      const rawTok = String(x.token).trim();
      const hashHex = rawTok.startsWith("sha256:")
        ? rawTok.slice("sha256:".length).toLowerCase()
        : sha256Hex(rawTok);
      return {
        tokenId: String(x.id || `tok-${idx + 1}`),
        hashHex,
        role: String(x.role || "readonly"),
        client: String(x.client || x.id || "cloud"),
        rateLimitPerHour: Number.isFinite(Number(x.rateLimitPerHour)) ? Number(x.rateLimitPerHour) : 120,
      };
    });

  // In-memory sliding window rate limiter for write endpoints
  const writeBuckets = new Map();

  function verifyBearer(authHeader) {
    const hdr = String(authHeader || "").trim();
    const m = /^Bearer\s+(.+)$/i.exec(hdr);
    if (!m) return null;
    const candidateHash = sha256Hex(m[1].trim());
    for (const e of entries) {
      if (safeEqualHex(candidateHash, e.hashHex)) {
        return {
          tokenId: e.tokenId,
          role: e.role,
          client: e.client,
          origin: "cloud",
          rateLimitPerHour: e.rateLimitPerHour,
        };
      }
    }
    return null;
  }

  function checkWriteRateLimit(identity) {
    if (!identity || !identity.tokenId) return { ok: true };
    const limit = identity.rateLimitPerHour || 120;
    const now = Date.now();
    const cutoff = now - 3600 * 1000;
    const arr = (writeBuckets.get(identity.tokenId) || []).filter((ts) => ts > cutoff);
    if (arr.length >= limit) {
      writeBuckets.set(identity.tokenId, arr);
      return {
        ok: false,
        code: "RATE_LIMITED",
        message: `当前 Token 写入频率超过上限（${limit} 次/小时）`,
      };
    }
    arr.push(now);
    writeBuckets.set(identity.tokenId, arr);
    return { ok: true, remaining: limit - arr.length };
  }

  function getDefaultCloudAgent() {
    const e = entries.find((x) => x.role === "cloud_agent") || entries.find((x) => x.role === "readonly");
    if (!e) return null;
    return {
      tokenId: e.tokenId,
      role: e.role,
      client: e.client,
      origin: "cloud",
      rateLimitPerHour: e.rateLimitPerHour,
    };
  }

  return {
    count: entries.length,
    verifyBearer,
    checkWriteRateLimit,
    getDefaultCloudAgent,
  };
}
