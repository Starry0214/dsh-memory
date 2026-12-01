import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS cloud_inbox (
  id                 TEXT PRIMARY KEY,
  origin             TEXT NOT NULL DEFAULT 'cloud',
  client             TEXT NOT NULL,
  token_id           TEXT NOT NULL,
  op                 TEXT NOT NULL,
  workspace          TEXT DEFAULT '',
  topic_hint         TEXT DEFAULT '',
  target_sentence_id INTEGER,
  content            TEXT NOT NULL,
  metadata_json      TEXT DEFAULT '{}',
  created_at         TEXT NOT NULL,
  synced_at          TEXT,
  local_topic_id     TEXT,
  local_sentence_id  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_inbox_unsynced ON cloud_inbox(synced_at) WHERE synced_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_inbox_created  ON cloud_inbox(created_at DESC);
`;

function newInboxId() {
  const ts = Date.now().toString(36).padStart(9, "0");
  const rnd = crypto.randomBytes(6).toString("hex");
  return `inb_${ts}_${rnd}`;
}

export class CloudInboxStore {
  constructor(dbPath) {
    if (!dbPath) throw new Error("CloudInboxStore requires dbPath");
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec(SCHEMA_SQL);
  }

  appendNote({
    text,
    kind = "",
    workspace = "",
    topicHint = "",
    origin = "cloud",
    client = "cloud",
    tokenId = "",
    metadata = {},
  }) {
    const content = String(text || "").trim();
    if (!content) throw new Error("text is required");
    const id = newInboxId();
    const createdAt = new Date().toISOString();
    const meta = JSON.stringify({ ...(metadata || {}), kind: String(kind || "") });
    const stmt = this.db.prepare(`
      INSERT INTO cloud_inbox (
        id, origin, client, token_id, op, workspace, topic_hint,
        target_sentence_id, content, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, 'note', ?, ?, NULL, ?, ?, ?)
    `);
    stmt.run(
      id,
      String(origin || "cloud"),
      String(client || "cloud"),
      String(tokenId || ""),
      String(workspace || ""),
      String(topicHint || ""),
      content,
      meta,
      createdAt
    );
    return {
      ok: true,
      id,
      op: "note",
      origin: String(origin || "cloud"),
      client: String(client || "cloud"),
      createdAt,
      note: "已写入云端收件箱（origin=cloud），本机同步后将落入 笔记·cloud/<client> 并由 Dream 提炼。",
    };
  }

  appendProposal({
    op = "correct_proposal",
    topicHint = "",
    targetSentenceId = null,
    content = "",
    metadata = {},
    origin = "cloud",
    client = "cloud",
    tokenId = "",
    workspace = "",
  }) {
    const cleanContent = String(content || "").trim();
    if (!cleanContent) throw new Error("proposal content is required");
    if (op !== "correct_proposal" && op !== "forget_proposal") {
      throw new Error(`unsupported proposal op: ${op}`);
    }
    const id = newInboxId();
    const createdAt = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO cloud_inbox (
        id, origin, client, token_id, op, workspace, topic_hint,
        target_sentence_id, content, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      id,
      String(origin || "cloud"),
      String(client || "cloud"),
      String(tokenId || ""),
      op,
      String(workspace || ""),
      String(topicHint || ""),
      targetSentenceId != null && Number.isFinite(Number(targetSentenceId)) ? Number(targetSentenceId) : null,
      cleanContent,
      JSON.stringify(metadata || {}),
      createdAt
    );
    return {
      ok: true,
      id,
      op,
      origin: String(origin || "cloud"),
      client: String(client || "cloud"),
      createdAt,
      note: "已记录云端提案（origin=cloud），本机同步后将落入 笔记·cloud/<client> 交由 Dream 审核生效。",
    };
  }

  searchUnsynced(query, { limit = 8 } = {}) {
    const tokens = String(query || "")
      .toLowerCase()
      .split(/[\s,，、/|+]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 1);
    if (!tokens.length) return [];

    const rows = this.db
      .prepare(
        `SELECT id, origin, client, op, workspace, topic_hint, content, created_at
         FROM cloud_inbox
         WHERE synced_at IS NULL
         ORDER BY created_at DESC
         LIMIT 500`
      )
      .all();

    const hits = [];
    for (const r of rows) {
      const hay = `${r.topic_hint || ""} ${r.workspace || ""} ${r.content || ""}`.toLowerCase();
      let matched = 0;
      for (const tk of tokens) {
        if (hay.includes(tk)) matched += 1;
      }
      if (matched > 0) {
        hits.push({
          id: r.id,
          origin: r.origin,
          client: r.client,
          op: r.op,
          topicHint: r.topic_hint,
          content: r.content,
          createdAt: r.created_at,
          score: matched,
        });
      }
    }
    hits.sort((a, b) => b.score - a.score || (a.createdAt < b.createdAt ? 1 : -1));
    return hits.slice(0, limit);
  }

  listUnsynced({ limit = 200 } = {}) {
    const cap = Math.max(1, Math.min(1000, Number(limit) || 200));
    const rows = this.db
      .prepare(
        `SELECT id, origin, client, token_id, op, workspace, topic_hint,
                target_sentence_id, content, metadata_json, created_at
         FROM cloud_inbox
         WHERE synced_at IS NULL
         ORDER BY created_at ASC
         LIMIT ?`
      )
      .all(cap);

    return rows.map((r) => ({
      id: r.id,
      origin: r.origin,
      client: r.client,
      tokenId: r.token_id,
      op: r.op,
      workspace: r.workspace || "",
      topicHint: r.topic_hint || "",
      targetSentenceId: r.target_sentence_id,
      content: r.content,
      metadata: (() => {
        try {
          return JSON.parse(r.metadata_json || "{}");
        } catch {
          return {};
        }
      })(),
      createdAt: r.created_at,
    }));
  }

  ackSynced(items) {
    if (!Array.isArray(items) || !items.length) return { ok: true, acked: 0 };
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      UPDATE cloud_inbox
      SET synced_at = COALESCE(synced_at, ?),
          local_topic_id = COALESCE(?, local_topic_id),
          local_sentence_id = COALESCE(?, local_sentence_id)
      WHERE id = ?
    `);
    let acked = 0;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      for (const it of items) {
        if (!it || !it.id) continue;
        const info = stmt.run(
          now,
          it.local_topic_id != null ? String(it.local_topic_id) : it.localTopicId != null ? String(it.localTopicId) : null,
          it.local_sentence_id != null ? Number(it.local_sentence_id) : it.localSentenceId != null ? Number(it.localSentenceId) : null,
          String(it.id)
        );
        if (info && info.changes > 0) acked += 1;
      }
      this.db.exec("COMMIT;");
    } catch (err) {
      try { this.db.exec("ROLLBACK;"); } catch {}
      throw err;
    }
    return { ok: true, acked, syncedAt: now };
  }

  stats() {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN synced_at IS NULL THEN 1 ELSE 0 END) AS unsynced
         FROM cloud_inbox`
      )
      .get();
    const byClientRows = this.db
      .prepare(
        `SELECT client, COUNT(*) AS total,
                SUM(CASE WHEN synced_at IS NULL THEN 1 ELSE 0 END) AS unsynced
         FROM cloud_inbox
         GROUP BY client
         ORDER BY total DESC`
      )
      .all();
    return {
      total: Number((row && row.total) || 0),
      unsynced: Number((row && row.unsynced) || 0),
      byClient: byClientRows.map((r) => ({
        client: r.client,
        total: Number(r.total || 0),
        unsynced: Number(r.unsynced || 0),
      })),
    };
  }

  listAll({ status = "all", client = "", limit = 100 } = {}) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 100));
    const where = [];
    const params = [];
    if (status === "unsynced") where.push("synced_at IS NULL");
    else if (status === "synced") where.push("synced_at IS NOT NULL");
    if (client) {
      where.push("client = ?");
      params.push(String(client));
    }
    const sql =
      `SELECT id, origin, client, token_id, op, workspace, topic_hint,
              target_sentence_id, content, metadata_json, created_at,
              synced_at, local_topic_id, local_sentence_id
       FROM cloud_inbox` +
      (where.length ? ` WHERE ${where.join(" AND ")}` : "") +
      ` ORDER BY created_at DESC LIMIT ?`;
    params.push(cap);
    const rows = this.db.prepare(sql).all(...params);
    return rows.map((r) => ({
      id: r.id,
      origin: r.origin,
      client: r.client,
      tokenId: r.token_id,
      op: r.op,
      workspace: r.workspace || "",
      topicHint: r.topic_hint || "",
      targetSentenceId: r.target_sentence_id,
      content: r.content,
      createdAt: r.created_at,
      syncedAt: r.synced_at || null,
      localTopicId: r.local_topic_id || null,
      localSentenceId: r.local_sentence_id ?? null,
    }));
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }
}
