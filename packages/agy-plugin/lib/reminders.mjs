import fs from "node:fs";
import path from "node:path";
import { resolvePaths, writeJsonAtomic } from "./config.mjs";
import { openSharedStore } from "./store.mjs";
import { isNoteTopicName } from "./guards.mjs";
import { topicDbTriggers } from "./search-bm25.mjs";
import * as p25Topics from "./p25-topics.mjs";

const HINT_CACHE_TTL_MS = 5 * 60_000;
const NOTE_REMIND_STEP = 0.15;
const NOTE_REMIND_COOLDOWN_MS = 60_000;
const DEFAULT_CONTEXT_WINDOW = 200_000;

const STOP_KEYWORDS = new Set([
  "配置", "问题", "代码", "项目", "文件", "工具", "系统", "插件", "记忆", "数据", "测试", "方案", "日志", "记录",
  "test", "tests", "json", "file", "files", "docs", "doc", "code", "config", "data", "error", "info", "note",
]);

function isValidKeyword(kw) {
  const s = String(kw || "").trim();
  if (!s) return false;
  if (STOP_KEYWORDS.has(s.toLowerCase())) return false;
  if (/^[0-9]+$/.test(s)) return false;
  const hasCjk = /[\u4e00-\u9fff]/.test(s);
  if (hasCjk) return s.length >= 2 && s.length <= 32;
  return s.length >= 3 && s.length <= 40;
}

function buildHintEntriesFromIndexMd(memoryRoot) {
  const entries = [];
  try {
    const idxFile = path.join(memoryRoot, "index.md");
    if (!fs.existsSync(idxFile)) return entries;
    const lines = fs.readFileSync(idxFile, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const m = /[-*]\s*([^→\n]+?)\s*→\s*([^\s（(]+)(?:[（(]([^）)]+)[）)])?/.exec(line);
      if (!m) continue;
      const name = m[1].trim();
      const kws = new Set();
      if (isValidKeyword(name)) kws.add(name);
      if (m[3]) {
        for (const part of m[3].split(/[,，、/\s]+/)) {
          if (isValidKeyword(part)) kws.add(part.trim());
        }
      }
      if (kws.size > 0) {
        entries.push({ id: `md:${m[2].trim()}`, name, keywords: [...kws] });
      }
    }
  } catch {
    // ignore index.md read failures
  }
  return entries;
}

export async function loadHintTable(paths, now = Date.now()) {
  const cacheFile = path.join(paths.pluginData, "hint-table-cache.json");
  try {
    if (fs.existsSync(cacheFile)) {
      const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
      if (cached && Array.isArray(cached.entries) && now - Number(cached.builtAt || 0) < HINT_CACHE_TTL_MS) {
        return cached.entries;
      }
    }
  } catch {
    // rebuild cache
  }

  let entries = [];
  const storePaths = paths && paths.memtopicDir ? paths : resolvePaths(paths);
  if (fs.existsSync(storePaths.dbPath)) {
    let ctx = null;
    try {
      ctx = await openSharedStore(storePaths, { createIfMissing: false });
      const rows = ctx.store.topics() || [];
      for (const t of rows) {
        if (!t || t.state === "archived" || t.mergedInto) continue;
        const nm = String(t.name || "");
        if (isNoteTopicName(nm) || p25Topics.isSessionTopicName(nm)) continue;

        const kws = new Set();
        for (const trig of topicDbTriggers(t)) {
          if (isValidKeyword(trig)) kws.add(String(trig).trim());
        }
        for (const al of Array.isArray(t.aliases) ? t.aliases : []) {
          if (isValidKeyword(al) && String(al).trim().length <= 24) kws.add(String(al).trim());
        }
        if (isValidKeyword(nm) && nm.length <= 20) kws.add(nm.trim());

        if (kws.size > 0) {
          entries.push({
            id: String(t.id),
            name: nm,
            keywords: [...kws].slice(0, 12),
          });
        }
      }
    } catch {
      entries = [];
    } finally {
      if (ctx) ctx.close();
    }
  }

  if (entries.length === 0) {
    entries = buildHintEntriesFromIndexMd(paths.memoryRoot);
  }

  try {
    writeJsonAtomic(cacheFile, { builtAt: now, entries });
  } catch {
    // ignore cache write error
  }
  return entries;
}

function keywordMatchesInput(lowerInput, kw) {
  const lowKw = String(kw || "").toLowerCase();
  if (!lowKw) return false;
  if (/^[a-z0-9_.-]+$/i.test(lowKw)) {
    // ASCII word boundary check so e.g. "api" does not falsely hit inside "capital"
    const escaped = lowKw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(?:^|[^a-z0-9_])${escaped}(?:$|[^a-z0-9_])`, "i").test(lowerInput);
  }
  return lowerInput.includes(lowKw);
}

/**
 * Match user input against topic keywords (2-turn cooldown + per-session topic dedup).
 */
export function matchAClassHint(userInput, hintTable, state = {}) {
  const text = String(userInput || "").trim();
  if (text.length < 3 || !Array.isArray(hintTable) || !hintTable.length) return null;

  const userSeq = Number(state.userSeq || 0);
  const lastASeq = Number(state.lastASeq || 0);
  if (lastASeq > 0 && userSeq - lastASeq < 2) return null;

  const seen = new Set(Array.isArray(state.seenATopics) ? state.seenATopics : []);
  const lower = text.toLowerCase();
  let best = null;

  for (const entry of hintTable) {
    if (!entry || !entry.id || seen.has(entry.id)) continue;
    for (const kw of entry.keywords || []) {
      if (!keywordMatchesInput(lower, kw)) continue;
      if (!best || kw.length > best.keyword.length) {
        best = {
          topicId: entry.id,
          topicName: entry.name,
          keyword: kw,
        };
      }
    }
  }

  if (!best) return null;
  return {
    ...best,
    message: `【dsh-memory · 记忆线索提醒】检测到关键词「${best.keyword}」关联记忆主题 ${best.topicId}「${best.topicName}」——动手前建议先调用 memory_search({ query: "${best.keyword}" }) 或 memory_read({ topic: "${best.topicId}" }) 核实已有结论与踩坑。`,
  };
}

/**
 * O(1) tail read of transcript.jsonl (last 16KB) to extract latest PLANNER_RESPONSE input_tokens.
 */
export function readLatestInputTokens(transcriptPath) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
    const stat = fs.statSync(transcriptPath);
    if (!stat.isFile() || stat.size <= 0) return null;

    const tailBytes = Math.min(stat.size, 16 * 1024);
    const start = stat.size - tailBytes;
    const fd = fs.openSync(transcriptPath, "r");
    let raw = "";
    try {
      const buf = Buffer.alloc(tailBytes);
      fs.readSync(fd, buf, 0, tailBytes, start);
      raw = buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }

    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line || !line.startsWith("{")) continue;
      try {
        const obj = JSON.parse(line);
        const tokens = Number(obj && obj.input_tokens);
        if (Number.isFinite(tokens) && tokens > 0) {
          return { inputTokens: tokens, stepIndex: Number(obj.step_index || 0) };
        }
      } catch {
        // skip truncated first line or malformed line
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Evaluate 15% context-occupancy memory_note reminder (with compaction drop detection & 15-turn fallback).
 */
export function evaluateNoteReminder({
  inputTokens = 0,
  invocationNum = 0,
  state = {},
  now = Date.now(),
  contextWindow = Number(process.env.AGY_CONTEXT_WINDOW_TOKENS) || DEFAULT_CONTEXT_WINDOW,
} = {}) {
  const tokens = Number(inputTokens || 0);
  const inv = Number(invocationNum || 0);

  if (Number.isFinite(tokens) && tokens > 0 && contextWindow > 0) {
    const prevMax = Number(state.lastMaxTokens || 0);
    // Compaction detection: significant >50% drop in input_tokens
    if (prevMax > 0 && tokens < prevMax * 0.5) {
      state.noteLevel = 0;
      state.lastMaxTokens = tokens;
      state.lastNoteAt = now;
      return {
        triggered: true,
        mode: "compaction",
        level: 0,
        pct: Math.round((tokens / contextWindow) * 100),
        message:
          "【dsh-memory · 压缩后笔记提醒】检测到上下文已发生压缩重置；如有未沉淀的决策、用户原话、未解问题或精确字面量，请立刻用 memory_note 补记。",
      };
    }

    state.lastMaxTokens = Math.max(prevMax, tokens);
    const ratio = tokens / contextWindow;
    const lvl = Math.floor(ratio / NOTE_REMIND_STEP);
    const curLevel = Number(state.noteLevel || 0);
    const lastAt = Number(state.lastNoteAt || 0);

    if (lvl >= 1 && lvl > curLevel && now - lastAt >= NOTE_REMIND_COOLDOWN_MS) {
      state.noteLevel = lvl;
      state.lastNoteAt = now;
      const pct = Math.round(ratio * 100);
      return {
        triggered: true,
        mode: "tokens",
        level: lvl,
        pct,
        message: `【dsh-memory · 会话笔记提醒】当前上下文占用约 ${pct}%（第 ${lvl} 档），如有重要决策、用户原话、未解问题或精确字面量（路径/命令/ID），请顺手用 memory_note 记一笔。`,
      };
    }
    return null;
  }

  // Fallback when input_tokens is unavailable: every 15 invocations
  if (
    Number.isFinite(inv) &&
    inv > 0 &&
    inv % 15 === 0 &&
    Number(state.lastNoteRemindInv || 0) !== inv
  ) {
    state.lastNoteRemindInv = inv;
    state.lastNoteAt = now;
    return {
      triggered: true,
      mode: "turns",
      level: Math.floor(inv / 15),
      pct: null,
      message:
        "【dsh-memory · 会话笔记轻提醒】本会话已连续推进较多轮，如有重要决策、用户原话、未解问题或精确字面量（路径/命令/ID），请顺手用 memory_note 记一笔。",
    };
  }

  return null;
}
