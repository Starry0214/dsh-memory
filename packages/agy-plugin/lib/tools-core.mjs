import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { importCoreModule } from "./core-loader.mjs";
import {
  consumeTicket,
  checkLeaseQuota,
  consumeLeaseQuota,
  readActiveLease,
  readAnyLease,
  readDreamLock,
} from "./auth.mjs";
import { runUnifiedSessionSearch } from "./session-search.mjs";
import { recordToolMetric, consumeSessionReminderFollowup, formatMetricsSummary } from "./metrics.mjs";

const coreMod = await importCoreModule("index.mjs");

export const TOOL_DEFINITIONS = coreMod.TOOL_DEFINITIONS;

/**
 * Thin AGY host adapter over single-source @dsh-memory/core.
 * Injects AGY HMAC _ctx ticket auth, Dream lease quotas, metrics, session_search, and DSH semantic config.
 */
export function createToolExecutor(paths, { log = () => {} } = {}) {
  let semanticScorerPromise = null;

  // 与 exe 端同源：~/.dsh/memory/.config.json（面板写入），键名 semanticSearch / reranker / queryExpansion。
  // 兼容旧口径：~/.dsh/plugins.json 的 dsh-memory.config.semantic。每次调用现读，面板改配置后无需重启。
  function readUserCfg() {
    try {
      const f = path.join(paths.memoryRoot || path.join(paths.dshHome, "memory"), ".config.json");
      if (fs.existsSync(f)) {
        const j = JSON.parse(fs.readFileSync(f, "utf8"));
        if (j && typeof j === "object") return j;
      }
    } catch {}
    try {
      const pj = path.join(paths.dshHome, "plugins.json");
      if (fs.existsSync(pj)) {
        const raw = JSON.parse(fs.readFileSync(pj, "utf8"));
        const cfg =
          (raw && raw.plugins && raw.plugins["dsh-memory"] && raw.plugins["dsh-memory"].config) ||
          (raw && raw["dsh-memory"] && raw["dsh-memory"].config) ||
          null;
        if (cfg) return { semanticSearch: cfg.semanticSearch || cfg.semantic };
      }
    } catch {}
    return {};
  }

  function readDshSemanticCfg() {
    const sem = readUserCfg().semanticSearch;
    return sem && sem.enabled === true ? sem : null;
  }

  function readCredentialFromYaml(ref) {
    try {
      const keyName = String(ref || "").trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyName)) return null;
      const credPath = path.join(paths.dshHome, ".credentials.yaml");
      if (!fs.existsSync(credPath)) return null;
      const lines = fs.readFileSync(credPath, "utf8").split(/\r?\n/);
      // 实测格式：refs 段下 `  NAME: value`（与 exe 端 readCredentialRefFromFile 一致）
      for (const line of lines) {
        const mm = new RegExp("^[ \\t]*" + keyName + ":[ \\t]*(.+)$").exec(line);
        if (mm) {
          const vv = mm[1].trim().replace(/^['"]|['"]$/g, "");
          if (vv && vv !== "''") return vv;
        }
      }
    } catch {}
    return null;
  }

  const credDeps = {
    credentials: {
      resolve: async (ref) => {
        const v = readCredentialFromYaml(ref);
        return v ? { value: v } : null;
      },
    },
    env: process.env,
  };

  const modCache = new Map();
  function loadMemtopicMod(name) {
    if (modCache.has(name)) return modCache.get(name);
    const p = (async () => {
      try {
        if (!paths.memtopicDir) return null;
        const modPath = path.join(paths.memtopicDir, "src", name);
        if (!fs.existsSync(modPath)) return null;
        return await import(pathToFileURL(modPath).href);
      } catch {
        return null;
      }
    })();
    modCache.set(name, p);
    return p;
  }

  // ② 云端重排（fail-open：未启用/超时/报错一律返回原 hits）
  async function rerankProvider(q, hits) {
    try {
      const cfg = readUserCfg().reranker;
      if (!cfg || cfg.enabled !== true || !Array.isArray(hits) || hits.length < 2) return hits;
      const mod = await loadMemtopicMod("cloud-rerank.mjs");
      if (!mod || typeof mod.rerankSearchHits !== "function") return hits;
      const out = await mod.rerankSearchHits(q, hits, cfg, credDeps);
      return Array.isArray(out) && out.length ? out : hits;
    } catch {
      return hits;
    }
  }

  // ③ 零命中改写（fail-open：返回关键词数组或 []）
  async function zeroHitRewriteProvider(q) {
    try {
      const cfg = readUserCfg().queryExpansion;
      if (!cfg || cfg.enabled !== true) return [];
      const mod = await loadMemtopicMod("cloud-llm-assist.mjs");
      if (!mod || typeof mod.expandZeroHitQueryViaHost !== "function") return [];
      const out = await mod.expandZeroHitQueryViaHost(credDeps, cfg, q);
      return Array.isArray(out) ? out : [];
    } catch {
      return [];
    }
  }

  async function ensureSemanticScorer(ctx) {
    if (semanticScorerPromise) return semanticScorerPromise;
    semanticScorerPromise = (async () => {
      try {
        const semCfg = readDshSemanticCfg();
        if (!semCfg || !paths.memtopicDir) return null;
        const modPath = path.join(paths.memtopicDir, "src", "semantic-ollama.mjs");
        if (!fs.existsSync(modPath)) return null;
        const semMod = await import(pathToFileURL(modPath).href);
        if (typeof semMod.createOllamaSemanticScorer !== "function") return null;
        return semMod.createOllamaSemanticScorer(ctx.backend, semCfg, {
          credentials: {
            resolve: async (ref) => {
              const v = readCredentialFromYaml(ref);
              return v ? { value: v } : null;
            },
          },
          env: process.env,
        });
      } catch {
        return null;
      }
    })();
    return semanticScorerPromise;
  }

  async function semanticProvider(ctx, q) {
    try {
      const scorer = await ensureSemanticScorer(ctx);
      if (!scorer) return null;
      await Promise.race([
        scorer.warmQuery(q),
        new Promise((resolve) => setTimeout(resolve, 1200)),
      ]);
      const live = ctx.store.topics().filter((t) => t && t.state !== "archived");
      const hits = scorer(q, live);
      return Array.isArray(hits) && hits.length ? hits : null;
    } catch {
      return null;
    }
  }

  const agyAuth = coreMod.createHostAuth(async ({ toolName, args }) => {
    const token = args && typeof args._ctx === "string" ? args._ctx : null;
    const res = consumeTicket(token, {
      toolName,
      args: args || {},
      pluginData: paths.pluginData,
    });
    if (!res || !res.ok) {
      return {
        allowed: false,
        code: (res && res.code) || "UNAUTHORIZED",
        message: (res && res.message) || "Ticket validation failed",
      };
    }
    return {
      allowed: true,
      role: res.role,
      convId: res.convId,
      cwd: res.cwd,
      actor: res.role === "dream" ? "dream" : "agy",
    };
  });

  return coreMod.createMemoryCore({
    dbPath: paths.dbPath,
    memtopicDir: paths.memtopicDir,
    memoryRoot: paths.memoryRoot,
    mode: "local",
    readonly: false,
    authAdapter: agyAuth,
    semanticProvider,
    rerankProvider,
    zeroHitRewriteProvider,
    sessionSearchProvider: (args) => runUnifiedSessionSearch(paths, args),
    isDreamActive: ({ callCtx, args }) => {
      const convId = String(
        (args && (args.conversationId || args._convId || (args._ctx && args._ctx.convId))) ||
          (callCtx && callCtx.conversationId) ||
          process.env.AGY_CONVERSATION_ID ||
          ""
      ).trim();
      if (convId) return Boolean(readActiveLease(convId, paths.pluginData));
      const anyLease = readAnyLease(paths.pluginData);
      return Boolean(anyLease && anyLease.expiresAt && Date.now() < Number(anyLease.expiresAt));
    },
    quotaHooks: {
      check: (convId, kind) => checkLeaseQuota(convId, kind, paths.pluginData),
      consume: (convId, kind) => consumeLeaseQuota(convId, kind, paths.pluginData),
    },
    onMetric: (kind, data) => recordToolMetric(paths.pluginData, kind, data),
    onFollowup: (sid8, kind) => consumeSessionReminderFollowup(paths.pluginData, sid8, kind),
    getMetricsSummary: () => formatMetricsSummary(paths.pluginData),
    getDreamStatus: () => {
      const lease = readAnyLease(paths.pluginData);
      const lock = readDreamLock(paths.dbPath);
      return {
        leaseActive: Boolean(lease && lease.expiresAt && Date.now() < Number(lease.expiresAt)),
        lock,
      };
    },
    log,
  });
}
