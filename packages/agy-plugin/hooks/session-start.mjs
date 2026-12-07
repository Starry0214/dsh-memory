import fs from "node:fs";
import path from "node:path";
import { resolvePaths, readMemoryConfig, readStdinUtf8, isMainModule } from "../lib/config.mjs";
import { openSharedStore } from "../lib/store.mjs";
import { topicDbRegistrySlice, latestCheckpointSlice, noteUnrefinedStats } from "../lib/search-bm25.mjs";
import { matchProjectByCwd, loadProjectSlice } from "../lib/project-match.mjs";
import { recordInjectionMetric } from "../lib/metrics.mjs";
import * as p25Topics from "../lib/p25-topics.mjs";

const GLOBAL_BUDGET_CHARS = 3000;
const INDEX_BUDGET_CHARS = 2000;

function oneLine(s) {
  return String(s == null ? "" : s).replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
}

function stripTimestampLines(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .filter((l) => !/^\s*(?:<!--.*(?:updated|timestamp|最后更新).*-->|>?\s*最后更新[:：].*)\s*$/i.test(l))
    .join("\n")
    .trim();
}

function sliceLines(lines, budget) {
  if (!Array.isArray(lines) || !lines.length || budget <= 0) return { kept: [], used: 0, truncated: lines?.length > 0 };
  const kept = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const addLen = kept.length === 0 ? line.length : line.length + 1;
    if (used + addLen > budget) {
      return { kept, used, truncated: true };
    }
    kept.push(line);
    used += addLen;
  }
  return { kept, used, truncated: false };
}

/**
 * Section- and line-aware truncation (matches DSH sectionAwareSlice without mid-line slicing).
 */
export function sectionAwareSlice(text, maxChars, fileLabel = "memory") {
  const normalized = String(text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!normalized) return "";
  if (normalized.length <= maxChars) return normalized;

  const notice = `[注：原文 ${normalized.length} 字符，已按注入预算截断；完整内容用 memory_search 查 ${fileLabel}]`;
  const budget = Math.max(0, maxChars - notice.length - 1);
  if (budget <= 0) return notice.slice(0, maxChars);

  const lines = normalized.split("\n");
  const preamble = [];
  const sections = [];
  let current = null;
  for (const line of lines) {
    if (line.startsWith("## ")) {
      if (current) sections.push(current);
      current = { header: line, body: [] };
    } else if (current) {
      current.body.push(line);
    } else {
      preamble.push(line);
    }
  }
  if (current) sections.push(current);

  // No ## sections: pure line-boundary truncation
  if (sections.length === 0) {
    const { kept } = sliceLines(preamble, budget);
    return kept.length ? `${kept.join("\n")}\n${notice}` : notice;
  }

  // Reserve space for all section headers first
  const headerLines = sections.map((s) => s.header);
  const headersTotal = headerLines.join("\n").length;
  if (headersTotal > budget) {
    const { kept } = sliceLines(headerLines, budget);
    return kept.length ? `${kept.join("\n")}\n${notice}` : notice;
  }

  const preambleBudget = Math.max(0, budget - headersTotal - (preamble.length ? 1 : 0));
  const preRes = sliceLines(preamble, preambleBudget);
  const skeletonLen =
    (preRes.kept.length ? preRes.kept.join("\n").length + 1 : 0) + headersTotal;
  const remaining = Math.max(0, budget - skeletonLen);

  // Water-filling allocation across sections by body length so short sections don't waste budget
  const secNeeds = sections.map((s, idx) => ({
    idx,
    bodyLen: s.body.join("\n").length,
  }));
  const sorted = secNeeds.slice().sort((a, b) => a.bodyLen - b.bodyLen);
  const allocs = new Array(sections.length).fill(0);
  let rem = remaining;
  for (let i = 0; i < sorted.length; i++) {
    const left = sorted.length - i;
    const share = Math.floor(rem / left);
    const give = Math.min(sorted[i].bodyLen, share);
    allocs[sorted[i].idx] = give;
    rem -= give;
  }

  const out = [...preRes.kept];
  if (preRes.truncated && preRes.kept.length) {
    out.push("…(导语截断)");
  }
  const secTruncMarker = "…(章节截断)";
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    out.push(sec.header);
    const bodyText = sec.body.join("\n");
    const alloc = allocs[i];
    if (bodyText.length <= alloc) {
      if (bodyText) out.push(bodyText);
    } else if (alloc > secTruncMarker.length + 1) {
      const { kept } = sliceLines(sec.body, alloc - secTruncMarker.length - 1);
      if (kept.length) out.push(kept.join("\n"));
      out.push(secTruncMarker);
    } else {
      out.push(secTruncMarker);
    }
  }
  out.push(notice);
  return out.join("\n");
}

function readCappedFile(filePath, maxChars, fileLabel) {
  try {
    if (!fs.existsSync(filePath)) return "";
    const txt = stripTimestampLines(fs.readFileSync(filePath, "utf8"));
    if (!txt) return "";
    return sectionAwareSlice(txt, maxChars, fileLabel);
  } catch {
    return "";
  }
}

/**
 * Build a 1-line read-only pending summary listing up to 3 oldest draft/needs_review topics.
 * Pure calculation over store.topics() snapshot — NEVER calls lifecycleTick() or mutates DB.
 */
export function buildPendingSummaryLine(rows, maxList = 3) {
  if (!Array.isArray(rows) || !rows.length) return "";
  const pending = rows.filter(
    (t) => t && !t.mergedInto && (t.state === "draft" || t.state === "needs_review")
  );
  if (!pending.length) return "";
  const tsOf = (t) => {
    const v = t.stateSince ?? t.createdAt ?? t.updatedAt ?? 0;
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  pending.sort((a, b) => tsOf(a) - tsOf(b) || String(a.id || "").localeCompare(String(b.id || "")));
  const shown = pending.slice(0, Math.max(1, maxList));
  const hidden = pending.length - shown.length;
  const list = shown.map((t) => `${t.id}[${t.state}]「${oneLine(t.name)}」`).join("；");
  const tail = hidden > 0 ? ` 等 ${hidden} 条` : "";
  return oneLine(
    `【dsh-memory · 待归类主题】共 ${pending.length} 条（draft/needs_review），最旧前 ${shown.length} 条：${list}${tail}`
  );
}

export async function runSessionStart(input, overrides = {}) {
  try {
    const paths = resolvePaths(overrides);
    const cfg = readMemoryConfig(paths.memoryRoot);
    const convId = String((input && input.conversationId) || "");
    const cwd = String((input && (input.cwd || (Array.isArray(input.workspacePaths) && input.workspacePaths[0]))) || "");
    const currentSid8 = p25Topics.sid8Of(convId);

    // Prefix-cache stability: stable files first (global.md, index.md), dynamic DB blocks last
    const blocks = [];
    const globalTxt = readCappedFile(path.join(paths.memoryRoot, "global.md"), GLOBAL_BUDGET_CHARS, "global.md");
    const indexTxt = readCappedFile(path.join(paths.memoryRoot, "index.md"), INDEX_BUDGET_CHARS, "index.md");
    if (globalTxt) blocks.push(`【全局稳定记忆（global.md）】\n${globalTxt}`);
    if (indexTxt) blocks.push(`【记忆索引（index.md）】\n${indexTxt}`);
    if (globalTxt || indexTxt) {
      blocks.push(
        "【dsh-memory · 稳定层说明】以上为跨会话持久记忆（稳定层，自动注入）。若会话历史中存在早期版本的同段注入且内容有冲突，以本段为准——稳定层可能已更新；更具体细节请调用 memory_search。"
      );
    }

    let projectHit = false;
    let checkpointHit = false;
    const mp = cwd ? matchProjectByCwd(cwd, paths.memoryRoot) : { hits: [], staleHits: [] };
    const matchedProj = (mp.hits && mp.hits[0]) || (mp.staleHits && mp.staleHits[0]) || null;
    const projKey = matchedProj ? String(matchedProj.key || "") : "";
    const projAliases = matchedProj && Array.isArray(matchedProj.aliases) ? matchedProj.aliases : [];

    if (cfg.memoryTopicDbEnabled && fs.existsSync(paths.dbPath)) {
      let ctx = null;
      try {
        ctx = await openSharedStore(paths, { createIfMissing: false });
        const reg = topicDbRegistrySlice(ctx.store, { maxChars: 1500, limit: 12 });
        if (reg) blocks.push(reg);

        if (matchedProj) {
          const projSlice = loadProjectSlice(ctx.store, matchedProj, paths.memoryRoot, sectionAwareSlice, 2000);
          if (projSlice) {
            const extra = mp.hits.length > 1 ? `（另有 ${mp.hits.length - 1} 个关联项目目录）` : "";
            blocks.push(`【项目记忆（${matchedProj.display || matchedProj.key}）】${extra}\n${projSlice}`);
            projectHit = true;
          }
        }

        const cp = latestCheckpointSlice(ctx.store, cwd, { currentSid8, maxChars: 3200, projKey, projAliases });
        if (cp) {
          blocks.push(cp);
          checkpointHit = true;
        }

        const rows = ctx.store.topics() || [];
        const reviewCnt = rows.filter((t) => t && t.state === "needs_review").length;
        const noteStats = noteUnrefinedStats(ctx.store, rows);
        if (reviewCnt > 0 || noteStats.sentences > 0) {
          blocks.push(
            `【dsh-memory · 库状态提示】待裁决(needs_review) ${reviewCnt} 个；未提炼会话笔记 ${noteStats.sentences} 句（共 ${noteStats.topics} 个笔记主题，由 Dream 整合提炼）。`
          );
        }

        const pendingLine = buildPendingSummaryLine(rows, 3);
        if (pendingLine) blocks.push(pendingLine);
      } finally {
        if (ctx) ctx.close();
      }
    } else if (matchedProj) {
      const projSlice = loadProjectSlice(null, matchedProj, paths.memoryRoot, sectionAwareSlice, 2000);
      if (projSlice) {
        blocks.push(`【项目记忆（${matchedProj.display || matchedProj.key}）】\n${projSlice}`);
        projectHit = true;
      }
    }

    if (blocks.length) {
      recordInjectionMetric(paths.pluginData, { projectHit, checkpointHit });
    }

    if (!blocks.length) return {};
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: blocks.join("\n\n"),
          },
        },
      ],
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
  const out = await runSessionStart(input);
  process.stdout.write(JSON.stringify(out));
}
