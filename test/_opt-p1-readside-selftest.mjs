import assert from 'node:assert/strict';
import { buildStartupHeader, shouldNudge } from '../p3-readside.js';

// 1. prefixCacheOrder puts static prefix (discipline + profile) before dynamic checkpoint
const res = buildStartupHeader({
  checkpoint: '当前检查点动态内容',
  previousBridge: '上会话桥接内容',
  projectMemory: '项目记忆内容',
  profileText: '稳定用户画像内容',
  prefixCacheOrder: true,
});
assert.deepEqual(
  res.sections.map((s) => s.key),
  ['discipline', 'profile', 'project', 'bridge', 'checkpoint'],
  'prefixCacheOrder should put static sections first'
);

// 2. Conditional shouldNudge skips small talk & recent search, triggers on entity/cue
assert.equal(shouldNudge({ turn: 8, contextText: '好的谢谢' }), false, 'small talk skipped');
assert.equal(shouldNudge({ turn: 8, contextText: '继续之前那个方案' }), true, 'history cue triggers');
assert.equal(shouldNudge({ turn: 8, contextText: '帮我看下 kbguid', entityHints: ['kbguid'] }), true, 'entity hint triggers');
assert.equal(shouldNudge({ turn: 8, lastSearchTurn: 6, contextText: '继续之前那个方案' }), false, 'recent search skips nudge');
assert.equal(shouldNudge({ turn: 8 }), true, 'omitting contextText keeps backward compatibility');

console.log('opt-p1-readside-selftest: ALL PASS');
