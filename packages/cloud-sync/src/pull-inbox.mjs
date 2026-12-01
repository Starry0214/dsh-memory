import { openMemoryStore } from "../../memory-core/src/index.mjs";

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatStamp(isoStr) {
  const d = isoStr ? new Date(isoStr) : new Date();
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function sanitizeClientName(client) {
  const s = String(client || "cloud")
    .trim()
    .replace(/[^a-zA-Z0-9._\u4e00-\u9fff-]/g, "-")
    .slice(0, 32);
  return s || "cloud";
}

function buildLocalSentenceText(item) {
  const client = sanitizeClientName(item.client);
  const stamp = formatStamp(item.createdAt);
  const hint = item.topicHint ? `[提示:${String(item.topicHint).slice(0, 24)}] ` : "";
  if (item.op === "correct_proposal" || item.op === "forget_proposal") {
    return `[${stamp}] [cloud:${client}][待Dream审核] ${hint}${String(item.content || "").trim()}`;
  }
  return `[${stamp}] [cloud:${client}] ${hint}${String(item.content || "").trim()}`;
}

/**
 * Pull unsynced cloud_inbox items from remote server, apply idempotently to local mem.db
 * under `笔记·cloud/<client>`, and ACK back to server.
 */
export async function pullCloudInbox({
  cloudUrl,
  syncToken,
  dbPath,
  memtopicDir = "",
  storeContext = null,
  limit = 200,
  fetchImpl = fetch,
}) {
  const base = String(cloudUrl || "").replace(/\/+$/, "");
  if (!base || !syncToken) {
    throw new Error("pullCloudInbox requires cloudUrl and syncToken");
  }

  const pullResp = await fetchImpl(`${base}/api/sync/inbox?unsynced=1&limit=${Number(limit) || 200}`, {
    method: "GET",
    headers: { Authorization: `Bearer ${syncToken}` },
  });
  if (!pullResp.ok) {
    const body = await pullResp.text();
    throw new Error(`Pull inbox failed (HTTP ${pullResp.status}): ${body.slice(0, 200)}`);
  }
  const pullData = await pullResp.json();
  const items = Array.isArray(pullData.items) ? pullData.items : [];
  if (!items.length) {
    return { ok: true, fetched: 0, inserted: 0, deduplicated: 0, acked: 0 };
  }

  const ownsStore = !storeContext;
  const ctx =
    storeContext ||
    (await openMemoryStore({
      dbPath,
      memtopicDir,
      readonly: false,
      createIfMissing: false,
    }));

  let inserted = 0;
  let deduplicated = 0;
  const ackItems = [];

  try {
    ctx.runWrite(() => {
      // Group items by client so each client lands in `笔记·cloud/<client>`
      const byClient = new Map();
      for (const item of items) {
        const client = sanitizeClientName(item.client);
        if (!byClient.has(client)) byClient.set(client, []);
        byClient.get(client).push(item);
      }

      const allTopics = ctx.store.topics() || [];
      for (const [client, group] of byClient) {
        const topicName = `笔记·cloud/${client}`;
        let t = allTopics.find((x) => String(x.name || "") === topicName) || null;
        if (!t) {
          const seeded = ctx.store.seedTopic({
            name: topicName,
            triggers: [client, "cloud", `cloud:${client}`],
            src: `cloud:${client}`,
            actor: "plugin",
          });
          const id = seeded && (seeded.id || (seeded.topic && seeded.topic.id));
          if (!id) throw new Error(`seedTopic failed for ${topicName}`);
          try {
            ctx.store.setState(id, "active", { actor: "runtime", reason: "cloud-sync-inbox" });
          } catch {}
          t = { id: String(id), name: topicName, state: "active" };
          allTopics.push(t);
        } else if (String(t.state || "") === "archived") {
          ctx.store.reviveTopic(t.id, { actor: "runtime", reason: "cloud-sync-inbox" });
          t.state = "active";
        }

        const existing = (ctx.store.readTopic(t.id).sentences || []);
        const bySrc = new Map();
        for (const s of existing) {
          if (s && s.src) bySrc.set(String(s.src), s);
        }

        for (const item of group) {
          const srcKey = `cloud:${client}:${item.id}`;
          const dup = bySrc.get(srcKey);
          if (dup) {
            deduplicated += 1;
            ackItems.push({
              id: item.id,
              local_topic_id: String(t.id),
              local_sentence_id: dup.id,
            });
            continue;
          }

          const body = buildLocalSentenceText(item);
          const wr = ctx.store.appendSentence({
            topic: t.id,
            text: body,
            src: srcKey,
            actor: "runtime",
          });
          inserted += 1;
          const sid = wr && wr.sentenceId;
          bySrc.set(srcKey, { id: sid, src: srcKey, text: body });
          ackItems.push({
            id: item.id,
            local_topic_id: String(t.id),
            local_sentence_id: sid,
          });
        }
      }
    });
  } finally {
    if (ownsStore) ctx.close();
  }

  let acked = 0;
  if (ackItems.length) {
    const ackResp = await fetchImpl(`${base}/api/sync/inbox/ack`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${syncToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ items: ackItems }),
    });
    if (!ackResp.ok) {
      const body = await ackResp.text();
      throw new Error(`ACK inbox failed (HTTP ${ackResp.status}): ${body.slice(0, 200)}`);
    }
    const ackData = await ackResp.json();
    acked = Number((ackData && ackData.acked) || 0);
  }

  return {
    ok: true,
    fetched: items.length,
    inserted,
    deduplicated,
    acked,
  };
}
