import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createMemoryCore,
  createHostAuth,
  openMemoryStore,
  stripMemoryLineDecorations,
  isAnyNotePointerText,
  noteTakeDreamSnapshots,
  noteTopicCompact,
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
import { callAssistantChat } from "./llm-client.mjs";

const DREAM_LOCK_TTL_MS = 40 * 60 * 1000;
const DEFAULT_MAX_TOKENS = 2_000_000;
const DEFAULT_MAX_STEPS = 24;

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
    const lastTouch = Math.max(Number(info?.updatedAt || 0), Number(info?.startedAt || 0));
    if (!lastTouch || now - lastTouch <= DREAM_LOCK_TTL_MS) {
      return {
        locked: true,
        source: "dream-lock",
        lockPath,
        holder: String(info?.holder || info?.owner || "unknown"),
        pid: info?.pid || null,
        startedAt: Number(info?.startedAt || lastTouch || 0),
        updatedAt: lastTouch,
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
        holder: String(prog.source || "DSH 宿主 Dream"),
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

export function touchDreamLock(paths, holder = "local-console-dream") {
  const lockPath = getDreamLockPath(paths);
  try {
    const cur = readJsonSafe(lockPath, null);
    if (!cur || cur.pid !== process.pid) return false;
    const next = { ...cur, holder: cur.holder || holder, updatedAt: Date.now() };
    writeJsonAtomic(lockPath, next);
    return true;
  } catch {
    return false;
  }
}

function buildLockBusyError(status) {
  const detail =
    status.source === "dsh-integrate"
      ? `第 ${status.steps || 0} 步 · ${status.lastTool || "running"}`
      : `PID=${status.pid || "?"}`;
  const err = new Error(`当前已有 Dream 正在运行（${status.holder}，${detail}），请等待其完成后再试。`);
  err.code = "DREAM_LOCKED";
  err.statusCode = 409;
  return err;
}

export function acquireDreamLock(paths, holder = "local-console-dream") {
  const status = readDreamLockStatus(paths);
  if (status.locked) {
    throw buildLockBusyError(status);
  }
  const lockPath = status.lockPath;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const now = Date.now();
  const payload = {
    holder,
    pid: process.pid,
    startedAt: now,
    updatedAt: now,
  };
  const body = JSON.stringify(payload, null, 2);
  try {
    fs.writeFileSync(lockPath, body, { encoding: "utf8", flag: "wx" });
  } catch (err) {
    if (err && err.code === "EEXIST") {
      const recheck = readDreamLockStatus(paths);
      if (recheck.locked) throw buildLockBusyError(recheck);
      // Stale lock file left behind after crash: remove and retry atomic exclusive create once
      try {
        fs.rmSync(lockPath, { force: true });
      } catch {}
      try {
        fs.writeFileSync(lockPath, body, { encoding: "utf8", flag: "wx" });
      } catch (err2) {
        if (err2 && err2.code === "EEXIST") {
          throw buildLockBusyError(readDreamLockStatus(paths));
        }
        throw err2;
      }
    } else {
      throw err;
    }
  }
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

  let deletedInfo = null;
  try {
    if (typeof ctx.store._deletedSentenceIds === "function") {
      deletedInfo = ctx.store._deletedSentenceIds();
    }
  } catch {}
  const canFastList = Boolean(ctx.store.be && typeof ctx.store.be.listSentences === "function");

  for (const t of allTopics) {
    if (!t || t.state === "archived") continue;
    const name = String(t.name || "");
    if (!name.startsWith("笔记·") && !name.startsWith("笔记.")) continue;
    if (typeof t.sentences === "number" && t.sentences <= 0) continue;

    let full = null;
    let sents = [];
    if (!t.mergeId && canFastList) {
      try {
        const rawSents = ctx.store.be.listSentences(t.id) || [];
        if (deletedInfo && (deletedInfo.ids.size || deletedInfo.legacyByTopic.has(t.id))) {
          const legacy = deletedInfo.legacyByTopic.get(t.id);
          sents = rawSents.filter((s) => !deletedInfo.ids.has(s.id) && !(legacy && legacy.has(s.sha)));
        } else {
          sents = rawSents;
        }
        full = { id: t.id, name, sentences: sents, chars: t.chars };
      } catch {
        full = null;
      }
    }
    if (!full) {
      try {
        full = ctx.store.readTopic(t.id);
        sents = Array.isArray(full?.sentences) ? full.sentences : [];
      } catch {
        continue;
      }
    }
    if (!sents.length) continue;

    // Skip notes already compacted to a refined pointer line ("已提炼 N 句 -> T-xxxx")
    const lastSentText = String(sents[sents.length - 1]?.text || "").trim();
    if (isAnyNotePointerText(lastSentText)) {
      refinedNotesSkipped += 1;
      continue;
    }

    const hash = noteDigestHash(full);
    const key = `topic:${t.id}`;
    if (dreamedMap[key] && dreamedMap[key] === hash) continue;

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
      candidateMatches: [],
    });
  }

  pendingNotes.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));

  if (preSearch && core && pendingNotes.length) {
    const preLimit = Math.min(pendingNotes.length, Math.max(1, Math.min(12, Number(maxNotes) || 12)));
    for (let i = 0; i < preLimit; i++) {
      const note = pendingNotes[i];
      const querySeed = note.name
        .replace(/^笔记[·.]cloud[\/·]/, "")
        .replace(/^笔记[·.]/, "")
        .replace(/\/[0-9a-f]{6,12}$/i, "")
        .replace(/[-_]/g, " ")
        .replace(/^(?:[A-Za-z]\s+(?:\d+\s+)?(?:工具\s+)?|Desktop\s+)+/, "")
        .trim();
      const bodyPreview = (note.sentences || [])
        .slice(-2)
        .map((s) => String(s.text || ""))
        .join(" ")
        .replace(/[^\u4e00-\u9fa5A-Za-z0-9._-]+/g, " ")
        .trim()
        .slice(0, 60);
      const q = (querySeed || bodyPreview || "").slice(0, 50).trim();
      if (!q) continue;
      try {
        const searchRes = await core.callTool("memory_search", { query: q, detail: false });
        const txt = String(searchRes?.text || "");
        const matches = [];
        const seen = new Set([note.id]);
        const reNew = /^\[(T-\d+)\]\s+(.+?)\s*（((?:active|draft|dormant|needs_review|archived)[^·）]*)(?:\s*·[^）]*)?）$/gm;
        let m;
        while ((m = reNew.exec(txt)) !== null && matches.length < 4) {
          if (seen.has(m[1])) continue;
          seen.add(m[1]);
          matches.push({ id: m[1], state: m[3].trim(), name: m[2].trim() });
        }
        const reOld = /topic:(T-\d+)\s*(?:@\s*([a-z_()（）]+))?\s*「([^」]+)」/g;
        while ((m = reOld.exec(txt)) !== null && matches.length < 4) {
          if (seen.has(m[1])) continue;
          seen.add(m[1]);
          matches.push({ id: m[1], state: m[2] || "", name: m[3].trim() });
        }
        note.candidateMatches = matches;
      } catch {}
    }
  }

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
      return t && (t.state === "draft" || t.state === "needs_review") && !isSystemSpecialTopicName(t.name) && cnt > 0;
    })
    .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
    .slice(0, 20)
    .map((t) => ({
      id: t.id,
      name: t.name,
      state: t.state,
      sentenceCount: Number(t.sentences ?? t?.sentenceCount ?? 0),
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
                  enum: ["append", "create", "replace", "supersede", "forget", "split", "rename", "move", "review", "ack_instruction"],
                },
                topicId: { type: "string", description: "目标或源主题 ID（create 除外）" },
                targetTopicId: { type: "string", description: "move 必填：迁入的目标主题 ID；或 review(verdict=merge) 必填：并入的目标主题 ID" },
                name: { type: "string", description: "create/split 必填：新主题名" },
                newName: { type: "string", description: "split/rename 必填：新主题名" },
                triggers: { type: "array", items: { type: "string" }, description: "create 可选触发词数组" },
                text: { type: "string", description: "append/create/forget 的句子内容（create 多句可用换行分隔）" },
                oldText: { type: "string", description: "replace/supersede 必填：从 memory_read 复制的逐字原句（不含句首装饰）" },
                newText: { type: "string", description: "replace/supersede 必填：替换或取代后的新句子" },
                sentenceIds: { type: "array", items: { type: "string" }, description: "move 必填 / split 可选：要迁移或拆出的句子 ID 列表" },
                verdict: { type: "string", enum: ["keep", "merge"], description: "review(needs_review) 裁决：keep（转 active）或 merge（并入 targetTopicId 并归档源主题）" },
                targetState: { type: "string", enum: ["active", "dormant", "archived"], description: "review(draft) 时的目标状态" },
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
    "1. 请先根据下方预扫描材料，使用 `memory_search` 和 `memory_read` 核查目标正式主题（核实是否有更匹配的已有主题、里面是否已有过时句子需要 `supersede`/`replace` 或需要 `split` 拆分；超过 8 句的笔记下方仅预览最近 8 句，请用 `memory_read` 读全）。",
    "2. 原则：禁止将普通对话笔记原封不动堆进正式主题；请提炼成高密度长期结论（精确路径、命令、ID、决策原话务必逐字保留）。",
    "3. 禁止使用 `append`/`replace` 修改 `笔记·*` 正文，也无需把 `笔记·*` 设成 `archived`（在每条操作中用 `sourceNoteIds` 精准标注该操作消化了哪个笔记主题 ID，应用时会自动按成功操作记账到 `.integrate.json`）。",
    "4. `replace`/`supersede` 操作必须先用 `memory_read` 读出目标主题原句，`oldText` 必须与原句一致（勿带 [2026-xx-xx] 或 ⟪src⟫ 装饰）；若需取代过时结论并保留演进链，优先使用 `supersede`。",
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
    parts.push(`## 四、待转正/待裁决主题（${drafts.length} 个，draft 可用 review->active 转正，needs_review 可用 review verdict=keep 或 verdict=merge + targetTopicId 合并）`);
    for (const d of drafts) {
      parts.push(`- ${d.id}「${d.name}」[${d.state || "draft"}]（${d.sentenceCount} 句 / ${d.charCount} 字）`);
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

    if (["append", "replace", "supersede", "forget", "split", "rename", "move", "review"].includes(type)) {
      if (!tid) {
        checkOk = false;
        checkWarn = "缺少 topicId";
      } else {
        try {
          const topic = store.readTopic(tid);
          op.topicName = topic.name;
          if (type === "replace" || type === "supersede") {
            const targetOld = stripMemoryLineDecorations(op.oldText || "");
            const targetNoBullet = targetOld.replace(/^\s*-\s+/, "");
            const targetNew = String(op.newText || op.text || "").trim();
            const matched = (topic.sentences || []).some((s) => {
              const st = stripMemoryLineDecorations(s.text || "");
              return st === targetOld || (targetNoBullet && st.replace(/^\s*-\s+/, "") === targetNoBullet);
            });
            if (!targetOld) {
              checkOk = false;
              checkWarn = `${type} 缺少 oldText`;
            } else if (!targetNew) {
              checkOk = false;
              checkWarn = `${type} 缺少新句子 newText`;
            } else if (!matched) {
              checkOk = false;
              checkWarn = "在目标主题中未找到逐字匹配的 oldText（建议取消或手工微调）";
            }
          } else if (type === "forget") {
            const targetOld = stripMemoryLineDecorations(op.text || op.oldText || "");
            const targetNoBullet = targetOld.replace(/^\s*-\s+/, "");
            const matched = targetOld
              ? (topic.sentences || []).some((s) => {
                  const st = stripMemoryLineDecorations(s.text || "");
                  return st === targetOld || (targetNoBullet && st.replace(/^\s*-\s+/, "") === targetNoBullet);
                })
              : false;
            if (!targetOld) {
              checkOk = false;
              checkWarn = "forget 缺少要作废的句子原文";
            } else if (!matched) {
              checkOk = false;
              checkWarn = "在目标主题中未找到要作废的句子原文";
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
          } else if (type === "move") {
            const dstId = String(op.targetTopicId || "").trim();
            const sids = Array.isArray(op.sentenceIds) ? op.sentenceIds.map((x) => String(x).replace(/^#/, "").trim()).filter(Boolean) : [];
            if (!dstId) {
              checkOk = false;
              checkWarn = "move 缺少目标主题 targetTopicId";
            } else if (dstId === tid) {
              checkOk = false;
              checkWarn = "move 源主题与目标主题不能相同";
            } else if (!sids.length) {
              checkOk = false;
              checkWarn = "move 缺少要迁移的 sentenceIds";
            } else {
              try {
                const dstTopic = store.readTopic(dstId);
                op.targetTopicName = dstTopic.name;
              } catch {
                checkOk = false;
                checkWarn = `未找到目标主题 ${dstId}`;
              }
            }
          } else if (type === "review" && String(op.verdict || "").trim() === "merge") {
            const dstId = String(op.targetTopicId || "").trim();
            if (!dstId) {
              checkOk = false;
              checkWarn = "review(merge) 缺少目标主题 targetTopicId";
            } else if (dstId === tid) {
              checkOk = false;
              checkWarn = "review(merge) 源主题与目标主题不能相同";
            } else if (topic.state !== "needs_review") {
              checkOk = false;
              checkWarn = `仅 needs_review 主题支持 merge（当前 state=${topic.state}）`;
            } else {
              try {
                const dstTopic = store.readTopic(dstId);
                op.targetTopicName = dstTopic.name;
              } catch {
                checkOk = false;
                checkWarn = `未找到目标主题 ${dstId}`;
              }
            }
          }
        } catch {
          checkOk = false;
          checkWarn = `未找到主题 ${tid}`;
        }
      }
    } else if (type === "create") {
      const cname = String(op.name || "").trim();
      const ctext = String(op.text || "").trim();
      if (!cname || !ctext) {
        checkOk = false;
        checkWarn = "create 缺少新主题名 name 或内容 text";
      } else {
        try {
          const norm = (s) => String(s || "").trim().toLowerCase();
          const dup = (store.topics() || []).find((t) => norm(t.name) === norm(cname) && t.state !== "archived");
          if (dup) {
            checkOk = false;
            checkWarn = `已存在同名主题 ${dup.id}「${dup.name}」（建议改用 append 或检查是否重复）`;
          }
        } catch {}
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

function messageCharSize(m) {
  let len = String(m?.content || "").length + String(m?.reasoning_content || "").length;
  if (Array.isArray(m?.tool_calls)) {
    for (const tc of m.tool_calls) {
      len += String(tc?.function?.name || "").length + String(tc?.function?.arguments || "").length;
    }
  }
  return len;
}

export function compactOldToolMessages(messages, { lastPromptTokens = 0, contextWindow = 128_000 } = {}) {
  const ctxWin = Math.max(8192, Math.min(2_000_000, Number(contextWindow) || 128_000));
  const thresholdTokens = Math.floor(ctxWin * 0.7);
  const charThreshold = Math.floor(thresholdTokens * 1.4);
  const totalChars = messages.reduce((sum, m) => sum + messageCharSize(m), 0);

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
      if (!m) continue;
      if (m.role === "tool" && typeof m.content === "string" && m.content.length > 700 && !m._compacted) {
        const origLen = m.content.length;
        const head = m.content.slice(0, 400);
        m.content = `${head}\n...(已自动折叠较早工具返回，原长 ${origLen} 字；如需详情请重调 memory_read)`;
        m._compacted = true;
        savedChars += origLen - m.content.length;
        compacted += 1;
      } else if (
        m.role === "assistant" &&
        typeof m.reasoning_content === "string" &&
        m.reasoning_content.length > 400 &&
        !m._reasoningCompacted
      ) {
        const origLen = m.reasoning_content.length;
        m.reasoning_content = `${m.reasoning_content.slice(0, 200)}...(已折叠历史思考 ${origLen} 字)`;
        m._reasoningCompacted = true;
        savedChars += origLen - m.reasoning_content.length;
        compacted += 1;
      }
    }
    if (compacted > 0 && totalChars - savedChars < charThreshold) break;
  }
  return { compacted, savedChars, contextWindow: ctxWin, thresholdTokens };
}

function formatErrorWithCause(err) {
  const msg = String(err?.message || err || "未知错误");
  const cause = err?.cause;
  if (!cause) return msg;
  const causeCode = cause.code ? `[${cause.code}] ` : "";
  const causeMsg = String(cause.message || cause);
  if (msg.includes(causeMsg)) return msg;
  return `${msg}（${causeCode}${causeMsg}）`;
}

function recordLocalDreamCost(paths, { ok = false, usage = {}, durMs = 0, sessionId = "", note = "" } = {}) {
  if (!paths || !paths.memoryRoot) return;
  try {
    const monPath = path.join(paths.memoryRoot, ".monitor.json");
    const mon = readJsonSafe(monPath, {}) || {};
    if (!mon.cost || typeof mon.cost !== "object") mon.cost = { version: 1, since: 0, totals: {}, daily: {}, events: [] };
    if (!mon.cost.totals || typeof mon.cost.totals !== "object") mon.cost.totals = {};
    if (!mon.cost.daily || typeof mon.cost.daily !== "object") mon.cost.daily = {};
    if (!Array.isArray(mon.cost.events)) mon.cost.events = [];

    const inTok = Number(usage.promptTokens) || 0;
    const outTok = Number(usage.completionTokens) || 0;
    const cacheTok = Number(usage.cachedTokens) || 0;
    const totalTok = Number(usage.totalTokens) || inTok + outTok;
    const now = Date.now();
    const d = new Date(now);
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

    const bumpDream = (bucket) => {
      if (!bucket.dream || typeof bucket.dream !== "object") {
        bucket.dream = { n: 0, inTokens: 0, outTokens: 0, cacheReadTokens: 0, totalTokens: 0, durMs: 0, ok: 0 };
      }
      const r = bucket.dream;
      r.n = (Number(r.n) || 0) + 1;
      r.inTokens = (Number(r.inTokens) || 0) + inTok;
      r.outTokens = (Number(r.outTokens) || 0) + outTok;
      r.cacheReadTokens = (Number(r.cacheReadTokens) || 0) + cacheTok;
      r.totalTokens = (Number(r.totalTokens) || 0) + totalTok;
      r.durMs = (Number(r.durMs) || 0) + Math.max(0, Number(durMs) || 0);
      r.ok = (Number(r.ok) || 0) + (ok ? 1 : 0);
    };

    if (!mon.cost.since) mon.cost.since = now;
    bumpDream(mon.cost.totals);
    if (!mon.cost.daily[today] || typeof mon.cost.daily[today] !== "object") mon.cost.daily[today] = {};
    bumpDream(mon.cost.daily[today]);

    mon.cost.events.push({
      t: now,
      kind: "dream",
      sid: String(sessionId || "").slice(0, 64),
      trigger: "desktop",
      d: today,
      n: 1,
      inTokens: inTok,
      outTokens: outTok,
      cacheReadTokens: cacheTok,
      totalTokens: totalTok,
      durMs: Math.max(0, Number(durMs) || 0),
      ok: ok ? 1 : 0,
      ...(note ? { note: String(note).slice(0, 200) } : {}),
    });
    if (mon.cost.events.length > 500) {
      mon.cost.events.splice(0, mon.cost.events.length - 500);
    }
    mon.updatedAt = now;
    writeJsonAtomic(monPath, mon);
  } catch {}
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

    const sourceNoteHashes = {};
    for (const n of selection.notes || []) {
      if (n && n.id && n.hash) sourceNoteHashes[n.id] = n.hash;
    }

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
      sourceNoteHashes,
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
        const rawSnap = noteTakeDreamSnapshots(ctx.store, session.sourceNoteIds);
        session.noteSnapshots = {
          snap: rawSnap.snap,
          baseline: rawSnap.baseline,
          createdAt: rawSnap.createdAt,
        };

        const contextWindow = Math.max(8192, Math.min(2_000_000, Number(llmCfg.contextWindow) || 128_000));
        const thresholdTokens = Math.floor(contextWindow * 0.7);
        const isHostLlm = String(llmCfg.source || "custom") === "host";
        const hostDisplay = llmCfg.hostDisplay && typeof llmCfg.hostDisplay === "object" ? llmCfg.hostDisplay : null;
        const initialPrompt = buildInitialDreamPrompt(selection, extraPrompt);
        this.emit(session, "session_start", {
          sessionId,
          model: isHostLlm && hostDisplay ? String(hostDisplay.model || llmCfg.model || "") : llmCfg.model,
          modelSource: isHostLlm ? "host" : "custom",
          modelLabel: isHostLlm && hostDisplay ? `${hostDisplay.provider} / ${hostDisplay.model}` : llmCfg.model,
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

          const resp = await callAssistantChat(
            llmCfg,
            {
              memoryRoot: paths && paths.memoryRoot,
              messages,
              tools: READONLY_DREAM_TOOLS,
              toolChoice: nearBudget ? { type: "function", function: { name: "submit_dream_plan" } } : "auto",
              maxTokens: (isHostLlm || llmCfg.thinkingEnabled) ? 16384 : 8192,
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
          if (resp.host && resp.host.source === "dsh-host") {
            assistantMsg.host_provider = resp.host.provider || "";
            assistantMsg.host_model = resp.host.model || "";
            if (resp.rawMessage?.host_replay_state !== undefined) assistantMsg.host_replay_state = resp.rawMessage.host_replay_state;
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
          sourceNoteHashes: session.sourceNoteHashes,
          noteSnapshots: session.noteSnapshots || null,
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
          recordLocalDreamCost(paths, {
            ok: true,
            usage: session.usage,
            durMs: session.finishedAt - session.createdAt,
            sessionId: session.id,
            note: `plan_ready ops=${validatedOps.length}`,
          });
        }
        this.emit(session, "plan_ready", {
          plan: session.plan,
          usage: { ...session.usage },
          durMs: session.finishedAt - session.createdAt,
        });
      } catch (err) {
        session.finishedAt = Date.now();
        const isCancelled = Boolean(session.cancelled || err?.code === "CANCELLED");
        if (isCancelled) {
          session.status = "cancelled";
          session.error = "用户已取消本次 Dream 规划";
          if (paths) {
            recordLocalDreamCost(paths, {
              ok: false,
              usage: session.usage,
              durMs: session.finishedAt - session.createdAt,
              sessionId: session.id,
              note: "cancelled",
            });
          }
          this.emit(session, "cancelled", { message: session.error });
        } else {
          session.status = "error";
          session.error = formatErrorWithCause(err);
          if (paths) {
            recordLocalDreamCost(paths, {
              ok: false,
              usage: session.usage,
              durMs: session.finishedAt - session.createdAt,
              sessionId: session.id,
              note: `error:${session.error.slice(0, 120)}`,
            });
          }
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
    let backedUp = false;
    let db = null;
    try {
      db = new DatabaseSync(paths.dbPath, { readOnly: false });
      db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
      backedUp = true;
    } catch {
      try {
        db?.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } catch {}
    } finally {
      try {
        db?.close();
      } catch {}
    }
    if (!backedUp) {
      fs.copyFileSync(paths.dbPath, dest);
    }
  }
  try {
    const baseFiles = fs
      .readdirSync(backupDir)
      .filter((f) => f.startsWith("mem.db.pre-dream-") && !f.endsWith("-wal") && !f.endsWith("-shm"))
      .sort()
      .reverse();
    for (const f of baseFiles.slice(10)) {
      fs.rmSync(path.join(backupDir, f), { force: true });
      fs.rmSync(path.join(backupDir, `${f}-wal`), { force: true });
      fs.rmSync(path.join(backupDir, `${f}-shm`), { force: true });
    }
  } catch {}
  return dest;
}

/**
 * Step 3: Deterministic transaction executor after user confirms the previewed plan.
 * Acquires .dream.lock, marks .integrate.json running state, backs up consistent WAL snapshot,
 * re-validates ops against live DB, executes idempotently, syncs .integrate.json ledger, and releases lock.
 */
export async function applyDreamPlan({
  paths,
  sessionId = "",
  enhancerMemtopicDir,
  operations = [],
  sourceNoteIds = [],
  sourceNoteHashes = {},
  noteSnapshots = null,
  summary = "",
}) {
  const allOps = Array.isArray(operations) ? operations.filter(Boolean) : [];
  const checkedOps = allOps.filter((o) => o.checked !== false);
  if (!checkedOps.length) {
    return { ok: false, code: "NO_OPERATIONS", message: "请至少勾选一条要执行的变更操作。" };
  }
  const ops = checkedOps.filter((o) => !o.applied);
  if (!ops.length) {
    return { ok: false, code: "ALREADY_APPLIED", message: "所选操作已全部落盘，已自动阻止重复执行。" };
  }

  const releaseLock = acquireDreamLock(paths, "local-console-dream");
  const startedAt = Date.now();
  const integratePath = path.join(paths.memoryRoot, ".integrate.json");
  const prevIntegrate = readJsonSafe(integratePath, {}) || {};
  let integrateFinalized = false;
  let writeStoreCtx = null;

  try {
    // Publish running progress so DSH host won't launch concurrent /dream during apply
    writeJsonAtomic(integratePath, {
      ...prevIntegrate,
      progress: {
        status: "running",
        source: "local-console-dream",
        reason: "桌面端半自动 Dream",
        startedAt,
        updatedAt: startedAt,
        steps: 0,
        lastTool: "apply",
      },
      updatedAt: startedAt,
    });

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

    // Re-validate checked operations against live store under lock to prevent stale-plan writes
    const rechecked = validatePlanOperations(writeStoreCtx.store, ops);
    const recheckByOpKey = new Map();
    for (let i = 0; i < ops.length; i += 1) {
      recheckByOpKey.set(ops[i], rechecked[i]);
    }

    const results = [];
    const succeededOpIds = new Set();
    const digestAppliedNotes = new Set();
    const hasPerOpNoteAttribution = checkedOps.some(
      (o) => Array.isArray(o.sourceNoteIds) && o.sourceNoteIds.some((nid) => String(nid || "").trim())
    );

    // Order: create -> append -> replace -> supersede -> forget -> split -> move -> rename -> review -> ack_instruction
    const orderRank = {
      create: 1,
      append: 2,
      replace: 3,
      supersede: 4,
      forget: 5,
      split: 6,
      move: 7,
      rename: 8,
      review: 9,
      ack_instruction: 10,
    };
    const sortedOps = [...ops].sort((a, b) => (orderRank[a.type] || 99) - (orderRank[b.type] || 99));

    for (const op of sortedOps) {
      touchDreamLock(paths, "local-console-dream");
      const item = { opId: op.opId || "", type: op.type, topicId: op.topicId || "", ok: false, detail: "" };
      try {
        const recheck = recheckByOpKey.get(op);
        if (recheck && recheck.validation && recheck.validation.ok === false) {
          throw new Error(`落盘前复检未通过：${recheck.validation.message}`);
        }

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
            src: "local-console-dream",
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
            src: "local-console-dream",
          });
          const parsed = JSON.parse(out.text);
          if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_write replace 失败");
          item.ok = true;
          item.detail = `替换 ${parsed.topic} 句 #${parsed.sentenceId}`;
        } else if (op.type === "supersede") {
          const out = await dreamCore.callTool("memory_write", {
            topic: op.topicId,
            op: "supersede",
            oldText: stripMemoryLineDecorations(String(op.oldText || "")),
            newText: String(op.newText || op.text || "").trim(),
            reason: op.reason || "local-console dream supersede",
            src: "local-console-dream",
          });
          const parsed = JSON.parse(out.text);
          if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_write supersede 失败");
          item.ok = true;
          item.detail = `取代 ${op.topicId} 旧句（新句 #${parsed.newSentenceId || "?"}）`;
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
        } else if (op.type === "move") {
          const sids = Array.isArray(op.sentenceIds)
            ? op.sentenceIds.map((x) => String(x).replace(/^#/, "").trim()).filter(Boolean)
            : [];
          const out = await dreamCore.callTool("memory_move_sentences", {
            source: op.topicId,
            target: op.targetTopicId,
            sentence_ids: sids,
            reason: op.reason || "local-console dream move",
          });
          const parsed = JSON.parse(out.text);
          if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_move_sentences 失败");
          item.ok = true;
          item.topicId = op.targetTopicId;
          item.detail = parsed.alreadyMoved
            ? `已存在目标主题 ${op.targetTopicId}（幂等跳过）`
            : `从 ${op.topicId} 迁出 ${parsed.moved || sids.length} 句至 ${op.targetTopicId}`;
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
          const verdict = String(op.verdict || "").trim();
          const targetState = String(op.targetState || "active").trim();
          const topic = writeStoreCtx.store.readTopic(op.topicId);
          if (verdict === "merge") {
            const out = await dreamCore.callTool("memory_review_topic", {
              topic: op.topicId,
              verdict: "merge",
              into: op.targetTopicId,
              note: op.reason || "local-console dream merge",
            });
            const parsed = JSON.parse(out.text);
            if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_review_topic(merge) 失败");
            item.ok = true;
            item.topicId = parsed.into || op.targetTopicId;
            item.detail = `已并入 ${parsed.into || op.targetTopicId}（合并 ${parsed.moved ?? 0} 句并归档原主题）`;
          } else if (topic.state === "needs_review" && targetState === "active") {
            const out = await dreamCore.callTool("memory_review_topic", {
              topic: op.topicId,
              verdict: "keep",
              note: op.reason || "local-console dream",
            });
            const parsed = JSON.parse(out.text);
            if (!parsed.ok) throw new Error(parsed.message || parsed.code || "memory_review_topic 失败");
            item.ok = true;
            item.detail = `状态切换为 ${targetState}`;
          } else {
            // User explicitly reviewed and clicked "Confirm Apply", so use actor:"user" per memory-store decision 15/17
            writeStoreCtx.runWrite(() => {
              writeStoreCtx.store.setState(op.topicId, targetState, {
                actor: "user",
                reason: op.reason || "local-console semi-auto dream",
              });
            });
            item.ok = true;
            item.detail = `状态切换为 ${targetState}`;
          }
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

        if (item.ok) {
          if (op.opId) succeededOpIds.add(String(op.opId));
          if (Array.isArray(op.sourceNoteIds)) {
            for (const nid of op.sourceNoteIds) {
              const clean = String(nid || "").trim();
              if (clean) digestAppliedNotes.add(clean);
            }
          }
        }
      } catch (err) {
        item.ok = false;
        item.error = err?.message || String(err);
      }
      results.push(item);
    }

    const succeeded = results.filter((r) => r.ok).length;
    const failed = results.length - succeeded;

    // Only attribute plan-level sourceNoteIds when no per-op attribution was provided AND every op succeeded.
    if (!hasPerOpNoteAttribution && succeeded > 0 && failed === 0) {
      for (const nid of sourceNoteIds || []) {
        const clean = String(nid || "").trim();
        if (clean) digestAppliedNotes.add(clean);
      }
    }

    // Track per-note completion and target topics for safe noteTopicCompact
    const blockedNotes = new Set();
    const noteTargets = new Map();
    const resultByOpId = new Map(results.map((r) => [String(r.opId || ""), r]));
    const writeTypes = new Set(["create", "append", "replace", "supersede", "move", "review"]);

    for (const op of allOps) {
      const nids = Array.isArray(op.sourceNoteIds)
        ? op.sourceNoteIds.map((x) => String(x || "").trim()).filter(Boolean)
        : !hasPerOpNoteAttribution
          ? (sourceNoteIds || []).map((x) => String(x || "").trim()).filter(Boolean)
          : [];
      if (!nids.length) continue;

      if (op.checked === false && !op.applied) {
        for (const nid of nids) blockedNotes.add(nid);
        continue;
      }
      const r = op.opId ? resultByOpId.get(String(op.opId)) : null;
      const okThis = Boolean(op.applied || (r && r.ok));
      if (!okThis) {
        for (const nid of nids) blockedNotes.add(nid);
        continue;
      }
      const targetTid = String((r && r.topicId) || op.topicId || "").trim();
      if (targetTid && writeTypes.has(op.type)) {
        for (const nid of nids) {
          if (!noteTargets.has(nid)) noteTargets.set(nid, new Set());
          noteTargets.get(nid).add(targetTid);
        }
      }
    }

    // Compact notes whose associated write operations all succeeded and have snapshot available
    const compactedNotes = [];
    if (noteSnapshots && noteSnapshots.snap) {
      let liveRows = null;
      try {
        liveRows = writeStoreCtx.store.topics() || [];
      } catch {}
      for (const nid of digestAppliedNotes) {
        if (blockedNotes.has(nid)) continue;
        const snap = noteSnapshots.snap[nid];
        const tSet = noteTargets.get(nid);
        if (!snap || !tSet || !tSet.size) continue;
        const compactRes = writeStoreCtx.runWrite(() =>
          noteTopicCompact(writeStoreCtx.store, nid, {
            targets: Array.from(tSet),
            baseline: noteSnapshots.baseline || {},
            snapshot: snap,
            doneOk: true,
            spawnAt: noteSnapshots.createdAt || startedAt,
            rows: liveRows,
          })
        );
        compactedNotes.push({ topicId: nid, ...compactRes });
      }
    }
    const compactedOkIds = new Set(compactedNotes.filter((c) => c.ok).map((c) => c.topicId));

    // Re-read .integrate.json before final write to avoid overwriting concurrent updates;
    // only mark notes whose current digest still matches the scanned snapshot (avoid swallowing newly appended notes).
    const integrateLatest = readJsonSafe(integratePath, prevIntegrate) || {};
    const dreamedMap =
      integrateLatest.dreamed && typeof integrateLatest.dreamed === "object" ? { ...integrateLatest.dreamed } : {};
    for (const nid of digestAppliedNotes) {
      if (blockedNotes.has(nid)) continue;
      if (compactedOkIds.has(nid)) {
        delete dreamedMap[`topic:${nid}`];
        continue;
      }
      try {
        const full = writeStoreCtx.store.readTopic(nid);
        const currentHash = noteDigestHash(full);
        const scannedHash = sourceNoteHashes && sourceNoteHashes[nid];
        if (scannedHash && currentHash !== scannedHash) {
          // New sentences arrived after scan: record only the scanned snapshot hash so currentHash != dreamedMap[key]
          dreamedMap[`topic:${nid}`] = scannedHash;
        } else {
          dreamedMap[`topic:${nid}`] = currentHash;
        }
      } catch {}
    }

    let roundAudit = null;
    let auditText = "";
    try {
      roundAudit = summarizeDreamRoundAudit(writeStoreCtx.store, startedAt);
      auditText = formatDreamAuditSummary(roundAudit);
    } catch {}

    const finishedAt = Date.now();
    if (succeeded > 0) {
      const nextIntegrate = {
        ...integrateLatest,
        dreamed: dreamedMap,
        lastIntegrateAt: finishedAt,
        lastSuccessAt: finishedAt,
        integrateCount: (Number(integrateLatest.integrateCount) || 0) + 1,
        progress: {
          status: "done",
          source: "local-console-dream",
          reason: "桌面端半自动 Dream",
          startedAt,
          finishedAt,
          updatedAt: finishedAt,
          durMin: Math.round(((finishedAt - startedAt) / 60000) * 100) / 100,
          elapsedMin: Math.round(((finishedAt - startedAt) / 60000) * 100) / 100,
          steps: results.length,
          summary: summary || auditText || `桌面端半自动 Dream 执行 ${succeeded}/${results.length} 项`,
          roundAudit,
        },
        updatedAt: finishedAt,
      };
      writeJsonAtomic(integratePath, nextIntegrate);
      integrateFinalized = true;
    } else {
      const nextIntegrate = {
        ...integrateLatest,
        progress: {
          status: "failed",
          source: "local-console-dream",
          reason: "桌面端半自动 Dream",
          startedAt,
          finishedAt,
          updatedAt: finishedAt,
          error: results.map((r) => r.error).filter(Boolean).join("; ").slice(0, 200) || "全部操作未执行成功",
        },
        updatedAt: finishedAt,
      };
      writeJsonAtomic(integratePath, nextIntegrate);
      integrateFinalized = true;
    }

    // Persist op-level applied state into last-plan.json so retries skip already-applied ops safely
    const saved = loadLastDreamPlan(paths);
    if (saved && saved.plan && Array.isArray(saved.plan.operations) && (!sessionId || saved.sessionId === sessionId)) {
      const updatedOps = saved.plan.operations.map((op) => {
        if (op.opId && succeededOpIds.has(String(op.opId))) {
          return { ...op, applied: true, checked: false };
        }
        return op;
      });
      const anyPending = updatedOps.some((op) => !op.applied);
      if (!anyPending) {
        clearLastDreamPlan(paths);
      } else {
        saveLastDreamPlan(paths, {
          ...saved,
          plan: { ...saved.plan, operations: updatedOps },
        });
      }
    } else if (failed === 0 && succeeded > 0) {
      clearLastDreamPlan(paths);
    }

    return {
      ok: true,
      succeeded,
      failed,
      results,
      compactedNotes,
      backupPath,
      auditText,
      roundAudit,
      durMs: finishedAt - startedAt,
    };
  } finally {
    if (!integrateFinalized) {
      try {
        const cur = readJsonSafe(integratePath, prevIntegrate) || {};
        if (cur.progress && cur.progress.status === "running" && cur.progress.startedAt === startedAt) {
          writeJsonAtomic(integratePath, {
            ...cur,
            progress: {
              ...(prevIntegrate.progress || {}),
              status: "failed",
              source: "local-console-dream",
              finishedAt: Date.now(),
              updatedAt: Date.now(),
              error: "apply 异常中断",
            },
            updatedAt: Date.now(),
          });
        }
      } catch {}
    }
    if (writeStoreCtx) {
      try {
        writeStoreCtx.close();
      } catch {}
    }
    releaseLock();
  }
}
