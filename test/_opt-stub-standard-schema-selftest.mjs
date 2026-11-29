// test/_opt-stub-standard-schema-selftest.mjs —— [4.5.55 / Issue #1] compatSchemaStub 与老版本 schemastery Standard Schema 兜底回归自测
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import * as plugin from '../index.js';

let pass = 0;
const fails = [];
const ok = (c, n, d) => {
  if (c) { pass++; console.log('PASS  ' + n + (d !== undefined ? '  — ' + d : '')); }
  else { fails.push(n); console.log('FAIL  ' + n + (d !== undefined ? '  — ' + d : '')); process.exitCode = 1; }
};

// T1: compatSchemaStub 直接返回合法 Standard Schema
{
  const stub = plugin.__compatSchemaStub();
  const std = stub['~standard'];
  const res = std && typeof std.validate === 'function' ? std.validate({ hello: 'world' }) : null;
  ok(std && std.version === 1 && typeof std.validate === 'function' && res && res.value && res.value.hello === 'world',
    'T1 compatSchemaStub()["~standard"].validate 符合 Standard Schema v1 协议');
}

// T2: 链式调用（z.object({}).default(...)）后依然具备 ~standard.validate
{
  const zStub = plugin.__compatSchemaStub();
  const built = zStub.object({ a: zStub.string().default('x') }).volatile();
  const std = built['~standard'];
  const res = std && typeof std.validate === 'function' ? std.validate({ a: 'y' }) : null;
  ok(std && std.version === 1 && res && res.value && res.value.a === 'y',
    'T2 链式构建后的 stub Schema 仍支持 ~standard.validate 透传');
}

// T3: 第三态——老版本 schemastery（对象存在但缺少 ~standard）经 ensureStandardSchema 自动补齐
{
  const legacySchema = { type: 'object', dict: {} };
  const patched = plugin.__ensureStandardSchema(legacySchema);
  const std = patched['~standard'];
  const res = std && typeof std.validate === 'function' ? std.validate({ k: 42 }) : null;
  ok(patched === legacySchema && std && std.version === 1 && res && res.value.k === 42,
    'T3 第三态：老版本 schemastery 对象无 ~standard 时自动补齐透传 validate');
}

// T4: 已有合法 ~standard.validate 的 schema 不被覆盖
{
  const customValidate = (v) => ({ value: { wrapped: v } });
  const modernSchema = { '~standard': { version: 1, vendor: 'real-schemastery', validate: customValidate } };
  plugin.__ensureStandardSchema(modernSchema);
  ok(modernSchema['~standard'].vendor === 'real-schemastery' && modernSchema['~standard'].validate === customValidate,
    'T4 已有合法 ~standard.validate 的现代 schemastery 原样保留');
}

// T5: 端到端强制降级（DSH_MEMORY_SCHEMASTERY_FORCE_STUB=1）导入 index.js，验证 default.Config["~standard"].validate
{
  const idxUrl = new URL('../index.js', import.meta.url).href;
  const script = `
    import mod, { __schemasteryMode } from ${JSON.stringify(idxUrl)};
    const std = mod && mod.Config && mod.Config['~standard'];
    const out = std && typeof std.validate === 'function' ? std.validate({ testKey: 123 }) : null;
    console.log(JSON.stringify({ mode: __schemasteryMode, version: std && std.version, vendor: std && std.vendor, out }));
  `;
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DSH_MEMORY_SCHEMASTERY_FORCE_STUB: '1' },
    encoding: 'utf8',
    cwd: path.resolve('.'),
  }).trim().split(/\r?\n/).pop();
  const parsed = JSON.parse(stdout);
  ok(parsed.mode === 'stub' && parsed.version === 1 && parsed.out && parsed.out.value && parsed.out.value.testKey === 123,
    'T5 DSH_MEMORY_SCHEMASTERY_FORCE_STUB=1 下 default.Config["~standard"].validate 正常通过', stdout);
}

console.log(`\nSUMMARY: ${pass} passed, ${fails.length} failed`);
