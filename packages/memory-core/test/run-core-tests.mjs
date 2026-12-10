import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  openMemoryStore,
  createMemoryCore,
  createLocalStandardAuth,
  createCloudAuth,
  createHostAuth,
  stripMemoryLineDecorations,
  CONFLICT_MARK_RE,
  topicDbSearchTopics,
  topicDbRenderSearch,
  TOOL_DEFINITIONS,
  noteTakeDreamSnapshots,
  noteTopicCompact,
  isStrictNotePointer,
} from "../src/index.mjs";

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "memory-core-test-"));
const dbPath = path.join(tmpRoot, ".memtopic", "mem.db");
const memoryRoot = path.join(tmpRoot, "memory");
fs.mkdirSync(memoryRoot, { recursive: true });
fs.writeFileSync(path.join(memoryRoot, "global.md"), "# 全局记忆\n- 称呼：starry\n", "utf8");
fs.writeFileSync(path.join(memoryRoot, "index.md"), "# 记忆索引\n- 插件解耦 -> T-0001\n", "utf8");

let passed = 0;
let failed = 0;

async function runTest(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`FAIL  ${name}`);
    console.error(err && err.stack ? err.stack : err);
  }
}

function parseJsonResult(res) {
  assert.ok(res && typeof res.text === "string", "tool result must have text");
  return JSON.parse(res.text);
}

// Seed a real SQLite topic DB
const storeCtx = await openMemoryStore({ dbPath, createIfMissing: true });
const topicA = storeCtx.runWrite(() => {
  const cr = storeCtx.store.createTopic({
    name: "核心解耦架构验证",
    triggers: ["核心解耦", "memory-core", "云端收件箱"],
    actor: "dream",
  });
  storeCtx.store.setState(cr.id, "active", { actor: "runtime", reason: "seed" });
  storeCtx.store.appendSentence({
    topic: cr.id,
    text: "旧结论：端口使用 8080 且不支持 HTTPS。",
    src: "docs/arch.md",
    actor: "dream",
  });
  storeCtx.store.appendSentence({
    topic: cr.id,
    text: "新结论：统一使用 memory-core 作为唯一真源。",
    src: "docs/arch.md",
    actor: "dream",
  });
  storeCtx.store.appendSentence({
    topic: cr.id,
    text: "待删除测试句：临时调试标记 xyz-991。",
    src: "docs/tmp.md",
    actor: "dream",
  });
  storeCtx.store.appendSentence({
    topic: cr.id,
    text: "待编辑测试句：默认同步间隔 60 分钟。",
    src: "docs/sync.md",
    actor: "dream",
  });
  return cr.id;
});

const dreamAuth = createHostAuth(async () => ({
  allowed: true,
  role: "dream",
  actor: "dream-test",
  convId: "conv-dream-001",
  cwd: tmpRoot,
}));

try {
  await runTest("T0: TOOL_DEFINITIONS exposes 17 tools including memory_bootstrap", async () => {
    const names = TOOL_DEFINITIONS.map((t) => t.name);
    assert.equal(names.length, 17);
    assert.ok(names.includes("memory_bootstrap"));
    assert.ok(names.includes("memory_search"));
    assert.ok(names.includes("memory_read"));
    assert.ok(names.includes("memory_note"));
    assert.ok(names.includes("memory_move_sentences"));
  });

  await runTest("T1: memory_bootstrap works in both local memoryRoot and cloud stableBundle modes", async () => {
    const localCore = createMemoryCore({ storeContext: storeCtx, memoryRoot });
    const localRes = await localCore.callTool("memory_bootstrap", {});
    assert.match(localRes.text, /称呼：starry/);
    assert.match(localRes.text, /插件解耦/);
    assert.match(localRes.text, /核心解耦架构验证/);

    const cloudCore = createMemoryCore({
      storeContext: storeCtx,
      mode: "cloud",
      stableBundle: {
        globalMd: "# Cloud Global\n- from bundle",
        indexMd: "# Cloud Index\n- cloud-only",
      },
    });
    const cloudRes = await cloudCore.callTool("memory_bootstrap", {});
    assert.match(cloudRes.text, /from bundle/);
    assert.match(cloudRes.text, /cloud-only/);
    assert.ok(!cloudRes.text.includes("称呼：starry"), "cloud mode should use stableBundle, not local disk");
  });

  await runTest("T2: stripMemoryLineDecorations + verbatim copy-paste from memory_read works across ALL write entries", async () => {
    const core = createMemoryCore({
      storeContext: storeCtx,
      memoryRoot,
      authAdapter: dreamAuth,
      isDreamActive: () => true,
    });

    // 1) Read topic in dream mode (includes [#id], [YYYY-MM-DD], and ⟪src⟫)
    const readRes = await core.callTool("memory_read", { topic: topicA });
    const lines = readRes.text.split("\n").filter((l) => l.startsWith("- "));
    assert.equal(lines.length, 4);
    assert.match(lines[0], /^- \[#\d+\] \[\d{4}-\d{2}-\d{2}\] .*⟪docs\/arch\.md⟫$/);

    // 2) Verbatim copy-paste into memory_correct
    const oldPortLine = lines[0];
    const corrRes = parseJsonResult(
      await core.callTool("memory_correct", {
        topic: topicA,
        oldText: oldPortLine,
        newText: "现结论：统一走 HTTPS 443 端口。",
        reason: "5.1 定稿",
      })
    );
    assert.equal(corrRes.ok, true, `memory_correct failed: ${JSON.stringify(corrRes)}`);

    // 3) Read again -> superseded sentence gets （取代旧版） badge; verify verbatim copy-paste into memory_write(replace)
    const readAfterCorr = await core.callTool("memory_read", { topic: topicA });
    assert.ok(readAfterCorr.text.includes(" · 含 1 条旧句已被取代"), "header should show superseded count");
    const lines2 = readAfterCorr.text.split("\n").filter((l) => l.startsWith("- "));
    const replacedTargetLine = lines2.find((l) => l.includes("现结论：统一走 HTTPS 443 端口。"));
    assert.ok(replacedTargetLine, "superseded line must appear in memory_read");
    assert.ok(replacedTargetLine.includes("（取代旧版）"), "superseded sentence line must include （取代旧版） badge");
    const wrRes = parseJsonResult(
      await core.callTool("memory_write", {
        op: "replace",
        topic: topicA,
        old_text: replacedTargetLine,
        text: "现结论：统一走 HTTPS 443 + Caddy 反代。",
      })
    );
    assert.equal(wrRes.ok, true, `memory_write(replace) failed: ${JSON.stringify(wrRes)}`);

    // 4) Verbatim copy-paste into memory_dream_patch(edit)
    const editTargetLine = lines.find((l) => l.includes("默认同步间隔 60 分钟"));
    const patchEditRes = parseJsonResult(
      await core.callTool("memory_dream_patch", {
        patches: [
          {
            topic: topicA,
            action: "edit",
            old_string: editTargetLine,
            new_string: "待编辑测试句：默认同步间隔 15 分钟。",
          },
        ],
      })
    );
    assert.equal(patchEditRes.ok, true, `memory_dream_patch(edit) failed: ${JSON.stringify(patchEditRes)}`);

    // 5) Verbatim copy-paste into memory_forget
    const delTargetLine = lines.find((l) => l.includes("临时调试标记 xyz-991"));
    const forgetRes = parseJsonResult(
      await core.callTool("memory_forget", {
        topic: topicA,
        text: delTargetLine,
        reason: "cleanup",
      })
    );
    assert.equal(forgetRes.ok, true, `memory_forget failed: ${JSON.stringify(forgetRes)}`);

    // 6) Verify unit helper for all combined decorations
    assert.equal(
      stripMemoryLineDecorations("- [#99] [2026-12-01] （取代旧版×2） 正文内容 ⟪src/a.md⟫"),
      "正文内容"
    );
    assert.equal(
      stripMemoryLineDecorations("- [2026-12-01] [已取代旧版] 旧徽标兼容 ⟪src/b.md⟫"),
      "旧徽标兼容"
    );
  });

  await runTest("T3: memory_search uses non-enum _hitsMeta with ZERO extra readTopic N+1 calls & narrow CONFLICT_MARK_RE", async () => {
    let readTopicCalls = 0;
    const origReadTopic = storeCtx.store.readTopic.bind(storeCtx.store);
    const wrappedStore = Object.create(storeCtx.store);
    wrappedStore.readTopic = (...args) => {
      readTopicCalls += 1;
      return origReadTopic(...args);
    };

    const { hits } = topicDbSearchTopics(wrappedStore, "memory-core", { maxTopics: 5 });
    assert.ok(hits.length >= 1, "should hit seeded topic");
    // _hitsMeta must be non-enumerable so JSON serialization stays clean
    const serialized = JSON.stringify(hits[0].hits);
    assert.ok(!serialized.includes("_hitsMeta"), "_hitsMeta must be non-enumerable");
    assert.ok(Array.isArray(hits[0].hits._hitsMeta), "_hitsMeta must exist on hits array");
    assert.ok(hits[0].hits._hitsMeta[0].id != null, "_hitsMeta must carry sentence id");

    // Reset counter and render search -> must NOT call readTopic() for each hit topic
    readTopicCalls = 0;
    const rendered = topicDbRenderSearch(wrappedStore, "memory-core", { brief: false });
    assert.equal(readTopicCalls, 0, `expected 0 readTopic calls during render, got ${readTopicCalls}`);
    assert.match(rendered, /\[\d{4}-\d{2}-\d{2}\]/, "rendered search must include sentence date tag");
    assert.match(rendered, /· 更新 \d{4}-\d{2}-\d{2}/, "rendered search header must include topic update date");

    // Verify narrowed CONFLICT_MARK_RE
    assert.equal(CONFLICT_MARK_RE.test("新版接口已上线"), true);
    assert.equal(CONFLICT_MARK_RE.test("新版方案定稿"), true);
    assert.equal(CONFLICT_MARK_RE.test("新版发布公告"), false);
  });

  await runTest("T4: AuthAdapter matrix (LOCAL_STANDARD, CLOUD_READONLY, CLOUD_AGENT + cloudSink + merged inbox search)", async () => {
    // 1) LOCAL_STANDARD blocks Dream-only writes, allows memory_note
    const stdCore = createMemoryCore({
      storeContext: storeCtx,
      memoryRoot,
      authAdapter: createLocalStandardAuth(),
    });
    const blockedWrite = parseJsonResult(
      await stdCore.callTool("memory_write", { op: "append", topic: topicA, text: "unauthorized" })
    );
    assert.equal(blockedWrite.ok, false);
    assert.equal(blockedWrite.code, "WRITE_DREAM_ONLY");

    const localNote = parseJsonResult(
      await stdCore.callTool("memory_note", { text: "本机通用 MCP 测试笔记" })
    );
    assert.equal(localNote.ok, true);
    assert.equal(localNote.topicName, "笔记·local/mcp");

    // 2) CLOUD_READONLY blocks memory_note
    const roCore = createMemoryCore({
      storeContext: storeCtx,
      mode: "cloud",
      authAdapter: createCloudAuth({ role: "readonly", client: "viewer", tokenId: "tok-ro" }),
    });
    const roNote = parseJsonResult(await roCore.callTool("memory_note", { text: "should fail" }));
    assert.equal(roNote.ok, false);
    assert.equal(roNote.code, "CLOUD_READONLY_TOKEN");

    // 3) CLOUD_AGENT routes note/correct/forget to cloudSink with server-enforced origin/client flag
    const inboxRecords = [];
    const cloudCore = createMemoryCore({
      storeContext: storeCtx,
      mode: "cloud",
      authAdapter: createCloudAuth({ role: "cloud_agent", client: "gemini-web", tokenId: "tok-gem-1" }),
      cloudSink: {
        async appendNote(entry) {
          const rec = { id: `inb-${inboxRecords.length + 1}`, createdAt: new Date().toISOString(), ...entry };
          inboxRecords.push(rec);
          return { ok: true, id: rec.id, origin: rec.origin, client: rec.client };
        },
        async appendProposal(entry) {
          const rec = { id: `inb-${inboxRecords.length + 1}`, createdAt: new Date().toISOString(), ...entry };
          inboxRecords.push(rec);
          return { ok: true, id: rec.id, op: rec.op, origin: rec.origin, client: rec.client };
        },
      },
      cloudInboxSearcher: async (q) =>
        inboxRecords.filter((r) => String(r.text || r.content || "").includes(q)),
    });

    const cNote = parseJsonResult(
      await cloudCore.callTool("memory_note", { text: "云端独有关键词量子风铃结论" })
    );
    assert.equal(cNote.ok, true);
    assert.equal(cNote.origin, "cloud");
    assert.equal(cNote.client, "gemini-web");

    const cProp = parseJsonResult(
      await cloudCore.callTool("memory_correct", {
        topic: topicA,
        newText: "提案：改为 10 分钟同步",
        reason: "cloud test",
      })
    );
    assert.equal(cProp.ok, true);
    assert.equal(cProp.op, "correct_proposal");
    assert.equal(cProp.origin, "cloud");

    const cDreamBlocked = parseJsonResult(
      await cloudCore.callTool("memory_write", { op: "append", topic: topicA, text: "no" })
    );
    assert.equal(cDreamBlocked.ok, false);
    assert.equal(cDreamBlocked.code, "CLOUD_DREAM_DISABLED");

    // Cloud search merges unsynced inbox even when mirror has 0 hits
    const cSearch = await cloudCore.callTool("memory_search", { query: "量子风铃" });
    assert.match(cSearch.text, /云端待同步笔记/);
    assert.match(cSearch.text, /\[cloud:gemini-web\]/);
    assert.match(cSearch.text, /量子风铃/);

    // session_search on cloud returns clear local-only notice
    const cSess = await cloudCore.callTool("session_search", { query: "test" });
    assert.match(cSess.text, /仅在本机宿主可用/);
  });

  await runTest("T5: openMemoryStore(readonly: true) serves reads and fail-closes direct writes", async () => {
    const roStore = await openMemoryStore({ dbPath, readonly: true });
    try {
      const roCore = createMemoryCore({ storeContext: roStore, mode: "cloud" });
      const sRes = await roCore.callTool("memory_search", { query: "memory-core" });
      assert.match(sRes.text, /核心解耦架构验证/);
      assert.throws(() => roStore.runWrite(() => {}), /READONLY_MIRROR|readonly/i);
    } finally {
      roStore.close();
    }
  });

  await runTest("T6: memory_search async pipeline supports ② rerankProvider & ③ zeroHitRewriteProvider", async () => {
    const topicB = storeCtx.runWrite(() => {
      const cr = storeCtx.store.createTopic({
        name: "精排置顶测试目标",
        triggers: ["memory-core"],
        actor: "dream",
      });
      storeCtx.store.setState(cr.id, "active", { actor: "runtime", reason: "seed" });
      storeCtx.store.appendSentence({
        topic: cr.id,
        text: "这里只有一句提到 memory-core，BM25 原分较低。",
        src: "docs/rerank.md",
        actor: "dream",
      });
      return cr.id;
    });

    const enhCore = createMemoryCore({
      storeContext: storeCtx,
      memoryRoot,
      rerankProvider: async (_q, hits) => {
        // Deliberately promote topicB to rank #1
        const b = hits.find((h) => h.topic.id === topicB);
        const rest = hits.filter((h) => h.topic.id !== topicB);
        return b ? [{ ...b, score: 99.9, reranked: true }, ...rest] : hits;
      },
      zeroHitRewriteProvider: async (q) => (q === "完全不存在的口语提问" ? ["memory-core"] : []),
    });

    const rrRes = await enhCore.callTool("memory_search", { query: "memory-core", detail: true });
    const posA = rrRes.text.indexOf(`【主题】topic:${topicA}`);
    const posB = rrRes.text.indexOf(`【主题】topic:${topicB}`);
    assert.ok(posB > 0 && posA > posB, `rerankProvider must promote topicB ahead of topicA (posB=${posB}, posA=${posA})`);

    const rwRes = await enhCore.callTool("memory_search", { query: "完全不存在的口语提问" });
    assert.match(rwRes.text, /已自动改写为「memory-core」重搜/);
    assert.match(rwRes.text, /精排置顶测试目标/);

    let seenSemQ = null;
    let seenRerankQ = null;
    const splitCore = createMemoryCore({
      storeContext: storeCtx,
      memoryRoot,
      semanticProvider: async (_ctx, sq) => {
        seenSemQ = sq;
        return [{ topicId: topicB, score: 0.9 }];
      },
      rerankProvider: async (rq, hits) => {
        seenRerankQ = rq;
        return hits;
      },
    });
    const splitRes = await splitCore.callTool("memory_search", {
      query: "memory-core",
      semanticQuery: "请问 memory-core 到底是怎么工作的？",
      detail: true,
    });
    assert.equal(seenSemQ, "请问 memory-core 到底是怎么工作的？");
    assert.equal(seenRerankQ, "请问 memory-core 到底是怎么工作的？");
    assert.match(splitRes.text, /向量=参与/);
  });

  await runTest("T7: Batch 2 parity (memory_forget sentenceId, memory_note pending instr & subagent guard, factSupersedeJudge)", async () => {
    // 1) Issue #9: delete by sentenceId on duplicate text lines
    const dupTopic = storeCtx.runWrite(() => {
      const dr = storeCtx.store.seedTopic({
        name: "Batch2 重复句精确删测试",
        triggers: ["dup-forget"],
        src: "docs/dup.md",
        actor: "plugin",
      });
      storeCtx.store.setState(dr.id, "active", { actor: "runtime", reason: "seed" });
      const s1 = storeCtx.store.appendSentence({ topic: dr.id, text: "重复结论 Alpha", src: "docs/dup.md", actor: "dream" });
      const s2 = storeCtx.store.appendSentence({ topic: dr.id, text: "重复结论 Alpha", src: "docs/dup.md", actor: "dream" });
      return { id: dr.id, s1: s1.sentenceId, s2: s2.sentenceId };
    });
    let exportKind = null;
    const b2Core = createMemoryCore({
      storeContext: storeCtx,
      memoryRoot,
      scheduleExport: (kind) => {
        exportKind = kind;
        return true;
      },
      factSupersedeJudge: async ({ oldText, newText }) => ({
        shouldSupersede: !newText.includes("unrelated"),
        reason: oldText + " vs " + newText,
        via: "host",
      }),
    });
    const fgById = parseJsonResult(
      await b2Core.callTool("memory_forget", { topic: dupTopic.id, sentenceId: dupTopic.s1, reason: "dedup" })
    );
    assert.equal(fgById.ok, true);
    assert.equal(fgById.exportScheduled, true);
    assert.equal(exportKind, "forget");
    const remain = storeCtx.store.readTopic(dupTopic.id).sentences;
    assert.equal(remain.length, 1);
    assert.equal(remain[0].id, dupTopic.s2);

    // 2) memory_correct factSupersedeJudge + force bypass
    const blockedCorr = parseJsonResult(
      await b2Core.callTool("memory_correct", {
        topic: dupTopic.id,
        oldSentenceId: dupTopic.s2,
        newText: "unrelated topic fact",
      })
    );
    assert.equal(blockedCorr.ok, false);
    assert.equal(blockedCorr.code, "NOT_SAME_FACT");
    const forcedCorr = parseJsonResult(
      await b2Core.callTool("memory_correct", {
        topic: dupTopic.id,
        oldSentenceId: dupTopic.s2,
        newText: "unrelated topic fact",
        force: true,
      })
    );
    assert.equal(forcedCorr.ok, true);
    assert.equal(forcedCorr.exportScheduled, true);

    // 3) memory_note top-level pending instruction enqueue & idempotency vs subagent sanitization
    const topNote = parseJsonResult(
      await b2Core.callTool(
        "memory_note",
        { text: "@dream: 对 T-0001 执行重复句清理", kind: "future" },
        { conversationId: "11223344-aaaa-bbbb-cccc-112233445566", cwd: "E:\\repo\\batch2", isTopLevel: true }
      )
    );
    assert.equal(topNote.ok, true);
    assert.ok(topNote.queuedInstruction && topNote.queuedInstruction.id === "DI-0001");
    const dupInstrNote = parseJsonResult(
      await b2Core.callTool(
        "memory_note",
        { text: "@dream: 对 T-0001 执行重复句清理", kind: "future" },
        { conversationId: "99887766-aaaa-bbbb-cccc-112233445566", cwd: "E:\\repo\\batch2", isTopLevel: true }
      )
    );
    assert.equal(dupInstrNote.ok, true);
    assert.equal(dupInstrNote.idempotent, true);

    const subNote = parseJsonResult(
      await b2Core.callTool(
        "memory_note",
        { text: "@dream: 企图越权修改 T-0001" },
        { conversationId: "22334455-aaaa-bbbb-cccc-112233445566", cwd: "E:\\repo\\batch2", isTopLevel: false }
      )
    );
    assert.equal(subNote.ok, true);
    assert.equal(subNote.queuedInstruction, null);
    const subRead = storeCtx.store.readTopic(subNote.topicId);
    assert.match(subRead.sentences[0].src, /:subagent$/);
    assert.match(subRead.sentences[0].text, /\[非主会话备注-dream\]:/);
  });

  await runTest("T8: Batch 3 parity (dream edit exact/dedup/s#hint zero half-write & drift guard)", async () => {
    const t3 = storeCtx.runWrite(() => {
      const r = storeCtx.store.createTopic({ name: "Batch3 编辑与漂移守卫测试", triggers: ["b3"], actor: "dream" });
      storeCtx.store.setState(r.id, "active", { actor: "runtime", reason: "seed" });
      const s1 = storeCtx.store.appendSentence({ topic: r.id, text: "整句甲：端口改为 8443", src: "docs/b3.md", actor: "dream" });
      const s2 = storeCtx.store.appendSentence({ topic: r.id, text: "整句乙：统一走 Caddy 反代", src: "docs/b3.md", actor: "dream" });
      const sDel = storeCtx.store.appendSentence({ topic: r.id, text: "并发已删句子丙", src: "docs/b3.md", actor: "dream" });
      const sKeep = storeCtx.store.appendSentence({ topic: r.id, text: "保留正文句子丁", src: "docs/b3.md", actor: "dream" });
      storeCtx.store.deleteSentence(r.id, { sentenceId: sDel.sentenceId }, { actor: "dream", reason: "sim-drift" });
      return { id: r.id, s1: s1.sentenceId, s2: s2.sentenceId, sDel: sDel.sentenceId, sKeep: sKeep.sentenceId };
    });

    const b3Core = createMemoryCore({
      storeContext: storeCtx,
      memoryRoot,
      authAdapter: {
        mode: "local",
        async authorize() {
          return { allowed: true, actor: "dream", role: "dream" };
        },
      },
    });
    // 1) Issue #8: substring edit rejects with s#<id> hint and performs ZERO append/delete
    const subEditRes = parseJsonResult(
      await b3Core.callTool(
        "memory_dream_patch",
        {
          patches: [{ topic: t3.id, action: "edit", old_string: "端口改为 8443", new_string: "端口改为 9443" }],
        }
      )
    );
    assert.equal(subEditRes.ok, false);
    assert.equal(subEditRes.code, "SENTENCE_NOT_FOUND");
    assert.match(subEditRes.message, new RegExp(`s#${t3.s1}`));

    // 2) Issue #8: editing into an already-live sentence triggers dedup-delete-old
    const dedupEdit = parseJsonResult(
      await b3Core.callTool(
        "memory_dream_patch",
        {
          patches: [{ topic: t3.id, action: "edit", old_string: "整句甲：端口改为 8443", new_string: "整句乙：统一走 Caddy 反代" }],
        }
      )
    );
    assert.equal(dedupEdit.ok, true);
    const liveAfterDedup = storeCtx.store.readTopic(t3.id).sentences;
    assert.equal(liveAfterDedup.some((s) => s.id === t3.s1), false);
    assert.equal(liveAfterDedup.some((s) => s.id === t3.s2), true);

    // 3) Issue #5: resolveIdsWithDriftGuard tolerates <=20% deleted.index drift cleanly
    const { resolveIdsWithDriftGuard } = await import("../src/tools.mjs");
    // Construct 5-id probe where 1 (20%) is in deleted.index and 4 are live
    const extraSents = storeCtx.runWrite(() => {
      const ids = [t3.s2, t3.sKeep];
      for (const tx of ["句子戊", "句子己", "句子庚"]) {
        ids.push(storeCtx.store.appendSentence({ topic: t3.id, text: tx, src: "docs/b3.md", actor: "dream" }).sentenceId);
      }
      return ids;
    });
    const curSents = storeCtx.store.readTopic(t3.id).sentences;
    const drOk = resolveIdsWithDriftGuard(storeCtx.store, t3.id, [...extraSents.slice(0, 4), t3.sDel], curSents);
    assert.equal(drOk.ok, true);
    assert.equal(drOk.skippedDriftedIds.length, 1);
    const drUnknown = resolveIdsWithDriftGuard(storeCtx.store, t3.id, [t3.s2, 999999], curSents);
    assert.equal(drUnknown.ok, false);
    assert.equal(drUnknown.code, "SENTENCE_NOT_FOUND");
  });

  await runTest("T9: noteTakeDreamSnapshots + noteTopicCompact enforces C2' and preserves post-snapshot notes", async () => {
    const setup = storeCtx.runWrite(() => {
      const target = storeCtx.store.createTopic({ name: "收敛目标正式主题", triggers: ["目标主题"], actor: "dream" });
      storeCtx.store.setState(target.id, "active", { actor: "runtime", reason: "test" });
      storeCtx.store.appendSentence({ topic: target.id, text: "初始句子", src: "test.md", actor: "dream" });

      const note = storeCtx.store.createTopic({ name: "笔记·test-ws/1234abcd", triggers: ["笔记"], actor: "plugin" });
      storeCtx.store.setState(note.id, "active", { actor: "runtime", reason: "test" });
      storeCtx.store.appendSentence({ topic: note.id, text: "待提炼笔记句一", src: "note", actor: "runtime" });
      storeCtx.store.appendSentence({ topic: note.id, text: "待提炼笔记句二", src: "note", actor: "runtime" });
      return { targetId: target.id, noteId: note.id };
    });

    const snaps = noteTakeDreamSnapshots(storeCtx.store, [setup.noteId]);
    assert.equal(snaps.snap[setup.noteId].count, 2);

    // 1) Without target writeCount bump, C2' validation rejects compaction
    const rejected = storeCtx.runWrite(() =>
      noteTopicCompact(storeCtx.store, setup.noteId, {
        targets: [setup.targetId],
        baseline: snaps.baseline,
        snapshot: snaps.snap[setup.noteId],
        doneOk: true,
        spawnAt: snaps.createdAt,
      })
    );
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "VALIDATION_FAILED");

    // 2) Simulate concurrent write to target & new note arrival after snapshot
    storeCtx.runWrite(() => {
      storeCtx.store.appendSentence({ topic: setup.targetId, text: "从笔记提炼的新结论", src: "dream", actor: "dream" });
      storeCtx.store.appendSentence({ topic: setup.noteId, text: "快照后新到达的笔记句", src: "note", actor: "runtime" });
    });

    const okRes = storeCtx.runWrite(() =>
      noteTopicCompact(storeCtx.store, setup.noteId, {
        targets: [setup.targetId],
        baseline: snaps.baseline,
        snapshot: snaps.snap[setup.noteId],
        doneOk: true,
        spawnAt: snaps.createdAt,
      })
    );
    assert.equal(okRes.ok, true);
    assert.equal(okRes.deleted.length, 2);
    assert.equal(isStrictNotePointer(okRes.pointerText), true);
    assert.match(okRes.pointerText, /sid8=1234abcd/);

    const noteAfter = storeCtx.store.readTopic(setup.noteId).sentences.map((s) => s.text);
    assert.equal(noteAfter.length, 2);
    assert.equal(noteAfter[0], "快照后新到达的笔记句");
    assert.equal(noteAfter[1], okRes.pointerText);
  });
} finally {
  storeCtx.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nSummary: ${passed} PASS, ${failed} FAIL`);
if (failed > 0) process.exit(1);
