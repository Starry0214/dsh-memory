// 验证 normalizeCfg 对 semanticSearch 的归一化（非法值回落、合法值保留、未知键不炸）
import assert from 'node:assert/strict';
const mod = await import('../index.js');
const norm = mod.__normalizeCfg;
if (typeof norm !== 'function') { console.log('SKIP  __normalizeCfg 未导出'); process.exit(0); }

let pass = 0;
const ok = (c, n, d) => { if (c) { pass++; console.log('PASS  ' + n + (d ? '  — ' + d : '')); } else { console.log('FAIL  ' + n + (d ? '  — ' + d : '')); process.exitCode = 1; } };

// 1. 完全不配 ⇒ 默认关
{
  const c = norm({});
  ok(c.semanticSearch.enabled === false, '1a 未配置时默认关闭');
  ok(c.semanticSearch.model === 'BAAI/bge-m3', '1b 默认模型 bge-m3');
  ok(c.semanticSearch.protocol === 'openai-compatible', '1c 默认协议 openai-compatible');
}
// 2. 正常开启
{
  const c = norm({ semanticSearch: { enabled: true, baseUrl: 'https://api.siliconflow.cn/v1', model: 'BAAI/bge-m3', apiKeyEnv: 'SILICONFLOW_API_KEY' } });
  ok(c.semanticSearch.enabled === true, '2a enabled 透传');
  ok(c.semanticSearch.baseUrl === 'https://api.siliconflow.cn/v1', '2b baseUrl 保留');
}
// 3. 非法值回落（不能抛、不能把它当合法）
{
  const c = norm({ semanticSearch: { enabled: 'yes', baseUrl: 'not-a-url', timeoutMs: -5, topK: 999, minSimilarity: 3, protocol: 'bogus' } });
  ok(c.semanticSearch.enabled === false, '3a enabled="yes"(非布尔) 回落 false');
  ok(c.semanticSearch.baseUrl === 'https://api.siliconflow.cn/v1', '3b 非法 baseUrl 回落默认', c.semanticSearch.baseUrl);
  ok(c.semanticSearch.timeoutMs === 5000, '3c timeoutMs=-5 回落 5000');
  ok(c.semanticSearch.topK === 15, '3d topK=999 回落 15');
  ok(c.semanticSearch.minSimilarity === 0.35, '3e minSimilarity=3 回落 0.35');
  ok(c.semanticSearch.protocol === 'openai-compatible', '3f 非法 protocol 回落');
}
// 4. 尾部斜杠归一
{
  const c = norm({ semanticSearch: { enabled: true, baseUrl: 'https://x.test/v1///' } });
  ok(c.semanticSearch.baseUrl === 'https://x.test/v1', '4a baseUrl 去尾部斜杠', c.semanticSearch.baseUrl);
}
// 5. ollama 协议
{
  const c = norm({ semanticSearch: { enabled: true, protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434' } });
  ok(c.semanticSearch.protocol === 'ollama', '5a ollama 协议保留');
}
// 6. semanticSearch 是垃圾类型时不炸
{
  const c = norm({ semanticSearch: 'garbage' });
  ok(c.semanticSearch && typeof c.semanticSearch === 'object' && c.semanticSearch.enabled === false, '6a 非对象输入回落默认');
}
// 7. 其他既有配置不受影响
{
  const c = norm({ staleSessionDays: 3, monitorEnabled: false });
  ok(c.staleSessionDays === 3 && c.monitorEnabled === false, '7a 既有配置键不受影响');
}
console.log('\nsemantic-config-selftest: ' + (process.exitCode ? 'FAILED' : 'ALL PASS (' + pass + ' 项)'));
