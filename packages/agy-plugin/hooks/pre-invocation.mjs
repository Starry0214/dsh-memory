import fs from "node:fs";
import path from "node:path";
import {
  resolveHookPaths,
  writeJsonAtomic,
  pruneHookStateDir,
  readStdinUtf8,
  isMainModule,
} from "../lib/config.mjs";
import { readActiveLease } from "../lib/auth.mjs";
import { loadHintTable, matchAClassHint, readLatestInputTokens, evaluateNoteReminder } from "../lib/reminders.mjs";
import { recordReminderMetric, markSessionReminderOpen } from "../lib/metrics.mjs";
import * as p25Topics from "../lib/p25-topics.mjs";

const HOOK_STATE_STALE_MS = 7 * 24 * 60 * 60 * 1000;

function stateFilePath(pluginData, sid8) {
  return path.join(pluginData, "hook-state", `${sid8}.json`);
}

function defaultState() {
  return {
    errors: {},
    lastBcAt: 0,
    lastBcSig: "",
    pendingReminders: [],
    lastNoteRemindInv: 0,
    userSeq: 0,
    lastSeenUserInput: "",
    lastASeq: 0,
    seenATopics: [],
    lastMaxTokens: 0,
    noteLevel: 0,
    lastNoteAt: 0,
    openReminders: {},
  };
}

function loadHookState(file) {
  const base = defaultState();
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? { ...base, ...parsed } : base;
  } catch {
    return base;
  }
}

export async function runPreInvocation(input, overrides = {}, nowFn = Date.now) {
  try {
    const paths = resolveHookPaths(overrides);
    const convId = String((input && input.conversationId) || "");
    const sid8 = p25Topics.sid8Of(convId) || convId.slice(0, 8) || "unknown";
    const invocationNum = Number((input && input.invocationNum) || 0);
    const now = nowFn();
    const isDream = Boolean(convId && readActiveLease(convId, paths.pluginData, now));

    const file = stateFilePath(paths.pluginData, sid8);
    const stateDir = path.dirname(file);
    pruneHookStateDir(stateDir, { now, maxAgeMs: HOOK_STATE_STALE_MS, excludeFile: file });

    const st = loadHookState(file);
    const messages = [];
    let dirty = false;

    // 1. Drain B/C queued reminders from PostToolUse
    if (Array.isArray(st.pendingReminders) && st.pendingReminders.length > 0) {
      for (const msg of st.pendingReminders) {
        messages.push(msg);
        const kind = /连续出现 3 次/.test(String(msg)) ? "c" : "b";
        recordReminderMetric(paths.pluginData, kind, "Triggered");
        st.openReminders = st.openReminders && typeof st.openReminders === "object" ? st.openReminders : {};
        st.openReminders[kind] = now;
      }
      st.pendingReminders = [];
      dirty = true;
    }

    if (!isDream) {
      // 2. A-class keyword reminder on new user input
      const lastUserInput = String((input && input.lastUserInput) || "").trim();
      if (lastUserInput && lastUserInput !== st.lastSeenUserInput) {
        st.lastSeenUserInput = lastUserInput;
        st.userSeq = Number(st.userSeq || 0) + 1;
        dirty = true;

        try {
          const table = await loadHintTable(paths, now);
          const hit = matchAClassHint(lastUserInput, table, st);
          if (hit) {
            st.lastASeq = st.userSeq;
            st.seenATopics = Array.isArray(st.seenATopics) ? st.seenATopics : [];
            if (!st.seenATopics.includes(hit.topicId)) {
              st.seenATopics.push(hit.topicId);
              if (st.seenATopics.length > 50) st.seenATopics.shift();
            }
            messages.push(hit.message);
            recordReminderMetric(paths.pluginData, "a", "Triggered");
            st.openReminders = st.openReminders && typeof st.openReminders === "object" ? st.openReminders : {};
            st.openReminders.a = now;
          }
        } catch {
          // A-class hint must never block invocation
        }
      }

      // 3. 15% context-occupancy memory_note reminder (with compaction drop & 15-turn fallback)
      const tokInfo = input && input.transcriptPath ? readLatestInputTokens(input.transcriptPath) : null;
      const noteRes = evaluateNoteReminder({
        inputTokens: tokInfo ? tokInfo.inputTokens : Number((input && input.inputTokens) || 0),
        invocationNum,
        state: st,
        now,
      });
      if (noteRes && noteRes.triggered) {
        dirty = true;
        messages.push(noteRes.message);
        recordReminderMetric(paths.pluginData, "note", "Triggered");
        st.openReminders = st.openReminders && typeof st.openReminders === "object" ? st.openReminders : {};
        st.openReminders.note = now;
      }
    }

    if (dirty) {
      writeJsonAtomic(file, st);
    }

    if (!messages.length) return {};
    return {
      injectSteps: messages.map((m) => ({
        systemMessage: { systemMessage: m },
      })),
    };
  } catch {
    return {};
  }
}

if (isMainModule(import.meta.url)) {
  const raw = await readStdinUtf8();
  let input = {};
  try {
    input = raw ? JSON.parse(raw) : {};
  } catch {
    input = {};
  }
  const out = await runPreInvocation(input);
  process.stdout.write(JSON.stringify(out));
}
