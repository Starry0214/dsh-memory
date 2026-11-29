// test/_opt-keyword-parse-selftest.mjs —— parseKeywordList 对 LLM 各种返回格式的稳健性
// 背景：原实现只做 split(/[\s,，、;；\n]+/)，遇 JSON 会把 `["故障"` 这类碎片当关键词
//   （实测得到 ["[\"故障\"", "\"排查\""]）。本测试锁定所有降级路径。
import { parseKeywordList, expandZeroHitQueryViaHost } from '../memtopic/src/cloud-llm-assist.mjs';
import http from 'node:http';

let pass = 0;
const fails = [];
const ok = (cond, name, detail) => {
  if (cond) { pass++; console.log('PASS  ' + name + (detail !== undefined ? '  — ' + detail : '')); }
  else { fails.push(name); console.log('FAIL  ' + name + (detail !== undefined ? '  — ' + detail : '')); process.exitCode = 1; }
};
const eq = (a, b, name) => ok(JSON.stringify(a) === JSON.stringify(b), name, `got ${JSON.stringify(a)}  期望 ${JSON.stringify(b)}`);

// ── ① 标准 JSON 数组（模型按新 prompt 输出）──
eq(parseKeywordList('["故障","排查","接口"]', 5), ['故障', '排查', '接口'], '1 标准 JSON 数组');
eq(parseKeywordList('["故障", "排查"]', 5), ['故障', '排查'], '2 JSON 带空格');

// ── ② markdown 代码块包裹 ──
eq(parseKeywordList('```json\n["故障","排查"]\n```', 5), ['故障', '排查'], '3 ```json 代码块');
eq(parseKeywordList('```\n["甲","乙"]\n```', 5), ['甲', '乙'], '4 裸 ``` 代码块');

// ── ③ 带前缀说明文字 ──
eq(parseKeywordList('关键词：["故障","排查"]', 5), ['故障', '排查'], '5 前缀「关键词：」');
eq(parseKeywordList('好的，提取结果如下：["A","B"] 希望有帮助', 5), ['A', 'B'], '6 前后都有说明文字');

// ── ④ 编号 / 项目符号 ──
eq(parseKeywordList('1. 故障\n2. 排查\n3. 接口', 5), ['故障', '排查', '接口'], '7 数字编号+换行');
eq(parseKeywordList('- 故障\n- 排查', 5), ['故障', '排查'], '8 短横线项目符号');
eq(parseKeywordList('• 故障\n• 排查', 5), ['故障', '排查'], '9 圆点项目符号');

// ── ⑤ 纯分隔符（无 JSON）──
eq(parseKeywordList('故障 排查 接口', 5), ['故障', '排查', '接口'], '10 空格分隔');
eq(parseKeywordList('故障、排查、接口', 5), ['故障', '排查', '接口'], '11 顿号分隔');
eq(parseKeywordList('故障，排查，接口', 5), ['故障', '排查', '接口'], '12 中文逗号分隔');

// ── ⑥ 单引号 / 非标准 JSON（降级到括号内切分）──
eq(parseKeywordList("['故障','排查']", 5), ['故障', '排查'], '13 单引号数组');

// ── ⑦ maxKeywords 截断 ──
eq(parseKeywordList('["a1","b2","c3","d4","e5","f6"]', 3), ['a1', 'b2', 'c3'], '14 按 maxKeywords 截断');
eq(parseKeywordList('["a1","b2","c3"]', 10), ['a1', 'b2', 'c3'], '15 maxKeywords 大于结果数不填充');

// ── ⑧ 去重 ──
eq(parseKeywordList('["故障","故障","排查"]', 5), ['故障', '排查'], '16 重复项去重');

// ── ⑨ 噪声清洗：引号/括号/结尾标点 ──
eq(parseKeywordList('["故障。","「排查」"]', 5), ['故障', '排查'], '17 去掉中文标点与书名号');

// ── ⑩ 包装对象 ──
eq(parseKeywordList('{"keywords":["故障","排查"]}', 5), ['故障', '排查'], '18 {"keywords":[...]} 包装');

// ── ⑪ 边界：空/垃圾输入不抛、返回空数组 ──
ok(Array.isArray(parseKeywordList('', 5)) && parseKeywordList('', 5).length === 0, '19 空字符串 ⇒ []');
ok(parseKeywordList(null, 5).length === 0, '20 null ⇒ []');
ok(parseKeywordList('   \n  ', 5).length === 0, '21 纯空白 ⇒ []');
ok(parseKeywordList('!!! ??? ...', 5).length === 0, '22 纯标点 ⇒ []');

// ── ⑫ 长度过滤：单字噪声 vs 正常词 ──
{
  const r = parseKeywordList('["的","故障","排查"]', 5);
  ok(r.includes('故障') && r.includes('排查') && !r.includes('的'), '23 过滤单字噪声保留有效词', JSON.stringify(r));
}

// ── ⑬ 端到端：mock LLM 返回各种格式，expandZeroHitQuery 都要拿到干净数组 ──
const cases = [
  { name: '24 端到端-标准JSON', reply: '["故障","排查","接口"]', expect: ['故障', '排查', '接口'] },
  { name: '25 端到端-代码块', reply: '```json\n["甲","乙"]\n```', expect: ['甲', '乙'] },
  { name: '26 端到端-编号列表', reply: '1. 故障\n2. 排查', expect: ['故障', '排查'] },
  { name: '27 端到端-空格分隔', reply: '故障 排查', expect: ['故障', '排查'] },
];
let curReply = '';
const server = http.createServer((req, res) => {
  req.on('data', () => {});
  req.on('end', () => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ message: { content: curReply } }] }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
for (const c of cases) {
  curReply = c.reply;
  // [4.5.47] 走宿主 DeepSeek 通道；fetchImpl 指向本地 mock server（验证的是一次 HTTP 调用路径）
  const r = await expandZeroHitQueryViaHost(
    {
      credentials: { resolve: async () => ({ value: 'sk-test' }) },
      fetchImpl: (url, init) => fetch(String(url).replace('https://api.deepseek.com', base), init),
    },
    { enabled: true, maxKeywords: 5 },
    '用户问题',
  );
  eq(r, c.expect, c.name);
}
server.close();

console.log('\nopt-keyword-parse-selftest: ' + (fails.length ? (pass + ' PASS / ' + fails.length + ' FAIL') : 'ALL PASS (' + pass + ' 项)'));
if (fails.length) console.log('FAIL 清单：\n- ' + fails.join('\n- '));

