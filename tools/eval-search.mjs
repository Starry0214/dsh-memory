#!/usr/bin/env node
/**
 * tools/eval-search.mjs —— TopicDB 黄金查询集离线回归评测基准
 *
 * 用法（需 Node 22+ / node:sqlite）：
 *   node tools/eval-search.mjs --db ~/.dsh/memory/.memtopic/mem.db --queries tools/eval-queries.sample.json
 *   node tools/eval-search.mjs --db ... --queries ... --baseline eval-baseline.json --save eval-latest.json
 *
 * 指标：MRR@5、Recall@10、平均延迟(ms)、P95 延迟(ms)、平均输出字符数。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

function parseArgs(argv) {
  const out = { db: '', queries: '', baseline: '', save: '', brief: false, generateQueries: false, outFile: '', count: 30 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i] || '';
    else if (a === '--queries') out.queries = argv[++i] || '';
    else if (a === '--baseline') out.baseline = argv[++i] || '';
    else if (a === '--save') out.save = argv[++i] || '';
    else if (a === '--brief') out.brief = true;
    else if (a === '--generate-queries') out.generateQueries = true;
    else if (a === '--out') out.outFile = argv[++i] || '';
    else if (a === '--count') out.count = Math.max(5, Number(argv[++i]) || 30);
  }
  return out;
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((s.length - 1) * p))];
}

async function main() {
  const args = parseArgs(process.argv);
  if (!args.db || (!args.queries && !args.generateQueries)) {
    console.error('用法:\n  评测: node tools/eval-search.mjs --db <mem.db> --queries <queries.json> [--brief] [--baseline <base.json>] [--save <out.json>]\n  生成真库黄金集: node tools/eval-search.mjs --generate-queries --db <mem.db> --out <eval-queries.local.json> [--count 30]');
    process.exit(1);
  }
  if (args.generateQueries) {
    const { SqliteBackend } = await import(pathToFileURL(path.resolve('memtopic/src/backend-sqlite.mjs')).href);
    const { MemoryStore } = await import(pathToFileURL(path.resolve('memtopic/src/memory-store.mjs')).href);
    const beGen = new SqliteBackend(args.db);
    const storeGen = new MemoryStore(beGen);
    const cands = storeGen.topics()
      .filter((t) => t.state !== 'archived' && t.sentences >= 2 && !/^笔记·|^会话检查点/.test(String(t.name || '')))
      .sort((a, b) => (b.sentences - a.sentences));
    const step = Math.max(1, Math.floor(cands.length / args.count));
    const picked = [];
    for (let i = 0; i < cands.length && picked.length < args.count; i += step) {
      const t = cands[i];
      const trig = (t.effectiveTriggers || t.triggers || []).slice(0, 2).join(' ');
      const q = [String(t.name || '').replace(/[·/\-_]/g, ' '), trig].filter(Boolean).join(' ').trim();
      picked.push({ query: q, expectTopics: [t.id, t.name] });
    }
    beGen.close();
    const text = JSON.stringify(picked, null, 2) + '\n';
    if (args.outFile) fs.writeFileSync(args.outFile, text, 'utf8');
    else process.stdout.write(text);
    console.error(`已从真库生成 ${picked.length} 条黄金查询${args.outFile ? ' -> ' + args.outFile : ''}`);
    return;
  }
  const cases = JSON.parse(fs.readFileSync(args.queries, 'utf8'));
  if (!Array.isArray(cases) || !cases.length) {
    console.error('queries.json 必须是非空数组');
    process.exit(1);
  }
  const { SqliteBackend } = await import(pathToFileURL(path.resolve('memtopic/src/backend-sqlite.mjs')).href);
  const { MemoryStore } = await import(pathToFileURL(path.resolve('memtopic/src/memory-store.mjs')).href);
  const be = new SqliteBackend(args.db);
  const store = new MemoryStore(be);

  // 简化同口径检索引擎（避免直接加载完整插件宿主）
  const seg = (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function')
    ? new Intl.Segmenter('zh-CN', { granularity: 'word' }) : null;
  const tokenize = (q) => {
    const s = String(q || '').toLowerCase();
    const parts = s.split(/[\s,，、;；:：|/\\()（）\[\]【】"']+/).filter(Boolean);
    const out = new Set(parts);
    if (seg) {
      for (const p of parts) {
        if (!/[\u4e00-\u9fff]{4,}/.test(p)) continue;
        for (const x of seg.segment(p)) {
          if (x.isWordLike && x.segment.trim().length >= 2) out.add(x.segment.trim());
        }
      }
    }
    return [...out];
  };

  const latencies = [];
  let rrSum = 0;
  let recallHits = 0;
  let charsSum = 0;
  const details = [];

  for (const c of cases) {
    const t0 = performance.now();
    const tokens = tokenize(c.query);
    const topics = store.topics().filter((t) => t.state !== 'archived');
    const bulk = store.searchSentencesByTokens(tokens);
    const df = new Map();
    const scored = [];
    const live = topics.map((t) => {
      const nameHead = [t.name, ...(t.aliases || [])].join(' ').toLowerCase();
      const trigHead = (t.effectiveTriggers || t.triggers || []).join(' ').toLowerCase();
      const nameHits = tokens.filter((tk) => nameHead.includes(tk));
      const trigHits = tokens.filter((tk) => !nameHead.includes(tk) && trigHead.includes(tk));
      const rows = (bulk.get(t.id) || []).map((r) => {
        const low = r.text.toLowerCase();
        return { ...r, hit: tokens.filter((tk) => low.includes(tk)) };
      }).filter((r) => r.hit.length > 0);
      const seen = new Set([...nameHits, ...trigHits, ...rows.flatMap((r) => r.hit)]);
      for (const tk of seen) df.set(tk, (df.get(tk) || 0) + 1);
      return { t, nameHits, trigHits, rows, dl: Math.max(1, Number(t.chars) || 0) };
    });
    const N = live.length || 1;
    const avgdl = live.reduce((a, x) => a + x.dl, 0) / N;
    const idf = (tk) => { const d = df.get(tk) || 0; return d ? Math.log(1 + (N - d + 0.5) / (d + 0.5)) : 0; };
    for (const item of live) {
      const norm = 1.2 * (0.25 + 0.75 * (item.dl / (avgdl || 1)));
      const tf = new Map();
      for (const r of item.rows) for (const tk of r.hit) tf.set(tk, (tf.get(tk) || 0) + 1);
      let score = 0;
      for (const [tk, f] of tf) score += idf(tk) * ((f * 2.2) / (f + norm));
      for (const tk of item.nameHits) score += 3 * idf(tk);
      for (const tk of item.trigHits) score += 1 * idf(tk);
      if (score > 0) scored.push({ id: item.t.id, name: item.t.name, score, chars: item.rows.slice(0, args.brief ? 1 : 3).reduce((a, r) => a + r.text.length, 0) });
    }
    scored.sort((a, b) => b.score - a.score);
    const top10 = scored.slice(0, 10);
    const dt = performance.now() - t0;
    latencies.push(dt);
    charsSum += top10.reduce((a, x) => a + x.chars, 0);

    const expect = Array.isArray(c.expectTopics) ? c.expectTopics : [];
    let rank = -1;
    for (let i = 0; i < top10.length; i++) {
      if (expect.some((e) => top10[i].id === e || top10[i].name.includes(e))) { rank = i + 1; break; }
    }
    if (rank > 0 && rank <= 5) rrSum += 1 / rank;
    if (rank > 0) recallHits += 1;
    details.push({ query: c.query, rank, ms: Math.round(dt * 100) / 100, top3: top10.slice(0, 3).map((x) => `${x.id}:${x.name}`) });
  }
  be.close();

  const summary = {
    queries: cases.length,
    mrrAt5: Math.round((rrSum / cases.length) * 10000) / 10000,
    recallAt10: Math.round((recallHits / cases.length) * 10000) / 10000,
    avgMs: Math.round((latencies.reduce((a, b) => a + b, 0) / latencies.length) * 100) / 100,
    p50Ms: Math.round(pct(latencies, 0.5) * 100) / 100,
    p95Ms: Math.round(pct(latencies, 0.95) * 100) / 100,
    avgChars: Math.round(charsSum / cases.length),
  };
  console.log(JSON.stringify({ summary, details }, null, 2));
  if (args.save) fs.writeFileSync(args.save, JSON.stringify({ summary, details }, null, 2) + '\n');
  if (args.baseline && fs.existsSync(args.baseline)) {
    const base = JSON.parse(fs.readFileSync(args.baseline, 'utf8')).summary || {};
    console.error(`[diff vs baseline] MRR@5: ${base.mrrAt5} -> ${summary.mrrAt5} | Recall@10: ${base.recallAt10} -> ${summary.recallAt10} | P95ms: ${base.p95Ms} -> ${summary.p95Ms}`);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
