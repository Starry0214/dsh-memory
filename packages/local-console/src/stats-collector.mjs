import fs from "node:fs";
import path from "node:path";
import {
  isNoteTopicName,
  tierLimitForTopic,
  noteUnrefinedCount,
  p25Topics,
} from "../../memory-core/src/index.mjs";

function readJsonSafe(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {}
  return null;
}

/**
 * Collect comprehensive runtime statistics matching /dsh-memory/stats
 * directly from local mem.db, .monitor.json, and .integrate.json (works even when DSH is closed).
 */
export function collectLocalStats({ store, memoryRoot }) {
  const mon = readJsonSafe(path.join(memoryRoot, ".monitor.json")) || {};
  const intg = readJsonSafe(path.join(memoryRoot, ".integrate.json")) || {};

  // 1) Reminder & recall effectiveness
  const hints = mon.hints || {};
  const followed = Number(mon.followed || 0);
  const ignored = Number(mon.ignored || 0);
  const capped = Number(mon.capped || 0);
  const queries = Number(mon.queries || 0);
  const followDenom = followed + ignored;
  const followRatePct = followDenom > 0 ? Math.round((followed / followDenom) * 100) : null;

  const reminders = {
    A: Number(hints.A || 0),
    B: Number(hints.B || 0),
    C: Number(hints.C || 0),
    D: Number(hints.D || 0),
    E: Number(hints.E || 0),
    W: Number(hints.W || 0),
    BRK: Number(hints.BRK || 0),
    queries,
    followed,
    ignored,
    capped,
    followRatePct,
  };

  // 2) Top domains
  const topDomains = Object.entries(mon.byDomain || {})
    .map(([name, count]) => ({ name, count: Number(count || 0) }))
    .filter((x) => x.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  // 3) Cost & performance totals
  const totals = (mon.cost && mon.cost.totals) || {};
  const dream = totals.dream || {};
  const search = totals.memorySearch || {};
  const cpWrite = totals.checkpointWrite || {};
  const dreamIn = Number(dream.inTokens || 0);
  const dreamCache = Number(dream.cacheReadTokens || 0);
  const dreamCacheHitPct = dreamIn > 0 ? Math.round((dreamCache / dreamIn) * 100) : null;
  const searchN = Number(search.n || 0);
  const searchMiss = Number(search.miss || 0);
  const searchHitPct = searchN > 0 ? Math.round(((searchN - searchMiss) / searchN) * 100) : null;
  const searchAvgMs = searchN > 0 ? Math.round(Number(search.durMs || 0) / searchN) : 0;

  // Recent 14 days daily trend
  const dailyRaw = (mon.cost && mon.cost.daily) || {};
  const daily14 = Object.keys(dailyRaw)
    .sort()
    .slice(-14)
    .map((day) => {
      const d = dailyRaw[day] || {};
      return {
        day,
        search: Number((d.memorySearch && d.memorySearch.n) || 0),
        checkpoints: Number((d.checkpointWrite && d.checkpointWrite.n) || 0),
        dream: Number((d.dream && d.dream.n) || 0),
        reminders: Number((d.recallReminder && d.recallReminder.n) || 0),
      };
    });

  // 4) Dream ledger summary
  const dreamSummary = {
    integrateCount: Number(intg.integrateCount || 0),
    lastIntegrateAt: intg.lastIntegrateAt || null,
    lastSuccessAt: intg.lastSuccessAt || null,
    runs: Number(dream.n || 0),
    okRuns: Number(dream.ok || 0),
    inTokens: dreamIn,
    outTokens: Number(dream.outTokens || 0),
    cacheReadTokens: dreamCache,
    cacheHitPct: dreamCacheHitPct,
    checkpointWrites: Number(cpWrite.n || 0),
    checkpointFails: Number(cpWrite.fail || 0),
    searchCount: searchN,
    searchMiss,
    searchHitPct,
    searchAvgMs,
  };

  // 5) Over-limit topics, unrefined notes, and recent checkpoints from mem.db
  const overLimit = [];
  const unrefinedNotes = [];
  const recentCheckpoints = [];

  if (store) {
    const all = store.topics() || [];
    for (const t of all) {
      if (!t || t.state === "archived") continue;
      const name = String(t.name || "");
      const chars = Number(t.chars || 0);

      if (isNoteTopicName(name)) {
        try {
          const rt = store.readTopic(t.id);
          const unref = noteUnrefinedCount(rt.sentences || []);
          if (unref > 0) {
            unrefinedNotes.push({
              id: t.id,
              name,
              unrefined: unref,
              totalSentences: (rt.sentences || []).length,
              chars,
              updatedAt: t.updatedAt || 0,
            });
          }
        } catch {}
        continue;
      }

      if (p25Topics.isSessionTopicName(name)) {
        recentCheckpoints.push({
          id: t.id,
          name,
          chars,
          updatedAt: t.updatedAt || 0,
        });
        continue;
      }

      try {
        const { tier, limit } = tierLimitForTopic(store, t);
        if (limit > 0 && chars > limit) {
          overLimit.push({
            id: t.id,
            name,
            state: t.state,
            tier,
            chars,
            limit,
            ratioPct: Math.round((chars / limit) * 100),
          });
        }
      } catch {}
    }

    overLimit.sort((a, b) => b.ratioPct - a.ratioPct);
    unrefinedNotes.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    recentCheckpoints.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  // 6) Recent monitor events (last 20)
  const recentEvents = Array.isArray(mon.events)
    ? mon.events
        .slice(-20)
        .reverse()
        .map((e) => ({
          t: e && e.t ? e.t : 0,
          type: String((e && e.type) || ""),
          detail:
            e && typeof e.detail === "object"
              ? JSON.stringify(e.detail).slice(0, 180)
              : String((e && e.detail) || "").slice(0, 180),
        }))
    : [];

  return {
    ok: true,
    updatedAt: mon.updatedAt || Date.now(),
    reminders,
    topDomains,
    dream: dreamSummary,
    daily14,
    overLimit: overLimit.slice(0, 30),
    unrefinedNotes: unrefinedNotes.slice(0, 30),
    recentCheckpoints: recentCheckpoints.slice(0, 20),
    recentEvents,
  };
}
