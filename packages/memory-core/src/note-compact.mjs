import { isNoteTopicName } from "./guards.mjs";
import { promoteInstructionsBeforeCompact } from "./pending-instructions.mjs";

// 双格式：兼容 legacy（已提炼 → T-xxxx）与新指针行（<YYYY-MM-DD> 已提炼 N 句 → T-…）
export const NOTE_POINTER_LOOSE_RE = /(已提炼\s*→\s*T-\d+)|(^\d{4}-\d{2}-\d{2} 已提炼 \d+ 句 → T-\d+)/;
export const NOTE_POINTER_STRICT_RE =
  /^\d{4}-\d{2}-\d{2} 已提炼 \d+ 句 → T-\d+(?:\/T-\d+)*(?:[（(][^）)]*sid8=[0-9a-f]{8}[^）)]*[）)])?$/;
export const NOTE_COMPACT_TTL_MS = 30 * 60 * 1000;
const NOTE_COMPACT_PENDING_INDEX = "noteCompact:pendingIndex";
const NOTE_COMPACT_LOCK_MS = 5 * 60 * 1000;
const NOTE_COMPACT_LOCK = new Map();

export function isAnyNotePointerText(text) {
  return NOTE_POINTER_LOOSE_RE.test(String(text == null ? "" : text).trim());
}

export function isStrictNotePointer(text) {
  return NOTE_POINTER_STRICT_RE.test(String(text == null ? "" : text).trim());
}

export function notePointerTargets(pointer) {
  const ids = String(pointer == null ? "" : pointer).match(/T-\d+/g) || [];
  return [...new Set(ids.map(String))];
}

/**
 * Format canonical note pointer line: `<YYYY-MM-DD> 已提炼 <N> 句 → <T-id list>（原文 session_search sid8=<sid8> 可回溯）`
 */
export function noteFormatPointer(o) {
  const opts = o || {};
  const d = new Date(Number.isFinite(Number(opts.at)) ? Number(opts.at) : Date.now());
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const targets = [
    ...new Set((Array.isArray(opts.targets) ? opts.targets : []).map(String).filter((x) => /^T-\d+$/.test(x))),
  ];
  const sid8 = String(opts.sid8 || "").trim();
  return (
    `${day} 已提炼 ${Math.max(0, Math.floor(Number(opts.count) || 0))} 句 → ${targets.join("/") || "T-0000"}` +
    (sid8 ? `（原文 session_search sid8=${sid8} 可回溯）` : "")
  );
}

function noteTopicState(store, topicRef) {
  try {
    if (!store || typeof store.readTopic !== "function") return { ok: false, error: "store-unavailable" };
    const rt = store.readTopic(topicRef);
    const sentences = (rt && rt.sentences) || [];
    return {
      ok: true,
      id: String((rt && rt.id) || ""),
      name: String((rt && rt.name) || ""),
      state: String((rt && rt.state) || ""),
      sentences,
    };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

export function noteTakeSnapshot(store, topicIds, rowsOpt) {
  const snap = {};
  try {
    if (!store) return snap;
    const ids =
      Array.isArray(topicIds) && topicIds.length
        ? topicIds.map(String)
        : (Array.isArray(rowsOpt) ? rowsOpt : store.topics() || [])
            .filter((t) => t && isNoteTopicName(t.name) && String(t.state || "") !== "archived")
            .map((t) => String(t.id));
    for (const id of ids) {
      const st = noteTopicState(store, id);
      if (!st.ok) continue;
      let maxId = 0;
      const sha = {};
      for (const s of st.sentences) {
        const sid = Number(s && s.id);
        if (!Number.isFinite(sid)) continue;
        if (sid > maxId) maxId = sid;
        sha[String(sid)] = String((s && s.sha) || "");
      }
      snap[id] = { topicName: st.name, maxId, count: st.sentences.length, sha, createdAt: Date.now() };
    }
  } catch {}
  return snap;
}

export function noteTakeTargetBaseline(store) {
  const base = {};
  try {
    if (!store || typeof store.topics !== "function") return base;
    for (const t of store.topics() || []) {
      if (!t || !t.id) continue;
      base[String(t.id)] = {
        name: String(t.name || ""),
        state: String(t.state || ""),
        writeCount: Number(t.writeCount || 0),
        createdAt: Number(t.createdAt || 0),
        updatedAt: Number(t.updatedAt || 0),
      };
    }
  } catch {}
  return base;
}

export function noteTakeDreamSnapshots(store, topicIds = null) {
  const out = { snap: {}, baseline: {}, rows: [], createdAt: Date.now() };
  try {
    if (!store || typeof store.topics !== "function") return out;
    const rows = store.topics() || [];
    out.rows = rows;
    for (const t of rows) {
      if (!t || !t.id) continue;
      out.baseline[String(t.id)] = {
        name: String(t.name || ""),
        state: String(t.state || ""),
        writeCount: Number(t.writeCount || 0),
        createdAt: Number(t.createdAt || 0),
        updatedAt: Number(t.updatedAt || 0),
      };
    }
    out.snap = noteTakeSnapshot(store, topicIds, rows);
  } catch {}
  return out;
}

function noteCompactMetaGet(store, key) {
  try {
    const be = store && store.be;
    return be && typeof be.getMeta === "function" ? be.getMeta(key) : null;
  } catch {
    return null;
  }
}

function noteCompactMetaSet(store, key, val) {
  try {
    const be = store && store.be;
    if (be && typeof be.setMeta === "function") be.setMeta(key, String(val));
  } catch {}
}

function noteCompactMetaDel(store, key) {
  try {
    const be = store && store.be;
    if (be && typeof be.deleteMeta === "function") be.deleteMeta(key);
  } catch {}
}

function notePendingKey(topicId) {
  return `noteCompact:pending:${String(topicId)}`;
}

function notePendingIndexList(store) {
  try {
    const raw = noteCompactMetaGet(store, NOTE_COMPACT_PENDING_INDEX);
    const a = raw ? JSON.parse(raw) : [];
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}

function notePendingIndexSet(store, ids) {
  noteCompactMetaSet(
    store,
    NOTE_COMPACT_PENDING_INDEX,
    JSON.stringify([...new Set((ids || []).map(String))].slice(0, 200))
  );
}

function notePendingGet(store, topicId) {
  try {
    const raw = noteCompactMetaGet(store, notePendingKey(topicId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function notePendingPut(store, topicId, rec) {
  noteCompactMetaSet(store, notePendingKey(topicId), JSON.stringify(rec));
  const ids = notePendingIndexList(store);
  if (ids.indexOf(String(topicId)) < 0) {
    ids.push(String(topicId));
    notePendingIndexSet(store, ids);
  }
}

function notePendingDel(store, topicId) {
  noteCompactMetaDel(store, notePendingKey(topicId));
  notePendingIndexSet(
    store,
    notePendingIndexList(store).filter((x) => x !== String(topicId))
  );
}

export function notePendingList(store) {
  const out = [];
  for (const tid of notePendingIndexList(store)) {
    const rec = notePendingGet(store, tid);
    if (rec) out.push(rec);
  }
  return out;
}

export function noteCompactValidate(store, o) {
  const opts = o || {};
  const errors = [];
  if (opts.doneOk !== true) errors.push("doneOk=false（本轮未成功落盘）");
  const ptrTargets = notePointerTargets(opts.pointer);
  const targets = [...new Set((Array.isArray(opts.targets) ? opts.targets : []).map(String))];
  if (!targets.length) errors.push("targets 为空");

  const sameSet = targets.length === ptrTargets.length && targets.every((x) => ptrTargets.indexOf(x) >= 0);
  if (!sameSet && opts.allowPointerMismatch !== true) {
    errors.push(
      `targets 与 pointer 的 T-id 不一致（pointer=${ptrTargets.join("/") || "-"}；targets=${targets.join("/") || "-"}）`
    );
  }
  if (opts.requirePointerFormat !== false && !isStrictNotePointer(opts.pointer)) {
    errors.push("pointer 不是严格指针行（需含「日期 + 已提炼 N 句 → T-…」，sid8 可选）");
  }

  let rows = Array.isArray(opts.rows) ? opts.rows : null;
  if (!rows) {
    try {
      rows = store && typeof store.topics === "function" ? store.topics() || [] : [];
    } catch {
      rows = [];
    }
  }
  const byId = new Map(rows.map((t) => [String(t.id), t]));
  const freshRow = (tid) => {
    try {
      const be = store && store.be;
      if (be && typeof be.getTopicById === "function") {
        const r = be.getTopicById(tid);
        if (r) return r;
      }
    } catch {}
    return byId.get(tid) || null;
  };

  const baseline = opts.baseline && typeof opts.baseline === "object" ? opts.baseline : {};
  for (const tid of targets) {
    const cur = freshRow(tid);
    if (!cur) {
      errors.push(`${tid} 不存在（指针目标必须真实存在）`);
      continue;
    }
    if (isNoteTopicName(cur.name)) errors.push(`${tid} 是笔记主题（禁止指针指向笔记主题）`);
    if (String(cur.state || "") === "archived") errors.push(`${tid} 已归档（不能作为收敛目标）`);
    const base = baseline[tid];
    if (base) {
      if (!(Number(cur.writeCount || 0) > Number(base.writeCount || 0))) {
        errors.push(
          `${tid} writeCount 未增长（${Number(base.writeCount || 0)}→${Number(cur.writeCount || 0)}；必须真实写入目标主题）`
        );
      }
    } else if (!(Number(cur.createdAt || 0) > Number(opts.spawnAt || 0))) {
      errors.push(`${tid} 非本轮新建（createdAt=${Number(cur.createdAt || 0)} ≤ spawnAt=${Number(opts.spawnAt || 0)}）`);
    }
  }
  return { ok: errors.length === 0, errors };
}

/**
 * Compact a note topic after distillation:
 * C2' validation -> persist pending -> promote @dream instructions -> append pointer -> delete snapshot-matched sentences -> 3 hard assertions (rollback on fail).
 */
export function noteTopicCompact(store, topicId, opts) {
  const o = opts || {};
  const emit = typeof o.onEvent === "function" ? o.onEvent : () => {};
  const warn = typeof o.warn === "function" ? o.warn : () => {};
  const tid = String(topicId || "");
  const now = Number.isFinite(Number(o.now)) ? Number(o.now) : Date.now();
  if (!tid) return { ok: false, code: "BAD_ARG", errors: ["topicId 为空"] };

  const lockedAt = NOTE_COMPACT_LOCK.get(tid);
  if (lockedAt && now - lockedAt < NOTE_COMPACT_LOCK_MS) {
    return { ok: false, code: "LOCKED", errors: [`per-topic 处理锁未释放（${now - lockedAt}ms）`] };
  }
  NOTE_COMPACT_LOCK.set(tid, now);

  try {
    const st0 = noteTopicState(store, tid);
    if (!st0.ok) return { ok: false, code: "READ_FAILED", errors: [st0.error || "readTopic 失败"] };
    if (isNoteTopicName(st0.name) !== true) {
      return { ok: false, code: "NOT_NOTE_TOPIC", errors: [`目标不是笔记主题：${st0.name}`] };
    }
    if (String(st0.state || "") === "archived") {
      notePendingDel(store, tid);
      emit("note", `compact-reject-archived ${tid}`);
      return {
        ok: false,
        code: "ARCHIVED",
        topicId: tid,
        errors: ["笔记主题已归档（archived 只读），拒绝收敛"],
      };
    }

    if (st0.sentences.length === 1 && isAnyNotePointerText(st0.sentences[0].text)) {
      notePendingDel(store, tid);
      emit("note", `compact-skip-already-distilled ${tid}`);
      return {
        ok: true,
        topicId: tid,
        skip: "already-distilled",
        deleted: [],
        skipped: [],
        pointerSentenceId: st0.sentences[0].id,
        pointerText: String(st0.sentences[0].text),
        targets: [],
      };
    }

    const snap = o.snapshot;
    if (!snap || !Number.isFinite(Number(snap.maxId))) {
      return { ok: false, code: "NO_SNAPSHOT", errors: ["缺少启动快照（规划前未拍到该主题）"] };
    }
    if (Number(snap.count) === 0) {
      notePendingDel(store, tid);
      return { ok: true, topicId: tid, skip: "empty-snapshot", deleted: [], skipped: [], targets: [] };
    }

    const targets = [...new Set((Array.isArray(o.targets) ? o.targets : []).map(String))];
    let pointerText = "";
    const regenerated = true;
    try {
      let sid8 = "";
      try {
        const m = /^([^\s/\\]{1,200})\/([0-9a-f]{8})/.exec(String(st0.name));
        if (m) sid8 = m[2];
      } catch {}
      pointerText = noteFormatPointer({ count: Number(snap.count) || 0, targets, sid8, at: now });
      emit("note", `compact-pointer-regen ${tid} targets=${targets.join("/")}`);
    } catch {
      pointerText = "";
    }

    if (!pointerText || !isStrictNotePointer(pointerText)) {
      emit("note", `compact-pointer-not-strict ${tid} ptr=${String(pointerText).slice(0, 100)}`);
      return {
        ok: false,
        code: "POINTER_NOT_STRICT",
        errors: [`重生成的指针未通过严格判据：${String(pointerText).slice(0, 120)}`],
      };
    }

    const v = noteCompactValidate(store, {
      pointer: pointerText,
      targets,
      baseline: o.baseline || {},
      doneOk: o.doneOk,
      spawnAt: o.spawnAt,
      rows: o.rows,
      allowPointerMismatch: true,
      requirePointerFormat: true,
    });
    if (!v.ok) {
      emit("note", `compact-skip ${tid} ${v.errors.join(" / ").slice(0, 180)}`);
      return { ok: false, code: "VALIDATION_FAILED", errors: v.errors };
    }

    const live = noteTopicState(store, tid).sentences || [];
    const baselineSubset = {};
    for (const t of targets) {
      const b = (o.baseline || {})[t];
      if (b) baselineSubset[t] = b;
    }

    const rec = {
      topicId: tid,
      snapshot: {
        maxId: Number(snap.maxId),
        count: Number(snap.count) || 0,
        sha: snap.sha || {},
        createdAt: Number(snap.createdAt) || now,
      },
      pointer: pointerText,
      targets,
      pointerRegenerated: regenerated,
      baseline: baselineSubset,
      spawnAt: Number(o.spawnAt) || 0,
      createdAt: now,
      ttlMs: NOTE_COMPACT_TTL_MS,
    };
    notePendingPut(store, tid, rec);

    let pointerSentenceId = null;
    const existed = live.filter((s) => String((s && s.text) || "") === pointerText);
    if (existed.length) {
      pointerSentenceId = existed[existed.length - 1].id;
    } else {
      const wr = store.appendSentence({ topic: tid, text: pointerText, src: "note-compact", actor: "runtime" });
      pointerSentenceId = (wr && wr.sentenceId) || null;
    }

    try {
      const snapSents = live.filter((s) => s && Number.isFinite(Number(s.id)) && Number(s.id) <= Number(snap.maxId));
      promoteInstructionsBeforeCompact(store, snapSents, tid);
    } catch {}

    const outside = new Map();
    for (const s of live) {
      const sid = Number(s && s.id);
      if (Number.isFinite(sid) && sid > Number(snap.maxId)) {
        outside.set(String(sid), String((s && s.sha) || ""));
      }
    }

    const deleted = [];
    const skipped = [];
    for (const s of live) {
      const sid = Number(s && s.id);
      if (!Number.isFinite(sid) || sid > Number(snap.maxId)) continue;
      if (pointerSentenceId != null && String(sid) === String(pointerSentenceId)) continue;
      const wantSha = snap.sha ? snap.sha[String(sid)] : "";
      if (!wantSha) {
        skipped.push({ id: sid, why: "no-sha-in-snapshot" });
        continue;
      }
      if (String((s && s.sha) || "") !== String(wantSha)) {
        skipped.push({ id: sid, why: "sha-mismatch" });
        continue;
      }
      try {
        store.deleteSentence(tid, { sentenceId: sid }, { actor: "runtime", reason: "note-compact" });
        deleted.push(sid);
      } catch (eD) {
        const code = (eD && eD.code) || "";
        skipped.push({
          id: sid,
          why: code === "SENTENCE_NOT_FOUND" ? "already-missing" : `delete-failed:${code || String(eD)}`,
        });
      }
    }

    const after = noteTopicState(store, tid).sentences || [];
    const errs = [];
    const snapAlive = after.filter((s) => {
      const sid = Number(s && s.id);
      if (!Number.isFinite(sid) || sid > Number(snap.maxId)) return false;
      const want = snap.sha ? snap.sha[String(sid)] : "";
      return Boolean(want) && String((s && s.sha) || "") === String(want);
    });
    if (snapAlive.length) {
      errs.push(`断言①失败：快照内仍有 live 且 sha 匹配的句 ${snapAlive.map((s) => s.id).join(",")}`);
    }
    const ptrs = after.filter((s) => isAnyNotePointerText(s && s.text));
    if (ptrs.length !== 1) {
      errs.push(`断言②失败：指针句数量=${ptrs.length}（应恰好 1 条）`);
    }
    for (const [sid, sha] of outside) {
      const cur = after.find((s) => String(s && s.id) === sid);
      if (!cur || String((cur && cur.sha) || "") !== sha) {
        errs.push(`断言③失败：快照外句被删/改 id=${sid}`);
        break;
      }
    }

    if (errs.length) {
      try {
        if (pointerSentenceId != null) {
          store.deleteSentence(tid, { sentenceId: pointerSentenceId }, { actor: "runtime", reason: "note-compact-rollback" });
        }
      } catch {}
      for (const sid of deleted) {
        const old = live.find((s) => Number(s && s.id) === sid);
        if (!old) continue;
        try {
          store.appendSentence({
            topic: tid,
            text: String((old && old.text) || ""),
            src: "note-compact-rollback",
            actor: "runtime",
          });
        } catch {}
      }
      emit("note", `compact-rollback ${tid} ${errs.join(" / ").slice(0, 180)}`);
      return { ok: false, code: "ASSERT_FAILED", errors: errs, deleted, skipped };
    }

    notePendingDel(store, tid);
    emit("note", `compact-ok ${tid} deleted=${deleted.length} skipped=${skipped.length} ptr=${pointerSentenceId}`);
    return {
      ok: true,
      topicId: tid,
      deleted,
      skipped,
      pointerSentenceId,
      pointerText,
      targets,
      pointerRegenerated: regenerated,
    };
  } catch (e) {
    warn(`笔记收敛异常（保留 pending 待重试）：${tid} — ${(e && e.message) || String(e)}`);
    return { ok: false, code: "THROW", errors: [String((e && e.message) || e)] };
  } finally {
    NOTE_COMPACT_LOCK.delete(tid);
  }
}

export function noteCompactReplayPending(store, opts) {
  const o = opts || {};
  const now = Number.isFinite(Number(o.now)) ? Number(o.now) : Date.now();
  const emit = typeof o.onEvent === "function" ? o.onEvent : () => {};
  const res = { scanned: 0, redone: 0, expired: 0, failed: 0, details: [] };
  if (!store || typeof store.topics !== "function") return res;
  let rows = [];
  try {
    rows = store.topics() || [];
  } catch {
    rows = [];
  }
  for (const rec of notePendingList(store)) {
    res.scanned += 1;
    const tid = String(rec.topicId || "");
    const age = now - Number(rec.createdAt || 0);
    if (!Number.isFinite(age) || age > Number(rec.ttlMs || NOTE_COMPACT_TTL_MS)) {
      notePendingDel(store, tid);
      res.expired += 1;
      emit("note", `compact-pending-expired ${tid} age=${age}`);
      continue;
    }
    const r = noteTopicCompact(store, tid, {
      pointer: rec.pointer,
      targets: rec.targets,
      baseline: rec.baseline || {},
      snapshot: rec.snapshot,
      doneOk: true,
      spawnAt: rec.spawnAt,
      now,
      rows,
      onEvent: o.onEvent,
      warn: o.warn,
    });
    if (r.ok) {
      res.redone += 1;
      res.details.push({ topicId: tid, deleted: (r.deleted || []).length, skip: r.skip || "" });
    } else {
      res.failed += 1;
      res.details.push({ topicId: tid, code: r.code, errors: (r.errors || []).slice(0, 3) });
    }
  }
  return res;
}
