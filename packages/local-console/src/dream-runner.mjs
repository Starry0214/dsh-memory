import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  createMemoryCore,
  createHostAuth,
  openMemoryStore,
  stripMemoryLineDecorations,
} from "../../memory-core/src/index.mjs";
import {
  collectOverlimitTopicsFromStore,
  pickSafeSplitCount,
  summarizeDreamRoundAudit,
  formatDreamAuditSummary,
} from "../../../src/dream-capacity-guard.js";
import {
  listPendingInstructions,
  ackPendingInstruction,
} from "../../../src/dream-pending-instructions.js";
import { callChatCompletion } from "./llm-client.mjs";

const DREAM_LOCK_TTL_MS = 20 * 60 * 1000;
const DEFAULT_MAX_TOKENS = 2_000_000;
const DEFAULT_MAX_STEPS = 24;
const NOTE_POINTER_RE = /(已提炼\s*→\s*T-\d+)|(^\d{4}-\d{2}-\d{2} 已提炼 \d+ 句 → T-\d+)/;

export function getLastPlanPath(paths) {
  return path.join(path.dirname(paths.dbPath), ".dream-last-plan.json");
}

export function loadLastDreamPlan(paths) {
  return readJsonSafe(getLastPlanPath(paths), null);
}

export function clearLastDreamPlan(paths) {
  try {
    fs.rmSync(getLastPlanPath(paths), { force: true });
    return true;
  } catch {
    return false;
  }
}

export function saveLastDreamPlan(paths, payload) {
  try {
    writeJsonAtomic(getLastPlanPath(paths), payload);
    return true;
  } catch {
    return false;
  }
}

function readJsonSafe(filePath, fallback = null) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    }
  } catch {}
  return fallback;
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function noteDigestHash(topicObj) {
  const lines = (Array.isArray(topicObj?.sentences) ? topicObj.sentences : []).map((s) => String(s.text || ""));
  return sha256Text(`${topicObj?.id || ""}\n${lines.join("\n")}`);
}

export function getDreamLockPath(paths) {
  return path.join(path.dirname(paths.dbPath), ".dream.lock");
}

export function readDreamLockStatus(paths) {
  const lockPath = getDreamLockPath(paths);
  const now = Date.now();
  if (fs.existsSync(lockPath)) {
    const info = readJsonSafe(lockPath, null);
    const startedAt = Number(info?.startedAt || info?.updatedAt || 0);
    if (!startedAt || now - startedAt <= DREAM_LOCK_TTL_MS) {
      return {
        locked: true,
        source: "dream-lock",
        lockPath,
        holder: String(info?.holder || info?.owner || "unknown"),
        pid: info?.pid || null,
        startedAt,
      };
    }
  }

  // Also check DSH in-process Dream progress stored in <memoryRoot>/.integrate.json
  const integratePath = path.join(paths.memoryRoot, ".integrate.json");
  const integ = readJsonSafe(integratePath, null);
  const prog = integ && integ.progress;
  if (prog && prog.status === "running") {
    const startedAt = Number(prog.startedAt) || 0;
    const finishedAt = Number(prog.finishedAt) || 0;
    const updatedAt = Number(prog.updatedAt) || startedAt;
    const lastTouch = Math.max(updatedAt, startedAt);
    if (finishedAt <= startedAt && lastTouch > 0 && now - lastTouch <= DREAM_LOCK_TTL_MS) {
      return {
        locked: true,
        source: "dsh-integrate",
        lockPath,
        integratePath,
        holder: "DSH 宿主 Dream",
        reason: String(prog.reason || ""),
        steps: Number(prog.steps) || 0,
        lastTool: String(prog.lastTool || ""),
        startedAt,
        updatedAt,
      };
    }
  }

  return { locked: false, lockPath };
}

export function acquireDreamLock(paths, holder = "local-console-dream") {
  const status = readDreamLockStatus(paths);
  if (status.locked) {
    const detail =
      status.source === "dsh-integrate"
        ? `第 ${status.steps || 0} 步 · ${status.lastTool || "running"}`
        : `PID=${status.pid || "?"}`;
    const err = new Error(`当前已有 Dream 正在运行（${status.holder}，${detail}），请等待其完成后再试。`);
    err.code = "DREAM_LOCKED";
    err.statusCode = 409;
    throw err;
  }
  const lockPath = status.lockPath;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload = {
    holder,
    pid: process.pid,
    startedAt: Date.now(),
    updatedAt: Date.now(),
  };
  fs.writeFileSync(lockPath, JSON.stringify(payload, null, 2), "utf8");
  return () => {
    try {
      const cur = readJsonSafe(lockPath, null);
      if (!cur || cur.pid === process.pid) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {}
  };
}

function isSystemSpecialTopicName(name) {
  const n = String(name || "");
  return /^(笔记|会话检查点|时效冲突指针索引|结论时效表|20\d{2}-\d{2}-\d{2}|MEMORY-)/.test(n);
}

/**
 * Step 1: 0-LLM scan of unintegrated notes, @dream instructions, overlimit topics, and draft candidates.
 * Also performs zero-LLM pre-search for each pending note so the read-only Micro-Agent sees Top-3 candidate
 * existing topics right from turn 1.
 */
export async function scanDreamCandidates({ ctx, core, paths, maxNotes = 12, preSearch = true }) {
  try {
    ctx.store._invalidateReadCache?.();
  } catch {}
  const integratePath = path.join(paths.memoryRoot, ".integrate.json");
  const integrate = readJsonSafe(integratePath, {}) || {};
  const dreamedMap = integrate.dreamed && typeof integrate.dreamed === "object" ? integrate.dreamed : {};
  const lockStatus = readDreamLockStatus(paths);

  const allTopics = ctx.store.topics() || [];
  const pendingNotes = [];
  let refinedNotesSkipped = 0;

  for (const t of allTopics) {
    if (!t || t.state === "archived") continue;
    const name = String(t.name || "");
    if (!name.startsWith("笔记·") && !name.startsWith("笔记.")) continue;

    let full = null;
    try {
      full = ctx.store.readTopic(t.id);
    } catch {
      continue;
    }
    const sents = Array.isArray(full?.sentences) ? full.sentences : [];
    if (!sents.length) continue;

    // Skip notes already compacted to a refined pointer line ("已提炼 N 句 -> T-xxxx")
    const lastSentText = String(sents[sents.length - 1]?.text || "").trim();
    if (NOTE_POINTER_RE.test(lastSentText)) {
      refinedNotesSkipped += 1;
      continue;
    }

    const hash = noteDigestHash(full);
    const key = `topic:${t.id}`;
    if (dreamedMap[key] && dreamedMap[key] === hash) continue;

    let candidateMatches = [];
    if (preSearch && core && pendingNotes.length < 8) {
      const querySeed = name
        .replace(/^笔记[·.]cloud[\/·]/, "")
        .replace(/^笔记[·.]/, "")
        .replace(/\/[0-9a-f]{6,12}$/i, "")
        .replace(/[-_]/g, " ")
        .trim();
      const bodyPreview = sents
        .slice(-2)
        .map((s) => String(s.text || ""))
        .join(" ")
        .replace(/[^\u4e00-\u9fa5A-Za-z0-9._-]+/g, " ")
        .trim()
        .slice(0, 60);
      const q = (querySeed || bodyPreview || "").slice(0, 50).trim();
      if (q) {
        try {
          const searchRes = await core.callTool("memory_search", { query: q, detail: false });
          const txt = String(searchRes?.text || "");
          const matches = [];
          const re = /topic:(T-\d+)\s*(?:@\s*([a-z_()（）]+))?\s*「([^」]+)」/g;
          let m;
          while ((m = re.exec(txt)) !== null && matches.length < 4) {
            if (m[1] === t.id) continue;
            matches.push({ id: m[1], state: m[2] || "", name: m[3] });
          }
          candidateMatches = matches;
        } catch {}
      }
    }

    const computedChars =
      Number(full?.chars ?? t.chars) || sents.reduce((sum, s) => sum + String(s.text || "").length, 0);

    pendingNotes.push({
      id: t.id,
      name,
      state: t.state,
      sentenceCount: sents.length,
      charCount: computedChars,
      updatedAt: Number(t.updatedAt) || 0,
      hash,
      sentences: sents.slice(-8).map((s) => ({
        id: s.id,
        text: String(s.text || "").slice(0, 500),
        ts: s.ts || "",
      })),
      candidateMatches,
    });
  }

  pendingNotes.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));

  const pendingInstr = listPendingInstructions(ctx.store, { status: null })
    .filter((r) => r && (r.status === "pending" || r.status === "running"))
    .slice(0, 20);

  let overlimitTopics = [];
  try {
    overlimitTopics = collectOverlimitTopicsFromStore(ctx.store).map((o) => {
      let safeSplitCount = null;
      try {
        const full = ctx.store.readTopic(o.id);
        safeSplitCount = pickSafeSplitCount(full.sentences || []);
      } catch {}
      return {
        id: o.id,
        name: o.name,
        tier: o.tier,
        chars: o.chars,
        limit: o.limit,
        sentenceCount: o.sentenceCount,
        suggestedSplitCount: safeSplitCount,
      };
    });
  } catch {}

  const draftTopics = allTopics
    .filter((t) => {
      const cnt = Number(t?.sentences ?? t?.sentenceCount ?? 0);
      return t && t.state === "draft" && !isSystemSpecialTopicName(t.name) && cnt > 0;
    })
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    .slice(0, 20)
    .map((t) => ({
      id: t.id,
      name: t.name,
      sentenceCount: Number(t.sentences ?? t.sentenceCount ?? 0),
      charCount: Number(t.chars ?? t.charCount ?? 0),
      updatedAt: Number(t.updatedAt) || 0,
    }));

  const stats = {
    totalTopics: allTopics.length,
    activeTopics: allTopics.filter((t) => t.state === "active").length,
    draftTopics: allTopics.filter((t) => t.state === "draft").length,
    pendingNotesTotal: pendingNotes.length,
    refinedNotesSkipped,
    pendingInstructionsTotal: pendingInstr.length,
    overlimitTotal: overlimitTopics.length,
    lastIntegrateAt: integrate.lastSuccessAt || integrate.lastIntegrateAt || null,
  };

  return {
    ok: true,
    lockStatus,
    stats,
    pendingNotes: pendingNotes.slice(0, Math.max(1, Number(maxNotes) || 12)),
    pendingInstructions: pendingInstr,
    overlimitTopics: overlimitTopics.slice(0, 12),
    draftTopics,
  };
}

const READONLY_DREAM_TOOLS = [
  {
    type: "function",
    function: {
      name: "memory_search",
      description: "检索记忆库已有主题（已开启语义检索与精排）。传入 1-3 个精准关键词，返回相关主题 ID 与命中摘要。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索关键词" },
          detail: { type: "boolean", description: "是否展开更多命中行，默认 false" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "memory_read",
      description: "读取指定主题的完整句列表（含句 ID 与逐字原句）。用于确认要追加、精确替换(replace)、软删(forget)或拆分(split)的准确位置。",
      parameters: {
        type: "object",
        properties: {
          topic: { type: "string", description: "主题 ID（如 T-0271）或主题名" },
          offset: { type: "number", description: "字符偏移量（长主题分段续读时使用）" },
        },
        required: ["topic"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "memory_topics",
      description: "按前缀或状态列出主题目录（用于宏观排查同名主题或主题树结构）。",
      parameters: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["active", "draft", "dormant", "needs_review", "archived"] },
          prefix: { type: "string", description: "可选名称前缀过滤" },
          limit: { type: "number", description: "返回条数，默认 40" },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "submit_dream_plan",
      description:
        "完成只读排查后，提交结构化的整理提案（Plan）。本工具只生成给用户勾选确认的计划，不会直接写库。",
      parameters: {
        type: "object",
        properties: {
          summary: { type: "string", description: "一句话总结本轮整合方案" },
          operations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                type: {
                  type: "string",
                  enum: ["append", "create", "replace", "forget", "split", "rename", "review", "ack_instruction"],
                },
                topicId: { type: "string", description: "目标或源主题 ID（create 除外）" },
                name: { type: "string", description: "create/split 必填：新主题名" },
                newName: { type: "string", description: "split/rename 必填：新主题名" },
                triggers: { type: "array", items: { type: "string" }, description: "create 可选触发词数组" },
                text: { type: "string", description: "append/create/forget 的句子内容（create 多句可用换行分隔）" },
                oldText: { type: "string", description: "replace 必填：从 memory_read 复制的逐字原句（不含句首装饰）" },
                newText: { type: "string", description: "replace 必填：替换后的新句子" },
                sentenceIds: { type: "array", items: { type: "string" }, description: "split 可选：要拆出去的句子 ID 列表" },
                targetState: { type: "string", enum: ["active", "dormant", "archived"], description: "review 时的目标状态" },
                instructionId: { type: "string", description: "ack_instruction 必填：DI-xxxx" },
                receipt: { type: "string", description: "ack_instruction 回执说明" },
                sourceNoteIds: { type: "array", items: { type: "string" }, description: "本操作消化了哪些笔记主题 ID（如 T-0817）" },
                reason: { type: "string", description: "一句话说明为什么要做此变更" },
              },
              required: ["type", "reason"],
            },
          },
        },
        required: ["summary", "operations"],
      },
    },
  },
];

function buildInitialDreamPrompt(selection = {}, extraPrompt = "") {
  const parts = [
    "你是 DSH Memory 桌面端「半自动 Dream 整理助手」。当前阶段为【只读探索与方案规划阶段】：",
    "1. 请先根据下方预扫描材料，使用 `memory_search` 和 `memory_read` 核查目标正式主题（核实是否有更匹配的已有主题、里面是否已有过时句子需要 `replace` 或需要 `split` 拆分）。",
    "2. 原则：禁止将普通对话笔记原封不动堆进正式主题；请提炼成高密度长期结论（精确路径、命令、ID、决策原话务必逐字保留）。",
    "3. 禁止使用 `append`/`replace` 修改 `笔记·*` 正文，也无需把 `笔记·*` 设成 `archived`（在操作中用 `sourceNoteIds` 标注消化了哪个笔记主题 ID 即可，应用时会自动同步 `.integrate.json` 账本）。",
    "4. `replace` 操作必须先用 `memory_read` 读出目标主题原句，`oldText` 必须与原句一致（勿带 [2026-xx-xx] 或 ⟪src⟫ 装饰）。",
    "5. 核查完毕后，必须调用 `submit_dream_plan` 提交结构化操作清单；切勿只在纯文本回答而不调用 `submit_dream_plan`。",
    "",
  ];

  const notes = Array.isArray(selection.notes) ? selection.notes : [];
  if (notes.length) {
    parts.push(`## 一、待整理会话笔记（${notes.length} 个主题）`);
    for (const n of notes) {
      parts.push(`### ${n.id}「${n.name}」（${n.sentenceCount} 句，更新于 ${n.updatedAt || "未知"}）`);
      if (Array.isArray(n.candidateMatches) && n.candidateMatches.length) {
        parts.push(
          `  - 本地预检索候选已有主题：${n.candidateMatches.map((m) => `${m.id}「${m.name}」(${m.state})`).join(" | ")}`
        );
      }
      for (const s of n.sentences || []) {
        parts.push(`  - [${s.ts || ""}] ${s.text}`);
      }
    }
    parts.push("");
  }

  const instr = Array.isArray(selection.instructions) ? selection.instructions : [];
  if (instr.length) {
    parts.push(`## 二、待处理 @dream 指令（${instr.length} 条）`);
    for (const r of instr) {
      parts.push(`- ${r.id} (target=${r.targetTopicId || "未指定"}, from=${r.noteTopicId || "?"}): ${r.text}`);
    }
    parts.push("");
  }

  const over = Array.isArray(selection.overlimit) ? selection.overlimit : [];
  if (over.length) {
    parts.push(`## 三、超限主题（${over.length} 个，建议用 memory_read 查看后评估 split）`);
    for (const o of over) {
      parts.push(`- ${o.id}「${o.name}」: ${o.chars}/${o.limit} 字（${o.sentenceCount} 句，安全建议拆出约 ${o.suggestedSplitCount || "?"} 句）`);
    }
    parts.push("");
  }

  const drafts = Array.isArray(selection.drafts) ? selection.drafts : [];
  if (drafts.length) {
    parts.push(`## 四、待转正 draft 主题（${drafts.length} 个，可用 review -> active 转正或整理）`);
    for (const d of drafts) {
      parts.push(`- ${d.id}「${d.name}」（${d.sentenceCount} 句 / ${d.charCount} 字）`);
    }
    parts.push("");
  }

  if (extraPrompt && extraPrompt.trim()) {
    parts.push(`## 五、用户补充要求\n${extraPrompt.trim()}\n`);
  }

  return parts.join("\n");
}

function summarizeToolResultForUi(name, rawText) {
  const s = String(rawText || "");
  if (name === "memory_search") {
    const firstLine = s.split(/\r?\n/).find(Boolean) || "";
    return `${firstLine.slice(0, 120)}${s.length > 400 ? `（共 ${s.length} 字）` : ""}`;
  }
  if (name === "memory_read") {
    const lineCount = s.split(/\r?\n/).length;
    return `已读取主题正文（${s.length} 字，${lineCount} 行）`;
  }
  if (name === "memory_topics") {
    const lineCount = s.split(/\r?\n/).length;
    return `返回主题目录（${lineCount} 行 / ${s.length} 字）`;
  }
  return s.slice(0, 160);
}

/**
 * Statically validates generated plan operations against the current local store before showing to the user.
 */
export function validatePlanOperations(store, operations = []) {
  const list = Array.isArray(operations) ? operations : [];
  return list.map((rawOp, idx) => {
    const op = rawOp && typeof rawOp === "object" ? { ...rawOp } : { type: "unknown" };
    op.opId = `op-${idx + 1}`;
    let checkOk = true;
    let checkWarn = "";

    const type = String(op.type || "").trim();
    const tid = String(op.topicId || "").trim();

    if (["append", "replace", "forget", "split", "rename", "review"].includes(type)) {
      if (!tid) {
        checkOk = false;
        checkWarn = "缺少 topicId";
      } else {
        try {
          const topic = store.readTopic(tid);
          op.topicName = topic.name;
          if (type === "replace") {
            const targetOld = stripMemoryLineDecorations(op.oldText || "");
            const matched = (topic.sentences || []).some(
              (s) => stripMemoryLineDecorations(s.text || "") === targetOld || String(s.text || "").includes(targetOld)
            );
            if (!targetOld) {
              checkOk = false;
              checkWarn = "replace 缺少 oldText";
            } else if (!matched) {
              checkOk = false;
              checkWarn = "在目标主题中未找到逐字匹配的 oldText（建议取消或手工微调）";
            }
          } else if (type === "forget") {
            const targetOld = stripMemoryLineDecorations(op.text || op.oldText || "");
            if (!targetOld) {
              checkOk = false;
              checkWarn = "forget 缺少要作废的句子原文";
            }
          } else if (type === "split") {
            const newName = String(op.newName || op.name || "").trim();
            if (!newName) {
              checkOk = false;
              checkWarn = "split 缺少新主题名 newName";
            }
            if (!Array.isArray(op.sentenceIds) || !op.sentenceIds.length) {
              checkWarn = "未显式指定 sentenceIds，执行时将按安全边界自动切片";
            }
          }
        } catch {
          checkOk = false;
          checkWarn = `未找到主题 ${tid}`;
        }
      }
    } else if (type === "create") {
      if (!String(op.name || "").trim() || !String(op.text || "").trim()) {
        checkOk = false;
        checkWarn = "create 缺少新主题名 name 或内容 text";
      }
    } else if (type === "ack_instruction") {
      if (!String(op.instructionId || op.id || "").trim()) {
        checkOk = false;
        checkWarn = "ack_instruction 缺少 instructionId";
      }
    } else {
      checkOk = false;
      checkWarn = `不支持的操作类型：${type}`;
    }

    return {
      ...op,
      checked: checkOk,
      validation: { ok: checkOk, message: checkWarn },
    };
  });
}

function tryExtractPlanFromText(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : s;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && Array.isArray(parsed.operations)) {
      return {
        summary: String(parsed.summary || "微 Agent 文本收口方案"),
        operations: parsed.operations,
      };
    }
  } catch {}
  return null;
}

export function compactOldToolMessages(messages, { lastPromptTokens = 0, contextWindow = 128_000 } = {}) {
  const ctxWin = Math.max(8192, Math.min(2_000_000, Number(contextWindow) || 128_000));
  const thresholdTokens = Math.floor(ctxWin * 0.7);
  const charThreshold = Math.floor(thresholdTokens * 1.4);
  const totalChars = messages.reduce((sum, m) => sum + String(m?.content || "").length, 0);

  if (lastPromptTokens < thresholdTokens && totalChars < charThreshold) {
    return { compacted: 0, savedChars: 0, contextWindow: ctxWin, thresholdTokens };
  }

  // Prefer preserving latest 4 messages; if still oversized or few turns exist, allow keeping only latest 2
  const boundaries = [Math.max(2, messages.length - 4), Math.max(2, messages.length - 2)];
  let compacted = 0;
  let savedChars = 0;
  for (const keepBoundary of boundaries) {
    for (let i = 2; i < keepBoundary; i += 1) {
      const m = messages[i];
      if (m && m.role === "tool" && typeof m.content === "string" && m.content.length > 700 && !m._compacted) {
        const origLen = m.content.length;
        const head = m.content.slice(0, 400);
        m.content = `${head}\n...(已自动折叠较早工具返回，原长 ${origLen} 字；如需详情请重调 memory_read)`;
        m._compacted = true;
        savedChars += origLen - m.content.length;
        compacted += 1;
      }
    }
    if (compacted > 0) break;
  }
  return { compacted, savedChars, contextWindow: ctxWin, thresholdTokens };
}

export class DreamSessionManager {
  constructor() {
    this.sessions = new Map();
    this.activeSessionId = null;
  }

  getSession(id) {
    return this.sessions.get(id) || null;
  }

  cancelSession(id) {
    const s = this.sessions.get(id);
    if (!s) return false;
    s.cancelled = true;
    try {
      s.abortController.abort();
    } catch {}
    return true;
  }

  subscribe(id, listener) {
    const s = this.sessions.get(id);
    if (!s) return () => {};
    s.listeners.add(listener);
    return () => s.listeners.delete(listener);
  }

  emit(session, type, data = {}) {
    const ev = { seq: session.events.length + 1, t: Date.now(), type, ...data };
    session.events.push(ev);
    for (const fn of session.listeners) {
      try {
        fn(ev);
      } catch {}
    }
  }

  async startPlanSession({
    ensureStore,
    core,
    paths,
    llmCfg,
    selection,
    extraPrompt = "",
    maxTokens = DEFAULT_MAX_TOKENS,
    maxSteps = DEFAULT_MAX_STEPS,
    fetchImpl = fetch,
  }) {
    if (this.activeSessionId) {
      const prev = this.sessions.get(this.activeSessionId);
      if (prev && prev.status === "running") {
        const err = new Error("当前已有一个 Dream 方案生成任务正在运行，请等待完成或先点击停止。");
        err.code = "DREAM_PLAN_BUSY";
        err.statusCode = 409;
        throw err;
      }
    }

    const tokenLimit = Math.max(50_000, Math.min(50_000_000, Number(maxTokens) || DEFAULT_MAX_TOKENS));
    const stepLimit = Math.max(4, Math.min(60, Number(maxSteps) || DEFAULT_MAX_STEPS));
    const sessionId = `drm-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    const session = {
      id: sessionId,
      status: "running",
      createdAt: Date.now(),
      finishedAt: null,
      maxTokens: tokenLimit,
      maxSteps: stepLimit,
      usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, cachedTokens: 0 },
      step: 0,
      events: [],
      listeners: new Set(),
      abortController: new AbortController(),
      cancelled: false,
      plan: null,
      error: null,
      sourceNoteIds: (selection.notes || []).map((n) => n.id),
    };

    this.sessions.set(sessionId, session);
    this.activeSessionId = sessionId;

    // Trim old finished sessions (> 10)
    if (this.sessions.size > 10) {
      for (const [k, v] of this.sessions) {
        if (v.status !== "running" && this.sessions.size > 10) {
          this.sessions.delete(k);
        }
      }
    }

    // Run micro-agent asynchronously while caller listens via SSE or polls GET /session/:id
    void (async () => {
      try {
        const ctx = await ensureStore();
        core.swapStoreContext(ctx);

        const contextWindow = Math.max(8192, Math.min(2_000_000, Number(llmCfg.contextWindow) || 128_000));
        const thresholdTokens = Math.floor(contextWindow * 0.7);
        const initialPrompt = buildInitialDreamPrompt(selection, extraPrompt);
        this.emit(session, "session_start", {
          sessionId,
          model: llmCfg.model,
          thinkingEnabled: Boolean(llmCfg.thinkingEnabled),
          reasoningEffort: llmCfg.reasoningEffort || "medium",
          contextWindow,
          thresholdTokens,
          maxTokens: tokenLimit,
          maxSteps: stepLimit,
          initialPromptPreview: initialPrompt.slice(0, 1800),
          counts: {
            notes: (selection.notes || []).length,
            instructions: (selection.instructions || []).length,
            overlimit: (selection.overlimit || []).length,
            drafts: (selection.drafts || []).length,
          },
        });

        const messages = [
          {
            role: "system",
            content:
              "你是个人记忆库整合策展专家（只读探索 Micro-Agent）。你的目标是查实已有主题、避免重复建主题、识别可替换的过时句并输出高质量的结构化整理计划。每次修改前务必用 memory_read 核对原句，最终必须调用 submit_dream_plan 提交方案。",
          },
          { role: "user", content: initialPrompt },
        ];

        let submittedPlan = null;
        let lastPromptTokens = 0;

        for (let step = 1; step <= stepLimit; step += 1) {
          if (session.cancelled) throw Object.assign(new Error("用户已手动中止本次 Dream 规划。"), { code: "CANCELLED" });

          const comp = compactOldToolMessages(messages, { lastPromptTokens, contextWindow });
          if (comp.compacted > 0) {
            this.emit(session, "context_compacted", {
              step,
              compacted: comp.compacted,
              savedChars: comp.savedChars,
              contextWindow: comp.contextWindow,
              thresholdTokens: comp.thresholdTokens,
            });
          }

          session.step = step;
          const nearBudget = session.usage.totalTokens >= tokenLimit || step === stepLimit;
          if (nearBudget && step > 1) {
            messages.push({
              role: "user",
              content:
                session.usage.totalTokens >= tokenLimit
                  ? `已达到单轮 Token 预算上限（${session.usage.totalTokens}/${tokenLimit}），请立即停止继续检索并调用 submit_dream_plan 提交当前已核实的操作方案。`
                  : "已到达最后一步限制，请立即调用 submit_dream_plan 提交当前已核实的操作方案。",
            });
          }

          this.emit(session, "llm_request", {
            step,
            maxSteps: stepLimit,
            nearBudget,
            usage: { ...session.usage },
          });

          const resp = await callChatCompletion(
            {
              url: llmCfg.url,
              model: llmCfg.model,
              apiKey: llmCfg.apiKey,
              messages,
              tools: READONLY_DREAM_TOOLS,
              toolChoice: nearBudget ? { type: "function", function: { name: "submit_dream_plan" } } : "auto",
              maxTokens: llmCfg.thinkingEnabled ? 16384 : 8192,
              thinkingEnabled: Boolean(llmCfg.thinkingEnabled),
              reasoningEffort: llmCfg.reasoningEffort || "medium",
              timeoutMs: 90_000,
              signal: session.abortController.signal,
            },
            fetchImpl
          );

          session.usage.promptTokens += resp.usage.promptTokens;
          session.usage.completionTokens += resp.usage.completionTokens;
          session.usage.totalTokens += resp.usage.totalTokens;
          session.usage.cachedTokens += resp.usage.cachedTokens;
          lastPromptTokens = resp.usage.promptTokens;

          const assistantMsg = {
            role: "assistant",
            content: resp.content || null,
          };
          if (resp.toolCalls.length) assistantMsg.tool_calls = resp.toolCalls;
          if (resp.reasoning && resp.rawMessage?.reasoning_content) {
            assistantMsg.reasoning_content = resp.rawMessage.reasoning_content;
          }
          messages.push(assistantMsg);

          this.emit(session, "llm_response", {
            step,
            reasoning: resp.reasoning || "",
            content: resp.content || "",
            toolCalls: resp.toolCalls.map((tc) => ({
              id: tc.id,
              name: tc.function?.name || "",
              arguments: String(tc.function?.arguments || "").slice(0, 600),
            })),
            turnUsage: resp.usage,
            totalUsage: { ...session.usage },
            tokenLimit,
          });

          if (!resp.toolCalls.length) {
            const parsed = tryExtractPlanFromText(resp.content);
            if (parsed) {
              submittedPlan = parsed;
              break;
            }
            messages.push({
              role: "user",
              content: "请勿只用文本回复，请调用 `submit_dream_plan` 工具提交结构化整理提案（即使只有 0 条操作也请调用）。",
            });
            continue;
          }

          for (const tc of resp.toolCalls) {
            const toolName = tc.function?.name || "";
            let args = null;
            let parseErr = null;
            try {
              args = JSON.parse(tc.function?.arguments || "{}");
            } catch (err) {
              parseErr = err;
            }

            if (parseErr || !args || typeof args !== "object") {
              const errMsg = `参数 JSON 解析失败（finishReason=${resp.finishReason || "?"}：${parseErr?.message || "invalid json"}）。${resp.finishReason === "length" ? "输出长度被截断！" : ""}请精简每条操作正文长度（或减少单次提交条数）后重新调用 ${toolName}。`;
              messages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: errMsg,
              });
              this.emit(session, "tool_result", {
                step,
                toolName,
                isError: true,
                summary: `⚠️ ${errMsg}`,
                rawPreview: String(tc.function?.arguments || "").slice(-500),
              });
              continue;
            }

            if (toolName === "submit_dream_plan") {
              submittedPlan = {
                summary: String(args.summary || "Dream 整合方案"),
                operations: Array.isArray(args.operations) ? args.operations : [],
              };
              const ackPayload = JSON.stringify({
                ok: true,
                accepted: true,
                operations: submittedPlan.operations.length,
              });
              messages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: ackPayload,
              });
              this.emit(session, "tool_result", {
                step,
                toolName,
                summary: `已接收结构化方案，共 ${submittedPlan.operations.length} 项待确认操作`,
                rawPreview: ackPayload,
              });
              break;
            }

            let outText = "";
            if (["memory_search", "memory_read", "memory_topics"].includes(toolName)) {
              try {
                const res = await core.callTool(toolName, args);
                outText = String(res?.text || "");
              } catch (err) {
                outText = `工具执行异常：${err?.message || String(err)}`;
              }
            } else {
              outText = `只读规划阶段禁止调用写工具 ${toolName}，请改用 submit_dream_plan 提交变更提案。`;
            }

            const clipped = outText.length > 9000 ? `${outText.slice(0, 9000)}\n...(已截断，总长 ${outText.length} 字；请用 offset 续读)` : outText;
            messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: clipped,
            });

            this.emit(session, "tool_result", {
              step,
              toolName,
              args,
              summary: summarizeToolResultForUi(toolName, outText),
              rawPreview: outText.slice(0, 900),
            });
          }

          if (submittedPlan) break;
        }

        if (!submittedPlan) {
          submittedPlan = {
            summary: "探索结束，未收到结构化提案（可尝试减少单批条数或检查模型 Tool-Calling 能力）",
            operations: [],
          };
        }

        const freshCtx = await ensureStore();
        const validatedOps = validatePlanOperations(freshCtx.store, submittedPlan.operations);
        session.plan = {
          summary: submittedPlan.summary,
          operations: validatedOps,
          sourceNoteIds: session.sourceNoteIds,
        };
        session.status = "ready";
        session.finishedAt = Date.now();
        if (paths) {
          saveLastDreamPlan(paths, {
            sessionId: session.id,
            createdAt: session.finishedAt,
            plan: session.plan,
            usage: { ...session.usage },
          });
        }
        this.emit(session, "plan_ready", {
          plan: session.plan,
          usage: { ...session.usage },
          durMs: session.finishedAt - session.createdAt,
        });
      } catch (err) {
        if (session.cancelled || err?.name === "AbortError" || err?.code === "CANCELLED") {
          session.status = "cancelled";
          session.error = "用户已取消本次 Dream 规划";
          session.finishedAt = Date.now();
          this.emit(session, "cancelled", { message: session.error });
        } else {
          session.status = "error";
          session.error = err?.message || String(err);
          session.finishedAt = Date.now();
          this.emit(session, "error", { message: session.error });
        }
      } finally {
        if (this.activeSessionId === sessionId) {
          this.activeSessionId = null;
        }
      }
    })();

    return session;
  }
}

function backupMemDbBeforeDream(paths) {
  const backupDir = path.join(path.dirname(paths.dbPath), "_backups");
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(backupDir, `mem.db.pre-dream-${stamp}`);
  if (fs.existsSync(paths.dbPath)) {
    fs.copyFileSync(paths.dbPath, dest);
  }
  try {
    const files = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("mem.db.pre-dream-"))
      .sort()
      .reverse();
    for (const f of files.slice(10)) {
      fs.rmSync(path.join(backupDir, f), { force: true });
    }
  } catch {}
  return dest;
}

/**
 * Step 3: Deterministic transaction executor after user confirms the previewed plan.
 * Acquires .dream.lock, backs up mem.db, executes through temporary Dream AuthAdapter,
 * syncs .integrate.json ledger, and releases the lock.
 */
export async function applyDreamPlan({
  paths,
  enhancerMemtopicDir,
  operations = [],
  sourceNoteIds = [],
  summary = "",
}) {
  const ops = Array.isArray(operations) ? operations.filter((o) => o && o.checked !== false) : [];
  if (!ops.length) {
    return { ok: false, code: "NO_OPERATIONS", message: "请至少勾选一条要执行的变更操作。" };
  }

  const releaseLock = acquireDreamLock(paths, "local-console-dream");
  const startedAt = Date.now();
  let writeStoreCtx = null;

  try {
    const backupPath = backupMemDbBeforeDream(paths);
    writeStoreCtx = await openMemoryStore({ dbPath: paths.dbPath, createIfMissing: false });

    const dreamCore = createMemoryCore({
      dbPath: paths.dbPath,
      memoryRoot: paths.memoryRoot,
      memtopicDir: enhancerMemtopicDir || path.dirname(paths.dbPath),
      mode: "local",
      readonly: false,
      storeContext: writeStoreCtx,
      authAdapter: createHostAuth(() => ({
        allowed: true,
        role: "dream",
        actor: "dream",
        origin: "local",
        client: "local-console-dream",
        convId: "local-console-dream",
        cwd: paths.memoryRoot,
      })),
    });

    const results = [];
    const digestAppliedNotes = new Set();

    // Order: create -> append -> replace -> forget -> split -> rename -> review -> ack_instruction
    const orderRank = {
      create: 1,
      append: 2,
      replace: 3,
      forget: 4,
      split: 5,
      rename: 6,
      review: 7,
      ack_instruction: 8,
    };
    const sortedOps = [...ops].sort((a, b) => (orderRank[a.type] || 99) - (orderRank[b.type] || 99));

    for (const op of sortedOps) {
      const item = { opId: op.opId || "", type: op.type, topicId: op.topicId || "", ok: false, detail: "" };
      try {
        if (op.type === "create") {
          const name = String(op.name || "").trim();
          const triggers = Array.isArray(op.triggers) ? op.triggers.map((x) => String(x).trim()).filter(Boolean) : [];
          const lines = String(op.text || "")
            .split(/\r?\n/)
            .map((l) => l.replace(/^\s*-\s+/, "").trim())
            .filter(Boolean);
          if (!name || !lines.length) throw new Error("create 缺少新主题名或句子");
          const desiredState = op.targetState === "draft" ? "draft" : "active";
          const created = writeStoreCtx.runWrite(() => {
            // Confirm gray-zone creation since user explicitly reviewed & clicked "Confirm Apply";
            // createTopic records actor:"dream" in audit, and active promotion uses actor:"user" (decision 15/17).
            const cr = writeStoreCtx.store.createTopic({ name, triggers, actor: "dream", confirm: true });
            if (!cr?.id) {
              throw new Error(cr?.reason || `创建主题「${name}」未返回有效 ID`);
            }
            if (cr.how === "created" && cr.zone !== "gray" && desiredState !== cr.state) {
              writeStoreCtx.store.setState(cr.id, desiredState, {
                actor: "user",
                reason: op.reason || "local-console semi-auto dream",
              });
            }
            for (const line of lines) {
              writeStoreCtx.store.appendSentence({
                topic: cr.id,
                text: line,
                src: "local-console-dream",
                actor: "dream",
              });
            }
            return {
              ...cr,
              finalState: cr.zone === "gray" ? cr.state : cr.how === "created" ? desiredState : cr.state,
            };
          });
          item.ok = true;
          item.topicId = created.id;
          item.detail = `新建 ${created.id}「${name}」（${created.finalState}，写入 ${lines.length} 句）`;
        } else if (op.type === "append") {
          const out = await dreamCore.callTool("memory_write", {
            topic: op.topicId,
            op: "append",
            text: String(op.text || "").trim(),
          });
          const parsed = JSON.parse(out.text);
          if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_write append 失败");
          item.ok = true;
          item.detail = `追加到 ${parsed.topic}（句 #${parsed.sentenceId}）`;
        } else if (op.type === "replace") {
          const out = await dreamCore.callTool("memory_write", {
            topic: op.topicId,
            op: "replace",
            old_text: stripMemoryLineDecorations(String(op.oldText || "")),
            text: String(op.newText || "").trim(),
          });
          const parsed = JSON.parse(out.text);
          if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_write replace 失败");
          item.ok = true;
          item.detail = `替换 ${parsed.topic} 句 #${parsed.sentenceId}`;
        } else if (op.type === "forget") {
          const out = await dreamCore.callTool("memory_forget", {
            topic: op.topicId,
            text: stripMemoryLineDecorations(String(op.text || op.oldText || "")),
            reason: op.reason || "local-console dream",
          });
          const parsed = JSON.parse(out.text);
          if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_forget 失败");
          item.ok = true;
          item.detail = `已软删 ${op.topicId} 指定句`;
        } else if (op.type === "split") {
          const newName = String(op.newName || op.name || "").trim();
          const args = {
            topic: op.topicId,
            name: newName,
            reason: op.reason || "local-console dream split",
          };
          if (Array.isArray(op.sentenceIds) && op.sentenceIds.length) {
            args.sentence_ids = op.sentenceIds;
          } else {
            const full = writeStoreCtx.store.readTopic(op.topicId);
            const cnt = pickSafeSplitCount(full.sentences || []);
            const take = (full.sentences || []).slice(0, cnt).map((s) => String(s.id));
            args.sentence_ids = take;
          }
          const out = await dreamCore.callTool("memory_split_topic", args);
          const parsed = JSON.parse(out.text);
          if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_split_topic 失败");
          item.ok = true;
          item.detail = `拆分出 ${parsed.newTopicId || newName}`;
        } else if (op.type === "rename") {
          const out = await dreamCore.callTool("memory_rename_topic", {
            topic: op.topicId,
            new_name: String(op.newName || "").trim(),
            reason: op.reason || "local-console dream rename",
          });
          const parsed = JSON.parse(out.text);
          if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_rename_topic 失败");
          item.ok = true;
          item.detail = `已重命名为「${op.newName}」`;
        } else if (op.type === "review") {
          const targetState = String(op.targetState || "active").trim();
          const topic = writeStoreCtx.store.readTopic(op.topicId);
          if (topic.state === "needs_review" && targetState === "active") {
            const out = await dreamCore.callTool("memory_review_topic", {
              topic: op.topicId,
              verdict: "keep",
              note: op.reason || "local-console dream",
            });
            const parsed = JSON.parse(out.text);
            if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_review_topic 失败");
          } else {
            // User explicitly reviewed and clicked "Confirm Apply", so use actor:"user" per memory-store decision 15/17
            writeStoreCtx.runWrite(() => {
              writeStoreCtx.store.setState(op.topicId, targetState, {
                actor: "user",
                reason: op.reason || "local-console semi-auto dream",
              });
            });
          }
          item.ok = true;
          item.detail = `状态切换为 ${targetState}`;
        } else if (op.type === "ack_instruction") {
          const ackRes = writeStoreCtx.runWrite(() =>
            ackPendingInstruction(writeStoreCtx.store, {
              id: op.instructionId || op.id,
              status: "done",
              receipt: op.receipt || op.reason || "由桌面端半自动 Dream 完成",
              actor: "local-console-dream",
            })
          );
          if (!ackRes.ok) throw new Error(ackRes.message || ackRes.code || "回执失败");
          item.ok = true;
          item.detail = `指令 ${op.instructionId || op.id} 已回执 done`;
        } else {
          throw new Error(`未知操作类型 ${op.type}`);
        }

        if (item.ok && Array.isArray(op.sourceNoteIds)) {
          for (const nid of op.sourceNoteIds) digestAppliedNotes.add(String(nid).trim());
        }
      } catch (err) {
        item.ok = false;
        item.error = err?.message || String(err);
      }
      results.push(item);
    }

    // Sync processed notes into .integrate.json ledger so DSH won't re-process the same snapshots
    for (const nid of sourceNoteIds || []) {
      if (nid) digestAppliedNotes.add(String(nid).trim());
    }
    const integratePath = path.join(paths.memoryRoot, ".integrate.json");
    const integrate = readJsonSafe(integratePath, {}) || {};
    const dreamedMap = integrate.dreamed && typeof integrate.dreamed === "object" ? { ...integrate.dreamed } : {};
    for (const nid of digestAppliedNotes) {
      try {
        const full = writeStoreCtx.store.readTopic(nid);
        dreamedMap[`topic:${nid}`] = noteDigestHash(full);
      } catch {}
    }

    let roundAudit = null;
    let auditText = "";
    try {
      roundAudit = summarizeDreamRoundAudit(writeStoreCtx.store, startedAt);
      auditText = formatDreamAuditSummary(roundAudit);
    } catch {}

    const succeeded = results.filter((r) => r.ok).length;
    if (succeeded > 0) {
      const finishedAt = Date.now();
      const nextIntegrate = {
        ...integrate,
        dreamed: dreamedMap,
        lastIntegrateAt: finishedAt,
        lastSuccessAt: finishedAt,
        integrateCount: (Number(integrate.integrateCount) || 0) + 1,
        progress: {
          status: "done",
          reason: "桌面端半自动 Dream",
          startedAt,
          finishedAt,
          updatedAt: finishedAt,
          durMin: Math.round(((finishedAt - startedAt) / 60000) * 100) / 100,
          summary: summary || auditText || `桌面端半自动 Dream 执行 ${succeeded}/${results.length} 项`,
          roundAudit,
        },
        updatedAt: finishedAt,
      };
      writeJsonAtomic(integratePath, nextIntegrate);
    }
    if (succeeded === results.length && succeeded > 0) {
      clearLastDreamPlan(paths);
    }

    return {
      ok: true,
      succeeded,
      failed: results.length - succeeded,
      results,
      backupPath,
      auditText,
      roundAudit,
      durMs: Date.now() - startedAt,
    };
  } finally {
    if (writeStoreCtx) {
      try {
        writeStoreCtx.close();
      } catch {}
    }
    releaseLock();
  }
}
