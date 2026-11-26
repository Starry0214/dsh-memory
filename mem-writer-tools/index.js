// mem-writer-tool-restrict v2 —— 诊断增强版
//
// v1 在 preset scope 里加载失败：`cannot get prope…`（monitor 截断），导致整个 preset
// mount 失败 → writer 回落全量工具（325 个 / 348,842 字符）。
//
// v2 改动：
//   1. 所有探测包 try/catch，完整 stack 写到 .restrict-debug.log（便于离线定位）
//   2. 不再假设 ctx.effect / ctx.on 存在（preset scope 可能缺），逐个探测
//   3. inject 改为空数组：tools 服务改为运行时探测 + tools/change 订阅（避免 preset
//      scope 不满足 inject 时插件停在 pending）
//   4. 任何异常都吞掉（不让 preset mount 失败），仅记录

import fs from "node:fs";

export const name = "mem-writer-tool-restrict";
// tools 是必须的（sweep 要 tools.schemas/restrict）；config 不声明——见 apply 内说明。
// 若 preset scope 拿不到 tools，本插件停在 pending（不影响 preset mount，只是收窄不生效）。
export const inject = ["tools"];

const LOG = "C:/Users/Starry/.dsh/memory/.restrict-debug.log";
const LOG_MAX = 256 * 1024;   // 加固①：日志 256KB 轮转（2026-11-02 事故当天涨到 12.7MB）
const DEFAULT_KEEP = ["memory_search"];

// 跨 apply 共享：preset 可能被重复 mount，若 denied 建在 apply 闭包里，每次 mount 都会把
// 已拒工具当成 fresh 重新 deny；而 tools.restrict() 自身又会触发 tools/change → sweep()
// 再次进入 ⇒ 同步自激无限循环（2026-11-02 实测：单核 100% 占满，boot 永不完成、桌面端白屏）。
const denied = new Set();
let sweeping = false;

// 加固②：自激熔断 —— 即使将来再引入订阅回环，也不会把主线程焊死。
//   判据：5ms 内触发超过 50 次 sweep ⇒ 判定为回环，解绑订阅并停手（已 deny 的工具保持收窄）。
let lastSweepAt = 0;
let rapidCount = 0;
let disabled = false;
const offenders = [];

let _logBytes = -1;
function dbg(msg) {
  try {
    if (_logBytes < 0) { try { _logBytes = fs.statSync(LOG).size; } catch { _logBytes = 0; } }
    if (_logBytes > LOG_MAX) {
      try { fs.renameSync(LOG, LOG + ".1"); } catch {}
      _logBytes = 0;
    }
    const line = `${new Date().toISOString()} ${msg}\n`;
    fs.appendFileSync(LOG, line);
    _logBytes += Buffer.byteLength(line);
  } catch {}
}

export function apply(ctx) {
  try {
    dbg(`=== apply start. ctx=${ctx ? Object.keys(ctx).slice(0, 60).join(",") : "NULL"}`);

    // ⚠ 不要读 ctx.config：Cordis 要求访问 config 必须先声明 inject:["config"]，
    //   否则抛 `cannot get property "config" without inject`（2026-11-02 实测，v2 死在这）。
    //   keep 名单硬编码即可（writer 唯一允许的工具）。
    const keep = new Set(DEFAULT_KEEP.map((n) => String(n)));
    let total = 0;

    const sweep = () => {
      if (disabled || sweeping) return;
      // 加固②：自激检测（同一 5ms 窗口内重复触发 ⇒ 回环）
      const _now = Date.now();
      if (_now - lastSweepAt < 5) {
        rapidCount += 1;
        if (rapidCount > 50) {
          disabled = true;
          dbg(`!! 自激熔断：5ms 内 ${rapidCount} 次 sweep，解绑订阅并停手（已 deny ${denied.size} 个工具，收窄状态保持）`);
          for (const off of offenders) { try { if (typeof off === "function") off(); } catch {} }
          offenders.length = 0;
          return;
        }
      } else {
        rapidCount = 0;
        lastSweepAt = _now;
      }
      sweeping = true;
      try {
        let tools;
        try {
          tools = typeof ctx?.get === "function" ? ctx.get("tools") : undefined;
        } catch (e) {
          dbg(`get(tools) threw: ${e && e.message}`);
          return;
        }
        if (!tools) {
          dbg("tools service not available yet");
          return;
        }
        if (typeof tools.restrict !== "function" || typeof tools.schemas !== "function") {
          dbg(`tools service lacks restrict/schemas: restrict=${typeof tools.restrict} schemas=${typeof tools.schemas}`);
          return;
        }
        let names;
        try {
          names = tools.schemas().map((s) => (s && s.name) || "").filter(Boolean);
        } catch (e) {
          dbg(`schemas() threw: ${e && e.message}`);
          return;
        }
        const fresh = names.filter((n) => !keep.has(n) && !denied.has(n));
        dbg(`schemas=${names.length} keep=${keep.size} fresh=${fresh.length}`);
        if (fresh.length === 0) return;
        try {
          tools.restrict({ deny: fresh });
          for (const n of fresh) denied.add(n);
          total += fresh.length;
          dbg(`restrict ok: denied ${fresh.length} (total ${total}), keep=${[...keep].join(",") || "(none)"}`);
        } catch (e) {
          dbg(`restrict() threw: ${e && e.message}`);
        }
      } catch (e) {
        dbg(`sweep unexpected: ${e && e.stack ? e.stack : e}`);
      } finally {
        sweeping = false;
      }
    };

    // 首次立即扫一次
    sweep();

    // 订阅 tools/change（若可用）
    try {
      if (typeof ctx?.on === "function") {
        const off = ctx.on("tools/change", () => sweep());
        if (typeof off === "function") offenders.push(off);   // 熔断时解绑
        dbg(`subscribed tools/change, off=${typeof off}`);
      } else {
        dbg("ctx.on not a function; skip subscription");
      }
    } catch (e) {
      dbg(`on(tools/change) threw: ${e && e.message}`);
    }

    // 兜底：短轮询 3 次（覆盖异步注册的 MCP/cua 工具）
    try {
      for (const delay of [300, 1500, 4000]) {
        setTimeout(() => {
          try {
            sweep();
          } catch (e) {
            dbg(`timer sweep threw: ${e && e.message}`);
          }
        }, delay);
      }
    } catch (e) {
      dbg(`setTimeout threw: ${e && e.message}`);
    }

    dbg("=== apply done");
  } catch (e) {
    // 绝不让 preset mount 失败
    dbg(`!! apply FATAL: ${e && e.stack ? e.stack : e}`);
  }
}

export default { name, inject, apply };
