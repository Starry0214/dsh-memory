import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { resolveMemtopicDir } from "./store.mjs";

function isTruthyEnv(v) {
  return /^(1|true|yes|on)$/i.test(String(v || "").trim());
}

/**
 * Build optional search enhancers (① Embedding, ② Rerank, ③ Zero-hit Rewrite)
 * from standard environment variables (all disabled by default; fail-open on timeout/error).
 * Shared by memory-server (cloud HTTP + stdio MCP) and any standalone consumer.
 */
export function createEnvSearchEnhancers(env = process.env, { memtopicDir = "" } = {}) {
  const embEnabled = isTruthyEnv(env.MEMORY_EMBEDDING_ENABLED);
  const rerankEnabled = isTruthyEnv(env.MEMORY_RERANK_ENABLED);
  const rewriteEnabled = isTruthyEnv(env.MEMORY_ZERO_HIT_REWRITE_ENABLED);

  const resolvedMemtopic = (() => {
    try {
      return resolveMemtopicDir(memtopicDir);
    } catch {
      return "";
    }
  })();

  const credentials = {
    resolve: async (name) => {
      const val = env && env[name];
      return typeof val === "string" && val.trim() ? { value: val.trim() } : null;
    },
  };

  // ① Embedding semantic provider (reuses vectors already stored in mem.db / mirror.db)
  let scorerPromise = null;
  let lastBackend = null;
  const semanticProvider = embEnabled
    ? async (ctx, q) => {
        try {
          if (!resolvedMemtopic || !ctx || !ctx.backend) return null;
          if (lastBackend !== ctx.backend) {
            scorerPromise = null;
            lastBackend = ctx.backend;
          }
          if (!scorerPromise) {
            scorerPromise = (async () => {
              const modPath = path.join(resolvedMemtopic, "src", "semantic-ollama.mjs");
              if (!fs.existsSync(modPath)) return null;
              const mod = await import(pathToFileURL(modPath).href);
              if (typeof mod.createOllamaSemanticScorer !== "function") return null;
              const cfg = {
                enabled: true,
                provider: env.MEMORY_EMBEDDING_PROVIDER || "openai",
                endpoint: env.MEMORY_EMBEDDING_URL || "",
                model: env.MEMORY_EMBEDDING_MODEL || "",
                apiKey: env.MEMORY_EMBEDDING_API_KEY || "",
                apiKeyEnv: "MEMORY_EMBEDDING_API_KEY",
              };
              return mod.createOllamaSemanticScorer(ctx.backend, cfg, { env, credentials });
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
    : null;

  // ② Cloud rerank provider
  let rerankModPromise = null;
  const rerankProvider = rerankEnabled
    ? async (q, hits) => {
        try {
          if (!resolvedMemtopic || !Array.isArray(hits) || hits.length < 2) return hits;
          if (!rerankModPromise) {
            const modPath = path.join(resolvedMemtopic, "src", "cloud-rerank.mjs");
            rerankModPromise = fs.existsSync(modPath) ? import(pathToFileURL(modPath).href) : Promise.resolve(null);
          }
          const mod = await rerankModPromise;
          if (!mod || typeof mod.rerankSearchHits !== "function") return hits;
          const cfg = {
            enabled: true,
            endpoint: env.MEMORY_RERANK_URL || "",
            model: env.MEMORY_RERANK_MODEL || "",
            apiKeyEnv: "MEMORY_RERANK_API_KEY",
            timeoutMs: Number(env.MEMORY_RERANK_TIMEOUT_MS) || 2500,
          };
          return await mod.rerankSearchHits(q, hits, cfg, { env, credentials });
        } catch {
          return hits;
        }
      }
    : null;

  // ③ Zero-hit query rewrite provider
  let llmModPromise = null;
  const zeroHitRewriteProvider = rewriteEnabled
    ? async (q) => {
        try {
          if (!resolvedMemtopic) return [];
          if (!llmModPromise) {
            const modPath = path.join(resolvedMemtopic, "src", "cloud-llm-assist.mjs");
            llmModPromise = fs.existsSync(modPath) ? import(pathToFileURL(modPath).href) : Promise.resolve(null);
          }
          const mod = await llmModPromise;
          if (!mod || typeof mod.expandZeroHitQuery !== "function") return [];
          const apiKeyEnv = env.MEMORY_REWRITE_API_KEY ? "MEMORY_REWRITE_API_KEY" : "DEEPSEEK_API_KEY";
          const cfg = {
            enabled: true,
            endpoint: env.MEMORY_REWRITE_URL || "https://api.deepseek.com/v1/chat/completions",
            model: env.MEMORY_REWRITE_MODEL || "deepseek-chat",
            apiKeyEnv,
            maxKeywords: Number(env.MEMORY_REWRITE_MAX_KEYWORDS) || 4,
            timeoutMs: Number(env.MEMORY_REWRITE_TIMEOUT_MS) || 3000,
          };
          const origKey = process.env[apiKeyEnv];
          if (env !== process.env && env[apiKeyEnv] && !origKey) {
            process.env[apiKeyEnv] = env[apiKeyEnv];
          }
          return await mod.expandZeroHitQuery(q, cfg);
        } catch {
          return [];
        }
      }
    : null;

  return {
    enabledFlags: {
      embedding: embEnabled,
      rerank: rerankEnabled,
      zeroHitRewrite: rewriteEnabled,
    },
    semanticProvider,
    rerankProvider,
    zeroHitRewriteProvider,
  };
}
