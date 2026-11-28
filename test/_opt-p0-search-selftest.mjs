import assert from 'node:assert/strict';

// Pure unit test verifying Intl.Segmenter tokenization & row-level IDF/recency ranking logic
const seg = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const stop = new Set(['的', '了', '和', '是', '在', '有']);

function tokenize(q) {
  const s = String(q || '').toLowerCase();
  const parts = s.split(/[\s,，、;；:：|/\\()（）\[\]【】"']+/).filter(Boolean);
  const out = new Set(parts);
  for (const part of parts) {
    if (!/[\u4e00-\u9fff]{4,}/.test(part)) continue;
    for (const x of seg.segment(part)) {
      if (!x.isWordLike) continue;
      const w = x.segment.trim();
      if (w.length >= 2 && !stop.has(w)) out.add(w);
    }
  }
  return [...out];
}

const tks = tokenize('长沙知识库匿名检索接口报错');
assert.ok(tks.includes('长沙知识库匿名检索接口报错'), 'keeps original phrase');
assert.ok(tks.includes('知识库') || tks.includes('检索') || tks.includes('接口'), 'extracts Chinese words');
assert.ok(tks.length >= 4, `expected >=4 tokens, got ${tks.length}: ${tks.join(',')}`);

// Row ranking: high-IDF + fresher row beats older low-IDF row
const idf = new Map([['接口', 0.5], ['kbguid', 3.2]]);
const rows = [
  { text: '旧接口说明', hit: ['接口'], updatedAt: 100, ord: 1 },
  { text: '新 kbguid 接口鉴权', hit: ['接口', 'kbguid'], updatedAt: 200, ord: 5 },
  { text: '更旧的 kbguid 记录', hit: ['kbguid'], updatedAt: 50, ord: 2 },
];
const ranked = rows.slice().sort((a, b) => {
  const sa = a.hit.reduce((acc, k) => acc + (idf.get(k) || 0), 0);
  const sb = b.hit.reduce((acc, k) => acc + (idf.get(k) || 0), 0);
  return (sb - sa) || (b.updatedAt - a.updatedAt) || (b.ord - a.ord);
});
assert.equal(ranked[0].text, '新 kbguid 接口鉴权');
assert.equal(ranked[1].text, '更旧的 kbguid 记录');
assert.equal(ranked[2].text, '旧接口说明');

console.log('opt-p0-search-selftest: ALL PASS');
