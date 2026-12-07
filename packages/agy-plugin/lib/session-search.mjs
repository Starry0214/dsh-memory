import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const DEFAULT_LIMIT = 20;
export const DSH_CLI_MAX_CHARS = 12000;

export function capDshOutput(text, maxChars = DSH_CLI_MAX_CHARS) {
  const s = String(text == null ? "" : text).trim();
  if (s.length <= maxChars) return s;
  return (
    s.slice(0, maxChars) +
    `\n\n[注：DSH 输出已超 ${maxChars} 字上限，已截断；请调小 limit 或使用精确检索条件]`
  );
}

function listAgyTranscriptFiles(agyBrainRoot) {
  const out = [];
  if (!agyBrainRoot || !fs.existsSync(agyBrainRoot)) return out;
  let dirs;
  try {
    dirs = fs.readdirSync(agyBrainRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const tp = path.join(agyBrainRoot, d.name, ".system_generated", "logs", "transcript.jsonl");
    try {
      const st = fs.statSync(tp);
      if (st.isFile() && st.size > 0) {
        out.push({ sid: d.name, sid8: d.name.slice(0, 8).toLowerCase(), file: tp, mtimeMs: st.mtimeMs, size: st.size });
      }
    } catch {
      // ignore missing transcript
    }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

function readTranscriptEntries(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const lines = raw.split(/\r?\n/);
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      entries.push({ lineNo: i + 1, ...obj });
    } catch {
      // skip malformed line
    }
  }
  return entries;
}

function extractContentText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          return item.text || item.content || JSON.stringify(item);
        }
        return String(item ?? "");
      })
      .filter(Boolean)
      .join("\n");
  }
  if (content && typeof content === "object") {
    if (typeof content.text === "string") return content.text;
    return JSON.stringify(content);
  }
  return "";
}

export function entryText(e) {
  if (!e || typeof e !== "object") return "";
  const parts = [];

  const contentTxt = extractContentText(e.content);
  if (contentTxt) parts.push(contentTxt);

  if (typeof e.thinking === "string" && e.thinking.trim()) {
    parts.push(e.thinking.trim());
  }

  if (Array.isArray(e.tool_calls)) {
    for (const tc of e.tool_calls) {
      if (!tc) continue;
      const name = tc.name || tc.tool_name || "";
      const args = tc.args ?? tc.input ?? tc.arguments ?? "";
      const argsStr = typeof args === "object" ? JSON.stringify(args) : String(args || "");
      parts.push(`[tool_call:${name}]${argsStr ? " " + argsStr : ""}`.trim());
    }
  } else if (e.tool_call && typeof e.tool_call === "object") {
    const name = e.tool_call.name || e.tool_call.tool_name || "";
    const args = e.tool_call.args ?? e.tool_call.input ?? e.tool_call.arguments ?? "";
    const argsStr = typeof args === "object" ? JSON.stringify(args) : String(args || "");
    parts.push(`[tool_call:${name}]${argsStr ? " " + argsStr : ""}`.trim());
  }

  if (typeof e.tool_name === "string" && e.tool_name.trim()) {
    const args = e.tool_input ?? e.args ?? e.arguments ?? "";
    const argsStr = typeof args === "object" ? JSON.stringify(args) : String(args || "");
    parts.push(`[tool:${e.tool_name}]${argsStr ? " " + argsStr : ""}`.trim());
  }

  const toolRes =
    e.tool_result ??
    e.tool_response ??
    (e.type === "TOOL_RESULT" || e.type === "TOOL_RESPONSE" || e.type === "GENERIC"
      ? e.result ?? e.output
      : null);
  if (toolRes != null && toolRes !== "") {
    const resStr = typeof toolRes === "object" ? JSON.stringify(toolRes) : String(toolRes);
    if (resStr && !parts.includes(resStr)) parts.push(`[tool_result] ${resStr}`);
  }

  return parts.join("\n");
}

function readFullTranscriptLines(fullFile, lineNos) {
  const map = new Map();
  try {
    const wantLines = new Set(lineNos.map((n) => Number(n)));
    if (!wantLines.size || !fs.existsSync(fullFile)) return map;
    const raw = fs.readFileSync(fullFile, "utf8");
    const lines = raw.split(/\r?\n/);
    for (const n of wantLines) {
      if (n >= 1 && n <= lines.length) {
        const line = lines[n - 1].trim();
        if (line) {
          try {
            map.set(n, JSON.parse(line));
          } catch {}
        }
      }
    }
  } catch {}
  return map;
}

function inDateRange(isoStr, since, until) {
  if (!since && !until) return true;
  const day = String(isoStr || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  if (since && day < since) return false;
  if (until && day > until) return false;
  return true;
}

function buildMatcher(query, { cs = false, re = false } = {}) {
  const q = String(query || "");
  if (!q) return null;
  if (re) {
    return new RegExp(q, cs ? "" : "i");
  }
  const needle = cs ? q : q.toLowerCase();
  return {
    test(text) {
      const hay = cs ? String(text) : String(text).toLowerCase();
      return hay.includes(needle);
    },
  };
}

function searchAgyTranscripts({ agyBrainRoot, query, sid, since, until, limit = DEFAULT_LIMIT, cs = false, re = false }) {
  const files = listAgyTranscriptFiles(agyBrainRoot);
  const matcher = buildMatcher(query, { cs, re });
  if (!matcher) return { ok: true, rows: [], total: 0 };
  const sidPrefix = sid ? String(sid).toLowerCase() : "";
  const rows = [];
  let total = 0;

  for (const f of files) {
    if (sidPrefix && !f.sid.toLowerCase().startsWith(sidPrefix)) continue;
    const entries = readTranscriptEntries(f.file);
    for (const e of entries) {
      if (!inDateRange(e.created_at, since, until)) continue;
      const txt = entryText(e);
      if (!txt || !matcher.test(txt)) continue;
      total += 1;
      if (rows.length < limit) {
        const idx = cs
          ? txt.indexOf(query)
          : !re
            ? txt.toLowerCase().indexOf(query.toLowerCase())
            : txt.search(matcher);
        const start = Math.max(0, (idx >= 0 ? idx : 0) - 60);
        const snippet = txt.slice(start, start + 220).replace(/\s+/g, " ").trim();
        rows.push({
          host: "agy",
          sid: f.sid,
          sid8: f.sid8,
          step: e.step_index ?? e.lineNo,
          source: e.source || "",
          type: e.type || "",
          createdAt: e.created_at || "",
          snippet,
        });
      }
    }
  }
  return { ok: true, rows, total };
}

function showAgyTranscript({ agyBrainRoot, sid, step = 0, window = 3 }) {
  if (!sid) return { ok: false, message: "show 模式需要提供 sid（前缀或完整 UUID）" };
  const sidPrefix = String(sid).toLowerCase();
  const hit = listAgyTranscriptFiles(agyBrainRoot).find((f) => f.sid.toLowerCase().startsWith(sidPrefix));
  if (!hit) return { ok: false, message: `未找到匹配 sid=${sid} 的 AGY 会话日志` };

  const entries = readTranscriptEntries(hit.file);
  const targetIdx = entries.findIndex((e) => Number(e.step_index) === Number(step) || e.lineNo === Number(step));
  const center = targetIdx >= 0 ? targetIdx : 0;
  const lo = Math.max(0, center - window);
  const hi = Math.min(entries.length, center + window + 1);
  const sliceEntries = entries.slice(lo, hi);

  const hasTruncated = sliceEntries.some(
    (e) => Array.isArray(e.truncated_fields) && e.truncated_fields.length > 0
  );

  let fullMap = null;
  if (hasTruncated) {
    const fullFile = path.join(path.dirname(hit.file), "transcript_full.jsonl");
    if (fs.existsSync(fullFile)) {
      fullMap = readFullTranscriptLines(
        fullFile,
        sliceEntries
          .filter((e) => Array.isArray(e.truncated_fields) && e.truncated_fields.length > 0)
          .map((e) => e.lineNo)
      );
    }
  }

  const slice = sliceEntries.map((e) => {
    let resolved = e;
    if (fullMap && fullMap.has(e.lineNo)) {
      resolved = { ...e, ...fullMap.get(e.lineNo) };
    }
    return {
      step: resolved.step_index ?? resolved.lineNo,
      source: resolved.source || "",
      type: resolved.type || "",
      createdAt: resolved.created_at || "",
      content: entryText(resolved).slice(0, 1200),
    };
  });
  return { ok: true, host: "agy", sid: hit.sid, items: slice };
}

function listAgySessions({ agyBrainRoot, since, until, limit = DEFAULT_LIMIT }) {
  const files = listAgyTranscriptFiles(agyBrainRoot);
  const rows = [];
  for (const f of files) {
    if (rows.length >= limit) break;
    const entries = readTranscriptEntries(f.file);
    const firstUser = entries.find((e) => e.source === "USER_EXPLICIT" || e.type === "USER_INPUT");
    const lastEntry = entries[entries.length - 1];
    const ts = (firstUser && firstUser.created_at) || (lastEntry && lastEntry.created_at) || new Date(f.mtimeMs).toISOString();
    if (!inDateRange(ts, since, until)) continue;
    rows.push({
      host: "agy",
      sid: f.sid,
      sid8: f.sid8,
      steps: entries.length,
      sizeKB: Math.round(f.size / 1024),
      createdAt: ts,
      firstUser: firstUser ? String(firstUser.content || "").replace(/\s+/g, " ").slice(0, 140) : "",
    });
  }
  return { ok: true, rows };
}

function runDshCli(cliPath, args, dshHome) {
  if (!cliPath || !fs.existsSync(cliPath)) {
    return { ok: false, skipped: true, reason: "DSH session-search.mjs CLI not found" };
  }
  try {
    const out = execFileSync(process.execPath, [cliPath, ...args, "--ds-home", dshHome], {
      encoding: "utf8",
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return { ok: true, output: capDshOutput(out) };
  } catch (err) {
    const stdout = err && err.stdout ? String(err.stdout) : "";
    const stderr = err && err.stderr ? String(err.stderr) : "";
    return {
      ok: false,
      code: err && err.status,
      output: capDshOutput(stdout),
      reason: (stderr || (err && err.message) || "DSH CLI failed").trim(),
    };
  }
}

export function runUnifiedSessionSearch(paths, params = {}) {
  const action = String(params.action || "search").toLowerCase();
  const source = String(params.source || "all").toLowerCase();
  const limit = Math.max(1, Math.min(50, Number(params.limit || 15) || 15));
  const wantAgy = source === "all" || source === "agy";
  const wantDsh = source === "all" || source === "dsh" || source === "logs" || source === "units";

  const sections = [];

  if (action === "list") {
    if (wantAgy) {
      const r = listAgySessions({ agyBrainRoot: paths.agyBrainRoot, since: params.since, until: params.until, limit });
      const lines = r.rows.map(
        (x) => `- [AGY] sid8=${x.sid8} (${x.sid}) · ${x.createdAt.slice(0, 19)} · ${x.steps}步/${x.sizeKB}KB · ${x.firstUser || "(无用户输入)"}`
      );
      sections.push(`【AGY 会话列表 (${r.rows.length})】\n${lines.join("\n") || "（无匹配）"}`);
    }
    if (wantDsh) {
      const cliArgs = ["--list", "--limit", String(limit)];
      if (params.since) cliArgs.push("--since", String(params.since));
      if (params.until) cliArgs.push("--until", String(params.until));
      const d = runDshCli(paths.dshSessionSearchCli, cliArgs, paths.dshHome);
      if (d.ok) sections.push(`【DSH 会话列表】\n${capDshOutput(d.output.trim())}`);
      else if (!d.skipped) sections.push(`【DSH 会话列表（跳过：${d.reason}）】`);
    }
    return sections.join("\n\n") || "（无会话记录）";
  }

  if (action === "show") {
    if (!params.sid) return "错误：action=show 时必须提供 sid。";
    const agyRes = wantAgy
      ? showAgyTranscript({ agyBrainRoot: paths.agyBrainRoot, sid: params.sid, step: params.step ?? params.frame ?? 0 })
      : { ok: false };
    if (agyRes.ok) {
      const body = agyRes.items
        .map((it) => `--- step ${it.step} [${it.source}/${it.type}] ${it.createdAt} ---\n${it.content}`)
        .join("\n\n");
      return `【AGY 会话回看 sid=${agyRes.sid}】\n${body}`;
    }
    if (wantDsh && params.frame != null) {
      const cliArgs = ["--show", String(params.sid), "--frame", String(params.frame)];
      if (source === "units" || source === "logs") cliArgs.push("--source", source);
      const d = runDshCli(paths.dshSessionSearchCli, cliArgs, paths.dshHome);
      if (d.ok) return capDshOutput(`【DSH 会话回看】\n${d.output.trim()}`);
      return `回看失败：${d.reason || agyRes.message || "未找到"}`;
    }
    return agyRes.message || "未找到对应会话或缺少 --frame 参数。";
  }

  // Default: action === "search"
  const query = String(params.query || "").trim();
  if (!query) return "错误：search 模式必须提供 query。";

  if (wantAgy) {
    const agyRes = searchAgyTranscripts({
      agyBrainRoot: paths.agyBrainRoot,
      query,
      sid: params.sid,
      since: params.since,
      until: params.until,
      limit,
      cs: Boolean(params.cs),
      re: Boolean(params.re),
    });
    const lines = agyRes.rows.map(
      (r) => `- [AGY sid8=${r.sid8} step=${r.step}] (${r.source}/${r.type} ${r.createdAt.slice(0, 16)}) ${r.snippet}`
    );
    sections.push(
      `【AGY 原始会话检索「${query}」：命中 ${agyRes.total} 条，显示 ${agyRes.rows.length} 条】\n${lines.join("\n") || "（0 命中）"}`
    );
  }

  if (wantDsh) {
    const cliArgs = [query, "--limit", String(limit)];
    if (params.since) cliArgs.push("--since", String(params.since));
    if (params.until) cliArgs.push("--until", String(params.until));
    if (params.sid) cliArgs.push("--sid", String(params.sid));
    if (params.cs) cliArgs.push("--cs");
    if (params.re) cliArgs.push("--re");
    if (source === "units" || source === "logs") cliArgs.push("--source", source);
    const d = runDshCli(paths.dshSessionSearchCli, cliArgs, paths.dshHome);
    if (d.ok) sections.push(`【DSH 原始会话检索】\n${capDshOutput(d.output.trim())}`);
    else if (!d.skipped) sections.push(`【DSH 原始会话检索（${d.reason}）】\n${capDshOutput(d.output || "")}`.trim());
  }

  return sections.join("\n\n") || "（0 命中）";
}
