import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function defaultLocalConfig() {
  return {
    sync: {
      cloudUrl: "",
      syncToken: "",
      autoSyncEnabled: false,
      intervalSec: 900,
    },
    enhancers: {
      embedding: {
        enabled: false,
        provider: "openai",
        url: "",
        model: "",
        apiKey: "",
      },
      rerank: {
        enabled: false,
        url: "",
        model: "",
        apiKey: "",
      },
      zeroHitRewrite: {
        enabled: false,
        url: "https://api.deepseek.com/v1/chat/completions",
        model: "deepseek-chat",
        apiKey: "",
      },
      assistantLlm: {
        enabled: false,
        // [host-model 2026-12-21] "host" = 复用 DSH 宿主已配置模型（免 API/Key）；"custom" = 既有独立 OpenAI 兼容接口。
        source: "host",
        host: {
          mode: "memory", // memory = 跟随 dsh-memory 插件 subagentModel；explicit = 指定宿主 provider/model
          provider: "",
          model: "",
          reasoningEffort: "",
        },
        url: "https://api.deepseek.com/v1/chat/completions",
        model: "deepseek-chat",
        apiKey: "",
        maxTopics: 5,
        thinkingEnabled: false,
        reasoningEffort: "medium",
        contextWindow: 128000,
        maxOutputTokens: 0,
      },
    },
    dream: {
      maxTokens: 2000000,
      maxSteps: 24,
    },
  };
}

export function resolveLocalPaths(overrides = {}) {
  const home = os.homedir();
  const dshHome = overrides.dshHome || process.env.DSH_HOME || path.join(home, ".dsh");
  const memoryRoot = overrides.memoryRoot || process.env.DSH_MEMORY_ROOT || path.join(dshHome, "memory");
  const dbPath = overrides.dbPath || process.env.MEMTOPIC_DB || path.join(memoryRoot, ".memtopic", "mem.db");
  const configPath =
    overrides.configPath ||
    process.env.MEMORY_LOCAL_CONSOLE_CONFIG ||
    path.join(memoryRoot, ".local-console.json");
  const syncStatePath =
    overrides.syncStatePath ||
    process.env.MEMORY_SYNC_STATE ||
    path.join(memoryRoot, ".memtopic", ".cloud-sync-state.json");
  const memtopicDir = overrides.memtopicDir || process.env.MEMTOPIC_DIR || "";
  return { home, dshHome, memoryRoot, dbPath, configPath, syncStatePath, memtopicDir };
}

function deepMergeConfig(base, patch) {
  const out = defaultLocalConfig();
  const b = base && typeof base === "object" ? base : {};
  const p = patch && typeof patch === "object" ? patch : {};

  out.sync = {
    ...out.sync,
    ...(b.sync || {}),
    ...(p.sync || {}),
  };
  if (p.sync && p.sync.syncToken === "") {
    out.sync.syncToken = (b.sync && b.sync.syncToken) || "";
  }
  out.sync.intervalSec = Math.max(60, Number(out.sync.intervalSec) || 900);
  out.sync.autoSyncEnabled = Boolean(out.sync.autoSyncEnabled);

  for (const key of ["embedding", "rerank", "zeroHitRewrite", "assistantLlm"]) {
    const bSub = (b.enhancers && b.enhancers[key]) || {};
    const pSub = (p.enhancers && p.enhancers[key]) || {};
    out.enhancers[key] = {
      ...out.enhancers[key],
      ...bSub,
      ...pSub,
      enabled: pSub.enabled !== undefined ? Boolean(pSub.enabled) : Boolean(bSub.enabled),
    };
    // Empty apiKey from UI means "keep existing secret"
    if (pSub.apiKey === "") {
      out.enhancers[key].apiKey = bSub.apiKey || "";
    }
  }
  if (out.enhancers.assistantLlm) {
    out.enhancers.assistantLlm.maxTopics = Math.max(1, Math.min(10, Number(out.enhancers.assistantLlm.maxTopics) || 5));
    const pLlm = (p.enhancers && p.enhancers.assistantLlm) || {};
    const bLlm = (b.enhancers && b.enhancers.assistantLlm) || {};
    // [host-model 2026-12-21] 模型来源。旧客户端补丁（不带 source 但带自定义连接字段）按 custom 处理，保持旧行为。
    const legacyTouched = pLlm.source === undefined && ["url", "model", "apiKey", "thinkingEnabled", "reasoningEffort"].some((k) => Object.prototype.hasOwnProperty.call(pLlm, k));
    const rawSource = pLlm.source !== undefined ? pLlm.source : bLlm.source;
    out.enhancers.assistantLlm.source = legacyTouched ? "custom" : rawSource === "host" ? "host" : rawSource === "custom" ? "custom" : "host";
    const bHost = bLlm.host && typeof bLlm.host === "object" ? bLlm.host : {};
    const pHost = pLlm.host && typeof pLlm.host === "object" ? pLlm.host : {};
    const mergedHost = { ...out.enhancers.assistantLlm.host, ...bHost, ...pHost };
    out.enhancers.assistantLlm.host = {
      mode: mergedHost.mode === "explicit" ? "explicit" : "memory",
      provider: String(mergedHost.provider || "").trim().slice(0, 256),
      model: String(mergedHost.model || "").trim().slice(0, 256),
      reasoningEffort: String(mergedHost.reasoningEffort || "").trim().slice(0, 64),
    };
    out.enhancers.assistantLlm.thinkingEnabled =
      pLlm.thinkingEnabled !== undefined ? Boolean(pLlm.thinkingEnabled) : Boolean(bLlm.thinkingEnabled);
    const rawEffort = String(out.enhancers.assistantLlm.reasoningEffort || "medium").toLowerCase();
    out.enhancers.assistantLlm.reasoningEffort = ["low", "medium", "high", "auto"].includes(rawEffort)
      ? rawEffort
      : "medium";
    out.enhancers.assistantLlm.contextWindow = Math.max(
      8192,
      Math.min(2_000_000, Number(out.enhancers.assistantLlm.contextWindow) || 128_000)
    );
    const rawMaxOut = Number(
      pLlm.maxOutputTokens !== undefined ? pLlm.maxOutputTokens : bLlm.maxOutputTokens
    );
    out.enhancers.assistantLlm.maxOutputTokens =
      Number.isFinite(rawMaxOut) && rawMaxOut > 0 ? Math.max(512, Math.min(131_072, Math.round(rawMaxOut))) : 0;
  }

  const bDream = b.dream && typeof b.dream === "object" ? b.dream : {};
  const pDream = p.dream && typeof p.dream === "object" ? p.dream : {};
  out.dream = {
    maxTokens: Math.max(50_000, Math.min(50_000_000, Number(pDream.maxTokens ?? bDream.maxTokens) || 2_000_000)),
    maxSteps: Math.max(4, Math.min(60, Number(pDream.maxSteps ?? bDream.maxSteps) || 24)),
  };
  return out;
}

export function loadLocalConfig(configPath) {
  try {
    if (configPath && fs.existsSync(configPath)) {
      const raw = JSON.parse(fs.readFileSync(configPath, "utf8"));
      // [host-model 2026-12-21] 旧版 .local-console.json 的 assistantLlm 没有 source：它本来就是独立 API 配置，迁移为 custom。
      if (raw && raw.enhancers && raw.enhancers.assistantLlm && typeof raw.enhancers.assistantLlm === "object" && raw.enhancers.assistantLlm.source === undefined) {
        raw.enhancers.assistantLlm.source = "custom";
      }
      return deepMergeConfig(defaultLocalConfig(), raw);
    }
  } catch {
    // fallback to defaults
  }
  return defaultLocalConfig();
}

export function saveLocalConfig(configPath, currentCfg, patch) {
  const merged = deepMergeConfig(currentCfg, patch);
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmp = `${configPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, configPath);
  return merged;
}

function maskSecret(val) {
  const s = String(val || "").trim();
  if (!s) return { hasSecret: false, preview: "" };
  if (s.length <= 10) return { hasSecret: true, preview: "••••••" };
  return { hasSecret: true, preview: `${s.slice(0, 4)}••••${s.slice(-4)}` };
}

export function maskConfigForUi(cfg) {
  const c = cfg || defaultLocalConfig();
  return {
    sync: {
      cloudUrl: c.sync.cloudUrl || "",
      autoSyncEnabled: Boolean(c.sync.autoSyncEnabled),
      intervalSec: Number(c.sync.intervalSec) || 900,
      syncToken: maskSecret(c.sync.syncToken),
    },
    enhancers: {
      embedding: {
        enabled: Boolean(c.enhancers.embedding.enabled),
        provider: c.enhancers.embedding.provider || "openai",
        url: c.enhancers.embedding.url || "",
        model: c.enhancers.embedding.model || "",
        apiKey: maskSecret(c.enhancers.embedding.apiKey),
      },
      rerank: {
        enabled: Boolean(c.enhancers.rerank.enabled),
        url: c.enhancers.rerank.url || "",
        model: c.enhancers.rerank.model || "",
        apiKey: maskSecret(c.enhancers.rerank.apiKey),
      },
      zeroHitRewrite: {
        enabled: Boolean(c.enhancers.zeroHitRewrite.enabled),
        url: c.enhancers.zeroHitRewrite.url || "https://api.deepseek.com/v1/chat/completions",
        model: c.enhancers.zeroHitRewrite.model || "deepseek-chat",
        apiKey: maskSecret(c.enhancers.zeroHitRewrite.apiKey),
      },
      assistantLlm: {
        enabled: Boolean(c.enhancers.assistantLlm?.enabled),
        source: c.enhancers.assistantLlm?.source === "host" ? "host" : "custom",
        host: {
          mode: c.enhancers.assistantLlm?.host?.mode === "explicit" ? "explicit" : "memory",
          provider: String(c.enhancers.assistantLlm?.host?.provider || ""),
          model: String(c.enhancers.assistantLlm?.host?.model || ""),
          reasoningEffort: String(c.enhancers.assistantLlm?.host?.reasoningEffort || ""),
        },
        url: c.enhancers.assistantLlm?.url || "https://api.deepseek.com/v1/chat/completions",
        model: c.enhancers.assistantLlm?.model || "deepseek-chat",
        apiKey: maskSecret(c.enhancers.assistantLlm?.apiKey),
        maxTopics: Number(c.enhancers.assistantLlm?.maxTopics) || 5,
        thinkingEnabled: Boolean(c.enhancers.assistantLlm?.thinkingEnabled),
        reasoningEffort: c.enhancers.assistantLlm?.reasoningEffort || "medium",
        contextWindow: Number(c.enhancers.assistantLlm?.contextWindow) || 128000,
        maxOutputTokens: Number(c.enhancers.assistantLlm?.maxOutputTokens) || 0,
      },
    },
    dream: {
      maxTokens: Number(c.dream?.maxTokens) || 2000000,
      maxSteps: Number(c.dream?.maxSteps) || 24,
    },
  };
}

export function configToEnhancerEnv(cfg) {
  const e = (cfg && cfg.enhancers) || {};
  const emb = e.embedding || {};
  const rer = e.rerank || {};
  const rw = e.zeroHitRewrite || {};
  return {
    MEMORY_EMBEDDING_ENABLED: emb.enabled ? "1" : "0",
    MEMORY_EMBEDDING_PROVIDER: emb.provider || "openai",
    MEMORY_EMBEDDING_URL: emb.url || "",
    MEMORY_EMBEDDING_MODEL: emb.model || "",
    MEMORY_EMBEDDING_API_KEY: emb.apiKey || "",
    MEMORY_RERANK_ENABLED: rer.enabled ? "1" : "0",
    MEMORY_RERANK_URL: rer.url || "",
    MEMORY_RERANK_MODEL: rer.model || "",
    MEMORY_RERANK_API_KEY: rer.apiKey || "",
    MEMORY_ZERO_HIT_REWRITE_ENABLED: rw.enabled ? "1" : "0",
    MEMORY_REWRITE_URL: rw.url || "https://api.deepseek.com/v1/chat/completions",
    MEMORY_REWRITE_MODEL: rw.model || "deepseek-chat",
    MEMORY_REWRITE_API_KEY: rw.apiKey || "",
  };
}

/**
 * Optional one-click import from existing local DSH .config.json + .credentials.yaml
 * so users migrating from DSH don't have to re-type endpoints or keys.
 */
export function importEnhancersFromDsh(dshHome) {
  const cfgFile = path.join(dshHome, "memory", ".config.json");
  if (!fs.existsSync(cfgFile)) {
    throw new Error(`未找到 DSH 配置文件：${cfgFile}`);
  }
  const dshCfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  const credFile = path.join(dshHome, ".credentials.yaml");
  const credRaw = fs.existsSync(credFile) ? fs.readFileSync(credFile, "utf8") : "";

  function readCred(refName) {
    const target = String(refName || "").trim();
    if (!target) return "";
    if (process.env[target]) return process.env[target];
    if (!credRaw) return "";
    const lines = credRaw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes(target) && (/:\s*$/.test(line.trim()) || new RegExp(`["']?${target}["']?`).test(line))) {
        const mInline = new RegExp(`${target}\\s*:\\s*["']?([^"'\\s#]+)["']?`).exec(line);
        if (mInline && mInline[1] && mInline[1].length > 12 && !mInline[1].startsWith("dsh:")) {
          return mInline[1];
        }
        for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
          const sub = lines[j];
          const mVal = /^\s+(?:value|secret|apiKey|token)\s*:\s*["']?([^"'\r\n#]+?)["']?\s*$/.exec(sub);
          if (mVal && mVal[1]) return mVal[1].trim();
          if (/^\s{0,2}[A-Za-z0-9_.-]+:/.test(sub) && !/^\s{4,}/.test(sub)) break;
        }
      }
    }
    return "";
  }

  const sem = dshCfg.semanticSearch || {};
  const rer = dshCfg.reranker || {};
  const qe = dshCfg.queryExpansion || {};
  const qeBase = String(qe.apiBase || "https://api.deepseek.com").replace(/\/+$/, "");
  const qeUrl = qe.url || qe.endpoint || (qeBase.endsWith("/chat/completions") ? qeBase : `${qeBase}/v1/chat/completions`);

  return {
    enhancers: {
      embedding: {
        enabled: Boolean(sem.enabled),
        provider: sem.provider || "openai",
        url: sem.url || sem.endpoint || sem.apiBase || "",
        model: sem.model || "",
        apiKey: readCred(sem.credentialRef || sem.apiKeyEnv || "DSH_MEMORY_EMBEDDING_DASHSCOPE_API_KEY"),
      },
      rerank: {
        enabled: Boolean(rer.enabled),
        url: rer.url || rer.endpoint || rer.apiBase || "",
        model: rer.model || "",
        apiKey: readCred(rer.credentialRef || rer.apiKeyEnv || "DSH_MEMORY_RERANK_DASHSCOPE_API_KEY"),
      },
      zeroHitRewrite: {
        enabled: Boolean(qe.enabled),
        url: qeUrl,
        model: qe.model || "deepseek-chat",
        apiKey: readCred(qe.credentialRef || qe.apiKeyEnv || "DEEPSEEK_API_KEY"),
      },
      assistantLlm: {
        enabled: Boolean(qe.enabled),
        source: "custom",
        host: {
          mode: "memory",
          provider: "",
          model: "",
          reasoningEffort: "",
        },
        url: qeUrl,
        model: qe.model || "deepseek-chat",
        apiKey: readCred(qe.credentialRef || qe.apiKeyEnv || "DEEPSEEK_API_KEY"),
        maxTopics: 5,
      },
    },
  };
}
