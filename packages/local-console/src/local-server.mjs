import crypto from "node:crypto";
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
import { callChatCompletion, callAssistantChat, getHostBridgeStatus } from "./llm-client.mjs";
import { parseKeywordList } from "../../../memtopic/src/cloud-llm-assist.mjs";
import {
  scanDreamCandidates,
  DreamSessionManager,
  applyDreamPlan,
  readDreamLockStatus,
  loadLastDreamPlan,
  clearLastDreamPlan,
} from "./dream-runner.mjs";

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

const KEYWORD_EXTRACT_SYSTEM_PROMPT = [
  "你是本地个人记忆库的检索词提炼器。用户输入可能是自然语言问题或检索词，记忆库底层同时支持 BM25 关键词检索和向量语义检索。",
  "请自行判断并提取最适合 BM25 检索的核心关键词、专有名词、缩写、项目/工具名或高相关同义词，去掉口语助词、时间副词和无意义泛词（如“之前”“怎么”“那个”“请问”“为什么”）。",
  "注意：",
  "1. 不限制关键词数量，由你根据问题复杂度自行决定；若原输入本身已是精准关键词，可直接保留或补充少量高相关同义词/英文缩写。",
  "2. 只输出提取后的检索词，用单个空格分隔，不要输出解释、标点、序号或 Markdown。",
].join("\n");

function sanitizeExtractedKeywords(raw, originalQuery) {
  const cleaned = String(raw || "")
    .replace(/[`"'“”‘’\[\]()（）*#•·]/g, " ")
    .replace(/[\r\n,;，；、。！？!?]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return originalQuery;
  const maxLen = Math.max(120, String(originalQuery || "").length * 3);
  if (cleaned.length > maxLen) return originalQuery;
  return cleaned;
}

function assistantLlmReady(cfg) {
  if (!cfg || !cfg.enabled) return false;
  if (String(cfg.source || "custom") === "host") return true;
  return Boolean(cfg.url && cfg.model);
}

function hostRouteLabel(cfg) {
  const host = cfg && cfg.host || {};
  if (host.mode === "explicit" && host.provider && host.model) return `${host.provider} / ${host.model}`;
  return "跟随记忆子代理路由";
}

async function extractBm25Keywords(q, llmCfg, memoryRoot, fetchImpl) {
  try {
    const res = await callAssistantChat(llmCfg, {
      memoryRoot,
      maxTokens: 200,
      timeoutMs: 15000,
      thinkingEnabled: false,
      messages: [
        { role: "system", content: KEYWORD_EXTRACT_SYSTEM_PROMPT },
        { role: "user", content: q },
      ],
    }, fetchImpl);
    return sanitizeExtractedKeywords(res?.content, q);
  } catch {
    return q;
  }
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

export function createLocalConsoleServer(opts = {}) {
  const paths = resolveLocalPaths(opts);
  const host = opts.host || "127.0.0.1";
  const port = opts.port !== undefined ? Number(opts.port) : Number(process.env.LOCAL_CONSOLE_PORT || 3848);
  const log = opts.log || ((msg) => process.stderr.write(`[local-console] ${msg}\n`));
  const authToken = String(
    opts.authToken || process.env.LOCAL_CONSOLE_AUTH_TOKEN || crypto.randomBytes(24).toString("hex")
  );
  let activePort = port;

  let config = loadLocalConfig(paths.configPath);
  let storeCtx = null;
  let lastDbSig = "";
  let core = null;
  let enhancers = null;
  let syncTimer = null;
  let syncRunning = false;
  const syncHistory = [];
  const dreamManager = new DreamSessionManager();

  function getDbSignature() {
    try {
      const s1 = fs.existsSync(paths.dbPath) ? fs.statSync(paths.dbPath) : null;
      const wal = `${paths.dbPath}-wal`;
      const s2 = fs.existsSync(wal) ? fs.statSync(wal) : null;
      return `${s1 ? `${s1.mtimeMs}:${s1.size}` : "0"}|${s2 ? `${s2.mtimeMs}:${s2.size}` : "0"}`;
    } catch {
      return "";
    }
  }

  function resetStore() {
    if (storeCtx) {
      try {
        storeCtx.close();
      } catch {}
      storeCtx = null;
      lastDbSig = "";
    }
  }

  async function ensureStore() {
    const sig = getDbSignature();
    if (storeCtx) {
      if (sig && sig !== lastDbSig) {
        try {
          storeCtx.store._invalidateReadCache?.();
        } catch {}
        lastDbSig = sig;
      }
      return storeCtx;
    }
    storeCtx = await openMemoryStore({
      dbPath: paths.dbPath,
      memtopicDir: paths.memtopicDir,
      readonly: false,
      createIfMissing: Boolean(opts.createIfMissing),
    });
    lastDbSig = getDbSignature();
    return storeCtx;
  }

  function rebuildCore() {
    const assistantCfg = config.enhancers?.assistantLlm || {};
    const hostRewriteProvider = String(assistantCfg.source || "custom") === "host"
      ? async (q, cfg) => {
          try {
            const maxKeywords = Math.max(2, Math.min(10, Number(cfg && cfg.maxKeywords) || 5));
            const res = await callAssistantChat(
              assistantCfg,
              {
                memoryRoot: paths.memoryRoot,
                maxTokens: 96,
                temperature: 0,
                timeoutMs: 12000,
                messages: [
                  {
                    role: "system",
                    content: `你是记忆检索关键词提取器。将用户口语问题改写为 ${maxKeywords} 个最可能出现在技术/项目笔记中的简短中文或英文关键词。只输出 JSON 数组，如 ["关键词1","关键词2"]，不要任何解释。`,
                  },
                  { role: "user", content: String(q || "").slice(0, 300) },
                ],
              },
              opts.fetchImpl || fetch
            );
            return parseKeywordList(res && res.content || "", maxKeywords);
          } catch (err) {
            try { log(`零命中改写宿主模型不可用，已回落 BM25：${err && err.message ? err.message : err}`); } catch {}
            return [];
          }
        }
      : null;
    enhancers = createEnvSearchEnhancers(configToEnhancerEnv(config), {
      memtopicDir: resolveEnhancerMemtopicDir(paths.memtopicDir, opts.enhancerMemtopicDir),
      hostRewriteProvider,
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

  function getAllowedSameOrigins() {
    const p = activePort || port;
    const set = new Set([`http://127.0.0.1:${p}`, `http://localhost:${p}`]);
    if (host && host !== "127.0.0.1" && host !== "localhost") {
      set.add(`http://${host}:${p}`);
    }
    return set;
  }

  function isTauriOrigin(origin) {
    return origin === "tauri://localhost" || origin === "http://tauri.localhost" || origin === "https://tauri.localhost";
  }

  function isTokenValid(req) {
    const headerTok = String(req.headers["x-local-console-token"] || "").trim();
    const authHdr = String(req.headers.authorization || "").trim();
    const bearerTok = authHdr.toLowerCase().startsWith("bearer ") ? authHdr.slice(7).trim() : "";
    const candidate = headerTok || bearerTok;
    if (!candidate) return false;
    const a = Buffer.from(candidate, "utf8");
    const b = Buffer.from(authToken, "utf8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function checkMutationRequestSecurity(req, res) {
    const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
    if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
      sendJson(res, 403, { ok: false, code: "FORBIDDEN_CROSS_SITE", message: "拒绝跨站写请求" });
      return false;
    }
    const origin = String(req.headers.origin || "").trim();
    if (origin && !getAllowedSameOrigins().has(origin)) {
      sendJson(res, 403, { ok: false, code: "FORBIDDEN_ORIGIN", message: "拒绝非本机控制台来源请求" });
      return false;
    }
    if (!isTokenValid(req)) {
      sendJson(res, 401, { ok: false, code: "UNAUTHORIZED", message: "缺少或无效的本机控制台认证令牌" });
      return false;
    }
    return true;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
      const pathname = urlObj.pathname;
      const method = (req.method || "GET").toUpperCase();
      const reqOrigin = String(req.headers.origin || "").trim();
      const sameOrigins = getAllowedSameOrigins();
      const allowOrigin =
        reqOrigin && (sameOrigins.has(reqOrigin) || (pathname === "/api/local/overview" && isTauriOrigin(reqOrigin)))
          ? reqOrigin
          : "";

      if (allowOrigin) {
        res.setHeader("Access-Control-Allow-Origin", allowOrigin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Local-Console-Token");
      }

      if (method === "OPTIONS") {
        if (reqOrigin && !allowOrigin) {
          return sendJson(res, 403, { ok: false, code: "FORBIDDEN_ORIGIN", message: "CORS 预检拒绝" });
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === "GET" && (pathname === "/" || pathname === "/ui" || pathname === "/ui/")) {
        const rawHtml = fs.readFileSync(UI_INDEX_PATH, "utf8");
        const tokenMeta = `<meta name="local-console-token" content="${authToken}" />`;
        const html = rawHtml.includes("</head>")
          ? rawHtml.replace("</head>", `  ${tokenMeta}\n</head>`)
          : `${tokenMeta}\n${rawHtml}`;
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Length": Buffer.byteLength(html),
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy": "frame-ancestors 'none'",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith("/api/local/") && method === "GET") {
        const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
        const isOverviewTauri = pathname === "/api/local/overview" && reqOrigin && isTauriOrigin(reqOrigin);
        if (!isOverviewTauri && fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
          return sendJson(res, 403, { ok: false, code: "FORBIDDEN_CROSS_SITE", message: "拒绝跨站读取请求" });
        }
        if (reqOrigin && !allowOrigin) {
          return sendJson(res, 403, { ok: false, code: "FORBIDDEN_ORIGIN", message: "拒绝非本机控制台来源读取请求" });
        }
      }

      if (method === "POST") {
        if (!checkMutationRequestSecurity(req, res)) return;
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
            assistantLlmSource: config.enhancers?.assistantLlm?.source === "host" ? "host" : "custom",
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
        if (!assistantLlmReady(llmCfg)) {
          return sendJson(res, 400, {
            ok: false,
            code: "LLM_NOT_CONFIGURED",
            message: "请先在「VI · 模型与检索增强」启用「通用问答 LLM」，并选择跟随 DSH 宿主或配置独立 API。",
          });
        }
        const useHostLlm = String(llmCfg.source || "custom") === "host";

        const t0 = Date.now();
        const fetchImpl = opts.fetchImpl || fetch;
        const bm25Query = await extractBm25Keywords(q, llmCfg, paths.memoryRoot, fetchImpl);
        const ctx = await ensureStore();
        core.swapStoreContext(ctx);
        const searchOut = await core.callTool("memory_search", {
          query: bm25Query,
          semanticQuery: q,
          detail: true,
        });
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
            answer: `本地记忆库中未检索到与「${q}」直接相关的记录（检索词：${bm25Query}），请尝试更换更具体的关键词。`,
            citations: [],
            searchText,
            searchQuery: bm25Query,
            model: useHostLlm ? hostRouteLabel(llmCfg) : llmCfg.model,
            modelSource: useHostLlm ? "host" : "custom",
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

        const configuredMaxOut = Number(llmCfg.maxOutputTokens) || 0;
        const reqMaxOut = Number(body.maxTokens) || 0;
        const askMaxTokens =
          reqMaxOut > 0
            ? Math.max(512, Math.min(131_072, Math.round(reqMaxOut)))
            : configuredMaxOut > 0
              ? configuredMaxOut
              : (useHostLlm || llmCfg.thinkingEnabled)
                ? 16384
                : 8192;

        const llmResult = await callAssistantChat(
          llmCfg,
          {
            memoryRoot: paths.memoryRoot,
            maxTokens: askMaxTokens,
            timeoutMs: 120000,
            thinkingEnabled: Boolean(llmCfg.thinkingEnabled),
            reasoningEffort: llmCfg.reasoningEffort || "medium",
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
        if (!llmResult.content) throw new Error("LLM 返回内容为空");

        return sendJson(res, 200, {
          ok: true,
          answer: llmResult.content,
          reasoning: llmResult.reasoning || "",
          citations,
          searchText,
          searchQuery: bm25Query,
          model: llmResult.model || (useHostLlm ? hostRouteLabel(llmCfg) : llmCfg.model),
          modelSource: useHostLlm ? "host" : "custom",
          usage: llmResult.usage,
          durMs: Date.now() - t0,
        });
      }

      if (method === "POST" && pathname === "/api/local/llm/test") {
        const body = await readJson(req);
        const saved = config.enhancers?.assistantLlm || {};
        const source = String(body.source || saved.source || "custom") === "host" ? "host" : "custom";
        if (source === "host") {
          const savedHost = saved.host && typeof saved.host === "object" ? saved.host : {};
          const bodyHost = body.host && typeof body.host === "object" ? body.host : {};
          const host = {
            mode: (bodyHost.mode || savedHost.mode) === "explicit" ? "explicit" : "memory",
            provider: String(bodyHost.provider ?? savedHost.provider ?? "").trim(),
            model: String(bodyHost.model ?? savedHost.model ?? "").trim(),
            reasoningEffort: String(bodyHost.reasoningEffort ?? savedHost.reasoningEffort ?? "").trim(),
          };
          const t0 = Date.now();
          try {
            const llmRes = await callAssistantChat(
              { ...saved, source: "host", host },
              {
                memoryRoot: paths.memoryRoot,
                maxTokens: 512,
                timeoutMs: 30000,
                messages: [{ role: "user", content: "请只回复：OK" }],
              },
              opts.fetchImpl || fetch
            );
            const reply = llmRes.content || llmRes.reasoning || "OK";
            return sendJson(res, 200, {
              ok: true,
              source: "host",
              model: llmRes.model || host.model || "",
              reply: reply.slice(0, 80),
              thinkingEnabled: Boolean((llmRes.host && llmRes.host.reasoningEffort) || host.reasoningEffort),
              reasoningEffort: (llmRes.host && llmRes.host.reasoningEffort) || host.reasoningEffort || "",
              hasReasoning: Boolean(llmRes.reasoning),
              durMs: Date.now() - t0,
            });
          } catch (err) {
            const status = Number(err && err.status) >= 400 ? Math.min(599, Number(err.status)) : 502;
            return sendJson(res, status, { ok: false, code: err && err.code || "HOST_LLM_ERROR", message: String(err && err.message ? err.message : err) });
          }
        }
        const url = String(body.url || saved.url || "").trim();
        const model = String(body.model || saved.model || "").trim();
        const apiKey = String(body.apiKey || saved.apiKey || "").trim();
        const thinkingEnabled =
          body.thinkingEnabled !== undefined ? Boolean(body.thinkingEnabled) : Boolean(saved.thinkingEnabled);
        const reasoningEffort = body.reasoningEffort || saved.reasoningEffort || "medium";
        if (!url || !model) {
          return sendJson(res, 400, { ok: false, message: "请填写服务地址和模型名" });
        }
        const t0 = Date.now();
        const llmRes = await callChatCompletion(
          {
            url,
            model,
            apiKey,
            maxTokens: thinkingEnabled ? 512 : 64,
            thinkingEnabled,
            reasoningEffort,
            timeoutMs: 25000,
            messages: [{ role: "user", content: "请只回复：OK" }],
          },
          opts.fetchImpl || fetch
        );
        const reply = llmRes.content || llmRes.reasoning || "OK";
        return sendJson(res, 200, {
          ok: true,
          reply: reply.slice(0, 80),
          thinkingEnabled,
          reasoningEffort,
          hasReasoning: Boolean(llmRes.reasoning),
          durMs: Date.now() - t0,
        });
      }

      if (method === "GET" && pathname === "/api/local/dream/lock") {
        return sendJson(res, 200, { ok: true, lockStatus: readDreamLockStatus(paths) });
      }

      if (method === "GET" && pathname === "/api/local/host-models") {
        try {
          const status = await getHostBridgeStatus(paths.memoryRoot, { fetchImpl: opts.fetchImpl || fetch });
          return sendJson(res, 200, status);
        } catch (err) {
          return sendJson(res, 200, {
            ok: false,
            code: String(err && err.code || "HOST_UNAVAILABLE"),
            message: String(err && err.message ? err.message : err),
            models: [],
            memoryRoute: null,
          });
        }
      }

      if (method === "GET" && pathname === "/api/local/dream/scan") {
        const ctx = await ensureStore();
        core.swapStoreContext(ctx);
        const maxNotes = Math.max(1, Math.min(30, Number(urlObj.searchParams.get("maxNotes") || 12) || 12));
        const preSearch = urlObj.searchParams.get("preSearch") !== "0";
        const out = await scanDreamCandidates({ ctx, core, paths, maxNotes, preSearch });
        return sendJson(res, 200, out);
      }

      if (method === "POST" && pathname === "/api/local/dream/plan") {
        const body = await readJson(req);
        let llmCfg = config.enhancers?.assistantLlm || {};
        if (!assistantLlmReady(llmCfg)) {
          return sendJson(res, 400, {
            ok: false,
            code: "LLM_NOT_CONFIGURED",
            message: "请先在「VI · 模型与检索增强」启用「通用问答 LLM」，并选择跟随 DSH 宿主或配置独立 API。",
          });
        }
        if (String(llmCfg.source || "custom") === "host") {
          // [host-model] 开跑前先确认宿主模型桥在线且路由已配置，避免创建必败会话；同时把实际模型/上下文用于预算与 UI。
          try {
            const hostStatus = await getHostBridgeStatus(paths.memoryRoot, { fetchImpl: opts.fetchImpl || fetch });
            const selected = llmCfg.host && typeof llmCfg.host === "object" ? llmCfg.host : {};
            let effective = null;
            if (selected.mode === "explicit") {
              if (!selected.provider || !selected.model) {
                return sendJson(res, 400, { ok: false, code: "HOST_ROUTE_NOT_CONFIGURED", message: "已选择「指定宿主模型」，请先选择 provider 和 model。" });
              }
              effective = { provider: selected.provider, model: selected.model, reasoningEffort: selected.reasoningEffort || "" };
            } else {
              effective = hostStatus.memoryRoute;
              if (!effective || !effective.provider || !effective.model) {
                return sendJson(res, 400, {
                  ok: false,
                  code: "HOST_ROUTE_NOT_CONFIGURED",
                  message: hostStatus.memoryRouteError || "DSH 记忆插件的子代理模型路由尚未配置，请在本地控制台选择宿主的具体模型。",
                });
              }
            }
            const mi = (hostStatus.models || []).find((m) => m && m.provider === effective.provider && m.model === effective.model) || {};
            const hostContext = Number(effective.contextWindow) > 0 ? Number(effective.contextWindow) : 0;
            const displayEffort = String(effective.reasoningEffort || effective.defaultEffort || "");
            llmCfg = {
              ...llmCfg,
              model: effective.model,
              reasoningEffort: displayEffort,
              thinkingEnabled: Boolean(displayEffort),
              contextWindow: hostContext > 0 ? hostContext : (Number(llmCfg.contextWindow) || 128000),
              hostDisplay: {
                provider: effective.provider,
                model: effective.model,
                name: effective.name || mi.name || effective.model,
                reasoningEffort: displayEffort,
                mode: selected.mode === "explicit" ? "explicit" : "memory",
              },
            };
          } catch (err) {
            return sendJson(res, 503, { ok: false, code: String(err && err.code || "HOST_UNAVAILABLE"), message: String(err && err.message ? err.message : err) });
          }
        }
        const ctx = await ensureStore();
        core.swapStoreContext(ctx);
        const scanned = await scanDreamCandidates({
          ctx,
          core,
          paths,
          maxNotes: 20,
          preSearch: body.preSearch !== false,
        });

        const pickIds = (arr, ids) => {
          if (!Array.isArray(ids)) return arr;
          const set = new Set(ids.map((x) => String(x)));
          return arr.filter((x) => set.has(String(x.id)));
        };

        const selection = {
          notes: pickIds(scanned.pendingNotes, body.noteIds),
          instructions: pickIds(scanned.pendingInstructions, body.instructionIds),
          overlimit: pickIds(scanned.overlimitTopics, body.overlimitIds),
          drafts: pickIds(scanned.draftTopics, body.draftIds),
        };
        if (
          !selection.notes.length &&
          !selection.instructions.length &&
          !selection.overlimit.length &&
          !selection.drafts.length &&
          !String(body.extraPrompt || "").trim()
        ) {
          return sendJson(res, 400, { ok: false, message: "请至少勾选一类待整理素材，或填写补充整理指令。" });
        }

        const nextMaxTokens = body.maxTokens ?? config.dream?.maxTokens ?? 2_000_000;
        const nextMaxSteps = body.maxSteps ?? config.dream?.maxSteps ?? 24;
        if (body.maxTokens !== undefined || body.maxSteps !== undefined) {
          config = saveLocalConfig(paths.configPath, config, {
            dream: { maxTokens: nextMaxTokens, maxSteps: nextMaxSteps },
          });
        }

        const session = await dreamManager.startPlanSession({
          ensureStore,
          core,
          paths,
          llmCfg,
          selection,
          extraPrompt: String(body.extraPrompt || ""),
          maxTokens: config.dream?.maxTokens ?? nextMaxTokens,
          maxSteps: config.dream?.maxSteps ?? nextMaxSteps,
          fetchImpl: opts.fetchImpl || fetch,
        });
        return sendJson(res, 200, { ok: true, sessionId: session.id, maxTokens: session.maxTokens });
      }

      if (method === "GET" && pathname === "/api/local/dream/stream") {
        const sid = String(urlObj.searchParams.get("id") || "").trim();
        const session = dreamManager.getSession(sid);
        if (!session) return sendJson(res, 404, { ok: false, message: "Dream 会话不存在" });

        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
        });

        const sendEv = (ev) => {
          res.write(`data: ${JSON.stringify(ev)}\n\n`);
        };

        for (const oldEv of session.events) {
          sendEv(oldEv);
        }
        if (session.status !== "running") {
          res.end();
          return;
        }

        const unsub = dreamManager.subscribe(sid, (ev) => {
          sendEv(ev);
          if (ev.type === "plan_ready" || ev.type === "error" || ev.type === "cancelled") {
            unsub();
            res.end();
          }
        });
        req.on("close", () => unsub());
        return;
      }

      if (method === "GET" && pathname === "/api/local/dream/session") {
        const sid = String(urlObj.searchParams.get("id") || dreamManager.activeSessionId || "").trim();
        const session = dreamManager.getSession(sid);
        if (!session) return sendJson(res, 404, { ok: false, message: "Dream 会话不存在" });
        return sendJson(res, 200, {
          ok: true,
          session: {
            id: session.id,
            status: session.status,
            step: session.step,
            maxSteps: session.maxSteps,
            maxTokens: session.maxTokens,
            usage: session.usage,
            events: session.events,
            plan: session.plan,
            error: session.error,
          },
        });
      }

      if (method === "POST" && pathname === "/api/local/dream/cancel") {
        const body = await readJson(req);
        const sid = String(body.sessionId || dreamManager.activeSessionId || "").trim();
        const ok = dreamManager.cancelSession(sid);
        return sendJson(res, ok ? 200 : 404, { ok, message: ok ? "已发送中止信号" : "未找到运行中的 Dream 会话" });
      }

      if (method === "GET" && pathname === "/api/local/dream/last-plan") {
        const saved = loadLastDreamPlan(paths);
        return sendJson(res, 200, { ok: true, saved });
      }

      if (method === "POST" && pathname === "/api/local/dream/last-plan/discard") {
        clearLastDreamPlan(paths);
        return sendJson(res, 200, { ok: true });
      }

      if (method === "POST" && pathname === "/api/local/dream/apply") {
        const body = await readJson(req);
        const sid = String(body.sessionId || "").trim();
        if (!sid) {
          return sendJson(res, 400, {
            ok: false,
            code: "MISSING_SESSION_ID",
            message: "缺少 sessionId，拒绝执行未绑定会话的操作清单。",
          });
        }
        const session = dreamManager.getSession(sid);
        const saved = loadLastDreamPlan(paths);
        const serverPlan =
          session?.plan || (saved && String(saved.sessionId || "") === sid ? saved.plan : null);
        if (!serverPlan || !Array.isArray(serverPlan.operations)) {
          return sendJson(res, 400, {
            ok: false,
            code: "PLAN_NOT_FOUND",
            message: "未找到对应 sessionId 的已生成方案（可能已过期或被丢弃），请重新生成后再应用。",
          });
        }

        let pickMap = null;
        if (Array.isArray(body.selectedOpIds)) {
          const idSet = new Set(body.selectedOpIds.map((x) => String(x)));
          pickMap = new Map(serverPlan.operations.map((op) => [String(op.opId || ""), idSet.has(String(op.opId || ""))]));
        } else if (Array.isArray(body.operations)) {
          pickMap = new Map();
          for (const clientOp of body.operations) {
            if (clientOp && clientOp.opId) {
              pickMap.set(String(clientOp.opId), clientOp.checked !== false);
            }
          }
        }

        const boundOperations = serverPlan.operations.map((op) => {
          const checked = pickMap ? Boolean(pickMap.get(String(op.opId || ""))) : op.checked !== false;
          return { ...op, checked };
        });

        const result = await applyDreamPlan({
          paths,
          sessionId: sid,
          enhancerMemtopicDir: resolveEnhancerMemtopicDir(paths.memtopicDir, opts.enhancerMemtopicDir),
          operations: boundOperations,
          sourceNoteIds: serverPlan.sourceNoteIds || session?.sourceNoteIds || [],
          sourceNoteHashes: serverPlan.sourceNoteHashes || session?.sourceNoteHashes || {},
          noteSnapshots: serverPlan.noteSnapshots || session?.noteSnapshots || null,
          summary: String(serverPlan.summary || ""),
        });
        if (result.succeeded > 0) {
          resetStore();
        }
        return sendJson(res, result.ok ? 200 : 400, result);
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
      const code = Number(err && (err.statusCode || err.status)) || (err && err.code === "HOST_UNAVAILABLE" ? 503 : 500);
      log(`HTTP error: ${err && err.message ? err.message : err}`);
      if (!res.headersSent) {
        sendJson(res, code, { ok: false, ...(err && err.code ? { code: String(err.code) } : {}), message: String((err && err.message) || err) });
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
          const resolvedPort = typeof addr === "object" && addr ? addr.port : port;
          activePort = resolvedPort;
          resolve({
            host: typeof addr === "object" && addr ? addr.address : host,
            port: resolvedPort,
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
