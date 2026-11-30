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
        // [4.5.61] 首次同步改为「循环推进到全覆盖」，不再只跑一轮 100 个。
        //   实测（2026-11-30 生产库 767 主题）：每轮 100 个约 850ms，全量 8 轮约 6.8s。
        //   4.5.60 只跑一轮 ⇒ 启动后覆盖率停在 13%，剩下 700+ 个要等 30 分钟定时器
        //   逐轮推进（约 4 小时才满），期间语义召回几乎无效（只有前 100 个 active 主题有向量）。
        //   改为循环：连续两轮无新增即停；上限 20 轮（2000 主题）防止超大库无限跑。
        const list = store.topics();
        const runFullSync = async () => {
          let added = 0;
          for (let round = 0; round < 20; round++) {
            const n = await scorer.index.syncTopics(list, { maxBatch: 100 });
            added += n;
            if (!n) break;   // 已全覆盖，或无新增（含同步失败早退）
          }
          return added;
        };
        runFullSync().then((added) => {
          const st = scorer.index.getStats();
          if (st && st.lastError && deps && typeof deps.onWarn === "function") {
            deps.onWarn("[dsh-memory] [semantic] 向量同步异常：" + st.lastError + "（本轮 +" + added + "，覆盖 " + st.vectors + "/" + st.totalTopics + "）");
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
