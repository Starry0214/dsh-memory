import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  openMemoryStore,
  createMemoryCore,
  createLocalStandardAuth,
  createEnvSearchEnhancers,
  buildBootstrapPayload,
  collectSupersedeCounts,
  topicDbTriggers,
} from "../../memory-core/src/index.mjs";
import { runSyncOnce } from "../../cloud-sync/src/sync-runner.mjs";
import {
  resolveLocalPaths,
  loadLocalConfig,
  saveLocalConfig,
  maskConfigForUi,
  configToEnhancerEnv,
  importEnhancersFromDsh,
} from "./local-config.mjs";
import { collectLocalStats } from "./stats-collector.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_INDEX_PATH = path.resolve(__dirname, "..", "ui", "index.html");
const BUNDLED_MEMTOPIC_DIR = path.resolve(__dirname, "..", "..", "..", "memtopic");
const MAX_JSON_BYTES = 512 * 1024;

function resolveEnhancerMemtopicDir(dataMemtopicDir, overrideDir = "") {
  const candidates = [overrideDir, BUNDLED_MEMTOPIC_DIR, dataMemtopicDir].filter(Boolean);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, "src", "semantic-ollama.mjs")) || fs.existsSync(path.join(dir, "src", "cloud-rerank.mjs"))) {
      return dir;
    }
  }
  return dataMemtopicDir;
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJson(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_JSON_BYTES) throw Object.assign(new Error("Payload too large"), { statusCode: 413 });
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function normalizeChatUrl(rawUrl) {
  const u = String(rawUrl || "https://api.deepseek.com/v1/chat/completions").trim().replace(/\/+$/, "");
  if (u.endsWith("/chat/completions")) return u;
  if (u.endsWith("/v1")) return `${u}/chat/completions`;
  return `${u}/v1/chat/completions`;
}

async function callOpenAiCompatibleLlm({ url, model, apiKey, messages, timeoutMs = 30000 }, fetchImpl = fetch) {
  const endpoint = normalizeChatUrl(url);
  const headers = { "Content-Type": "application/json" };
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const resp = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: String(model || "deepseek-chat"),
        messages,
        temperature: 0.2,
        max_tokens: 1400,
      }),
      signal: ac.signal,
    });
    const rawText = await resp.text();
    if (!resp.ok) {
      throw new Error(`LLM HTTP ${resp.status}: ${rawText.slice(0, 240)}`);
    }
    const data = JSON.parse(rawText);
    const content = data?.choices?.[0]?.message?.content;
    if (!content) throw new Error("LLM 返回内容为空");
    return String(content).trim();
  } finally {
    clearTimeout(timer);
  }
}

export function createLocalConsoleServer(opts = {}) {
  const paths = resolveLocalPaths(opts);
  const host = opts.host || "127.0.0.1";
  const port = opts.port !== undefined ? Number(opts.port) : Number(process.env.LOCAL_CONSOLE_PORT || 3848);
  const log = opts.log || ((msg) => process.stderr.write(`[local-console] ${msg}\n`));

  let config = loadLocalConfig(paths.configPath);
  let storeCtx = null;
  let core = null;
  let enhancers = null;
  let syncTimer = null;
  let syncRunning = false;
  const syncHistory = [];

  async function ensureStore() {
    if (storeCtx) return storeCtx;
    storeCtx = await openMemoryStore({
      dbPath: paths.dbPath,
      memtopicDir: paths.memtopicDir,
      readonly: false,
      createIfMissing: Boolean(opts.createIfMissing),
    });
    return storeCtx;
  }

  function rebuildCore() {
    enhancers = createEnvSearchEnhancers(configToEnhancerEnv(config), {
      memtopicDir: resolveEnhancerMemtopicDir(paths.memtopicDir, opts.enhancerMemtopicDir),
    });
    core = createMemoryCore({
      dbPath: paths.dbPath,
      memoryRoot: paths.memoryRoot,
      memtopicDir: paths.memtopicDir,
      mode: "local",
      readonly: false,
      storeContext: storeCtx || undefined,
      authAdapter: createLocalStandardAuth(),
      semanticProvider: enhancers.semanticProvider,
      rerankProvider: enhancers.rerankProvider,
      zeroHitRewriteProvider: enhancers.zeroHitRewriteProvider,
      log,
    });
  }

  async function executeSync({ mode = "both", forcePush = false } = {}) {
    if (syncRunning) {
      return { ok: false, code: "SYNC_IN_PROGRESS", message: "当前已有同步任务正在执行，请稍候。" };
    }
    if (!config.sync.cloudUrl || !config.sync.syncToken) {
      return { ok: false, code: "SYNC_NOT_CONFIGURED", message: "请先在「云端同步」页面填写云端地址和 Sync Token。" };
    }
    syncRunning = true;
    const t0 = Date.now();
    try {
      const res = await runSyncOnce({
        cloudUrl: config.sync.cloudUrl,
        syncToken: config.sync.syncToken,
        dbPath: paths.dbPath,
        memoryRoot: paths.memoryRoot,
        statePath: paths.syncStatePath,
        memtopicDir: paths.memtopicDir,
        pullOnly: mode === "pull",
        pushOnly: mode === "push",
        forcePush: Boolean(forcePush),
        fetchImpl: opts.fetchImpl,
      });
      const rec = {
        ok: true,
        mode,
        at: new Date().toISOString(),
        durMs: Date.now() - t0,
        pull: res.pull,
        push: res.push ? { skipped: res.push.skipped, rawBytes: res.push.rawBytes, gzipBytes: res.push.gzipBytes } : null,
      };
      syncHistory.unshift(rec);
      if (syncHistory.length > 30) syncHistory.length = 30;
      return rec;
    } catch (err) {
      const rec = {
        ok: false,
        mode,
        at: new Date().toISOString(),
        durMs: Date.now() - t0,
        error: String((err && err.message) || err),
      };
      syncHistory.unshift(rec);
      if (syncHistory.length > 30) syncHistory.length = 30;
      return rec;
    } finally {
      syncRunning = false;
    }
  }

  function rescheduleAutoSync() {
    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    if (config.sync.autoSyncEnabled && config.sync.cloudUrl && config.sync.syncToken) {
      const ms = Math.max(60, Number(config.sync.intervalSec) || 900) * 1000;
      syncTimer = setInterval(() => {
        executeSync({ mode: "both" }).catch(() => {});
      }, ms);
    }
  }

  rebuildCore();
  rescheduleAutoSync();

  const server = http.createServer(async (req, res) => {
    try {
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

      const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = urlObj.pathname;
      const method = (req.method || "GET").toUpperCase();

      if (method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === "GET" && (pathname === "/" || pathname === "/ui" || pathname === "/ui/")) {
        const html = fs.readFileSync(UI_INDEX_PATH, "utf8");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html),
          "Cache-Control": "no-cache",
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/api/local/overview") {
        const ctx = await ensureStore();
        if (core) core.swapStoreContext(ctx);
        const all = ctx.store.topics() || [];
        const byState = { active: 0, draft: 0, dormant: 0, needs_review: 0, archived: 0 };
        let sentences = 0;
        let chars = 0;
        let cloudNotes = 0;
        for (const t of all) {
          const st = String(t.state || "draft");
          byState[st] = (byState[st] || 0) + 1;
          sentences += Number(t.sentences || 0);
          chars += Number(t.chars || 0);
          if (String(t.name || "").startsWith("笔记·cloud/")) cloudNotes += Number(t.sentences || 0);
        }
        const recentTopics = all
          .filter((t) => t.state !== "archived")
          .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
          .slice(0, 8)
          .map((t) => ({
            id: t.id,
            name: t.name,
            state: t.state,
            sentences: Number(t.sentences || 0),
            chars: Number(t.chars || 0),
            updatedAt: t.updatedAt || 0,
          }));

        let dbBytes = 0;
        try { dbBytes = fs.statSync(paths.dbPath).size; } catch {}
        let syncState = null;
        try {
          if (fs.existsSync(paths.syncStatePath)) {
            syncState = JSON.parse(fs.readFileSync(paths.syncStatePath, "utf8"));
          }
        } catch {}

        return sendJson(res, 200, {
          ok: true,
          version: "5.1.0",
          paths: { dbPath: paths.dbPath, memoryRoot: paths.memoryRoot, configPath: paths.configPath },
          db: { bytes: dbBytes, exists: fs.existsSync(paths.dbPath) },
          topics: { total: all.length, sentences, chars, cloudNotes, byState, recentTopics },
          sync: {
            configured: Boolean(config.sync.cloudUrl && config.sync.syncToken),
            cloudUrl: config.sync.cloudUrl || "",
            autoSyncEnabled: Boolean(config.sync.autoSyncEnabled),
            intervalSec: config.sync.intervalSec,
            running: syncRunning,
            lastState: syncState,
            lastRun: syncHistory[0] || null,
          },
          enhancers: {
            ...enhancers.enabledFlags,
            assistantLlm: Boolean(config.enhancers?.assistantLlm?.enabled),
          },
        });
      }

      if (method === "GET" && pathname === "/api/local/stats") {
        const ctx = await ensureStore();
        const stats = collectLocalStats({ store: ctx.store, memoryRoot: paths.memoryRoot });
        return sendJson(res, 200, stats);
      }

      if (method === "GET" && pathname === "/api/local/search") {
        const q = String(urlObj.searchParams.get("q") || "").trim();
        if (!q) return sendJson(res, 400, { ok: false, message: "请输入关键词" });
        const detail = urlObj.searchParams.get("detail") === "1";
        const ctx = await ensureStore();
        core.swapStoreContext(ctx);
        const out = await core.callTool("memory_search", { query: q, detail });
        return sendJson(res, 200, { ok: true, text: out.text });
      }

      if (method === "POST" && pathname === "/api/local/ask") {
        const body = await readJson(req);
        const q = String(body.query || "").trim();
        if (!q) return sendJson(res, 400, { ok: false, message: "请输入问题或检索关键词" });
        const llmCfg = config.enhancers?.assistantLlm || {};
        if (!llmCfg.enabled || !llmCfg.url || !llmCfg.model) {
          return sendJson(res, 400, {
            ok: false,
            code: "LLM_NOT_CONFIGURED",
            message: "请先在「VI · 模型与检索增强」启用并配置「通用问答 LLM 接口」。",
          });
        }

        const t0 = Date.now();
        const ctx = await ensureStore();
        core.swapStoreContext(ctx);
        const searchOut = await core.callTool("memory_search", { query: q, detail: true });
        const searchText = String(searchOut?.text || "");

        // Extract top cited topic IDs and load up to 12,000 chars of raw sentences as RAG context
        const topicIds = Array.from(new Set((searchText.match(/topic:(T-\d+)/g) || []).map((x) => x.slice(6))));
        const maxTopics = Math.max(1, Math.min(8, Number(body.maxTopics || llmCfg.maxTopics) || 5));
        const citations = [];
        const contextBlocks = [];
        let totalCtxChars = 0;

        for (const tid of topicIds.slice(0, maxTopics)) {
          if (totalCtxChars >= 12000) break;
          try {
            const t = ctx.store.readTopic(tid);
            const sents = Array.isArray(t.sentences) ? t.sentences : [];
            const lines = [];
            let blockChars = 0;
            for (const s of sents) {
              const line = `- ${String(s.text || "")}`;
              if (blockChars + line.length > 3500 || totalCtxChars + blockChars + line.length > 12000) break;
              lines.push(line);
              blockChars += line.length + 1;
            }
            if (lines.length) {
              contextBlocks.push(`【${t.id} · ${t.name}】\n${lines.join("\n")}`);
              totalCtxChars += blockChars;
              citations.push({ id: t.id, name: t.name, state: t.state, usedSentences: lines.length, totalSentences: sents.length });
            }
          } catch {}
        }

        if (!contextBlocks.length && /未找到匹配|0 命中/.test(searchText)) {
          return sendJson(res, 200, {
            ok: true,
            answer: `本地记忆库中未检索到与「${q}」直接相关的记录，请尝试更换更具体的关键词。`,
            citations: [],
            searchText,
            model: llmCfg.model,
            durMs: Date.now() - t0,
          });
        }

        const userPrompt = [
          `用户问题：${q}`,
          "",
          "以下是本地记忆库检索到的真实记录（严禁编造未出现的路径、命令、ID 或人名；引用结论时请用 [T-xxxx] 标注来源）：",
          "",
          contextBlocks.length ? contextBlocks.join("\n\n") : searchText.slice(0, 6000),
        ].join("\n");

        const answer = await callOpenAiCompatibleLlm(
          {
            url: llmCfg.url,
            model: llmCfg.model,
            apiKey: llmCfg.apiKey,
            messages: [
              {
                role: "system",
                content:
                  "你是用户的个人记忆库智能检索助手。请严格基于提供的记忆片段回答问题，条理清晰、直击结论，使用中文回复，并用 [T-xxxx] 标注每条结论对应的主题 ID。",
              },
              { role: "user", content: userPrompt },
            ],
          },
          opts.fetchImpl || fetch
        );

        return sendJson(res, 200, {
          ok: true,
          answer,
          citations,
          searchText,
          model: llmCfg.model,
          durMs: Date.now() - t0,
        });
      }

      if (method === "POST" && pathname === "/api/local/llm/test") {
        const body = await readJson(req);
        const saved = config.enhancers?.assistantLlm || {};
        const url = String(body.url || saved.url || "").trim();
        const model = String(body.model || saved.model || "").trim();
        const apiKey = String(body.apiKey || saved.apiKey || "").trim();
        if (!url || !model) {
          return sendJson(res, 400, { ok: false, message: "请填写服务地址和模型名" });
        }
        const t0 = Date.now();
        const reply = await callOpenAiCompatibleLlm(
          {
            url,
            model,
            apiKey,
            timeoutMs: 15000,
            messages: [{ role: "user", content: "请只回复：OK" }],
          },
          opts.fetchImpl || fetch
        );
        return sendJson(res, 200, { ok: true, reply: reply.slice(0, 80), durMs: Date.now() - t0 });
      }

      if (method === "GET" && pathname === "/api/local/topics") {
        const ctx = await ensureStore();
        const q = String(urlObj.searchParams.get("q") || "").trim().toLowerCase();
        const stateFilter = String(urlObj.searchParams.get("state") || "all").trim();
        const offset = Math.max(0, Number(urlObj.searchParams.get("offset") || 0) || 0);
        const limit = Math.min(200, Math.max(1, Number(urlObj.searchParams.get("limit") || 40) || 40));

        let rows = ctx.store.topics() || [];
        if (stateFilter && stateFilter !== "all") {
          rows = rows.filter((t) => String(t.state || "") === stateFilter);
        }
        if (q) {
          rows = rows.filter((t) => {
            const hay = [t.id, t.name, ...(t.aliases || []), ...topicDbTriggers(t)].join(" ").toLowerCase();
            return hay.includes(q);
          });
        }
        rows.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || (a.id < b.id ? -1 : 1));
        const total = rows.length;
        const items = rows.slice(offset, offset + limit).map((t) => ({
          id: t.id,
          name: t.name,
          state: t.state,
          sentences: Number(t.sentences || 0),
          chars: Number(t.chars || 0),
          triggers: topicDbTriggers(t).slice(0, 6),
          updatedAt: t.updatedAt || 0,
        }));
        return sendJson(res, 200, { ok: true, total, offset, limit, items });
      }

      if (method === "GET" && pathname.startsWith("/api/local/topic/")) {
        const ctx = await ensureStore();
        const ref = decodeURIComponent(pathname.slice("/api/local/topic/".length)).trim();
        const offset = Math.max(0, Number(urlObj.searchParams.get("offset") || 0) || 0);
        const limit = Math.min(300, Math.max(1, Number(urlObj.searchParams.get("limit") || 100) || 100));
        const t = ctx.store.readTopic(ref);
        const supCounts = collectSupersedeCounts(ctx.store, t.id);
        const allSents = Array.isArray(t.sentences) ? t.sentences : [];
        const sentences = allSents.slice(offset, offset + limit).map((s) => ({
          id: s.id,
          text: s.text,
          src: s.src || "",
          createdAt: Number(s.createdAt) || 0,
          updatedAt: Number(s.updatedAt) || 0,
          supersedeCount: supCounts.get(Number(s.id)) || 0,
        }));
        return sendJson(res, 200, {
          ok: true,
          topic: {
            id: t.id,
            name: t.name,
            state: t.state,
            chars: Number(t.chars || 0),
            totalSentences: allSents.length,
            triggers: Array.isArray(t.triggers) ? t.triggers : [],
            updatedAt: Number(t.updatedAt) || 0,
          },
          offset,
          limit,
          hasMore: offset + sentences.length < allSents.length,
          sentences,
        });
      }

      if (method === "GET" && pathname === "/api/local/bootstrap") {
        const ctx = await ensureStore();
        const bp = buildBootstrapPayload({
          store: ctx.store,
          memoryRoot: paths.memoryRoot,
          includeRegistry: true,
        });
        return sendJson(res, 200, {
          ok: true,
          globalMd: bp.globalMd,
          indexMd: bp.indexMd,
          registryText: bp.registryText,
          budgets: { global: 3000, index: 2000, registry: 1500 },
        });
      }

      if (method === "GET" && pathname === "/api/local/config") {
        return sendJson(res, 200, { ok: true, config: maskConfigForUi(config) });
      }

      if (method === "POST" && pathname === "/api/local/config") {
        const body = await readJson(req);
        config = saveLocalConfig(paths.configPath, config, body);
        rebuildCore();
        rescheduleAutoSync();
        return sendJson(res, 200, { ok: true, config: maskConfigForUi(config) });
      }

      if (method === "POST" && pathname === "/api/local/config/import-dsh") {
        const imported = importEnhancersFromDsh(paths.dshHome);
        config = saveLocalConfig(paths.configPath, config, imported);
        rebuildCore();
        return sendJson(res, 200, { ok: true, config: maskConfigForUi(config) });
      }

      if (method === "POST" && pathname === "/api/local/sync/run") {
        const body = await readJson(req);
        const rec = await executeSync({
          mode: body.mode || "both",
          forcePush: Boolean(body.forcePush),
        });
        return sendJson(res, rec.ok ? 200 : 400, rec);
      }

      if (method === "GET" && pathname === "/api/local/sync/history") {
        return sendJson(res, 200, { ok: true, running: syncRunning, items: syncHistory });
      }

      return sendJson(res, 404, { ok: false, message: `Unknown route: ${method} ${pathname}` });
    } catch (err) {
      const code = Number(err && err.statusCode) || 500;
      log(`HTTP error: ${err && err.message ? err.message : err}`);
      if (!res.headersSent) {
        sendJson(res, code, { ok: false, message: String((err && err.message) || err) });
      }
    }
  });

  return {
    server,
    paths,
    start() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve({
            host: typeof addr === "object" && addr ? addr.address : host,
            port: typeof addr === "object" && addr ? addr.port : port,
          });
        });
      });
    },
    close() {
      if (syncTimer) {
        clearInterval(syncTimer);
        syncTimer = null;
      }
      return new Promise((resolve) => {
        server.close(() => {
          if (storeCtx) {
            try { storeCtx.close(); } catch {}
            storeCtx = null;
          }
          resolve();
        });
      });
    },
  };
}
