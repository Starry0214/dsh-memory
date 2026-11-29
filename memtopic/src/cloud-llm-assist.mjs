/**
 * memtopic/src/cloud-llm-assist.mjs —— 厂商中立的可选云端轻量 LLM 辅助模块
 *
 * 全部默认空、默认关闭；endpoint 优先于 baseUrl；支持 extraBody / extraHeaders；
 * enabled=true 但缺 endpoint(或 baseUrl) 或缺 model ⇒ 强制 enabled=false。
 */
import { normalizeRerankCfg, resolveRerankEndpoint, resolveEnvKey, resolveRerankKey, fetchCloudRerank } from './cloud-rerank.mjs';
import { normalizeSemanticCfg, resolveEmbeddingEndpoint } from './semantic-ollama.mjs';

// [4.5.47] 用户口径：「只想给用户开启和关闭的选择」⇒ 配置面收敛到 enabled（+ 极少数可调项）。
//   凭据复用 DSH 已配的 DeepSeek Key（ctx.get('credentials')），端点/模型固定官方默认，
//   用户不需要也不应该填 endpoint / apiKeyEnv / model。
//   保留 hostModel/apiBase/model 作为高级覆盖（默认空，面板不暴露），便于将来换模型。
const HOST_AI_DEFAULT = Object.freeze({
  enabled: false,
  credentialRef: 'DEEPSEEK_API_KEY',   // 与 @local/dsh-batch-llm-v8 同款 ref，复用同一份宿主凭据
  apiBase: 'https://api.deepseek.com',
  model: 'deepseek-chat',
  timeoutMs: 8000,
  /** 仅用于面板提示：单次调用的 token 量级 */
  estTokens: '约 100~400 tokens/次',
});

export const DEFAULT_EXPANSION_CFG = Object.freeze({
  ...HOST_AI_DEFAULT,
  timeoutMs: 5000,
  maxKeywords: 5,
});

export const DEFAULT_MAINT_LLM_CFG = Object.freeze({
  ...HOST_AI_DEFAULT,
  timeoutMs: 15000,
});

/**
 * [4.5.47] 归一化：从「用户填 endpoint/model/key」简化为「只有 enabled」。
 *   仍然容忍旧配置里的 endpoint/apiKeyEnv/model 字段（向后兼容，不报错、不生效），
 *   但**不再强制要求**它们 —— 凭据与端点都由宿主提供。
 */
function normalizeHostAi(raw, dflt) {
  const n = { ...dflt };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    if (typeof raw.enabled === 'boolean') n.enabled = raw.enabled;
    if (typeof raw.credentialRef === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(raw.credentialRef.trim())) n.credentialRef = raw.credentialRef.trim();
    if (typeof raw.apiBase === 'string' && /^https?:\/\/.+/.test(raw.apiBase.trim())) n.apiBase = raw.apiBase.trim().replace(/\/+$/, '');
    if (typeof raw.model === 'string' && raw.model.trim()) n.model = raw.model.trim();
    const t = Number(raw.timeoutMs);
    if (Number.isFinite(t) && t >= 300 && t <= 60000) n.timeoutMs = Math.round(t);
  }
  return n;
}

export function normalizeExpansionCfg(raw) {
  const n = normalizeHostAi(raw, DEFAULT_EXPANSION_CFG);
  const k = Number(raw && raw.maxKeywords);
  if (Number.isFinite(k) && k >= 2 && k <= 10) n.maxKeywords = Math.round(k);
  return n;
}

export function normalizeMaintLlmCfg(raw) {
  return normalizeHostAi(raw, DEFAULT_MAINT_LLM_CFG);
}

function sanitizePlainObj(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const out = {};
  for (const [k, val] of Object.entries(v)) {
    if (typeof k === 'string' && k.trim() && val !== undefined) out[k.trim()] = val;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * [4.5.48] 与 embedding 同口径：填基地址自动补 `/chat/completions`，填完整端点则原样用。
 */
export function resolveChatEndpoint(cfg = {}) {
  const ep = typeof cfg.endpoint === 'string' ? cfg.endpoint.trim() : '';
  if (ep) {
    const noSlash = ep.replace(/\/+$/, '');
    if (/\/chat\/completions$/i.test(noSlash)) return noSlash;
    return noSlash + '/chat/completions';
  }
  const base = typeof cfg.baseUrl === 'string' ? cfg.baseUrl.trim().replace(/\/+$/, '') : '';
  if (!base) return '';
  return `${base}/chat/completions`;
}


/**
 * [4.5.47] DSH 原生 DeepSeek 直调 —— 用户 2026-11-29 拍板：
 *   「那就再简化一下，只调用 dsh 原生官方的 dp 接口吧，不让用户自己选择了，就只给用户开启和关闭的选择」
 *
 * 设计要点（对照 @local/dsh-batch-llm-v8 的成熟做法，**不新开子代理**，就是一次 HTTP）：
 *   1) 凭据复用宿主：`ctx.get('credentials').resolve(ref)`，回退 `process.env[ref]`
 *      —— 用户在 DSH 设置里配过一次 DeepSeek Key，这里直接可用，零配置。
 *   2) 端点固定官方：默认 https://api.deepseek.com，模型默认 deepseek-chat。
 *   3) 短提示 + 小 max_tokens：单次约 100~400 tokens。
 *   4) 任何失败一律返回 null（调用方静默回落本地启发式），绝不阻塞主流程。
 *
 * @param {object} deps   { credentials?: {resolve}, env?: object, fetchImpl?: Function }
 * @param {object} cfg    { provider:'deepseek', credentialRef, apiBase, model, timeoutMs, ... }
 * @param {Array}  messages  标准 chat messages
 * @param {object} opts   { maxTokens, temperature }
 * @returns {Promise<string|null>}
 */
export async function callHostDeepSeek(deps, cfg = {}, messages, opts = {}) {
  const d = deps || {};
  // [4.5.47] 总开关：未启用时一次请求都不发、一个 token 都不花（面板关闭 = 真零开销）
  if (!cfg || cfg.enabled !== true) return null;
  if (!Array.isArray(messages) || !messages.length) return null;
  const ref = String((cfg && cfg.credentialRef) || 'DEEPSEEK_API_KEY').trim() || 'DEEPSEEK_API_KEY';
  const apiBase = String((cfg && cfg.apiBase) || 'https://api.deepseek.com').replace(/\/+$/, '');
  const model = String((cfg && cfg.model) || 'deepseek-chat').trim() || 'deepseek-chat';
  const timeoutMs = Math.max(300, Number(cfg && cfg.timeoutMs) || 8000);
  const maxTokens = Math.max(8, Number(opts.maxTokens) || 128);
  const temperature = Number.isFinite(Number(opts.temperature)) ? Number(opts.temperature) : 0;

  // ① 取 key：宿主 credentials 服务优先（用户已在 DSH 设置里配过），再回退环境变量
  let apiKey = '';
  try {
    const svc = d.credentials;
    if (svc && typeof svc.resolve === 'function') {
      const hit = await svc.resolve(ref);
      if (hit && typeof hit.value === 'string' && hit.value.trim()) apiKey = hit.value.trim();
    }
  } catch { /* 忽略，回退环境变量 */ }
  if (!apiKey) {
    const env = d.env || (typeof process !== 'undefined' ? process.env : {}) || {};
    const v = env[ref];
    if (typeof v === 'string' && v.trim()) apiKey = v.trim();
  }
  if (!apiKey) return null;   // 没配 Key ⇒ 静默不可用（UI 会提示"未配置 DSH 的 DeepSeek 凭据"）

  const doFetch = d.fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) return null;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await doFetch(`${apiBase}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, messages, max_tokens: maxTokens, temperature, stream: false }),
      signal: ctrl.signal,
    });
    if (!res || !res.ok) return null;
    const data = await res.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    return typeof content === 'string' ? content.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * [4.5.47] 判断「新结论是否在更新/纠正旧结论的同一事实」——由宿主 DeepSeek 完成。
 *   返回 { shouldSupersede:boolean, reason:string, via:'host'|'disabled'|'error' }
 *   未启用 / 无凭据 / 失败 ⇒ shouldSupersede=false（调用方沿用原启发式，行为不变）。
 */
export async function judgeFactSupersedeViaHost(deps, cfg, { oldText, newText, context = '' } = {}) {
  const o = String(oldText || '').trim().slice(0, 800);
  const n = String(newText || '').trim().slice(0, 800);
  const ctx = String(context || '').trim().slice(0, 5000);
  if (!cfg || cfg.enabled !== true || !o || !n) return { shouldSupersede: false, reason: 'disabled' };
  const userContent = ctx
    ? `【参考上下文（只读，用于判断主题类型与是否存在并列同类项）】\n${ctx}\n\n【仅对以下两句做取代判定】\n旧结论：${o}\n新结论：${n}`
    : `旧结论：${o}\n新结论：${n}`;
  const reply = await callHostDeepSeek(deps, cfg, [
    {
      role: 'system',
      content: [
        '判断「新结论」是否在明确更新或纠正「旧结论」所描述的同一事实（如同一服务的端口、路径、版本号、方案定案变更）。',
        '以下情况【不是】同一事实，必须回答 false：',
        '1) 同一对象在不同时间点的两条独立记录（如索引条目、日志、清单项、不同日期的记录）；',
        '2) 仅模板/格式相同，但具体对象（文件名、ID、路径、主题名）不同的条目；',
        '3) 并列的同类项（如 A.log 与 B.log，或两个独立 bug/任务）。',
        '只有新句明确表达旧值已变更/废弃/纠正且指向同一对象时才判 true；拿不准一律 false。',
        '只输出 JSON：{"shouldSupersede":true/false,"reason":"简短理由"}',
      ].join('\n'),
    },
    { role: 'user', content: userContent },
  ], { maxTokens: 96, temperature: 0 });
  if (!reply) return { shouldSupersede: false, reason: 'error' };
  try {
    const a = reply.indexOf('{');
    const b = reply.lastIndexOf('}');
    if (a < 0 || b <= a) return { shouldSupersede: false, reason: 'error' };
    const v = JSON.parse(reply.slice(a, b + 1));
    return { shouldSupersede: v && v.shouldSupersede === true, reason: String((v && v.reason) || '').slice(0, 120), via: 'host' };
  } catch {
    return { shouldSupersede: false, reason: 'error' };
  }
}

/**
 * [4.5.47] 零命中改写 ——由宿主 DeepSeek 完成（同样是一次 HTTP，不开子代理）。
 */
export async function expandZeroHitQueryViaHost(deps, cfg, query) {
  const q = String(query || '').trim();
  if (!cfg || cfg.enabled !== true || !q) return [];
  const maxKeywords = Math.max(2, Math.min(10, Number(cfg.maxKeywords) || 5));
  const text = await callHostDeepSeek(deps, cfg, [
    {
      role: 'system',
      content: `你是记忆检索关键词提取器。将用户口语问题改写为 ${maxKeywords} 个最可能出现在技术/项目笔记中的简短中文或英文关键词。只输出 JSON 数组，如 ["关键词1","关键词2"]，不要任何解释。`,
    },
    { role: 'user', content: q.slice(0, 300) },
  ], { maxTokens: 64, temperature: 0 });
  if (!text) return [];
  return parseKeywordList(text, maxKeywords);
}

async function postChatCompletion(cfg, messages, { maxTokens = 128, temperature = 0 } = {}) {
  const url = resolveChatEndpoint(cfg);
  if (!url || !cfg.model) return null;
  const apiKey = resolveEnvKey(cfg.apiKeyEnv);
  const headers = { 'content-type': 'application/json' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  if (cfg.extraHeaders) {
    for (const [k, v] of Object.entries(cfg.extraHeaders)) {
      if (v != null) headers[k.toLowerCase()] = String(v);
    }
  }
  const coreBody = { model: cfg.model, messages, max_tokens: maxTokens, temperature };
  const body = cfg.extraBody ? { ...cfg.extraBody, ...coreBody } : coreBody;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok) return null;
    const data = await res.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    return typeof content === 'string' ? content.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * [4.5.46 加固] 从 LLM 自由文本里稳健提取关键词列表。
 *   LLM 返回格式极不稳定，实测会见到：
 *     - 纯 JSON 数组          ["故障","排查"]        / ["故障", "排查"]
 *     - markdown 代码块       ```json\n["故障"]\n```
 *     - 带前缀说明           关键词：["故障","排查"]
 *     - 编号/项目符号         1. 故障  2. 排查       / - 故障\n- 排查
 *     - 空格或顿号分隔        故障 排查 接口         / 故障、排查、接口
 *   原实现只做 `split(/[\s,，、;；\n]+/)`，遇到 JSON 会把 `["故障"` 这种带括号引号的
 *   碎片直接当关键词（实测得到 `["[\"故障\"", "\"排查\""]`）。这里按可靠性从高到低逐级尝试。
 */
export function parseKeywordList(text, maxKeywords = 5) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return [];

  // 单个词条清洗：去首尾包裹符号 / 结尾标点 / 编号前缀，过滤过短过长与纯标点。
  //   注意：不用大字符类塞所有符号（易被转义/引号混淆），改用具体规则分步剥。
  const cleanOne = (s) => {
    let x = String(s == null ? '' : s).trim();
    // 1) 剥首尾成对或散落的包裹符号：引号、反引号、各类括号
    x = x.replace(/^["'`\u201c\u201d\u2018\u2019\s]+/, '')
         .replace(/["'`\u201c\u201d\u2018\u2019\s]+$/, '')
         .replace(/^[\[【(（{<]+/, '')
         .replace(/[\]】)）}>]+$/, '');
    // 2) 剥结尾标点
    x = x.replace(/[、,，.。;；:：!?！？\s]+$/, '');
    // 3) 剥编号/项目符号前缀："1." "2、" "- " "* " "• "
    x = x.replace(/^(?:[-*•·]|\d+[.)、])\s*/, '');
    // 4) 剥内层可能残留的包裹（如「排查」的书名号/直角引号）
    x = x.replace(/^[「『《<]+/, '').replace(/[」』》>]+$/, '');
    return x.trim();
  };
  // 单字停用词：这些单字是虚词/无检索价值，其余单字（如「甲」「A」）必须保留
  //   —— 原实现用 `length >= 2` 一刀切，会把模型返回的单字实词整组丢光。
  //   注意：不把单字母（a/i）列入，因为术语单字母（A/B 方案、C 语言）有检索价值。
  const STOP_1 = new Set(['的', '了', '和', '与', '或', '是', '在', '有', '就', '都', '而', '及', '等']);
  const clean = (arr) => [...new Set(
    (Array.isArray(arr) ? arr : [])
      .map(cleanOne)
      .filter((x) => x.length >= 1 && x.length <= 40 && !/^[\s\p{P}]+$/u.test(x))
      .filter((x) => !(x.length === 1 && STOP_1.has(x.toLowerCase()))),
  )].slice(0, Math.max(1, Number(maxKeywords) || 5));

  // ① 直接 JSON.parse（最常见：模型严格输出数组）
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) {
      const r = clean(v);
      if (r.length) return r;
    }
    if (v && typeof v === 'object') {
      for (const key of ['keywords', 'terms', 'queries', 'result', 'data']) {
        if (Array.isArray(v[key])) { const r = clean(v[key]); if (r.length) return r; }
      }
    }
  } catch { /* 继续降级 */ }

  // ② 从文本里截取第一个成对 [...] 再 parse（处理 ```json 包裹 / 带前缀说明）
  const startBr = raw.indexOf('[');
  const endBr = raw.lastIndexOf(']');
  if (startBr >= 0 && endBr > startBr) {
    const seg = raw.slice(startBr, endBr + 1);
    try {
      const v = JSON.parse(seg);
      if (Array.isArray(v)) { const r = clean(v); if (r.length) return r; }
    } catch { /* 括号内不合法 JSON（如单引号）⇒ 进 ③ */ }
    // ③ 剥掉最外层括号，按分隔符切（处理单引号数组等非标准 JSON）
    const r = clean(seg.slice(1, -1).split(/[,，、;；\n]+/));
    if (r.length) return r;
  }

  // ④ 兜底：按行切（处理编号列表/项目符号），再退到按分隔符切
  const byLine = raw.split(/\n+/).map((x) => x.trim()).filter(Boolean);
  if (byLine.length > 1) {
    const r = clean(byLine);
    if (r.length) return r;
  }
  return clean(raw.split(/[,，、;；\s]+/));
}

export async function expandZeroHitQuery(query, rawCfg = {}) {
  const cfg = normalizeExpansionCfg(rawCfg);
  const q = String(query || '').trim();
  if (!cfg.enabled || !q) return [];
  const text = await postChatCompletion(cfg, [
    {
      role: 'system',
      content: `你是记忆检索关键词提取器。将用户口语问题改写为 ${cfg.maxKeywords} 个最可能出现在技术/项目笔记中的简短中文或英文关键词。只输出 JSON 数组，如 ["关键词1","关键词2"]，不要任何解释。`,
    },
    { role: 'user', content: q.slice(0, 300) },
  ], { maxTokens: 64, temperature: 0 });
  if (!text) return [];
  return parseKeywordList(text, cfg.maxKeywords);
}

export async function callMaintenanceLlm(messages, rawCfg = {}, opts = {}) {
  const cfg = normalizeMaintLlmCfg(rawCfg);
  if (!cfg.enabled || !Array.isArray(messages) || !messages.length) return null;
  return postChatCompletion(cfg, messages, {
    maxTokens: Number(opts.maxTokens) || 512,
    temperature: Number.isFinite(Number(opts.temperature)) ? Number(opts.temperature) : 0.1,
  });
}

export async function judgeFactSupersede({ oldText, newText, rawCfg = {} } = {}) {
  const cfg = normalizeMaintLlmCfg(rawCfg);
  if (!cfg.enabled || !oldText || !newText) return { shouldSupersede: false, reason: 'disabled' };
  const reply = await postChatCompletion(cfg, [
    {
      role: 'system',
      content: '判断「新结论」是否在更新/纠正「旧结论」的同一事实（如端口、路径、版本、方案变更）。只输出 JSON：{"shouldSupersede":true/false,"reason":"简短理由"}',
    },
    { role: 'user', content: `旧结论：${String(oldText).slice(0, 300)}\n新结论：${String(newText).slice(0, 300)}` },
  ], { maxTokens: 96, temperature: 0 });
  if (!reply) return { shouldSupersede: false, reason: 'timeout-or-error' };
  try {
    const a = reply.indexOf('{');
    const b = reply.lastIndexOf('}');
    if (a >= 0 && b > a) {
      const j = JSON.parse(reply.slice(a, b + 1));
      return { shouldSupersede: j.shouldSupersede === true, reason: String(j.reason || '') };
    }
  } catch { /* fallback */ }
  return { shouldSupersede: false, reason: 'parse-failed' };
}

export async function testCloudEndpoint(kind, rawCfg = {}) {
  const t0 = Date.now();
  const k = String(kind || '').trim();
  try {
    if (k === 'rerank') {
      const cfg = normalizeRerankCfg({ ...(rawCfg || {}), enabled: true });
      const url = resolveRerankEndpoint(cfg);
      if (!url || !cfg.model) return { ok: false, status: 400, latencyMs: Date.now() - t0, hasEnvKey: false, message: '请先填写 endpoint（完整地址）与 model' };
      // [4.5.48] 改为复用 fetchCloudRerank（统一协议识别 + 宿主凭据 + DashScope/OpenAI 双格式），
      //   否则探活发的是 OpenAI 风格请求体，对 DashScope 端点必然 4xx（与真实调用路径不一致）。
      const deps = { credentials: rawCfg && rawCfg.__credentials, env: (typeof process !== 'undefined' ? process.env : {}) };
      let apiKey = '';
      try { apiKey = await resolveRerankKey(cfg.apiKeyEnv, deps); } catch { /* 忽略 */ }
      let ranked = null;
      try { ranked = await fetchCloudRerank('ping', ['ping test', 'other'], { ...cfg, timeoutMs: Math.min(cfg.timeoutMs, 6000) }, deps); } catch (eR) { ranked = null; }
      if (ranked && ranked.length) {
        return { ok: true, status: 200, latencyMs: Date.now() - t0, hasEnvKey: !!apiKey, message: 'Reranker 连通正常' };
      }
      return {
        ok: false, status: 0, latencyMs: Date.now() - t0, hasEnvKey: !!apiKey,
        message: !apiKey
          ? '未找到 API Key：请在面板填入 Key，或设置凭据 ' + (cfg.apiKeyEnv || '（未填变量名）')
          : '请求失败（请检查 endpoint 路径是否与厂商文档一致；DashScope 的 rerank 路径形如 /api/v1/services/rerank/text-rerank/text-rerank）',
      };
    }
    if (k === 'expansion' || k === 'maintenance') {
      // [4.5.48] ③④ 已收敛为"只给开关 + 复用 DSH 原生 DeepSeek"，不再有 endpoint/model 可填。
      //   原判据 `!url || !cfg.model ⇒ 请先填写 endpoint 与 model` 对它们永远成立，
      //   导致面板点「测试连通性」必然报错（真机实测 400）。
      //   改为：走 callHostDeepSeek，真正打一次官方 /chat/completions。
      const cfg = k === 'expansion' ? normalizeExpansionCfg({ ...(rawCfg || {}), enabled: true }) : normalizeMaintLlmCfg({ ...(rawCfg || {}), enabled: true });
      const out = await callHostDeepSeek(
        { credentials: rawCfg && rawCfg.__credentials, env: (typeof process !== 'undefined' ? process.env : {}) },
        { ...cfg, timeoutMs: Math.min(cfg.timeoutMs, 6000) },
        [{ role: 'user', content: '回复 OK' }],
        { maxTokens: 8, temperature: 0 },
      );
      if (out) return { ok: true, status: 200, latencyMs: Date.now() - t0, hasEnvKey: true, message: '模型连通正常（复用 DSH 已配的 DeepSeek 凭据）' };
      // 区分"没凭据"与"请求失败"，让用户知道该去配 Key 还是查网络
      let hasKey = false;
      try {
        const svc = rawCfg && rawCfg.__credentials;
        if (svc && typeof svc.resolve === 'function') {
          const hit = await svc.resolve(cfg.credentialRef);
          hasKey = !!(hit && typeof hit.value === 'string' && hit.value.trim());
        }
        if (!hasKey) hasKey = !!String(((typeof process !== 'undefined' ? process.env : {}) || {})[cfg.credentialRef] || '').trim();
      } catch { /* 忽略 */ }
      return {
        ok: false, status: 0, latencyMs: Date.now() - t0, hasEnvKey: hasKey,
        message: hasKey
          ? '请求失败或超时（请检查网络 / DeepSeek 服务状态）'
          : '未找到 DeepSeek 凭据：请先在 DSH「设置 → 模型」里配一次，或设置环境变量 ' + cfg.credentialRef,
      };
    }
    if (k === 'embedding') {
      const cfg = normalizeSemanticCfg({ ...(rawCfg || {}), enabled: true });
      const url = resolveEmbeddingEndpoint(cfg);
      if (!url || !cfg.model) return { ok: false, status: 400, latencyMs: Date.now() - t0, hasEnvKey: false, message: '请先填写 endpoint（完整地址）与 model' };
      // [4.5.54 修] 原写法 `resolveEnvKey(cfg.apiKeyEnv)` **只读 process.env**，
      //   而用户在面板里填的 Key 是落进 **DSH 凭据库**（source=credentials），不在环境变量里
      //   ⇒ 探活必报 hasEnvKey:false + HTTP 401（真机实测，而同一把 Key 走 rerank 正常）。
      //   与 fetchEmbedding 对齐成三级优先：① cfg.apiKey 明文 ② 宿主凭据服务 ③ process.env。
      let apiKey = (typeof cfg.apiKey === 'string' && cfg.apiKey.trim()) ? cfg.apiKey.trim() : '';
      if (!apiKey && cfg.apiKeyEnv) {
        const ref = String(cfg.apiKeyEnv).trim();
        try {
          const svc = rawCfg && rawCfg.__credentials;
          if (svc && typeof svc.resolve === 'function') {
            const hit = await svc.resolve(ref);
            if (hit && typeof hit.value === 'string' && hit.value.trim()) apiKey = hit.value.trim();
          }
        } catch { /* 忽略，回退环境变量 */ }
        if (!apiKey && typeof process !== 'undefined' && process.env) apiKey = String(process.env[ref] || '').trim();
      }
      const headers = { 'content-type': 'application/json' };
      if (cfg.protocol !== 'ollama' && apiKey) headers.authorization = `Bearer ${apiKey}`;
      if (cfg.extraHeaders) for (const [hk, hv] of Object.entries(cfg.extraHeaders)) if (hv != null) headers[hk.toLowerCase()] = String(hv);
      const core = cfg.protocol === 'ollama' ? { model: cfg.model, prompt: 'ping' } : { model: cfg.model, input: 'ping' };
      const body = cfg.extraBody ? { ...cfg.extraBody, ...core } : core;
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), Math.min(cfg.timeoutMs, 6000));
      try {
        const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
        return { ok: res.ok, status: res.status, latencyMs: Date.now() - t0, hasEnvKey: cfg.protocol === 'ollama' ? true : !!apiKey, message: res.ok ? 'Embedding 连通正常' : (apiKey ? `HTTP ${res.status}` : `HTTP ${res.status}（未找到 API Key：请在面板填入，或设置凭据 ${cfg.apiKeyEnv || '（未填变量名）'}）`) };
      } finally { clearTimeout(tm); }
    }
    return { ok: false, status: 400, latencyMs: Date.now() - t0, hasEnvKey: false, message: '未知测试类型: ' + k };
  } catch (e) {
    return { ok: false, status: 0, latencyMs: Date.now() - t0, hasEnvKey: false, message: String((e && e.message) || e).slice(0, 120) };
  }
}
