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
import * as p25Topics from "../lib/p25-topics.mjs";

const COOLDOWN_MS = 10 * 60_000;
const MAX_ERROR_SIGS = 50;
const HOOK_STATE_STALE_MS = 7 * 24 * 60 * 60 * 1000;

function stateFilePath(pluginData, sid8) {
  return path.join(pluginData, "hook-state", `${sid8}.json`);
}

function loadHookState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object"
      ? parsed
      : { errors: {}, lastBcAt: 0, lastBcSig: "", pendingReminders: [], lastNoteRemindInv: 0 };
  } catch {
    return { errors: {}, lastBcAt: 0, lastBcSig: "", pendingReminders: [], lastNoteRemindInv: 0 };
  }
}

export function capErrorCounts(errors, keepSig, maxEntries = MAX_ERROR_SIGS) {
  const keys = Object.keys(errors);
  if (keys.length <= maxEntries) return errors;
  const candidates = keys
    .filter((k) => k !== keepSig)
    .sort((a, b) => Number(errors[a] || 0) - Number(errors[b] || 0));
  let excess = keys.length - maxEntries;
  for (const k of candidates) {
    if (excess <= 0) break;
    delete errors[k];
    excess--;
  }
  return errors;
}

export function runPostToolUse(input, overrides = {}, nowFn = Date.now) {
  try {
    if (!input || input.error == null) return {};
    const errRaw = input.error;
    const errText =
      typeof errRaw === "string"
        ? errRaw
        : errRaw && typeof errRaw === "object"
          ? String(errRaw.message || errRaw.error || JSON.stringify(errRaw))
          : String(errRaw);
    if (!errText.trim()) return {};

    const paths = resolveHookPaths(overrides);
    const convId = String(input.conversationId || "");
    const sid8 = p25Topics.sid8Of(convId) || convId.slice(0, 8) || "unknown";
    const now = nowFn();

    // Dream sessions do not receive B/C interruptions
    if (convId && readActiveLease(convId, paths.pluginData, now)) return {};

    const toolName = String((input.toolCall && input.toolCall.name) || "tool");
    const firstLine = errText.split(/\r?\n/)[0].trim().slice(0, 120);
    const sig = `${toolName}:${firstLine}`;

    const file = stateFilePath(paths.pluginData, sid8);
    const stateDir = path.dirname(file);
    fs.mkdirSync(stateDir, { recursive: true });
    pruneHookStateDir(stateDir, { now, maxAgeMs: HOOK_STATE_STALE_MS, excludeFile: file });

    const st = loadHookState(file);
    st.errors = st.errors && typeof st.errors === "object" ? st.errors : {};
    st.pendingReminders = Array.isArray(st.pendingReminders) ? st.pendingReminders : [];

    const count = Number(st.errors[sig] || 0) + 1;
    st.errors[sig] = count;
    capErrorCounts(st.errors, sig, MAX_ERROR_SIGS);

    if (count === 2 || count === 3) {
      const sameSig = st.lastBcSig === sig;
      const inCooldown = Boolean(st.lastBcAt && now - Number(st.lastBcAt) < COOLDOWN_MS);
      if (!inCooldown || sameSig) {
        st.lastBcAt = now;
        st.lastBcSig = sig;
        const msg =
          count === 2
            ? `【dsh-memory 提示】工具报错重复出现（${sig}）——大概率是以前踩过的坑。建议先 memory_search 搜该错误关键词 + 查相关 skill，再继续。`
            : `【dsh-memory 提示】同一工具错误已连续出现 3 次（${sig}）且未见根因——暂停硬试，强制建议：memory_search 搜该错误关键词 + 核查原始会话（session_search）。`;
        if (!st.pendingReminders.includes(msg)) {
          st.pendingReminders.push(msg);
        }
      }
    }

    writeJsonAtomic(file, st);
    return {};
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
  const out = runPostToolUse(input);
  process.stdout.write(JSON.stringify(out));
}
