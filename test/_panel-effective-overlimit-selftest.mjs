// _panel-effective-overlimit-selftest.mjs —— 2026-12-19
// 验收两件事（不碰真实 ~/.dsh/memory，全部 os.tmpdir() fixture）：
//   A. 面板「超限主题」不再拿物理 sentences 表的 sum(chars) 当口径：
//      ① stats.json 可用 → 用插件 stats.topicdb.overLimitTopics（store.topics() 有效 chars 派生）；
//      ② stats 不可用 → 面板回退自己按 deleted.index / supersedes / merge 视图扣减（与 MemoryStore.topics 同算法）。
//   B. DSH 0.3 required 鉴权下，面板 Host 内部回环读取 stats.json 会带上前瞻准入请求的 cookie/authorization，
//      不再 401 → stats=null（升级状态 unknown / 超限退回物理口径）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.resolve(here, '..')
const panel = await import(pathToFileURL(path.join(pluginRoot, 'panel-snapshot.js')).href)
const plugin = await import(pathToFileURL(path.join(pluginRoot, 'index.js')).href)
const helper = plugin.__subagentHooks && plugin.__subagentHooks.effectiveOverLimitTopicsFromRows

let pass = 0
let fail = 0
function ok(cond, name, detail = '') {
  if (cond) {
    pass += 1
    console.log(`PASS ${name}${detail ? ' — ' + detail : ''}`)
  } else {
    fail += 1
    console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`)
  }
}

// ═══════════ A. 纯函数：有效口径超限清单 ═══════════
ok(typeof helper === 'function', 'A1 index.js 暴露有效口径超限清单纯函数')
if (typeof helper === 'function') {
  const rows = [
    { id: 'T-MAIN-OVER', name: '主主题超一分', state: 'active', chars: 9001 },
    { id: 'T-MAIN-EDGE', name: '主主题正好到线', state: 'active', chars: 9000 },
    { id: 'T-DETAIL-OVER', name: '笔记·明细超一分', state: 'active', chars: 40001 },
    { id: 'T-DETAIL-OK', name: '普通明细未超', state: 'dormant', chars: 39999 },
    { id: 'T-INDEX-OVER', name: '精确字面量索引（dsh-memory）', state: 'dormant', chars: 200001 },
    { id: 'T-INDEX-EDGE', name: '记忆索引', state: 'active', chars: 200000 },
    { id: 'T-ARCHIVED', name: '归档的不算', state: 'archived', chars: 999999 },
    { id: 'T-POINTER', name: '笔记·已压缩成指针', state: 'active', chars: 71 },
  ]
  const levels = new Map([
    ['T-MAIN-OVER', 'project'],
    ['T-MAIN-EDGE', 'project'],
    ['T-DETAIL-OVER', 'detail'],
    ['T-DETAIL-OK', 'detail'],
    ['T-INDEX-OVER', 'detail'],
    ['T-INDEX-EDGE', 'detail'],
    ['T-ARCHIVED', 'detail'],
    ['T-POINTER', 'detail'],
  ])
  const got = helper(rows, levels)
  const ids = got.map((x) => x.id)
  ok(JSON.stringify(ids) === JSON.stringify(['T-INDEX-OVER', 'T-DETAIL-OVER', 'T-MAIN-OVER']), 'A2 只保留真正超本档上限的非归档主题并按 chars 降序', JSON.stringify(got))
  ok(got[0].tier === 'index' && got[0].limit === 200000, 'A3 索引档按 200000 判，不按 9000/40000 误报')
  ok(got[1].tier === 'detail' && got[1].limit === 40000, 'A4 明细/笔记档按 40000 判')
  ok(got[2].tier === 'main' && got[2].limit === 9000, 'A5 主档按 9000 判')
  ok(!ids.includes('T-ARCHIVED') && !ids.includes('T-POINTER') && !ids.includes('T-MAIN-EDGE') && !ids.includes('T-DETAIL-OK') && !ids.includes('T-INDEX-EDGE'), 'A6 归档/指针小字/恰好到线者不报超限')
}

// ═══════════ B. 临时记忆库 fixture（物理表里埋上墓碑假超限） ═══════════
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshmem-panel-ol-'))
const memRoot = path.join(tmp, 'memory')
const memtopicDir = path.join(memRoot, '.memtopic')
fs.mkdirSync(memtopicDir, { recursive: true })
fs.writeFileSync(path.join(memRoot, '.config.json'), JSON.stringify({ memoryTopicDbEnabled: true, integrateEnabled: false }), 'utf8')
fs.writeFileSync(path.join(memRoot, '.integrate.json'), JSON.stringify({
  overLimitStuck: {
    'T-OLD': { rounds: 3, chars: 50000, limit: 40000, lastAction: 'suggest-split' },
    'T-REAL': { rounds: 1, chars: 10000, limit: 9000, lastAction: 'suggest-split' },
    'T-STALE': { rounds: 9, chars: 99999, limit: 9000, lastAction: 'suggest-split' },
  },
}), 'utf8')

const dbFile = path.join(memtopicDir, 'mem.db')
{
  const db = new DatabaseSync(dbFile)
  db.exec('CREATE TABLE topics (id TEXT PRIMARY KEY, name TEXT, state TEXT, created_at INTEGER, updated_at INTEGER)')
  db.exec('CREATE TABLE sentences (id INTEGER PRIMARY KEY, topic_id TEXT, ord INTEGER, chars INTEGER, body TEXT, created_at INTEGER, sha TEXT, supersedes_id INTEGER)')
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)')
  const insT = db.prepare('insert into topics(id,name,state,created_at,updated_at) values(?,?,?,?,?)')
  const insS = db.prepare('insert into sentences(id,topic_id,ord,chars,body,created_at,sha,supersedes_id) values(?,?,?,?,?,?,?,?)')
  const insM = db.prepare('insert into meta(key,value) values(?,?)')
  const now = 1797688000000
  insT.run('T-OLD', '笔记·旧流水（已 note-compact）', 'active', now, now)
  insT.run('T-SUP', '已被取代旧句的假超限', 'active', now, now)
  insT.run('T-MERGED', '已合并源主题的假超限', 'active', now, now)
  insT.run('T-MAIN-VIEW', '合并视图主主题', 'active', now, now)
  insT.run('T-REAL', '真超限主主题', 'active', now, now)
  insT.run('T-ARCH', '归档假超限', 'archived', now, now)

  // T-OLD：20 行 × 2500 字物理还在，但前 19 行已进 deleted.index，只剩 1 行 60 字指针。
  const deleted = []
  for (let i = 0; i < 20; i += 1) {
    const chars = i === 19 ? 60 : 2500
    insS.run(1000 + i, 'T-OLD', i, chars, i === 19 ? '2026-12-05 已提炼 22 句 → T-0822（原文 session_search 可回溯）' : 'x'.repeat(chars), now, 'sha-old-' + i, null)
    if (i < 19) deleted.push({ topicId: 'T-OLD', sentenceId: 1000 + i, sha: 'sha-old-' + i, at: now, actor: 'runtime' })
  }
  insM.run('deleted.index', JSON.stringify(deleted))

  // T-SUP：old=5000 + new(supersedes_id=old)=5000，有效只剩 new 5000 ≤ 9000。
  insS.run(2000, 'T-SUP', 0, 5000, 'old superseded body', now, 'sha-sup-old', null)
  insS.run(2001, 'T-SUP', 1, 5000, 'new body', now, 'sha-sup-new', 2000)

  // T-MERGED：物理 20×5000=100000；merge.record 把它标成已合并源 ⇒ 有效计 0。
  for (let i = 0; i < 20; i += 1) insS.run(3000 + i, 'T-MERGED', i, 5000, 'm'.repeat(5000), now, 'sha-merged-' + i, null)
  insM.run('merge.index', JSON.stringify(['m1']))
  insM.run('merge.record:m1', JSON.stringify({ mergeId: 'm1', mainId: 'T-MAIN-VIEW', childId: null, keep: [{ chars: 120 }], sources: [{ id: 'T-MERGED' }] }))

  // T-REAL：真超限 —— project 主档，有效 10×1000=10000 > 9000。
  for (let i = 0; i < 10; i += 1) insS.run(4000 + i, 'T-REAL', i, 1000, 'r'.repeat(1000), now, 'sha-real-' + i, null)
  insM.run('level:T-REAL', 'project')
  // T-ARCH：归档即使物理巨大也不算。
  for (let i = 0; i < 12; i += 1) insS.run(5000 + i, 'T-ARCH', i, 5000, 'a'.repeat(5000), now, 'sha-arch-' + i, null)
  db.close()
}

// ── B1. 无 stats（物理回退路径）也必须只报真超限 ──
{
  const snap = await panel.buildSnapshot({ root: memRoot, fresh: true })
  ok(snap.ok === true && snap.source === 'db-physical', 'B1 stats 不可用时回退 DB 有效口径仍成功', `source=${snap.source}`)
  const ids = (snap.overLimit || []).map((x) => x.id)
  ok(JSON.stringify(ids) === JSON.stringify(['T-REAL']), 'B2 回退口径剔除 note-compact 墓碑 / supersedes 旧句 / 合并视图源主题 / archived，只留 T-REAL', JSON.stringify(ids))
  const real = (snap.overLimit || [])[0] || {}
  ok(real.chars === 10000 && real.tier === 'main' && real.limit === 9000, 'B3 回退报出的 chars 是有效值 10000（非物理更大值）且档位正确', JSON.stringify(real))
  ok(snap.overview.overLimit === 1, 'B4 overview.overLimit 与清单一致=1')
  ok(snap.health.overLimitStuck === 1, 'B5 滞留数只计当前仍有效超限的 T-REAL=1；T-OLD/已消失 T-STALE 不计（原实现会算 2）', `stuck=${snap.health.overLimitStuck}`)
  ok(snap.health.upgrade && snap.health.upgrade.state === 'unknown', 'B6 无 stats 时升级状态仍如实 unknown（说明 stats 路径是升级状态唯一来源）')
}

// ── B2. stats 可用：以 stats.topicdb.overLimitTopics + upgrade 为权威 ──
const statsPayload = {
  topicdb: {
    enabled: true,
    ready: true,
    topics: 6,
    topicsByState: { draft: 0, active: 5, dormant: 0, archived: 1, needs_review: 0 },
    sentences: 32,
    noteTopics: 1,
    needsReview: 0,
    effectiveTopics: 5,
    overLimitTopics: [{ id: 'T-REAL', name: '真超限主主题', chars: 10000, limit: 9000, tier: 'main' }],
    upgrade: { state: 'ok', command: null },
    hierarchy: { counts: { domains: 0, projects: 1, details: 5, unmapped: 0 }, domains: [] },
    noteUnrefined: { topics: 0, sentences: 0, total: 0, items: [] },
    reviewQueue: [],
  },
  cost: null,
}
{
  let captured = null
  const snap = await panel.buildSnapshot({
    root: memRoot,
    port: 18448,
    fresh: true,
    statsHeaders: { cookie: 'dsh-desktop-session=forward-me', authorization: 'Bearer fwd' },
    fetch: async (url, init) => {
      captured = { url, headers: (init && init.headers) || {} }
      return { ok: true, status: 200, json: async () => statsPayload }
    },
  })
  ok(captured && captured.url === 'http://127.0.0.1:18448/dsh-memory/stats.json', 'B7 面板仍从同进程回环 stats.json 取数')
  ok(captured.headers.cookie === 'dsh-desktop-session=forward-me' && captured.headers.authorization === 'Bearer fwd', 'B8 stats 请求携带准入请求转发来的 cookie / authorization')
  ok(snap.source === 'stats' && snap.overview.sentencesSource === 'stats', 'B9 取到 stats 后 source=stats（不再降级 db-physical）')
  ok(snap.health.upgrade && snap.health.upgrade.state === 'ok', 'B10 升级状态显示真实值 ok（不再 unknown）', JSON.stringify(snap.health.upgrade))
  const ids = (snap.overLimit || []).map((x) => x.id)
  ok(JSON.stringify(ids) === JSON.stringify(['T-REAL']), 'B11 超限清单采用 stats.topicdb.overLimitTopics（有效口径）', JSON.stringify(ids))
  ok(snap.overview.overLimit === 1 && snap.health.overLimitStuck === 1, 'B12 overview.overLimit 与滞留数均按有效清单=1')
  ok(snap.overview.sentences === 32 && snap.topicsByState && snap.topicsByState.archived === 1, 'B13 句数/状态分布等概览也随之回到 stats 口径')
}

// ── B3. handleSnapshot 真实回环 HTTP：stats 端点要求 Cookie，转发后应 200 ──
{
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, cookie: req.headers.cookie || '', authorization: req.headers.authorization || '' })
    if (req.headers.cookie !== 'dsh-desktop-session=test-cookie-123') {
      res.writeHead(401, { 'content-type': 'text/plain' })
      res.end('unauthorized')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(statsPayload))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const oldPort = process.env.DSH_MEMORY_PANEL_STATS_PORT
  const oldRoot = process.env.DSH_MEMORY_ROOT
  try {
    process.env.DSH_MEMORY_PANEL_STATS_PORT = String(port)
    process.env.DSH_MEMORY_ROOT = memRoot
    const inboundHeaders = {}
    let statusCode = 0
    let body = ''
    const req = { method: 'GET', headers: { cookie: 'dsh-desktop-session=test-cookie-123', authorization: 'Bearer inbound-token', 'x-dshmp-refresh': '1' } }
    const res = {
      setHeader(k, v) { inboundHeaders[String(k).toLowerCase()] = v },
      end(chunk) { body = chunk == null ? '' : String(chunk) },
    }
    await panel.handleSnapshot(req, res)
    const parsed = JSON.parse(body)
    ok(seen.length === 1 && seen[0].cookie === 'dsh-desktop-session=test-cookie-123' && seen[0].authorization === 'Bearer inbound-token', 'B14 真实回环 HTTP：stats 端点收到转发的 Cookie / Authorization', JSON.stringify(seen))
    ok(statusCode === 0 || statusCode === 200, 'B15 handleSnapshot 正常应答')
    ok(inboundHeaders['cache-control'] === 'no-store' && String(inboundHeaders['content-type'] || '').includes('application/json'), 'B16 快照响应头仍为 no-store JSON')
    ok(parsed.ok === true && parsed.source === 'stats' && parsed.health.upgrade.state === 'ok', 'B17 带 Cookie 的内部回环请求穿过 required 鉴权并拿到 stats', `source=${parsed.source} upgrade=${parsed.health && parsed.health.upgrade && parsed.health.upgrade.state}`)
    ok(parsed.overLimit.length === 1 && parsed.overLimit[0].id === 'T-REAL' && parsed.health.overLimitStuck === 1, 'B18 真实 handleSnapshot 输出：有效超限 1、滞留 1')
  } finally {
    if (oldPort === undefined) delete process.env.DSH_MEMORY_PANEL_STATS_PORT
    else process.env.DSH_MEMORY_PANEL_STATS_PORT = oldPort
    if (oldRoot === undefined) delete process.env.DSH_MEMORY_ROOT
    else process.env.DSH_MEMORY_ROOT = oldRoot
    await new Promise((resolve) => server.close(resolve))
  }
}

try {
  fs.rmSync(tmp, { recursive: true, force: true })
} catch {}

console.log(`\nSUMMARY pass=${pass} fail=${fail}`)
process.exit(fail ? 1 : 0)
