/**
 * src/dream-pending-instructions.js —— [5.0.4 / Issue #10] 待 dream 执行指令持久化队列（识别 · 幂等 · 回执 · 结算核对）
 *
 * 解决痛点：
 *   1) 会话笔记里写的「【待 dream 执行…】」/「@dream:」指令在 note-compact 压缩时被当作普通素材静默删除；
 *   2) 没有显式回执与结算核对：dream 未执行也报成功；
 *   3) 缺乏幂等键：同一指令在多轮/重喂下可能被重复执行两次。
 */
import crypto from "node:crypto";

export const PENDING_INSTR_META_KEY = "dream.pending.instructions";

const PENDING_INSTR_RE = /【\s*待\s*dream\s*执行[^】]*】|^\s*(?:\[\d{2}:\d{2}\](?:\([^)]+\))?\s*)?(?:@dream|dream\s*待办|待\s*dream\s*执行)\s*[：:]/i;
const NOTE_STAMP_PREFIX_RE = /^\s*(?:\[\d{2}:\d{2}\](?:\([^)]+\))?\s*)+/;
const TOPIC_ID_RE = /\b(T-\d{3,6})\b/;

export function isPendingDreamInstruction(text) {
  return PENDING_INSTR_RE.test(String(text || ""));
}

export function stripNoteStampPrefix(text) {
  return String(text || "").replace(NOTE_STAMP_PREFIX_RE, "").trim();
}

export function normalizeInstructionKey(text) {
  const clean = stripNoteStampPrefix(text)
    .replace(/\s+/g, " ")
    .trim();
  return crypto.createHash("sha256").update(clean, "utf8").digest("hex").slice(0, 16);
}

export function extractTargetTopicId(text) {
  const s = String(text || "");
  const headerM = /【[^】]*\b(T-\d{3,6})\b[^】]*】/.exec(s);
  if (headerM) return headerM[1];
  const anyM = TOPIC_ID_RE.exec(s);
  return anyM ? anyM[1] : null;
}

function readQueue(store) {
  if (!store || typeof store._jsonMeta !== "function") return [];
  const raw = store._jsonMeta(PENDING_INSTR_META_KEY, []);
  return Array.isArray(raw) ? raw.slice() : [];
}

function writeQueue(store, list) {
  if (!store || typeof store._setJsonMeta !== "function") return;
  store._setJsonMeta(PENDING_INSTR_META_KEY, Array.isArray(list) ? list : []);
}

function writeAudit(store, op, { topicId = null, sentenceId = null, actor = "runtime", text = "", detail = {} } = {}) {
  try {
    if (store && typeof store._audit === "function") {
      store._audit(op, {
        at: typeof store.nowMs === "function" ? store.nowMs() : Date.now(),
        topicId,
        sentenceId,
        newText: text ? String(text).slice(0, 300) : "",
        actor,
        detail,
      });
    }
  } catch { /* 审计失败不阻断主链路 */ }
}

/**
 * 幂等入队一条「待 dream 执行」指令：
 *   - 若同 key 指令已 status=done ⇒ 直接返回 idempotent:true, status:"done"，绝不重新排队或重复执行；
 *   - 若同 key 指令已 status=pending ⇒ 直接返回 idempotent:true, status:"pending"；
 *   - 新指令（或用户显式重新提交已 failed 的指令）⇒ 置为 pending 并写入持久化队列 + audit。
 */
export function enqueuePendingInstruction(store, { text, noteTopicId = null, noteSentenceId = null, source = "memory_note", actor = "runtime" } = {}) {
  const cleanText = stripNoteStampPrefix(text);
  if (!cleanText || !isPendingDreamInstruction(text)) {
    return { ok: false, skipped: true, reason: "not_pending_instruction" };
  }
  const key = normalizeInstructionKey(cleanText);
  const targetTopicId = extractTargetTopicId(cleanText);
  const list = readQueue(store);
  const now = store && typeof store.nowMs === "function" ? store.nowMs() : Date.now();

  const existingIdx = list.findIndex((r) => r && r.key === key);
  if (existingIdx >= 0) {
    const cur = list[existingIdx];
    if (cur.status === "done") {
      return { ok: true, idempotent: true, status: "done", record: cur };
    }
    if (cur.status === "pending") {
      return { ok: true, idempotent: true, status: "pending", record: cur };
    }
    // status === "failed" 且用户显式重投：重置为 pending 再次排队
    const revived = {
      ...cur,
      noteTopicId: noteTopicId || cur.noteTopicId || null,
      noteSentenceId: noteSentenceId != null ? noteSentenceId : cur.noteSentenceId,
      targetTopicId: targetTopicId || cur.targetTopicId || null,
      text: cleanText,
      status: "pending",
      attempts: 0,
      lastError: "",
      receipt: null,
      updatedAt: now,
      source,
    };
    list[existingIdx] = revived;
    writeQueue(store, list);
    writeAudit(store, "dream.instruction.enqueue", {
      topicId: revived.targetTopicId || revived.noteTopicId,
      sentenceId: revived.noteSentenceId,
      actor,
      text: cleanText,
      detail: { id: revived.id, key, source, revived: true },
    });
    return { ok: true, idempotent: false, revived: true, status: "pending", record: revived };
  }

  let maxSeq = 0;
  for (const r of list) {
    const m = /^DI-(\d+)$/.exec(String((r && r.id) || ""));
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  const id = "DI-" + String(maxSeq + 1).padStart(4, "0");
  const record = {
    id,
    key,
    noteTopicId: noteTopicId || null,
    noteSentenceId: noteSentenceId != null ? Number(noteSentenceId) : null,
    targetTopicId: targetTopicId || null,
    text: cleanText,
    status: "pending",
    attempts: 0,
    maxAttempts: 3,
    createdAt: now,
    updatedAt: now,
    resolvedAt: null,
    lastError: "",
    receipt: null,
    source,
  };
  list.push(record);
  writeQueue(store, list);
  writeAudit(store, "dream.instruction.enqueue", {
    topicId: record.targetTopicId || record.noteTopicId,
    sentenceId: record.noteSentenceId,
    actor,
    text: cleanText,
    detail: { id, key, source },
  });
  return { ok: true, idempotent: false, status: "pending", record };
}

export function listPendingInstructions(store, { status = null } = {}) {
  const list = readQueue(store);
  if (!status) return list;
  return list.filter((r) => r && r.status === status);
}

/**
 * 在 noteCompactTopic 删除笔记快照句前扫描：
 *   - 凡匹配待执行指令的句子，先幂等升格入持久化队列（保证即使笔记正文被压缩成指针行，指令也绝不丢失）。
 */
export function promoteInstructionsBeforeCompact(store, sentences, noteTopicId) {
  const promoted = [];
  for (const s of Array.isArray(sentences) ? sentences : []) {
    const tx = String((s && s.text) || "");
    if (!isPendingDreamInstruction(tx)) continue;
    const res = enqueuePendingInstruction(store, {
      text: tx,
      noteTopicId,
      noteSentenceId: s && s.id != null ? s.id : null,
      source: "note-compact-promote",
    });
    if (res && res.ok && res.record) promoted.push(res.record);
  }
  return promoted;
}

/**
 * 显式回执（供 memory_dream_ack 调用）：
 *   - 幂等：若指令已是 done，再次 ack 直接返回 alreadyDone:true；
 *   - 标记 done / failed，写入 receipt 与 audit。
 */
export function ackPendingInstruction(store, { id = null, key = null, status = "done", receipt = "", actor = "dream" } = {}) {
  const wantStatus = status === "failed" ? "failed" : "done";
  const list = readQueue(store);
  const idx = list.findIndex((r) => r && ((id && r.id === String(id).trim()) || (key && r.key === String(key).trim())));
  if (idx < 0) {
    return { ok: false, code: "NOT_FOUND", message: "未找到待执行指令：" + String(id || key || "") };
  }
  const cur = list[idx];
  if (cur.status === "done") {
    return { ok: true, idempotent: true, alreadyDone: true, record: cur };
  }
  const now = store && typeof store.nowMs === "function" ? store.nowMs() : Date.now();
  const next = {
    ...cur,
    status: wantStatus,
    receipt: String(receipt || "").trim().slice(0, 500),
    lastError: wantStatus === "failed" ? String(receipt || "dream_reported_failed").slice(0, 300) : "",
    updatedAt: now,
    resolvedAt: now,
  };
  list[idx] = next;
  writeQueue(store, list);
  writeAudit(store, wantStatus === "done" ? "dream.instruction.done" : "dream.instruction.fail", {
    topicId: next.targetTopicId || next.noteTopicId,
    sentenceId: next.noteSentenceId,
    actor,
    text: next.text,
    detail: { id: next.id, key: next.key, status: wantStatus, receipt: next.receipt },
  });
  return { ok: true, idempotent: false, alreadyDone: false, record: next };
}

/**
 * 为 dream 任务书渲染高优先级「待执行指令队列」区块，并返回本轮投喂的指令 id 列表。
 */
export function renderPendingInstructionsPromptBlock(store) {
  const pending = listPendingInstructions(store, { status: "pending" });
  if (!pending.length) return { block: "", fedIds: [] };
  const lines = [
    "## 【必办 · 待 dream 执行指令队列】（本轮最高优先级，未完成前严禁忽略）",
    "下列指令来自会话笔记或显式排队，**不得当作普通笔记内容蒸馏或忽略**：",
    "1. 按指令要求调用对应工具（`memory_correct` / `memory_dream_patch` / `memory_split_topic` / `memory_forget`）真实落库；",
    "2. 每条执行完成后，**必须**调用 `memory_dream_ack({ id: \"DI-xxxx\", status: \"done\", receipt: \"实际改动的句ID与结果\" })`（确因条件不满足无法执行时传 `status: \"failed\"` 并说明原因）；",
    "3. 未调用 `memory_dream_ack` 的指令在结算时不会被当作完成，系统会告警并保留重试。",
    "",
  ];
  const fedIds = [];
  for (const r of pending) {
    fedIds.push(r.id);
    const tgt = r.targetTopicId ? `目标 ${r.targetTopicId} · ` : "";
    lines.push(`- **[${r.id}]**（${tgt}尝试 ${r.attempts}/${r.maxAttempts} · key=${r.key}）：${r.text}`);
  }
  lines.push("");
  return { block: lines.join("\n"), fedIds };
}

/**
 * Dream 结算核对：
 *   - 对本轮投喂但仍处于 `pending`（dream 未调 memory_dream_ack）的指令：
 *     递增 attempts；达到 maxAttempts 则转 `failed`，否则保留 `pending` 下轮重喂；
 *     记录 `dream.instruction.unhandled` 审计并返回 unhandled/failed 供 health & noticeSettle 告警。
 */
export function settlePendingInstructions(store, { fedIds = [] } = {}) {
  const ids = Array.isArray(fedIds) ? fedIds.filter(Boolean) : [];
  if (!ids.length) return { handled: 0, unhandled: [], failed: [], pendingRemaining: listPendingInstructions(store, { status: "pending" }).length };

  const fedSet = new Set(ids);
  const list = readQueue(store);
  const now = store && typeof store.nowMs === "function" ? store.nowMs() : Date.now();
  let handled = 0;
  const unhandled = [];
  const failed = [];
  let changed = false;

  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!r || !fedSet.has(r.id)) continue;
    if (r.status === "done") {
      handled += 1;
      continue;
    }
    if (r.status === "failed") {
      failed.push(r);
      continue;
    }
    // 仍为 pending：dream 未调用 memory_dream_ack
    const nextAttempts = (Number(r.attempts) || 0) + 1;
    const maxAtt = Math.max(1, Number(r.maxAttempts) || 3);
    const exhausted = nextAttempts >= maxAtt;
    const nextRec = {
      ...r,
      attempts: nextAttempts,
      status: exhausted ? "failed" : "pending",
      lastError: exhausted ? `dream_did_not_ack_within_${maxAtt}_attempts` : "dream_did_not_ack_will_retry",
      updatedAt: now,
      resolvedAt: exhausted ? now : null,
    };
    list[i] = nextRec;
    changed = true;
    unhandled.push(nextRec);
    if (exhausted) failed.push(nextRec);
    writeAudit(store, exhausted ? "dream.instruction.fail" : "dream.instruction.unhandled", {
      topicId: nextRec.targetTopicId || nextRec.noteTopicId,
      sentenceId: nextRec.noteSentenceId,
      actor: "runtime",
      text: nextRec.text,
      detail: { id: nextRec.id, key: nextRec.key, attempts: nextAttempts, maxAttempts: maxAtt, exhausted },
    });
  }

  if (changed) writeQueue(store, list);
  const pendingRemaining = list.filter((x) => x && x.status === "pending").length;
  return { handled, unhandled, failed, pendingRemaining };
}
