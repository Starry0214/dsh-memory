import os from "node:os";
import path from "node:path";
import * as p25Topics from "./p25-topics.mjs";
import { stripMemoryLineDecorations } from "./render.mjs";

export function portablePath(p) {
  return String(p || "").replace(/\\/g, "/");
}

export const NOTE_TOPIC_PREFIX_RE = /^笔记·/;
export const NOTE_POINTER_RE = /^\d{4}-\d{2}-\d{2}\s+已提炼\s+\d+\s*句/;
export const INDEX_TOPIC_NAME_RE = /(精确)?字面量索引|记忆索引/;

export const PROJECT_CHAR_HARD = 9000;
export const DETAIL_TOPIC_CHAR_LIMIT = 40000;
export const INDEX_TOPIC_CHAR_LIMIT = 200000;

export const DAILY_MEMORY_DOMAIN_NAME = p25Topics.D8_DOMAIN_NAME || "日记忆（按天流水）";
export const DAILY_MEMORY_CP_LINE = p25Topics.LEGACY_LINE_NAME || "会话检查点";
export const DAILY_MEMORY_CP_LINE_PREFIX = p25Topics.LINE_PREFIX || "会话检查点·";
export const DAILY_MEMORY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const TOPIC_STATE_LABEL = Object.freeze({
  draft: "draft(待转正)",
  active: "active",
  dormant: "dormant(休眠)",
  archived: "archived(已归档)",
  needs_review: "needs_review(待裁决)",
});

export function isNoteTopicName(name) {
  return NOTE_TOPIC_PREFIX_RE.test(String(name == null ? "" : name));
}

export function isNotePointerText(text) {
  return NOTE_POINTER_RE.test(String(text == null ? "" : text).trim());
}

export function isDailyMemoryTopicName(name) {
  const n = String(name == null ? "" : name).trim();
  if (!n) return false;
  if (n === DAILY_MEMORY_DOMAIN_NAME) return true;
  if (n === DAILY_MEMORY_CP_LINE) return true;
  if (n.indexOf(DAILY_MEMORY_CP_LINE_PREFIX) === 0) return true;
  if (DAILY_MEMORY_DATE_RE.test(n)) return true;
  return false;
}

export function isRenameProtectedTopicName(name) {
  const n = String(name == null ? "" : name).trim();
  if (!n) return false;
  if (isNoteTopicName(n)) return true;
  if (p25Topics.isSessionTopicName(n)) return true;
  if (n.indexOf("会话检查点") === 0) return true;
  if (n === DAILY_MEMORY_DOMAIN_NAME) return true;
  if (/^\d{4}-\d{2}-\d{2}(?:\s*[·・].*)?$/.test(n)) return true;
  if (INDEX_TOPIC_NAME_RE.test(n)) return true;
  return false;
}

export function isDailyMemoryTopic(store, ref, rowsOpt) {
  try {
    if (!store || typeof store.topics !== "function") return { readonly: false };
    const r = String(ref == null ? "" : ref).trim();
    if (!r) return { readonly: false };
    const rows = Array.isArray(rowsOpt) ? rowsOpt : store.topics();
    if (!Array.isArray(rows)) return { readonly: false };

    let hit = null;
    try {
      if (typeof store.resolveTopic === "function") {
        const rr = store.resolveTopic(r, { create: false });
        if (rr && rr.id) hit = rows.find((t) => t && String(t.id) === String(rr.id)) || null;
      }
    } catch {
      hit = null;
    }
    if (!hit) hit = rows.find((t) => t && (String(t.id) === r || String(t.name) === r)) || null;
    if (!hit) return { readonly: false };

    const nm = String(hit.name || "");
    if (isDailyMemoryTopicName(nm)) {
      return { readonly: true, how: "name", topicId: String(hit.id), topicName: nm };
    }

    const byId = new Map(rows.map((t) => [String(t && t.id), t]));
    let cur = hit;
    for (let depth = 0; depth < 6; depth++) {
      if (!cur || !cur.parentId) break;
      const p = byId.get(String(cur.parentId));
      if (!p) break;
      const pnm = String(p.name || "");
      if (isDailyMemoryTopicName(pnm)) {
        return { readonly: true, how: "parent", topicId: String(hit.id), topicName: nm, parent: pnm };
      }
      cur = p;
    }
    return { readonly: false };
  } catch {
    return { readonly: false };
  }
}

export function p25SessionTopicWriteGuard(store, topicRef, rowsOpt) {
  try {
    if (!store || typeof store.topics !== "function") return { blocked: false };
    const ref = String(topicRef == null ? "" : topicRef).trim();
    if (!ref) return { blocked: false };
    const rows = Array.isArray(rowsOpt) ? rowsOpt : store.topics();
    if (!Array.isArray(rows)) return { blocked: false };

    let hit = null;
    try {
      if (typeof store.resolveTopic === "function") {
        const rr = store.resolveTopic(ref, { create: false });
        if (rr && rr.id) hit = rows.find((t) => t && String(t.id) === String(rr.id)) || null;
      }
    } catch {
      hit = null;
    }
    if (!hit) hit = rows.find((t) => t && (String(t.id) === ref || String(t.name) === ref)) || null;
    if (!hit) return { blocked: false };

    const parsed = p25Topics.parseSessionTopicName(String(hit.name || ""));
    if (!parsed) return { blocked: false };

    const wantLine = p25Topics.lineName(parsed.wsKey);
    const parent = hit.parentId ? rows.find((t) => t && String(t.id) === String(hit.parentId)) : null;
    if (!parent || String(parent.name || "") !== wantLine) {
      return { blocked: false };
    }
    return {
      blocked: true,
      topicId: String(hit.id),
      topicName: String(hit.name || ""),
      message: `「${hit.name}」（${hit.id}）是 P2.5 插件专用会话检查点主题（恒 1 句），只读、不能改写（写入由插件负责）。`,
    };
  } catch {
    return { blocked: false };
  }
}

export function stripSrcTag(s) {
  return stripMemoryLineDecorations(s);
}

export function tierLimitForTopic(store, topic) {
  let lv = "";
  try {
    lv = store.levelOf(topic.id) || "";
  } catch {
    lv = "";
  }
  const isIndex = INDEX_TOPIC_NAME_RE.test(String(topic.name || ""));
  const tier = isIndex ? "index" : lv === "detail" ? "detail" : "main";
  const limit =
    tier === "index" ? INDEX_TOPIC_CHAR_LIMIT : tier === "detail" ? DETAIL_TOPIC_CHAR_LIMIT : PROJECT_CHAR_HARD;
  return { level: lv, tier, limit };
}

// ---------------------------------------------------------------------------
// File / Command Path Guards (for PreToolUse Hook)
// ---------------------------------------------------------------------------

function extractCandidatePaths(args) {
  const a = args && typeof args === "object" ? args : {};
  const keys = [
    "Path", "path", "TargetFile", "targetFile", "AbsolutePath", "absolutePath",
    "SearchPath", "searchPath", "SearchDirectory", "searchDirectory",
    "Directory", "directory", "dir", "File", "Destination", "destination", "dest",
    "file", "file_path", "filePath", "filename", "target", "pattern", "glob",
  ];
  const out = [];
  for (const k of keys) {
    if (typeof a[k] === "string" && a[k].trim()) out.push(a[k].trim());
  }
  return out;
}

function stripExtendedWinPrefix(p) {
  return String(p || "").replace(/^(?:\/\/\?\/|\\\\\?\\)/, "");
}

function resolveWithHome(rawNorm) {
  if (rawNorm === "~" || rawNorm.startsWith("~/")) {
    return portablePath(path.join(os.homedir(), rawNorm.slice(2)));
  }
  return rawNorm;
}

export function normalizeMemoryRel(rawPath, memoryRoot, cwd = "") {
  const mrResolved = portablePath(path.resolve(stripExtendedWinPrefix(memoryRoot))).replace(/\/+$/, "");
  const mrLower = mrResolved.toLowerCase() + "/";

  let raw = portablePath(stripExtendedWinPrefix(String(rawPath || "").trim()));
  if (!raw) return null;
  raw = resolveWithHome(raw);

  // Convert MSYS / Git Bash drive path `/c/Users/...` -> `c:/Users/...` when on Windows
  if (/^\/[A-Za-z]\//.test(raw) && /^[A-Za-z]:\//.test(mrResolved)) {
    raw = `${raw[1]}:${raw.slice(2)}`;
  }

  // Absolute path check (case-insensitive on Windows drive letters and folder names)
  if (/^[A-Za-z]:\//.test(raw) || raw.startsWith("/") || raw.startsWith("//")) {
    const resolved = portablePath(path.resolve(raw));
    const resolvedLower = resolved.toLowerCase();
    if (resolvedLower + "/" === mrLower || resolvedLower === mrResolved.toLowerCase()) return "";
    if (resolvedLower.startsWith(mrLower)) {
      return resolved.slice(mrLower.length).replace(/^\.\//, "");
    }
    return null;
  }

  // Drive-relative e:projects/a.md -> treat drive-relative prefix carefully
  if (/^[A-Za-z]:[^/]/.test(raw)) {
    const resolved = portablePath(path.resolve(raw));
    const resolvedLower = resolved.toLowerCase();
    if (resolvedLower.startsWith(mrLower)) {
      return resolved.slice(mrLower.length).replace(/^\.\//, "");
    }
  }

  // If caller provided a cwd, check whether cwd + raw resolves inside memoryRoot
  if (cwd) {
    const resolvedFromCwd = portablePath(path.resolve(stripExtendedWinPrefix(cwd), raw));
    const resolvedLower = resolvedFromCwd.toLowerCase();
    if (resolvedLower + "/" === mrLower || resolvedLower === mrResolved.toLowerCase()) return "";
    if (resolvedLower.startsWith(mrLower)) {
      return resolvedFromCwd.slice(mrLower.length).replace(/^\.\//, "");
    }
  }

  // Relative path normalization (collapse ./, //, and a/../b)
  const normRel = path.posix.normalize(raw).replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!normRel || normRel === "." || normRel.startsWith("..")) return null;

  if (/^\.dsh\/memory(\/|$)/i.test(normRel)) {
    return normRel.replace(/^\.dsh\/memory\/?/i, "");
  }
  if (/^memory(\/|$)/i.test(normRel)) {
    return normRel.replace(/^memory\/?/i, "");
  }
  if (/^(projects|knowledge|sessions|tools|_export|\.memtopic)(\/|$)/i.test(normRel)) {
    return normRel;
  }
  return null;
}

const READ_TOOL_NAMES = new Set([
  "read", "read_file", "view_file", "grep", "grep_search", "glob", "find_by_name", "list_dir",
]);

const WRITE_TOOL_NAMES = new Set([
  "write", "write_file", "write_to_file", "edit", "edit_file",
  "replace_file_content", "multi_replace_file_content", "apply_patch",
]);

/**
 * Intercept read_file/view_file/grep_search/find_by_name on export views (projects|knowledge)
 * when memoryTopicDbEnabled=true. Allows global.md, index.md, AGENTS.md, _export/**, sessions/**, tools/**.
 */
export function exportViewReadBlock(toolName, args, memoryRoot, dbEnabled = true) {
  if (!dbEnabled) return null;
  const tool = String(toolName || "").toLowerCase();
  if (!READ_TOOL_NAMES.has(tool)) return null;

  for (const cand of extractCandidatePaths(args)) {
    const rel = normalizeMemoryRel(cand, memoryRoot);
    if (rel == null) continue;
    const isFileRead = tool === "read" || tool === "read_file" || tool === "view_file";
    if (isFileRead) {
      if (/^(projects|knowledge)\/.+\.md$/i.test(rel)) return { path: rel };
    } else {
      if (/^(projects|knowledge)(\/|$)/i.test(rel)) return { path: rel };
    }
  }
  return null;
}

/**
 * Intercept direct write/edit to .memtopic/** or export-view directories ({projects,knowledge,sessions,tools,_export}/**),
 * plus destructive run_command attempts against mem.db.
 * Allows manual stable layer: global.md, index.md.
 */
export function memoryWriteFileBlock(toolName, args, memoryRoot, dbEnabled = true) {
  const tool = String(toolName || "").toLowerCase();

  if (WRITE_TOOL_NAMES.has(tool)) {
    for (const cand of extractCandidatePaths(args)) {
      const rel = normalizeMemoryRel(cand, memoryRoot);
      if (rel == null) continue;
      if (/^\.memtopic(\/|$)/i.test(rel)) {
        return {
          code: "MEMDB_DIRECT_WRITE_DENIED",
          path: rel,
          reason: `禁止直接修改主题库底层文件「${rel}」；请通过 memory_note 或授权后的记忆工具写入。`,
        };
      }
      if (dbEnabled && /^(projects|knowledge|sessions|tools|_export)(\/|$)/i.test(rel)) {
        return {
          code: "EXPORT_VIEW_READONLY",
          path: rel,
          reason: `「${rel}」是导出视图（真源在主题库），禁止直接写入/编辑；请使用 memory_note（或 Dream 模式下使用 memory_dream_patch 按 topic 写入）。仅 global.md 与 index.md 可直接编辑。`,
        };
      }
    }
    return null;
  }

  if (tool === "run_command" || tool === "bash" || tool === "shell") {
    const cmd = String((args && (args.CommandLine || args.command || args.cmd)) || "");
    if (!cmd) return null;

    const mrNorm = portablePath(path.resolve(stripExtendedWinPrefix(memoryRoot))).replace(/\/+$/, "");
    const mrLower = mrNorm.toLowerCase();
    const mrEscaped = mrLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exportAnchorRe = new RegExp(
      `(?:${mrEscaped}|\\.dsh/memory|dsh_memory_root[^\\s]*)/(projects|knowledge|sessions|tools|_export)(?:/|\\b)`,
      "i"
    );

    const SQL_WRITE_RE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|REPLACE|VACUUM|CREATE|ATTACH|DETACH|REINDEX)\b|PRAGMA\s+\w+\s*=|\.(import|restore|read)\b/i;
    const SQL_READ_RE = /\bSELECT\b|\.(tables|schema|dump|headers|mode)\b|\bPRAGMA\s+(table_info|journal_mode|busy_timeout|user_version|schema_version|database_list)\b/i;
    const PS_SHELL_WRITE_RE = /\b(Set-Content|Add-Content|Out-File|Remove-Item|Move-Item|Copy-Item|Clear-Content|New-Item|Rename-Item|Tee-Object|rm|del|erase|rmdir|rd|mv|move|cp|copy|truncate|chmod|chown)\b|\[(?:System\.)?IO\.File\]::(?:Write|Append|Delete|Move|Copy|Create)/i;
    const REDIRECT_WRITE_RE = /(?:^|[^0-9&])>>?\s*(?!&[0-9])\S/;
    const NODE_INLINE_RE = /\bnode(?:\.exe)?\b[\s\S]*(?:\s(?:-e|-p|--eval|--print)\b|--input-type)/i;
    const NODE_WRITE_RE = /\b(writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rmdirSync|rmdir|renameSync|rename|copyFileSync|copyFile|truncateSync|truncate|createWriteStream|openSync)\b|\.(exec|run)\s*\(/i;
    const PY_INLINE_RE = /\bpython(?:3)?(?:\.exe)?\b[\s\S]*\s-c\b/i;
    const PY_WRITE_RE = /\b(os\.remove|os\.unlink|os\.rename|os\.replace|shutil\.(?:rmtree|move|copy)|\.execute\s*\()\b|open\s*\([^)]*,\s*["'][wa+]/i;

    const segments = cmd.split(/(?:\r?\n|&&|\|\||;)/);
    for (const segRaw of segments) {
      const seg = portablePath(segRaw).trim();
      if (!seg) continue;

      const touchesMemDb = /(\.memtopic|mem\.db(?:-wal|-shm)?)/i.test(seg);
      const exportMatch = dbEnabled ? exportAnchorRe.exec(seg) : null;
      if (!touchesMemDb && !exportMatch) continue;

      // Allow our own dream-lease CLI segment when it has no redirection or inline code execution
      const isDreamCli =
        /\bnode(?:\.exe)?\b[^\n|&;>]*dream-lease\.mjs\b/i.test(seg) &&
        !REDIRECT_WRITE_RE.test(seg) &&
        !PS_SHELL_WRITE_RE.test(seg);
      if (isDreamCli) continue;

      let isWriteLike = false;
      if (PS_SHELL_WRITE_RE.test(seg) || REDIRECT_WRITE_RE.test(seg)) {
        isWriteLike = true;
      } else if (/\bsqlite3(?:\.exe)?\b/i.test(seg)) {
        // Block mutating sqlite3 or interactive shell; allow explicit read-only SELECT/.tables/.schema/PRAGMA
        const hasInputRedir = /</.test(seg);
        if (hasInputRedir || SQL_WRITE_RE.test(seg) || !SQL_READ_RE.test(seg)) {
          isWriteLike = true;
        }
      } else if (NODE_INLINE_RE.test(seg)) {
        if (SQL_WRITE_RE.test(seg) || NODE_WRITE_RE.test(seg)) {
          isWriteLike = true;
        }
      } else if (PY_INLINE_RE.test(seg)) {
        if (SQL_WRITE_RE.test(seg) || PY_WRITE_RE.test(seg)) {
          isWriteLike = true;
        }
      } else if (SQL_WRITE_RE.test(seg)) {
        isWriteLike = true;
      }

      if (isWriteLike) {
        if (!touchesMemDb && exportMatch) {
          return {
            code: "EXPORT_VIEW_READONLY",
            path: exportMatch[1],
            reason: `禁止通过 shell 命令直接修改或删除导出视图「${exportMatch[1]}」；请使用 memory_note 或 Dream 工具写入。`,
          };
        }
        return {
          code: "MEMDB_COMMAND_WRITE_DENIED",
          path: ".memtopic/mem.db",
          reason: "禁止通过 shell 命令直接修改或删除共享 mem.db；请使用 memory_note 或受控记忆工具。",
        };
      }
    }
  }

  return null;
}
