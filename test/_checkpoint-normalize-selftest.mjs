#!/usr/bin/env node
/**
 * _checkpoint-normalize-selftest.mjs —— [4.5.35 W2] P-A「cap 先行」+ G8/G9 留痕 自测
 *
 * 测什么（对应 CRA `docs/audit/检查点溢出_AUDIT_20261125.md` 的验收项）：
 *  A 组  行为契约：cap 先行后「超限不再整节删」，改为逐节裁到 cap + 裁剪指针（G8）+ 空壳留痕（G9）
 *  B 组  **等价比对**：内嵌一份「改前算法」冻结参考实现（refOld，旧顺序 ①删节 → ②裁 cap），
 *        断言 CRA §9.1 的精确边界 —— `新 text === 旧 text` ⟺ `旧 dropped 为空`；500 组随机输入违例 0
 *  C 组  F1 回归闸：压缩后重灌的笔记段累加必须是 `continue` 而非 `break`（一条超长句曾让整段笔记消失）
 *
 * 跑法：node test/_checkpoint-normalize-selftest.mjs [index.js 路径]
 * 只读：临时 HOME，不动真实记忆库；不写任何文件。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TARGET = process.argv[2] || path.join(process.cwd(), "index.js");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ckpt-norm-"));
process.env.DSH_HOME = tmp;
process.env.DSH_MEMORY_ROOT = path.join(tmp, "memory-only");

let pass = 0;
const fails = [];
const ok = (cond, name, detail) => {
  if (cond) { pass++; return; }
  fails.push(name + (detail ? " — " + detail : ""));
};

const mod = await import(pathToFileURL(TARGET).href);
const S8 = mod.__intentSections8;
const TB = mod.__intentTotalBudget;
const DEL = mod.__intentDeleteOrder;
const N = mod.__normalizeCheckpoint;
const TITLES = ["本次目标", "当前状态", "下一步行动", "关键结论", "文件与代码", "错误与修复", "任务与待办", "未决问题"];
const CAPS = Object.fromEntries(S8.map((s) => [s.name, Number(s.cap) || 0]));

// ─────────────────────────── 输入构造 ───────────────────────────
/** 生成 8 节文本；sizes 为每节正文目标字数（用 "L".repeat 造字，保证可预期） */
const mk8 = (sizes = {}) => TITLES.map((n) => {
  const size = Number(sizes[n] != null ? sizes[n] : 300);
  return "## " + n + "\n" + (size > 0 ? "L".repeat(size) : "");
}).join("\n\n");

// ─────────────────────── 改前算法（冻结参考实现） ───────────────────────
// 逐字复刻 4.5.34 的 normalizeCheckpoint：① 先按删序整节丢弃 → ② 再按 cap 裁尾 → ③ 只在「删过节」时加指针。
// 目的：让「等价性」可自证，而不是靠人工比对。**只供本自测使用，产品代码不引用**。
const refSplit = (text) => {
  const out = [];
  let cur = { name: "", lines: [] };
  for (const ln of String(text == null ? "" : text).split("\n")) {
    const m = /^##\s+(\S.*?)\s*$/.exec(ln);
    if (m) { out.push(cur); cur = { name: m[1].trim(), lines: [] }; continue; }
    cur.lines.push(ln);
  }
  out.push(cur);
  return out;
};
const refTrim = (lines, capChars) => {
  const keep = Array.isArray(lines) ? lines.slice() : [];
  const cap = Math.max(0, Math.floor(Number(capChars) || 0));
  if (!cap) return keep;
  const bodyLen = () => keep.join("\n").replace(/\n{3,}/g, "\n\n").trim().length;
  while (bodyLen() > cap && keep.length) {
    let i = keep.length - 1;
    while (i >= 0 && !String(keep[i] || "").trim()) i--;
    if (i < 0) break;
    keep.splice(i, 1);
  }
  return keep;
};
function refOld(text, opts = {}) {
  const defs = S8;
  const deleteOrder = DEL;
  const defByName = new Map(defs.map((d) => [d.name, d]));
  const raw = String(text == null ? "" : text).trim();
  if (!raw) return { text: "", dropped: [], pointer: "", residual: false };
  const parts = refSplit(raw);
  const preamble = [], kept = [];
  for (const p of parts) {
    if (!p.name) { preamble.push(...p.lines); continue; }
    const def = defByName.get(p.name);
    if (def) { kept.push({ name: p.name, def, lines: p.lines.slice() }); continue; }
    if (kept.length) kept[kept.length - 1].lines.push("## " + p.name, ...p.lines);
    else preamble.push("## " + p.name, ...p.lines);
  }
  const render = () => {
    const segs = [];
    const pre = preamble.join("\n").trim();
    if (pre) segs.push(pre);
    for (const k of kept) {
      const body = k.lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
      segs.push("## " + k.name + (body ? "\n" + body : ""));
    }
    return segs.join("\n\n").trim();
  };
  let out = render();
  const dropped = [];
  let trimmedChars = 0;
  for (const name of deleteOrder) {          // ① 删节（改前：先跑）
    if (out.length <= TB) break;
    const idx = kept.findIndex((k) => k.name === name);
    if (idx < 0 || kept[idx].def.core) continue;
    kept.splice(idx, 1); dropped.push(name); out = render();
  }
  for (const k of kept) {                    // ② 裁 cap（改前：后跑）
    const cap = Number(k.def && k.def.cap) || 0;
    if (cap > 0) {
      const before = k.lines.join("\n").replace(/\n{3,}/g, "\n\n").trim().length;
      k.lines = refTrim(k.lines, cap);
      const after = k.lines.join("\n").replace(/\n{3,}/g, "\n\n").trim().length;
      if (after < before) trimmedChars += before - after;
    }
  }
  out = render();
  let pointer = "";
  if (dropped.length) {
    const sid8 = String(opts.sid8 || "").trim();
    const sidTail = sid8 ? ("，原文用 session_search sid8=" + sid8 + " 回溯") : "，原文用 session_search 回溯";
    const v = "> 预算压缩：已删「" + dropped.join("/") + "」" + sidTail;
    if (out.length + 2 + v.length <= TB) { pointer = v; out = out + "\n\n" + v; }
  }
  out = out.trim();
  return { text: out, dropped, pointer, residual: out.length > TB, trimmedChars };
}

// ═══════════════════════════ A：行为契约 ═══════════════════════════
{
  // A1 八节各 900：改前会整节删，改后全部保留 + 各自裁到 cap + 有裁剪指针
  const n1 = N(mk8({ 本次目标: 900, 当前状态: 900, 下一步行动: 900, 关键结论: 900, 文件与代码: 900, 错误与修复: 900, 任务与待办: 900, 未决问题: 900 }),
    { sections: S8, totalBudget: TB, deleteOrder: DEL, sid8: "abcd1234" });
  ok(n1.dropped.length === 0, "A1 八节各 900 ⇒ dropped 恒空（不再整节删）", JSON.stringify(n1.dropped));
  ok(TITLES.every((n) => n1.text.includes("## " + n)), "A2 八节全在（逐节保留开头）", JSON.stringify(TITLES.filter((n) => !n1.text.includes("## " + n))));
  ok(n1.chars <= TB, "A3 总长 ≤3000", n1.chars);
  ok(Number(n1.trimmedChars) > 0 && /已裁「/.test(n1.pointer) && /sid8=abcd1234/.test(n1.pointer), "A4 [G8] 裁剪留痕：trimmedChars>0 且指针措辞=已裁 + 含 sid8", "trimmed=" + n1.trimmedChars + " ptr=" + n1.pointer);
  // A5 每节恰好填满 cap ⇒ 上界 Σcap+82、无裁无针（G8 不误报）
  //   [4.5.37 预算第1档] 断言拆成两条（CRA 表5 T1 原则「派生值 + 快照」）：
  //     · 派生：抗"改了 cap 忘了改测试"——永远跟着 S8 走；
  //     · 快照：抗"无意识改 cap"——3032 = Σcap2950 + 标题 68 + 分隔 14，改档位时人肉改这一行。
  const CAPSUM = S8.reduce((a, s) => a + (Number(s.cap) || 0), 0);
  const exact = TITLES.map((n) => "## " + n + "\n" + "L".repeat(CAPS[n])).join("\n\n");
  const nEx = N(exact, { sections: S8, totalBudget: TB, deleteOrder: DEL, sid8: "abcd1234" });
  ok(nEx.chars === CAPSUM + 82, "A5 每节填满 cap ⇒ 上界 = Σcap+82", "chars=" + nEx.chars + " expect=" + (CAPSUM + 82));
  ok(CAPSUM + 82 === 4632, "A5b 上界快照 = 4632（4.5.38 第2档：Σcap 4550 + 标题 68 + 分隔 14）", "got=" + (CAPSUM + 82));
  ok(Number(nEx.trimmedChars) === 0 && nEx.pointer === "" && nEx.dropped.length === 0, "A6 [G8] 未裁剪 ⇒ 无指针（不误报）", "trimmed=" + nEx.trimmedChars);
  // A7 裁剪标签必须紧凑：注入槽越长越好，但必须能放下「写入上界 + 指针」
  //   [4.5.37] 不再硬编码 2400，改为断言**不变量** `上界+指针 ≤ 注入槽`（CRA 表5 T2：最不易腐烂的写法）
  ok(n1.chars <= Number(mod.SUMMARY_SLOT_BUDGET.checkpoint), "A7 检查点（含指针）≤ SUMMARY_SLOT_BUDGET.checkpoint ⇒ 指针不会被注入端裁掉", "chars=" + n1.chars + " slot=" + mod.SUMMARY_SLOT_BUDGET.checkpoint);
  ok((n1.text.match(/> 预算压缩：/g) || []).length === 1, "A8 指针只出现一次（footer）");
  // A9 [G9 → 4.5.36 修复后] 单行超长节不再被裁空 ⇒ emptiedSections 应为空（留痕代码保留作兜底）
  const oneLine = TITLES.map((n) => "## " + n + "\n" + (n === "任务与待办" ? "X".repeat(400) : "ok")).join("\n\n");
  const nEm = N(oneLine, { sections: S8, totalBudget: TB, deleteOrder: DEL });
  ok(Array.isArray(nEm.emptiedSections) && nEm.emptiedSections.length === 0, "A9 [4.5.36] 单行 400 字的节不再被裁空 ⇒ emptiedSections 为空", JSON.stringify(nEm.emptiedSections));
  // ── [4.5.36] 空壳修复：单行超长 ⇒ 字符级硬切（宁可半句，不留空壳）──
  //   真机依据：4.5.35 上线后 4 条 normalize 的 empty-body 4/4 命中，且全是核心节
  //   （下一步行动 270/cap200、本次目标 280/cap200、当前状态 626/cap400）。
  const secBody = (t, n) => {
    const m = new RegExp("^##\\s*" + n + "\\s*$", "m").exec(String(t || ""));
    if (!m) return null;
    const r = String(t).slice(m.index + m[0].length);
    const x = r.search(/^##\s/m);
    return (x >= 0 ? r.slice(0, x) : r).split("\n").filter((l) => !/^>\s/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  };
  const single = TITLES.map((n) => "## " + n + "\n" + (n === "下一步行动" ? "Y".repeat(CAPS["下一步行动"] + 70) : "ok")).join("\n\n");
  const nS = N(single, { sections: S8, totalBudget: TB, deleteOrder: DEL });
  const sBody = secBody(nS.text, "下一步行动") || "";
  ok(sBody.length > 0, "A11 [4.5.36] 单行超 cap 的「下一步行动」不再被删成空壳", "正文=" + sBody.length);
  ok(sBody.length <= CAPS["下一步行动"] && /…\[裁剪\]$/.test(sBody), "A11b 锚点行被字符级硬切到 ≤cap 且带「…[裁剪]」标记", "len=" + sBody.length + " cap=" + CAPS["下一步行动"]);
  ok(!(nS.emptiedSections || []).includes("下一步行动"), "A11c emptiedSections 不再报该节（已被硬切保住）", JSON.stringify(nS.emptiedSections));
  // A12 多行可裁场景行为不变：仍按整行删、不出现半行/标记
  //   [4.5.38] 造数必须按**当前 cap** 动态生成：原写死 30 行×22 字 ≈ 660，而第 2 档「当前状态」cap=750
  //   ⇒ 造数反而低于 cap ⇒ 不触发裁剪 ⇒ 断言虽绿但**什么都没测到**（假绿）。改为 cap×2 行数。
  const _multiRows = Math.ceil(CAPS["当前状态"] * 2 / 22) + 5;
  const multi = TITLES.map((n) => "## " + n + "\n" + (n === "当前状态" ? Array.from({ length: _multiRows }, (_, i) => "行" + i + "-" + "Z".repeat(20)).join("\n") : "ok")).join("\n\n");
  const nM = N(multi, { sections: S8, totalBudget: TB, deleteOrder: DEL });
  const mBody = secBody(nM.text, "当前状态") || "";
  ok(mBody.length > 0 && mBody.length <= CAPS["当前状态"] && !/…\[裁剪\]/.test(mBody), "A12 多行场景仍走整行删除（无半行、无标记）", "len=" + mBody.length + " cap=" + CAPS["当前状态"]);
  ok(mBody.split("\n").every((l) => !l || /^行\d+-Z*$/.test(l)), "A12b 多行场景没有切出半行", mBody.split("\n").slice(-1)[0]);
  // A13 未超 cap 原样保留
  const fit = TITLES.map((n) => "## " + n + "\n" + (n === "未决问题" ? "W".repeat(200) : "ok")).join("\n\n");
  const nFit = N(fit, { sections: S8, totalBudget: TB, deleteOrder: DEL });
  ok((secBody(nFit.text, "未决问题") || "") === "W".repeat(200), "A13 恰好等于 cap 时原样保留（不改写）");
  // A14 极小 cap 也不能超预算
  const tiny = TITLES.map((n) => "## " + n + "\n" + (n === "文件与代码" ? "Q".repeat(500) : "ok")).join("\n\n");
  const nTiny = N(tiny, { sections: S8, totalBudget: 300, deleteOrder: DEL });
  ok(((secBody(nTiny.text, "文件与代码") || "").length <= 300), "A14 极小预算下锚点硬切仍不超 cap", "len=" + (secBody(nTiny.text, "文件与代码") || "").length);
  // A10 空输入不抛、返回结构完整（含新增字段）
  const em = N("", { sections: S8 });
  ok(em.text === "" && em.chars === 0 && Array.isArray(em.trimmedSections) && em.trimmedChars === 0 && Array.isArray(em.emptiedSections), "A10 空输入 ⇒ 结构完整不抛");
}

// ═══════════════════ B：等价比对（改前 vs 改后，CRA §9.1） ═══════════════════
{
  // B1 规则自证：`新 text === 旧 text` ⟺ `旧 dropped 为空`
  const cases = [
    { sizes: {}, why: "全 300（多数节超 cap）" },
    { sizes: Object.fromEntries(TITLES.map((n) => [n, CAPS[n]])), why: "恰好填满 cap" },
    { sizes: Object.fromEntries(TITLES.map((n) => [n, 100])), why: "全部低于 cap" },
    { sizes: { 文件与代码: 1800 }, why: "仅文件与代码 1800" },
    { sizes: { 未决问题: 1400 }, why: "仅未决 1400" },
    { sizes: { 本次目标: 1000, 当前状态: 1000, 下一步行动: 1000, 关键结论: 1000 }, why: "核心四节各 1000" },
    { sizes: { 文件与代码: 1200, 错误与修复: 800, 任务与待办: 400, 未决问题: 400 }, why: "四节同时超" },
  ];
  let sameWhenClean = 0, diffWhenLossy = 0, bad = 0;
  for (const c of cases) {
    const txt = mk8(c.sizes);
    const o = refOld(txt, { sid8: "abcd1234" });
    const n = N(txt, { sections: S8, totalBudget: TB, deleteOrder: DEL, sid8: "abcd1234" });
    const same = (o.text === n.text);
    const cleanOld = (o.dropped.length === 0 && o.trimmedChars === 0);   // 改前既没删节也没裁字
    if (cleanOld) { if (same) sameWhenClean++; else { bad++; fails.push("B1 等价性违例（旧无任何丢失却字节不同）：" + c.why); } }
    else { if (!same) diffWhenLossy++; else { bad++; fails.push("B1 等价性违例（旧有丢失却字节相同）：" + c.why); } }
  }
  ok(bad === 0, "B1 等价边界：新 text === 旧 text ⟺ 旧「未删节且未裁字」（7 个定向用例）", "违例=" + bad);
  ok(sameWhenClean >= 1 && diffWhenLossy >= 3, "B2 定向用例覆盖两侧（无丢失/有丢失都取到样本）", "clean=" + sameWhenClean + " lossy=" + diffWhenLossy);
  // B3/B4：两个具体断言的语义面
  const bigFiles = mk8({ 文件与代码: 1800, 错误与修复: 800 });
  const nBig = N(bigFiles, { sections: S8, totalBudget: TB, deleteOrder: DEL, sid8: "abcd1234" });
  ok(nBig.text.includes("## 文件与代码") && nBig.dropped.length === 0, "B3 文件与代码 1800 ⇒ 节仍在（改前会整节删）");
  ok(nBig.pointer.includes("文件与代码") && /-\d+字/.test(nBig.pointer), "B4 指针点名被裁的节与字数", nBig.pointer);
  // B5 500 组随机输入：等价边界零违例（随机范围收窄到 0~600，确保两侧样本都出现）
  let seed = 20261125;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  let viol = 0, nClean = 0, nSame = 0;
  for (let i = 0; i < 500; i++) {
    const sizes = {};
    // 偶数轮：每节都 ≤ cap（旧算法「无任何丢失」侧）；奇数轮：0~2000（会裁/会删）
    for (const n of TITLES) sizes[n] = (i % 2 === 0) ? Math.floor(rnd() * (CAPS[n] + 1)) : Math.floor(rnd() * 2000);
    const txt = mk8(sizes);
    const o = refOld(txt, { sid8: "abcd1234" });
    const n = N(txt, { sections: S8, totalBudget: TB, deleteOrder: DEL, sid8: "abcd1234" });
    const cleanOld = (o.dropped.length === 0 && o.trimmedChars === 0);
    if (cleanOld) nClean++;
    if (o.text === n.text) nSame++;
    if ((o.text === n.text) !== cleanOld) viol++;
  }
  ok(viol === 0, "B5 500 组随机输入：等价边界违例 0", "违例=" + viol + "/500（旧无丢失=" + nClean + " 字节相同=" + nSame + "）");
  ok(nClean > 0 && nClean < 500, "B6 随机样本两侧都取到（不是全同/全异）", "旧无丢失=" + nClean + "/500");
}

// ═══════════════════════════ C：F1 回归闸 ═══════════════════════════
{
  const src = fs.readFileSync(TARGET, "utf8");
  // 定位压缩后重灌的笔记段累加块（注释里含 F1 标记）
  const i = src.indexOf("F1 独立 bug");
  ok(i > 0, "C1 源码含 F1 修复标记（可定位）");
  const blk = i > 0 ? src.slice(i, i + 1600) : "";
  ok(/skipped\+\+;\s*continue;/.test(blk), "C2 笔记段超预算句走 `continue`（跳过而非终止）", "");
  ok(!/POST_COMPACT_REHYDRATE_BUDGET\.note\)\s*break;/.test(blk), "C3 不再有 `…note) break;`（原 bug：一条超长句让整段笔记消失）", "");
  ok(/另有 \" \+ skipped \+ \" 条超单条预算已跳过/.test(blk), "C4 跳过数在段头如实披露（可观测）", "");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n检查点归一自测（4.5.35 W2）: PASS ${pass} / FAIL ${fails.length}`);
if (fails.length) { console.log("FAIL 清单："); for (const f of fails) console.log("  - " + f); process.exit(1); }
console.log("全部通过 " + pass + "/" + pass);
