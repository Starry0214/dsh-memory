// test/_opt-protocol-inject-selftest.mjs —— [5.2.2] 记忆读写协议改由插件注入（不再依赖 ~/.dsh/AGENTS.md）
import fs from 'node:fs';
import * as M from '../index.js';
import { TOOL_DEFINITIONS } from '../packages/memory-core/src/tools.mjs';

const idxSrc = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
let pass = 0;
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

// ① 协议常量导出与内容稳定（无动态时间，含标记行与核心规则）
const text = M.__memoryProtocolText;
const body = M.__memoryProtocolBody;
const mark = M.__memoryProtocolMark;
ok(typeof text === 'string' && text.startsWith('<system-reminder>\n') && text.endsWith('</system-reminder>'),
  'T1 MEMORY_PROTOCOL_TEXT 包裹在 <system-reminder> 内');
ok(typeof body === 'string' && body.includes(mark) && text.includes(body),
  'T1b MEMORY_PROTOCOL_BODY 含版本标记并被 TEXT 复用');
ok(body.includes('memory_search') && body.includes('memory_read') && body.includes('ids:true')
  && body.includes('memory_note') && body.includes('memory_correct') && body.includes('memory_forget')
  && body.includes('session_search'),
  'T1c 协议覆盖核心读写工具与 ids:true');
ok(!/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(text), 'T1d 协议正文不含动态时间戳（不破坏前缀缓存）');

// ② historyHasProtocol 幂等判定
const hasProto = M.__historyHasProtocol;
ok(typeof hasProto === 'function', 'T2 __historyHasProtocol 已导出');
ok(hasProto({ session: { deriveMessages: () => [{ role: 'user', content: text }] } }) === true,
  'T2b 字符串消息含标记 -> true');
ok(hasProto({ session: { deriveMessages: () => [{ role: 'user', content: [{ type: 'text', text }] }] } }) === true,
  'T2c 分段数组消息含标记 -> true');
ok(hasProto({ session: { deriveMessages: () => [{ role: 'user', content: 'hello' }] } }) === false,
  'T2d 无标记 -> false');
ok(hasProto(null) === false && hasProto({ session: {} }) === false,
  'T2e 空 agent / 缺 deriveMessages 安全返回 false');

// ③ agent/created 顶层注入 + 压缩重灌补回 + 子代理工具描述固化
ok(/if\s*\(TOPSESSION\)\s*\{\s*try\s*\{\s*if\s*\(!historyHasProtocol\(agent\)\)\s*\{\s*agent\.inject\(makeMessage\(MEMORY_PROTOCOL_TEXT\)\)/s.test(idxSrc),
  'T3 agent/created 对顶层会话注入 MEMORY_PROTOCOL_TEXT（独立于 injectMode）');
ok(/if\s*\(isTopLevelSession\(targetAgent\)\)\s*injectParts\.unshift\(MEMORY_PROTOCOL_BODY\)/.test(idxSrc),
  'T4 压缩后重灌对顶层会话固定 unshift MEMORY_PROTOCOL_BODY');
const noteDef = TOOL_DEFINITIONS.find((t) => t.name === 'memory_note');
ok(noteDef && noteDef.description.includes('子代理/队友') && noteDef.description.includes('WRITE_DREAM_ONLY') || (noteDef && noteDef.description.includes('主会话唯一写入口')),
  'T5 memory_note 工具描述固化了子代理/队友与写入边界规则');

// ④ 状态检查不再因缺少 AGENTS.md 判 partial
ok(!/!\s*out\.hasAgents\)\s*out\.status\s*=\s*"partial"/.test(idxSrc),
  'T6 缺 AGENTS.md 不再将记忆库状态判为 partial');

console.log(`\n${pass} passed` + (process.exitCode ? ', FAILED' : ''));
