/**
 * src/db-maintenance.js —— 独立拆出的 TopicDB 24h 轻维护与可选本地语义向量挂载模块
 */
export function runTopicDbMaintenance(be, { intervalMs = 86400000, maxAgeDays = 180, maxRows = 50000, nowMs = Date.now() } = {}) {
  try {
    if (!be || typeof be.getMeta !== "function" || typeof be.optimize !== "function") return { ran: false };
    const lastM = Number(be.getMeta("db.maint.lastAt") || 0);
    if (Number.isFinite(lastM) && lastM > 0 && (nowMs - lastM) < intervalMs) return { ran: false, skipped: "interval" };
    let pruned = 0;
    if (typeof be.pruneAudit === "function") pruned = be.pruneAudit({ maxAgeDays, maxRows, nowMs });
    be.optimize();
    if (typeof be.setMeta === "function") be.setMeta("db.maint.lastAt", String(nowMs));
    return { ran: true, pruned };
  } catch {
    return { ran: false, error: true };
  }
}

export function attachOptionalSemantic(be, store, semCfg, registerFn, deps = {}) {
  try {
    if (!semCfg || semCfg.enabled !== true || !be || be.kind !== "sqlite" || typeof registerFn !== "function") return false;
    if (!(semCfg.endpoint || semCfg.baseUrl) || !String(semCfg.model || "").trim()) return false;
    import("../memtopic/src/semantic-ollama.mjs").then((semMod) => {
      if (!semMod || typeof semMod.createOllamaSemanticScorer !== "function") return;
      const scorer = semMod.createOllamaSemanticScorer(be, semCfg, deps);
      registerFn(scorer);
      if (scorer.index && typeof scorer.index.syncTopics === "function" && store && typeof store.topics === "function") {
        scorer.index.syncTopics(store.topics(), { maxBatch: 100 }).then(() => {
          const st = scorer.index.getStats();
          if (st && st.lastError && deps && typeof deps.onWarn === "function") {
            deps.onWarn("[dsh-memory] [semantic] 向量同步异常：" + st.lastError + "（覆盖 " + st.vectors + "/" + st.totalTopics + "）");
          }
        }).catch((e) => {
          if (deps && typeof deps.onWarn === "function") deps.onWarn("[dsh-memory] [semantic] 向量同步失败：" + ((e && e.message) || e));
        });
      }
    }).catch((e) => {
      if (deps && typeof deps.onWarn === "function") deps.onWarn("[dsh-memory] [semantic] 模块加载失败：" + ((e && e.message) || e));
    });
    return true;
  } catch {
    return false;
  }
}
