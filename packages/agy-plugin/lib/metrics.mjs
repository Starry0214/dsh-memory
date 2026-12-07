import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./config.mjs";

const REMINDER_FOLLOWUP_WINDOW_MS = 5 * 60_000;

function defaultMetrics() {
  return {
    version: 1,
    search: { calls: 0, misses: 0, totalDurMs: 0, totalChars: 0, briefCalls: 0, detailCalls: 0, lastAt: 0 },
    read: { calls: 0, totalChars: 0, lastAt: 0 },
    topics: { calls: 0, lastAt: 0 },
    note: { calls: 0, created: 0, duplicates: 0, rejected: 0, totalChars: 0, lastAt: 0 },
    sessionSearch: { calls: 0, lastAt: 0 },
    injections: { sessionStart: 0, projectHits: 0, checkpointHits: 0, lastAt: 0 },
    reminders: {
      aTriggered: 0,
      aFollowed: 0,
      bTriggered: 0,
      bFollowed: 0,
      cTriggered: 0,
      cFollowed: 0,
      noteTriggered: 0,
      noteFollowed: 0,
    },
    gates: { writeDenied: 0, dreamDenied: 0, exportViewBlocked: 0, dbWriteBlocked: 0 },
  };
}

export function metricsFilePath(pluginData) {
  return path.join(pluginData, "metrics.json");
}

export function readMetrics(pluginData) {
  const base = defaultMetrics();
  if (!pluginData) return base;
  try {
    const file = metricsFilePath(pluginData);
    if (!fs.existsSync(file)) return base;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object") return base;
    return {
      version: 1,
      search: { ...base.search, ...(raw.search || {}) },
      read: { ...base.read, ...(raw.read || {}) },
      topics: { ...base.topics, ...(raw.topics || {}) },
      note: { ...base.note, ...(raw.note || {}) },
      sessionSearch: { ...base.sessionSearch, ...(raw.sessionSearch || {}) },
      injections: { ...base.injections, ...(raw.injections || {}) },
      reminders: { ...base.reminders, ...(raw.reminders || {}) },
      gates: { ...base.gates, ...(raw.gates || {}) },
    };
  } catch {
    return base;
  }
}

function updateMetrics(pluginData, mutator) {
  if (!pluginData) return null;
  try {
    const m = readMetrics(pluginData);
    mutator(m);
    writeJsonAtomic(metricsFilePath(pluginData), m);
    return m;
  } catch {
    return null;
  }
}

export function recordToolMetric(pluginData, kind, delta = {}) {
  return updateMetrics(pluginData, (m) => {
    const now = Date.now();
    if (kind === "search") {
      m.search.calls += Number(delta.calls ?? 1);
      m.search.misses += Number(delta.miss || 0);
      m.search.totalDurMs += Number(delta.durMs || 0);
      m.search.totalChars += Number(delta.chars || 0);
      if (delta.brief) m.search.briefCalls += 1;
      else if (delta.brief === false) m.search.detailCalls += 1;
      m.search.lastAt = now;
    } else if (kind === "read") {
      m.read.calls += 1;
      m.read.totalChars += Number(delta.chars || 0);
      m.read.lastAt = now;
    } else if (kind === "topics") {
      m.topics.calls += 1;
      m.topics.lastAt = now;
    } else if (kind === "note") {
      m.note.calls += 1;
      if (delta.created) m.note.created += 1;
      if (delta.duplicate) m.note.duplicates += 1;
      if (delta.rejected) m.note.rejected += 1;
      m.note.totalChars += Number(delta.chars || 0);
      m.note.lastAt = now;
    } else if (kind === "sessionSearch") {
      m.sessionSearch.calls += 1;
      m.sessionSearch.lastAt = now;
    }
  });
}

export function recordInjectionMetric(pluginData, { projectHit = false, checkpointHit = false } = {}) {
  return updateMetrics(pluginData, (m) => {
    m.injections.sessionStart += 1;
    if (projectHit) m.injections.projectHits += 1;
    if (checkpointHit) m.injections.checkpointHits += 1;
    m.injections.lastAt = Date.now();
  });
}

export function recordReminderMetric(pluginData, kind, type = "Triggered") {
  const map = {
    a: type === "Followed" ? "aFollowed" : "aTriggered",
    b: type === "Followed" ? "bFollowed" : "bTriggered",
    c: type === "Followed" ? "cFollowed" : "cTriggered",
    note: type === "Followed" ? "noteFollowed" : "noteTriggered",
  };
  const key = map[String(kind || "").toLowerCase()];
  if (!key) return null;
  return updateMetrics(pluginData, (m) => {
    m.reminders[key] = Number(m.reminders[key] || 0) + 1;
  });
}

export function recordGateMetric(pluginData, kind) {
  const allowed = new Set(["writeDenied", "dreamDenied", "exportViewBlocked", "dbWriteBlocked"]);
  if (!allowed.has(kind)) return null;
  return updateMetrics(pluginData, (m) => {
    m.gates[kind] = Number(m.gates[kind] || 0) + 1;
  });
}

function hookStatePath(pluginData, sid8) {
  return path.join(pluginData, "hook-state", `${sid8}.json`);
}

function resolveFallbackSid8(pluginData) {
  try {
    const dir = path.join(pluginData, "hook-state");
    if (!fs.existsSync(dir)) return "";
    let best = "";
    let bestMs = 0;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      const full = path.join(dir, f);
      const st = fs.statSync(full);
      if (st.mtimeMs > bestMs) {
        bestMs = st.mtimeMs;
        best = f.slice(0, -5);
      }
    }
    return best;
  } catch {
    return "";
  }
}

export function markSessionReminderOpen(pluginData, sid8, kind, now = Date.now()) {
  if (!pluginData || !sid8 || !kind) return;
  try {
    const file = hookStatePath(pluginData, sid8);
    let st = {};
    try {
      st = JSON.parse(fs.readFileSync(file, "utf8")) || {};
    } catch {
      st = {};
    }
    st.openReminders = st.openReminders && typeof st.openReminders === "object" ? st.openReminders : {};
    st.openReminders[String(kind).toLowerCase()] = Number(now);
    writeJsonAtomic(file, st);
  } catch {
    // ignore telemetry errors
  }
}

export function consumeSessionReminderFollowup(pluginData, sid8, actionKind, now = Date.now()) {
  if (!pluginData) return [];
  try {
    const targetSid = sid8 || resolveFallbackSid8(pluginData);
    if (!targetSid) return [];
    const file = hookStatePath(pluginData, targetSid);
    if (!fs.existsSync(file)) return [];
    const st = JSON.parse(fs.readFileSync(file, "utf8"));
    const open = st && st.openReminders && typeof st.openReminders === "object" ? st.openReminders : null;
    if (!open) return [];

    const matchKinds = actionKind === "note" ? ["note"] : actionKind === "search" ? ["a", "b", "c"] : [];
    const followed = [];
    for (const k of matchKinds) {
      const ts = Number(open[k] || 0);
      if (ts > 0 && now - ts <= REMINDER_FOLLOWUP_WINDOW_MS) {
        followed.push(k);
      }
      if (ts > 0) delete open[k];
    }

    if (followed.length > 0) {
      writeJsonAtomic(file, st);
      updateMetrics(pluginData, (m) => {
        for (const k of followed) {
          const field = k === "note" ? "noteFollowed" : `${k}Followed`;
          m.reminders[field] = Number(m.reminders[field] || 0) + 1;
        }
      });
    }
    return followed;
  } catch {
    return [];
  }
}

export function formatMetricsSummary(pluginData) {
  const m = readMetrics(pluginData);
  const avgMs = m.search.calls > 0 ? Math.round(m.search.totalDurMs / m.search.calls) : 0;
  const missPct = m.search.calls > 0 ? Math.round((m.search.misses / m.search.calls) * 100) : 0;
  const r = m.reminders;
  const g = m.gates;
  const gatesTotal = g.writeDenied + g.dreamDenied + g.exportViewBlocked + g.dbWriteBlocked;
  return (
    `search=${m.search.calls}次(miss=${missPct}%, avg=${avgMs}ms) · ` +
    `read=${m.read.calls} · topics=${m.topics.calls} · session_search=${m.sessionSearch.calls} · ` +
    `note=${m.note.calls}(dup=${m.note.duplicates}, rej=${m.note.rejected}) · ` +
    `注入=${m.injections.sessionStart}(项目命中=${m.injections.projectHits}) · ` +
    `提醒转化[A:${r.aTriggered}->${r.aFollowed}, B:${r.bTriggered}->${r.bFollowed}, C:${r.cTriggered}->${r.cFollowed}, note:${r.noteTriggered}->${r.noteFollowed}] · ` +
    `拦截=${gatesTotal}`
  );
}
