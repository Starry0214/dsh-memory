import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveMemtopicDir } from "./store.mjs";

function isTruthyEnv(v) {
  return /^(1|true|yes|on)$/i.test(String(v || "").trim());
}
function isFalsyEnv(v) {
  return /^(0|false|no|off)$/i.test(String(v || "").trim());
}

/**
 * 启用判定：环境变量显式 1/0 优先；未设置时回退 exe 面板配置（.config.json）。
 */
function decide(envVal, cfgBlock) {
  if (isTruthyEnv(envVal)) return true;
  if (isFalsyEnv(envVal)) return false;
  return !!(cfgBlock && cfgBlock.enabled === true);
}

/**
 * Build optional search enhancers (① Embedding, ② Rerank, ③ Zero-hit Rewrite).
 *
 * 配置来源（优先级从高到低）：
 *   1. 环境变量 MEMORY_EMBEDDING_* / MEMORY_RERANK_* / MEMORY_REWRITE_*（显式 1/0 可强开强关）；
 *   2. exe 面板配置 `<DSH_MEMORY_ROOT>/.config.json`（semanticSearch / reranker / queryExpansion），
 *      凭据取 `~/.dsh/.credentials.yaml` 的 refs 段 —— 即「exe 配好，MCP 接入即可用」。
 * 全部 fail-open：超时/报错一律回落 BM25。每次调用现读配置，面板改动无需重启。
 */
export function createEnvSearchEnhancers(env = process.env, { memtopicDir = "", hostRewriteProvider = null } = {}) {
  const dshHome = env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const memoryRoot = env.DSH_MEMORY_ROOT || path.join(dshHome, "memory");

  function readUserCfg() {
    try {
      const f = path.join(memoryRoot, ".config.json");
      if (!fs.existsSync(f)) return {};
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      return j && typeof j === "object" ? j : {};
    } catch {
      return {};
    }
  }

  function readCredential(ref) {
    try {
      const nm = String(ref || "").trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(nm)) return null;
      const f = path.join(dshHome, ".credentials.yaml");
      if (!fs.existsSync(f)) return null;
      const m = fs.readFileSync(f, "utf8").match(new RegExp("^[ \\t]*" + nm + ":[ \\t]*(.+)$", "m"));
      if (!m) return null;
      const v = String(m[1]).trim().replace(/^['"]|['"]$/g, "");
      return v && v !== "''" ? v : null;
    } catch {
      return null;
    }
  }

  const deps = {
    credentials: {
      resolve: async (ref) => {
        const nm = String(ref || "").trim();
        const v = readCredential(nm);
        if (v) return { value: v };
        // exe 面板渠道（12-07 回归修复）：configToEnhancerEnv 把面板 key 放进传入 env
        // 对象（MEMORY_EMBEDDING_API_KEY / MEMORY_RERANK_API_KEY），但该对象从未并入
        // process.env，而 resolveEmbeddingKey / resolveRerankKey 只查 credentials.yaml
        // 与 process.env —— 这里补 env[ref] 回退，恢复旧版「直填 key」语义。
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(nm)) {
          const ev = env[nm];
          if (typeof ev === "string" && ev.trim()) return { value: ev.trim() };
        }
        return null;
      },
    },
    env,
  };

  const resolvedMemtopic = (() => {
    try {
      return resolveMemtopicDir(memtopicDir);
    } catch {
      return "";
    }
  })();

  const modCache = new Map();
  function loadMod(name) {
    if (modCache.has(name)) return modCache.get(name);
    const p = (async () => {
      try {
        if (!resolvedMemtopic) return null;
        const modPath = path.join(resolvedMemtopic, "src", name);
        if (!fs.existsSync(modPath)) return null;
        return await import(pathToFileURL(modPath).href);
      } catch {
        return null;
      }
    })();
    modCache.set(name, p);
    return p;
  }

  // 当前生效配置（每次现算）
  function embCfg() {
    const u = readUserCfg().semanticSearch;
    if (!decide(env.MEMORY_EMBEDDING_ENABLED, u)) return null;
    if (isTruthyEnv(env.MEMORY_EMBEDDING_ENABLED) && env.MEMORY_EMBEDDING_URL) {
      return {
        enabled: true,
        provider: env.MEMORY_EMBEDDING_PROVIDER || "openai",
        endpoint: env.MEMORY_EMBEDDING_URL,
        model: env.MEMORY_EMBEDDING_MODEL || "",
        apiKeyEnv: "MEMORY_EMBEDDING_API_KEY",
      };
    }
    return u && u.enabled === true ? u : null;
  }
  function rerankCfg() {
    const u = readUserCfg().reranker;
    if (!decide(env.MEMORY_RERANK_ENABLED, u)) return null;
    if (isTruthyEnv(env.MEMORY_RERANK_ENABLED) && env.MEMORY_RERANK_URL) {
      return {
        enabled: true,
        endpoint: env.MEMORY_RERANK_URL,
        model: env.MEMORY_RERANK_MODEL || "",
        apiKeyEnv: "MEMORY_RERANK_API_KEY",
        timeoutMs: Number(env.MEMORY_RERANK_TIMEOUT_MS) || 2500,
      };
    }
    return u && u.enabled === true ? u : null;
  }
  function rewriteCfg() {
    const u = readUserCfg().queryExpansion;
    if (!decide(env.MEMORY_ZERO_HIT_REWRITE_ENABLED, u)) return null;
    return u && u.enabled === true ? u : { enabled: true, __envOnly: true };
  }

  // ① Embedding
  let scorerPromise = null;
  let lastBackend = null;
  let lastCfgSig = "";
  async function semanticProvider(ctx, q) {
    try {
      const cfg = embCfg();
      if (!cfg || !ctx || !ctx.backend) return null;
      const sig = JSON.stringify([cfg.endpoint, cfg.baseUrl, cfg.model]);
      if (lastBackend !== ctx.backend || lastCfgSig !== sig) {
        scorerPromise = null;
        lastBackend = ctx.backend;
        lastCfgSig = sig;
      }
      if (!scorerPromise) {
        scorerPromise = (async () => {
          const mod = await loadMod("semantic-ollama.mjs");
          if (!mod || typeof mod.createOllamaSemanticScorer !== "function") return null;
          return mod.createOllamaSemanticScorer(ctx.backend, cfg, deps);
        })();
      }
      const scorer = await scorerPromise;
      if (!scorer) return null;
      await Promise.race([
        scorer.warmQuery(q),
        new Promise((resolve) => setTimeout(resolve, Number(env.MEMORY_EMBEDDING_TIMEOUT_MS) || 1500)),
      ]);
      const live = ctx.store.topics().filter((t) => t && t.state !== "archived");
      const hits = scorer(q, live);
      return Array.isArray(hits) && hits.length ? hits : null;
    } catch {
      return null;
    }
  }

  // ② Rerank
  async function rerankProvider(q, hits) {
    try {
      const cfg = rerankCfg();
      if (!cfg || !Array.isArray(hits) || hits.length < 2) return hits;
      const mod = await loadMod("cloud-rerank.mjs");
      if (!mod || typeof mod.rerankSearchHits !== "function") return hits;
      return await mod.rerankSearchHits(q, hits, cfg, deps);
    } catch {
      return hits;
    }
  }

  // ③ Zero-hit rewrite
  async function zeroHitRewriteProvider(q) {
    try {
      const cfg = rewriteCfg();
      if (!cfg) return [];
      // [host-model 2026-12-21] 本地控制台通用问答选择「跟随 DSH 宿主」时，零命中改写复用同一宿主模型；
      //   调用方只在宿主模式下注入该函数。宿主离线/失败返回 []（fail-open 回落 BM25），绝不静默改用独立 API Key。
      if (typeof hostRewriteProvider === "function") {
        const out = await hostRewriteProvider(q, cfg);
        return Array.isArray(out) ? out : [];
      }
      const mod = await loadMod("cloud-llm-assist.mjs");
      if (!mod) return [];
      if (!cfg.__envOnly && typeof mod.expandZeroHitQueryViaHost === "function") {
        const out = await mod.expandZeroHitQueryViaHost(deps, cfg, q);
        return Array.isArray(out) ? out : [];
      }
      if (typeof mod.expandZeroHitQuery !== "function") return [];
      const apiKeyEnv = env.MEMORY_REWRITE_API_KEY ? "MEMORY_REWRITE_API_KEY" : "DEEPSEEK_API_KEY";
      const ecfg = {
        enabled: true,
        endpoint: env.MEMORY_REWRITE_URL || "https://api.deepseek.com/v1/chat/completions",
        model: env.MEMORY_REWRITE_MODEL || "deepseek-chat",
        apiKeyEnv,
        maxKeywords: Number(env.MEMORY_REWRITE_MAX_KEYWORDS) || 4,
        timeoutMs: Number(env.MEMORY_REWRITE_TIMEOUT_MS) || 3000,
      };
      if (env !== process.env && env[apiKeyEnv] && !process.env[apiKeyEnv]) process.env[apiKeyEnv] = env[apiKeyEnv];
      return await mod.expandZeroHitQuery(q, ecfg);
    } catch {
      return [];
    }
  }

  return {
    // 现算：反映当前配置（环境变量 / 面板）下三项是否启用
    get enabledFlags() {
      return {
        embedding: !!embCfg(),
        rerank: !!rerankCfg(),
        zeroHitRewrite: !!rewriteCfg(),
      };
    },
    semanticProvider,
    rerankProvider,
    zeroHitRewriteProvider,
  };
}
