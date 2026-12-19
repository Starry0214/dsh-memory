/**
 * Desktop memory panel — Host half (v2, six sections).
 *
 * Serves one read-only JSON snapshot of the local dsh-memory topic library for
 * the browser-side panel that the Client half registers in the left sidebar and
 * the main area. Scope is strictly read-only display: nothing is written,
 * migrated or recomputed, and the topic database is opened read-only for the
 * duration of one request.
 *
 * Data sources (mixed by design, every section states where its numbers came
 * from):
 *  - `GET /dsh-memory/stats.json` over the same-process loopback Web server
 *    (timeout 1500 ms, TTL 30 s). Only `topicdb` + `cost` sub-objects and a few
 *    scalars are taken from it, so `sentences` / state counts share the口径 of
 *    the browser panel.
 *  - `.integrate.json` for the dream ledger (`progress` subset, timestamps,
 *    counter, `overLimitStuck` count) — TTL 30 s.
 *  - `.monitor.json` for the last 20 `events` only (whitelist: `type` / `t` /
 *    `detail`). `recentQueries` / `spiralEvents` / `queries` are never read.
 *  - `mem.db` opened read-only for checkpoints, notes and the over-limit list
 *    (stats.json carries no bodies). `PRAGMA busy_timeout=2000`, one retry,
 *    `SQLITE_BUSY` is reported as `database-busy` (separate from
 *    `database-unreadable`).
 *
 * Degradation: when stats.json is unreachable / non-200 / unparsable the
 * snapshot falls back to a DB-only read and reports `source:"db-physical"`
 * (physical sentence count, tombstones included). When the server reports
 * `topicdb:null` (topic-database flag off) the snapshot is an empty state and
 * does NOT fall back to the DB.
 *
 * Privacy: the payload is path-masked (drive letters become `…`) before it is
 * serialized; the only URL it contains is the loopback stats page.
 *
 * The route is registered through callback injection so profiles without a Web
 * server (CLI/headless) keep loading this plugin and simply expose no panel.
 *
 * @module @dsh-local/view-f1f34574-f617-4e4a-a3cc-9fad96a92cea
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { get as httpGet } from 'node:http'
import { homedir } from 'node:os'
import path from 'node:path'

/** Exact path of the snapshot endpoint consumed by the Client half. */
const SNAPSHOT_PATH = '/dsh-memory-panel/snapshot.json'

/** How many recent session checkpoints the snapshot carries. */
const CHECKPOINT_LIMIT = 20

/** How many recent session notes the snapshot carries. */
const NOTE_LIMIT = 30

/** Upper bound for one item body, so one oversized note cannot bloat the payload. */
const BODY_LIMIT = 8000

/** How many `events` entries are exposed (whitelist fields only). */
const EVENTS_LIMIT = 20

/** Upper bound for one event `detail`, after path masking. */
const EVENT_DETAIL_LIMIT = 300

/** Topic name prefix of the structural "session checkpoint" line topics. */
const CHECKPOINT_LINE_PREFIX = '会话检查点·'

/** Topic name prefix of the per-session note topics. */
const NOTE_PREFIX = '笔记·'

/** stats.json loopback budget (5000 ms timeout, 30 s TTL). */
const STATS_TIMEOUT_MS = 5000
const STATS_TTL_MS = 30000

/** Upper bound for the stats.json body (the live payload is ~500 KB). */
const STATS_MAX_BYTES = 4 * 1024 * 1024

/** Ledger / monitor JSON TTL. */
const FILE_TTL_MS = 30000

/** Capacity tiers of the main plugin (`index.js:2812-2821`). */
const PROJECT_CHAR_HARD = 9000
const DETAIL_TOPIC_CHAR_LIMIT = 40000
const INDEX_TOPIC_CHAR_LIMIT = 200000
const INDEX_TOPIC_NAME_RE = /(?:精确)?字面量索引|记忆索引/

/** Note "distilled" pointer line (same judge as the main plugin). */
const NOTE_POINTER_RE = /(已提炼\s*→\s*T-\d+)|(^\d{4}-\d{2}-\d{2} 已提炼 \d+ 句 → T-\d+)/

/** Stable-layer hard budgets in characters (`CHAR_LIMIT` in the main plugin). */
const CHAR_LIMIT = { 'global.md': 3000, 'index.md': 2000 }

/** Soft warning line = hard budget × 0.9 (same source as the main plugin). */
const WARN_CHAR_RATIO = 0.9

/** How many workspace lines the topic tab shows. */
const MAX_LINES = 8

/** How many review-queue entries the topic tab shows. */
const MAX_REVIEW_QUEUE = 5

/** Cost kinds enumerated by the main plugin (fallback when kindList is absent). */
const COST_KINDS = [
  'checkpointWrite',
  'rebuildInject',
  'startupInject',
  'recallReminder',
  'hintA',
  'hintB',
  'hintC',
  'memorySearch',
  'dream',
  'maint',
  'archive',
  'export',
  'hostUsage',
  'hostMain',
  'hostSub',
]

/** Cached `node:sqlite` module promise; reset on failure so a later request can retry. */
let sqliteModule

/** stats.json cache keyed by `root|port` (30 s TTL). */
const statsCache = new Map()

/** `.integrate.json` / `.monitor.json` cache keyed by absolute file path (30 s TTL). */
const fileCache = new Map()

/** Loopback port provider installed by `apply()` once the Web server is present. */
let webPortProvider = () => 0

/**
 * Resolve the memory directory exactly as the dsh-memory plugin does.
 * @param {object} [options] - build options (tests pass an explicit root).
 * @returns {string} absolute memory root.
 */
function memoryRoot(options) {
  const opts = options || {}
  if (typeof opts.root === 'string' && opts.root) return opts.root
  const env = process.env || {}
  if (env.DSH_MEMORY_ROOT) return env.DSH_MEMORY_ROOT
  const dshHome = env.DSH_HOME || path.join(homedir(), '.dsh')
  return path.join(dshHome, 'memory')
}

/**
 * Resolve the clock for one build.
 * @param {object} [options] - build options.
 * @returns {number} epoch milliseconds.
 */
function nowOf(options) {
  const opts = options || {}
  if (typeof opts.now === 'function') {
    const value = Number(opts.now())
    if (Number.isFinite(value)) return value
  }
  if (opts.now != null) {
    const value = Number(opts.now)
    if (Number.isFinite(value)) return value
  }
  return Date.now()
}

/**
 * Coerce one value to a finite number, falling back when it is not numeric.
 * @param {unknown} value - candidate value.
 * @param {number} [fallback] - value used when `value` is not finite.
 * @returns {number} finite number.
 */
function num(value, fallback) {
  const parsed = Number(value)
  if (Number.isFinite(parsed)) return parsed
  const other = Number(fallback)
  return Number.isFinite(other) ? other : 0
}

/**
 * Read one JSON file, returning null on any failure.
 * @param {string} file - absolute path.
 * @returns {object | null} parsed object or null.
 */
function readJson(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

/**
 * Read the memory config (`.config.json`), returning an empty object on failure.
 * @param {string} root - absolute memory root.
 * @returns {object} config object.
 */
function readConfig(root) {
  return readJson(path.join(root, '.config.json')) || {}
}

/**
 * Read one JSON file with a short TTL cache.
 * @param {string} file - absolute path.
 * @param {object} options - build options (`fresh` bypasses the cache).
 * @returns {object | null} parsed object or null.
 */
function readJsonCached(file, options) {
  const opts = options || {}
  const at = nowOf(opts)
  const hit = fileCache.get(file)
  if (!opts.fresh && hit && at - hit.at >= 0 && at - hit.at < FILE_TTL_MS) return hit.data
  const data = readJson(file)
  if (data !== null) fileCache.set(file, { at, data })
  return data
}

/**
 * Load the Node SQLite binding on demand.
 * @returns {Promise<{ DatabaseSync: new (file: string, options?: object) => object }>} the module.
 */
function loadSqlite() {
  if (sqliteModule === undefined) {
    sqliteModule = import('node:sqlite').catch((error) => {
      sqliteModule = undefined
      throw error
    })
  }
  return sqliteModule
}

/**
 * Map one database error onto the snapshot error code space.
 * @param {unknown} error - thrown value.
 * @returns {'database-busy' | 'database-unreadable'} error code.
 */
function classifyDbError(error) {
  const parts = []
  if (error && typeof error === 'object') {
    parts.push(error.code, error.errstr, error.message)
  }
  parts.push(String(error == null ? '' : error))
  const text = parts.filter(Boolean).join(' ')
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(text)) return 'database-busy'
  return 'database-unreadable'
}

/**
 * Render one database error as a short message (masked later by the payload pass).
 * @param {unknown} error - thrown value.
 * @returns {string} message text.
 */
function dbErrorMessage(error) {
  if (error && typeof error === 'object') {
    const text = error.errstr || error.message
    if (text) return String(text)
  }
  return String(error == null ? '' : error)
}

/**
 * Resolve the loopback stats port: env override → explicit option → Web server.
 * @param {object} [options] - build options.
 * @returns {number} port, or 0 when unknown.
 */
function resolveStatsPort(options) {
  const opts = options || {}
  const env = process.env || {}
  const envPort = Number(env.DSH_MEMORY_PANEL_STATS_PORT)
  if (Number.isFinite(envPort) && envPort > 0) return envPort
  const explicit = Number(opts.port)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  try {
    const live = Number(webPortProvider())
    if (Number.isFinite(live) && live > 0) return live
  } catch {
    /* provider is best effort */
  }
  return 0
}

/**
 * [panel-stats-auth 2026-12-19] DSH 0.3 起同进程 /dsh-memory/* 路由默认 required 鉴权：
 * 浏览器/桌面壳转发进来的请求带凭据（桌面端为 HttpOnly 的 dsh-desktop-session Cookie），
 * 而 Host 内部回环 GET stats.json 不带 Cookie ⇒ 401 ⇒ stats 永远 null（升级状态显示 unknown、超限退回物理口径）。
 * 只把当前已准入请求的 cookie / authorization 原样转发给同进程回环 stats 端点，不落盘、不记日志。
 * @param {object} request - inbound IncomingMessage (already admitted by DSH WebServer).
 * @returns {{cookie?: string, authorization?: string}} headers safe to forward.
 */
function statsAuthHeadersFromRequest(request) {
  const headers = (request && request.headers) || {}
  const out = {}
  const cookie = headers.cookie
  const cookieText = Array.isArray(cookie)
    ? cookie.filter((part) => typeof part === 'string' && part.length > 0).join('; ')
    : (typeof cookie === 'string' ? cookie : '')
  if (cookieText.trim()) out.cookie = cookieText
  const authorization = headers.authorization
  if (typeof authorization === 'string' && authorization.trim()) out.authorization = authorization
  return out
}

/**
 * GET one JSON document from the same-process loopback Web server.
 * This is the production path (the main dsh-memory plugin uses the same
 * `http.get` recipe), so the Host half never depends on a global `fetch`.
 * @param {number} port - loopback port.
 * @param {string} pathname - request path.
 * @param {number} timeoutMs - hard timeout.
 * @param {{cookie?: string, authorization?: string}} [extraHeaders] - forwarded admission credentials.
 * @returns {Promise<object | null>} parsed payload, or null on any failure.
 */
function httpGetJson(port, pathname, timeoutMs, extraHeaders) {
  return new Promise((resolve) => {
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    try {
      const headers = { accept: 'application/json' }
      if (extraHeaders && typeof extraHeaders === 'object') {
        if (typeof extraHeaders.cookie === 'string' && extraHeaders.cookie) headers.cookie = extraHeaders.cookie
        if (typeof extraHeaders.authorization === 'string' && extraHeaders.authorization) headers.authorization = extraHeaders.authorization
      }
      const request = httpGet(
        { host: '127.0.0.1', port, path: pathname, timeout: timeoutMs, headers },
        (response) => {
          const status = Number(response.statusCode) || 0
          let body = ''
          response.setEncoding('utf8')
          response.on('data', (chunk) => {
            body += chunk
            if (body.length > STATS_MAX_BYTES) {
              try {
                response.destroy()
              } catch {
                /* the read is over either way */
              }
              finish(null)
            }
          })
          response.on('end', () => {
            if (status !== 200) return finish(null)
            try {
              const parsed = JSON.parse(body)
              finish(parsed && typeof parsed === 'object' ? parsed : null)
            } catch {
              finish(null)
            }
          })
          response.on('error', () => finish(null))
        },
      )
      request.on('timeout', () => {
        try {
          request.destroy()
        } catch {
          /* the read is over either way */
        }
        finish(null)
      })
      request.on('error', () => finish(null))
    } catch {
      finish(null)
    }
  })
}

/**
 * Fetch `stats.json` from the same-process Web server.
 * @param {number} port - loopback port.
 * @param {object} options - build options (`fetch` is injectable for tests).
 * @returns {Promise<object | null>} parsed payload, or null on any failure.
 */
async function fetchStats(port, options) {
  const opts = options || {}
  if (!(port > 0)) return null
  const authHeaders = opts.statsHeaders && typeof opts.statsHeaders === 'object' ? opts.statsHeaders : null
  if (typeof opts.fetch === 'function') {
    try {
      const headers = { accept: 'application/json' }
      if (authHeaders && typeof authHeaders.cookie === 'string' && authHeaders.cookie) headers.cookie = authHeaders.cookie
      if (authHeaders && typeof authHeaders.authorization === 'string' && authHeaders.authorization) headers.authorization = authHeaders.authorization
      const response = await opts.fetch(`http://127.0.0.1:${port}/dsh-memory/stats.json`, {
        cache: 'no-store',
        headers,
      })
      if (!response) return null
      const status = Number(response.status)
      if (response.ok === false) return null
      if (Number.isFinite(status) && status !== 200) return null
      const data = typeof response.json === 'function' ? await response.json() : null
      return data && typeof data === 'object' ? data : null
    } catch {
      return null
    }
  }
  return httpGetJson(port, '/dsh-memory/stats.json', STATS_TIMEOUT_MS, authHeaders)
}

/**
 * Read stats.json through the 30 s cache.
 * @param {string} root - memory root (cache namespace).
 * @param {object} options - build options.
 * @returns {Promise<object | null>} parsed payload or null (⇒ DB fallback).
 */
async function readStats(root, options) {
  const opts = options || {}
  const port = resolveStatsPort(opts)
  if (!(port > 0)) return null
  const key = `${root}|${port}`
  const at = nowOf(opts)
  const hit = statsCache.get(key)
  if (!opts.fresh && hit && at - hit.at >= 0 && at - hit.at < STATS_TTL_MS) return hit.data
  const data = await fetchStats(port, opts)
  if (data !== null) statsCache.set(key, { at, data })
  return data
}

/**
 * Open the topic database read-only and set a defensive busy timeout.
 * @param {string} file - absolute database path.
 * @param {object} options - build options (`sqlite` is injectable for tests).
 * @returns {Promise<object>} opened database handle.
 */
async function openDatabase(file, options) {
  const opts = options || {}
  const sqlite =
    opts.sqlite && typeof opts.sqlite === 'object' ? opts.sqlite : await loadSqlite()
  const DatabaseSync = sqlite.DatabaseSync
  if (typeof DatabaseSync !== 'function') throw new Error('node:sqlite DatabaseSync unavailable')
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    db.exec('PRAGMA busy_timeout=2000')
  } catch {
    /* defensive only: WAL readers are not blocked by writers, see audit② M'-8 */
  }
  return db
}

/**
 * Build the `id -> level` map (`domain` / `project` / `detail`), mirroring the
 * main plugin's `topicDbLevelMap`: explicit `level:<id>` meta first, otherwise a
 * parent chain, otherwise "has children ⇒ project".
 * @param {Map<string, string>} parents - child id → parent id.
 * @param {Map<string, string>} explicit - topic id → explicit level.
 * @param {Set<string>} ids - every topic id.
 * @returns {(id: string) => string} level resolver.
 */
function makeLevelResolver(parents, explicit, ids) {
  const hasChild = new Set()
  for (const parentId of parents.values()) hasChild.add(parentId)
  const memo = new Map()
  const resolve = (id, seen) => {
    const key = String(id)
    if (memo.has(key)) return memo.get(key)
    const pinned = explicit.get(key)
    if (pinned) {
      memo.set(key, pinned)
      return pinned
    }
    if (!ids.has(key)) return 'detail'
    const guard = seen || new Set()
    if (guard.has(key)) {
      memo.set(key, 'detail')
      return 'detail'
    }
    guard.add(key)
    let level = 'detail'
    const parentId = parents.get(key)
    if (parentId) {
      level = resolve(parentId, guard) === 'domain' ? 'project' : 'detail'
    } else {
      level = hasChild.has(key) ? 'project' : 'detail'
    }
    memo.set(key, level)
    return level
  }
  return (id) => resolve(id, null)
}

/**
 * [panel-effective-overlimit 2026-12-19] 无 stats 时的只读有效口径统计（与 memtopic MemoryStore.topics() 同算法）：
 *   ① 物理句行先扣 deleted.index（sentenceId 墓碑；无 sentenceId 的 legacy 记录按 topicId+sha 过滤）、
 *      supersedes.index / sentences.supersedes_id 指向的旧句；
 *   ② 再套用 merge.index + merge.record:<id> 的合并视图（主主题/明细只算保留的 refs，被合并源主题计 0）。
 * 只用于 stats.json 不可用时的回退；stats 可用时以插件 stats.topicdb.overLimitTopics 为权威。
 * @param {object} db - node:sqlite DatabaseSync (readOnly).
 * @param {Function} all - prepared all() helper.
 * @returns {Map<string, {count:number, chars:number}>} topicId → effective {count, chars}.
 */
function collectEffectiveTopicSums(db, all) {
  const stats = new Map()
  const metaValue = (key) => {
    try {
      const row = db.prepare('select value from meta where key = ?').get(key)
      return row ? row.value : null
    } catch {
      return null
    }
  }
  let rows = []
  try {
    rows = all('select id, topic_id, chars, sha, supersedes_id from sentences')
  } catch {
    return stats
  }
  const deletedIds = new Set()
  const legacyByTopic = new Map()
  try {
    const deleted = JSON.parse(String(metaValue('deleted.index') || '[]'))
    for (const entry of Array.isArray(deleted) ? deleted : []) {
      if (!entry) continue
      if (entry.sentenceId != null) deletedIds.add(String(entry.sentenceId))
      else if (entry.sha) {
        const key = String(entry.topicId || '')
        if (!legacyByTopic.has(key)) legacyByTopic.set(key, new Set())
        legacyByTopic.get(key).add(String(entry.sha))
      }
    }
  } catch {
    /* malformed tombstone ledger ⇒ keep raw rows (same fail-open as the store's lenient meta read) */
  }
  try {
    const supersedes = JSON.parse(String(metaValue('supersedes.index') || '[]'))
    for (const rec of Array.isArray(supersedes) ? supersedes : []) {
      if (rec && rec.oldId != null) deletedIds.add(String(rec.oldId))
    }
  } catch {
    /* ignore malformed index */
  }
  for (const row of rows) {
    if (row && row.supersedes_id != null) deletedIds.add(String(row.supersedes_id))
  }
  for (const row of rows) {
    if (!row) continue
    const topicId = String(row.topic_id == null ? '' : row.topic_id)
    if (deletedIds.has(String(row.id))) continue
    const legacy = legacyByTopic.get(topicId)
    if (legacy && legacy.has(String(row.sha == null ? '' : row.sha))) continue
    const cur = stats.get(topicId) || { count: 0, chars: 0 }
    cur.count += 1
    cur.chars += num(row.chars)
    stats.set(topicId, cur)
  }
  try {
    const mergeIds = JSON.parse(String(metaValue('merge.index') || '[]'))
    for (const id of Array.isArray(mergeIds) ? mergeIds : []) {
      let rec = null
      try {
        rec = JSON.parse(String(metaValue(`merge.record:${id}`) || 'null'))
      } catch {
        rec = null
      }
      if (!rec || rec.undoneAt) continue
      const applyRefs = (topicId, refs) => {
        if (!topicId) return
        const list = Array.isArray(refs) ? refs : []
        stats.set(String(topicId), {
          count: list.length,
          chars: list.reduce((acc, ref) => acc + num(ref && ref.chars), 0),
        })
      }
      if (rec.mainId) applyRefs(rec.mainId, rec.keep)
      if (rec.childId) applyRefs(rec.childId, rec.child)
      for (const source of Array.isArray(rec.sources) ? rec.sources : []) {
        if (source && source.id) stats.set(String(source.id), { count: 0, chars: 0 })
      }
    }
  } catch {
    /* ignore malformed merge view; tombstone-effective sums still stand */
  }
  return stats
}

/**
 * Run every read-only query and derive the DB-side snapshot sections.
 * @param {object} db - opened `node:sqlite` database.
 * @param {number} now - epoch milliseconds.
 * @returns {object} derived sections.
 */
function collectDatabase(db, now, dreamedMapArg) {
  const all = (sql, ...params) => db.prepare(sql).all(...params)
  const one = (sql, ...params) => db.prepare(sql).get(...params)

  const topics = all('select id, name, state, created_at, updated_at from topics')
  const sums = new Map()
  for (const row of all('select topic_id, sum(chars) as chars, count(*) as n from sentences group by topic_id')) {
    sums.set(String(row.topic_id), { chars: num(row.chars), n: num(row.n) })
  }
  // [panel-effective-overlimit] 有效口径（扣墓碑/取代/合并视图）；只给超限判定用，不回写物理统计。
  const effectiveSums = collectEffectiveTopicSums(db, all)
  const parents = new Map()
  for (const row of all("select key, value from meta where key like 'parent:%'")) {
    parents.set(String(row.key).slice('parent:'.length), String(row.value))
  }
  const explicitLevels = new Map()
  for (const row of all("select key, value from meta where key like 'level:%'")) {
    explicitLevels.set(String(row.key).slice('level:'.length), String(row.value))
  }
  const stateSince = new Map()
  for (const row of all("select key, value from meta where key like 'state.since:%'")) {
    stateSince.set(String(row.key).slice('state.since:'.length), num(row.value))
  }

  const byId = new Map(topics.map((row) => [String(row.id), row]))
  const nameOf = (id) => String((byId.get(String(id)) || {}).name || '')

  // ── session checkpoints (topics parented under a `会话检查点·` line) ────────
  const checkpointTopics = []
  for (const topic of topics) {
    const parentId = parents.get(String(topic.id))
    if (!parentId) continue
    if (!nameOf(parentId).startsWith(CHECKPOINT_LINE_PREFIX)) continue
    const sum = sums.get(String(topic.id)) || { chars: 0, n: 0 }
    checkpointTopics.push({
      id: String(topic.id),
      name: String(topic.name || ''),
      state: String(topic.state || ''),
      chars: sum.chars,
      sentences: sum.n,
      updatedAt: num(topic.updated_at),
    })
  }
  const checkpointTotals =
    one(
      `select count(*) as c, coalesce(sum(s.chars), 0) as ch
         from sentences s
         join topics t on t.id = s.topic_id
         join meta m on m.key = 'parent:' || t.id
         join topics p on p.id = m.value
        where p.name like ?`,
      `${CHECKPOINT_LINE_PREFIX}%`,
    ) || {}
  const checkpointRows = all(
    `select s.id as id, s.topic_id as topicId, s.created_at as at, s.chars as chars, s.body as body, t.name as topicName
       from sentences s
       join topics t on t.id = s.topic_id
       join meta m on m.key = 'parent:' || t.id
       join topics p on p.id = m.value
      where p.name like ?
      order by s.created_at desc, s.id desc
      limit ?`,
    `${CHECKPOINT_LINE_PREFIX}%`,
    CHECKPOINT_LIMIT,
  )

  // ── session notes (bodies are not in stats.json) ───────────────────────────
  const noteRows = all(
    `select s.id as id, s.topic_id as topicId, s.created_at as at, s.chars as chars, s.body as body, t.name as topicName
       from sentences s
       join topics t on t.id = s.topic_id
      where t.name like ?
      order by s.created_at desc, s.id desc
      limit ?`,
    `${NOTE_PREFIX}%`,
    NOTE_LIMIT,
  )
  const noteTopics = topics.filter(
    (topic) => String(topic.name || '').startsWith(NOTE_PREFIX) && String(topic.state || '') !== 'archived',
  )
  const noteSentences = all(
    `select s.topic_id as topicId, s.ord as ord, s.body as body
       from sentences s
       join topics t on t.id = s.topic_id
      where t.name like ?
      order by s.topic_id asc, s.ord asc`,
    `${NOTE_PREFIX}%`,
  )
  const noteBodies = new Map()
  for (const row of noteSentences) {
    const key = String(row.topicId)
    if (!noteBodies.has(key)) noteBodies.set(key, [])
    noteBodies.get(key).push(String(row.body == null ? '' : row.body))
  }
  const dreamedMap = dreamedMapArg && typeof dreamedMapArg === 'object' ? dreamedMapArg : null
  const digestedIds = new Set()
  const unrefinedItems = []
  let unrefinedSentences = 0
  for (const topic of noteTopics) {
    const bodies = noteBodies.get(String(topic.id)) || []
    if (dreamedMap) {
      const expected = dreamedMap[`topic:${topic.id}`]
      if (expected) {
        const digest = createHash('sha256').update(`${topic.id}\n${bodies.join('\n')}`, 'utf8').digest('hex')
        if (digest === expected) {
          digestedIds.add(String(topic.id))
          continue
        }
      }
    }
    let unrefined = bodies.length
    for (let index = bodies.length - 1; index >= 0; index -= 1) {
      if (NOTE_POINTER_RE.test(bodies[index])) {
        unrefined = bodies.length - 1 - index
        break
      }
    }
    if (unrefined <= 0) continue
    unrefinedItems.push({ id: String(topic.id), name: String(topic.name || ''), count: unrefined })
    unrefinedSentences += unrefined
  }
  unrefinedItems.sort((a, b) => b.count - a.count || String(a.id).localeCompare(String(b.id)))
  const noteUnrefined = {
    topics: unrefinedItems.length,
    sentences: unrefinedSentences,
    total: unrefinedItems.length,
    items: unrefinedItems.slice(0, 20),
  }

  // ── review queue (oldest `needs_review` first, first sentence as excerpt) ──
  const reviewQueue = topics
    .filter((topic) => String(topic.state || '') === 'needs_review')
    .map((topic) => {
      const since = stateSince.get(String(topic.id)) || num(topic.created_at)
      const days = since > 0 ? Math.max(0, Math.floor((now - since) / 86400000)) : 0
      let excerpt = ''
      try {
        const row = one('select body from sentences where topic_id = ? order by ord asc limit 1', String(topic.id))
        excerpt = String((row && row.body) || '')
      } catch {
        excerpt = ''
      }
      return { id: String(topic.id), name: String(topic.name || ''), days, excerpt }
    })
    .sort((a, b) => b.days - a.days || String(a.id).localeCompare(String(b.id)))
    .slice(0, MAX_REVIEW_QUEUE)

  // ── over-limit topics, judged per capacity tier ────────────────────────────
  const levelOf = makeLevelResolver(parents, explicitLevels, new Set(byId.keys()))
  const overLimit = []
  for (const topic of topics) {
    if (String(topic.state || '') === 'archived') continue
    // [panel-effective-overlimit 2026-12-19] 原实现误用 sums（物理句表 sum(chars)，含已压缩/已取代的墓碑旧行）⇒ 假超限。
    const sum = effectiveSums.get(String(topic.id))
    const chars = sum ? sum.chars : 0
    if (chars <= PROJECT_CHAR_HARD) continue
    const name = String(topic.name || '')
    const tier = INDEX_TOPIC_NAME_RE.test(name) ? 'index' : levelOf(topic.id) === 'detail' ? 'detail' : 'main'
    const limit =
      tier === 'index' ? INDEX_TOPIC_CHAR_LIMIT : tier === 'detail' ? DETAIL_TOPIC_CHAR_LIMIT : PROJECT_CHAR_HARD
    if (chars <= limit) continue
    overLimit.push({ id: String(topic.id), name, chars, limit, tier })
  }
  overLimit.sort((a, b) => b.chars - a.chars)

  // ── topic-library counters used by the "主题库" small cards ────────────────
  let effectiveCount = 0
  let detailCount = 0
  let systemCount = 0
  for (const topic of topics) {
    if (String(topic.state || '') === 'archived') continue
    if (!parents.has(String(topic.id))) effectiveCount += 1
    if (levelOf(topic.id) === 'detail') detailCount += 1
    if (INDEX_TOPIC_NAME_RE.test(String(topic.name || ''))) systemCount += 1
  }
  systemCount += noteTopics.length + checkpointTopics.length

  // ── top workspace lines (parent lines by child count) ─────────────────────
  const childCount = new Map()
  const lastUpdated = new Map()
  for (const [childId, parentId] of parents) {
    childCount.set(parentId, (childCount.get(parentId) || 0) + 1)
    const stamp = num((byId.get(childId) || {}).updated_at)
    lastUpdated.set(parentId, Math.max(lastUpdated.get(parentId) || 0, stamp))
  }
  const lines = [...childCount.entries()]
    .map(([id, count]) => ({ name: nameOf(id), topics: count, updatedAt: lastUpdated.get(id) || 0 }))
    .filter((line) => line.name)
    .sort((a, b) => b.topics - a.topics)
    .slice(0, MAX_LINES)

  const states = { draft: 0, active: 0, dormant: 0, archived: 0, needs_review: 0 }
  for (const topic of topics) {
    const state = String(topic.state || '')
    if (Object.prototype.hasOwnProperty.call(states, state)) states[state] += 1
  }
  const sentenceTotal = num((one('select count(*) as c from sentences') || {}).c)
  const nameUpdatedAt = new Map()
  for (const topic of topics) nameUpdatedAt.set(String(topic.name || ''), num(topic.updated_at))

  return {
    topicCount: topics.length,
    physicalSentences: sentenceTotal,
    nameUpdatedAt,
    topicsByState: states,
    checkpointTopics,
    checkpointSentenceCount: num(checkpointTotals.c),
    checkpointRows,
    noteRows,
    noteTopicCount: noteTopics.length,
    digestedIds,
    noteUnrefined,
    reviewQueue,
    overLimit,
    lines,
    effectiveCount,
    detailCount,
    systemCount,
  }
}

/**
 * Read the topic database with one retry, classifying failures into codes.
 * @param {string} root - absolute memory root.
 * @param {object} options - build options.
 * @returns {Promise<object>} `{ ok:true, ...sections }` or `{ ok:false, code, message }`.
 */
async function readDatabase(root, options) {
  const opts = options || {}
  const file = path.join(root, '.memtopic', 'mem.db')
  if (!existsSync(file)) return { ok: false, code: 'database-missing', message: 'mem.db not found' }
  const now = nowOf(opts)
  let lastError = null
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let db
    try {
      db = await openDatabase(file, opts)
    } catch (error) {
      lastError = error
      if (attempt === 0) continue
      return { ok: false, code: classifyDbError(error), message: dbErrorMessage(error) }
    }
    try {
      return Object.assign({ ok: true, dbPath: '.memtopic/mem.db' }, collectDatabase(db, now, opts.dreamedMap || null))
    } catch (error) {
      lastError = error
      if (attempt === 0) continue
      return { ok: false, code: classifyDbError(error), message: dbErrorMessage(error) }
    } finally {
      try {
        db.close()
      } catch {
        /* the read is finished either way */
      }
    }
  }
  return { ok: false, code: classifyDbError(lastError), message: dbErrorMessage(lastError) }
}

/**
 * Stable-layer document usage (`global.md` / `index.md`).
 * @param {string} root - absolute memory root.
 * @param {string} name - document name.
 * @returns {{ chars: number, warn: number, budget: number }} usage.
 */
function readDocUsage(root, name) {
  const budget = CHAR_LIMIT[name] || 0
  let chars = 0
  try {
    chars = readFileSync(path.join(root, name), 'utf8').length
  } catch {
    chars = 0
  }
  return { chars, warn: Math.floor(budget * WARN_CHAR_RATIO), budget }
}

/**
 * Dream ledger view (`.integrate.json` subset only).
 * @param {object | null} ledger - parsed `.integrate.json`.
 * @param {object} config - memory config.
 * @param {number} now - epoch milliseconds.
 * @returns {object} dream section.
 */
function buildDream(ledger, config, now) {
  const source = ledger && typeof ledger === 'object' ? ledger : {}
  const raw = source.progress && typeof source.progress === 'object' ? source.progress : {}
  const lastIntegrateAt = num(source.lastIntegrateAt)
  const lastSuccessAt = num(source.lastSuccessAt)
  const lastFailAt = num(source.lastFailAt)
  const integrateDays = num(config && config.integrateDays, 1) || 1
  const base = lastSuccessAt || lastIntegrateAt
  const nextDueAt = base > 0 ? base + integrateDays * 86400000 : 0
  const nextDueDays = nextDueAt > 0 ? Math.ceil((nextDueAt - now) / 86400000) : 0
  const progress = {
    status: String(raw.status || ''),
    reason: String(raw.reason || ''),
    steps: num(raw.steps),
    elapsedMin: num(raw.elapsedMin !== undefined ? raw.elapsedMin : raw.durMin),
    summary: String(raw.summary || ''),
    health: String(raw.health || ''),
    dangling: String(raw.dangling || ''),
    writtenRels: Array.isArray(raw.writtenRels) ? raw.writtenRels.map(String).slice(0, 20) : [],
    startedAt: num(raw.startedAt),
    finishedAt: num(raw.finishedAt),
    updatedAt: num(raw.updatedAt),
    lastTool: String(raw.lastTool || ''),
  }
  const busy =
    ['running', 'started', 'in_progress'].indexOf(progress.status) >= 0 ||
    (progress.startedAt > 0 && progress.finishedAt === 0 && now - progress.startedAt < 15 * 60000)
  return {
    lastIntegrateAt,
    lastSuccessAt,
    lastFailAt,
    integrateCount: num(source.integrateCount),
    progress,
    nextDueAt,
    nextDueDays,
    busy,
  }
}

/**
 * Last `events` entries, whitelist fields only, detail flattened and bounded.
 * @param {object | null} monitor - parsed `.monitor.json`.
 * @returns {Array<{ t: number, type: string, detail: string }>} events.
 */
function buildEvents(monitor) {
  const list = monitor && Array.isArray(monitor.events) ? monitor.events : []
  const out = []
  for (const entry of list.slice(-EVENTS_LIMIT)) {
    if (!entry || typeof entry !== 'object') continue
    let detail = ''
    try {
      detail = typeof entry.detail === 'string' ? entry.detail : JSON.stringify(entry.detail == null ? '' : entry.detail)
    } catch {
      detail = ''
    }
    if (detail.length > EVENT_DETAIL_LIMIT) detail = `${detail.slice(0, EVENT_DETAIL_LIMIT)}…`
    out.push({ t: num(entry.t), type: String(entry.type || ''), detail })
  }
  return out
}

/**
 * One `cost.byKind` row with per-kind enumerated fields and uniform zeros.
 * @param {string} kind - cost kind name.
 * @param {object} raw - raw `today.kinds[kind]`.
 * @param {object} context - resolved host totals.
 * @returns {object} normalized row.
 */
function buildKindRow(kind, raw, context) {
  const row = raw && typeof raw === 'object' ? raw : {}
  const ctx = context || {}
  const realMain = ctx.realMain || {}
  const realSub = ctx.realSub || {}
  let tokens = 0
  let cacheRead = 0
  let turns = 0
  if (kind === 'hostMain') {
    tokens = num(realMain.totalTokens)
    cacheRead = num(realMain.cacheRead)
    turns = num(realMain.turns)
  } else if (kind === 'hostSub') {
    tokens = num(realSub.totalTokens)
    cacheRead = num(realSub.cacheRead)
    turns = num(realSub.turns)
  } else {
    tokens = num(row.totalTokens)
    cacheRead = num(row.cacheReadTokens != null ? row.cacheReadTokens : row.cacheRead)
    turns = num(row.turns)
  }
  const calls = num(row.n)
  const fail = num(row.fail)
  return {
    kind,
    n: calls,
    tokens,
    cacheRead,
    turns,
    chars: num(row.inChars) || num(row.injectedChars) || num(row.resultChars),
    estTokens: num(row.estTokens),
    ok: kind === 'checkpointWrite' ? Math.max(0, calls - fail) : num(row.ok),
    fail,
    retry: num(row.retry),
    timeout: num(row.timeout),
    avgDurMs: num(row.avgDurMs),
    durMs: num(row.durMs),
    injectedChars: num(row.injectedChars),
    resultChars: num(row.resultChars),
    written: num(row.written),
    bytes: num(row.bytes),
    beforeChars: num(row.beforeChars),
    afterChars: num(row.afterChars),
    miss: num(row.miss),
  }
}

/**
 * Cost view: single source is `stats.json.cost` (audit② M'-9).
 * @param {object | null} stats - parsed stats.json.
 * @returns {object} cost section (zeroed when stats is unavailable).
 */
function buildCost(stats) {
  const cost = stats && stats.cost && typeof stats.cost === 'object' ? stats.cost : null
  const today = cost && cost.today && typeof cost.today === 'object' ? cost.today : {}
  const real = today.real && typeof today.real === 'object' ? today.real : {}
  const realMain = today.realMain && typeof today.realMain === 'object' ? today.realMain : {}
  const realLegacy = today.realLegacy && typeof today.realLegacy === 'object' ? today.realLegacy : {}
  const explicitSub = today.realSub && typeof today.realSub === 'object' ? today.realSub : null
  const subTokens = explicitSub
    ? num(explicitSub.totalTokens)
    : Math.max(0, num(real.totalTokens) - num(realMain.totalTokens) - num(realLegacy.totalTokens))
  const subCacheRead = explicitSub
    ? num(explicitSub.cacheRead)
    : Math.max(0, num(real.cacheRead) - num(realMain.cacheRead) - num(realLegacy.cacheRead))
  const subTurns = explicitSub
    ? num(explicitSub.turns)
    : Math.max(0, num(real.turns) - num(realMain.turns) - num(realLegacy.turns))
  const realSub = { totalTokens: subTokens, cacheRead: subCacheRead, turns: subTurns }
  const kinds = today.kinds && typeof today.kinds === 'object' ? today.kinds : {}
  const kindList =
    cost && Array.isArray(cost.kindList) && cost.kindList.length ? cost.kindList.map(String) : COST_KINDS.slice()
  const context = { realMain, realSub }
  const byKind = kindList.map((kind) => buildKindRow(kind, kinds[kind], context))
  const trend = cost && Array.isArray(cost.trend7d) ? cost.trend7d : cost && Array.isArray(cost.trend) ? cost.trend : []
  const daily = trend.slice(-7).map((entry) => ({
    date: String((entry && entry.date) || ''),
    estTokens: num(entry && entry.estTokens),
    real: num(entry && entry.real),
    n: num(entry && entry.n),
    triggers: num(entry && entry.triggers),
  }))
  const cumulative = cost && cost.cumulative && typeof cost.cumulative === 'object' ? cost.cumulative : {}
  const cumulativeReal = cumulative.real && typeof cumulative.real === 'object' ? cumulative.real : {}
  const cumulativeEst = cumulative.est && typeof cumulative.est === 'object' ? cumulative.est : {}
  return {
    source: cost ? 'stats' : 'none',
    today: {
      calls: num(today.n),
      realTotal: num(real.totalTokens),
      realMain: num(realMain.totalTokens),
      realSub: subTokens,
      estTotal: num(today.est && today.est.total),
      triggers: num(today.triggers),
      fails: num(today.fails),
    },
    totals: {
      realMain: { totalTokens: num(realMain.totalTokens), cacheRead: num(realMain.cacheRead), turns: num(realMain.turns) },
      realSub: { totalTokens: subTokens, cacheRead: subCacheRead, turns: subTurns },
      realTotal: { totalTokens: num(real.totalTokens), cacheRead: num(real.cacheRead), turns: num(real.turns) },
      cumulativeTokens: num(cumulativeReal.totalTokens),
      cumulativeEstTokens: num(cumulativeEst.total),
    },
    byKind,
    daily,
  }
}

/**
 * Normalize one review-queue entry from either stats.json or the DB read.
 * @param {object} entry - raw entry.
 * @returns {{ id: string, name: string, days: number, excerpt: string }} entry.
 */
function toReviewEntry(entry) {
  const row = entry && typeof entry === 'object' ? entry : {}
  let excerpt = ''
  if (Array.isArray(row.excerpt)) {
    excerpt = row.excerpt.map((part) => String(part == null ? '' : part)).join('\n')
  } else {
    excerpt = String(row.excerpt == null ? '' : row.excerpt)
  }
  return {
    id: String(row.id == null ? '' : row.id),
    name: String(row.name == null ? '' : row.name),
    days: num(row.days != null ? row.days : row.daysInState),
    excerpt: excerpt.slice(0, 320),
  }
}

/**
 * Normalize one note-unrefined item.
 * @param {object} entry - raw item.
 * @returns {{ id: string, name: string, count: number }} item.
 */
function toUnrefinedEntry(entry) {
  const row = entry && typeof entry === 'object' ? entry : {}
  return {
    id: String(row.id == null ? '' : row.id),
    name: String(row.name == null ? '' : row.name),
    count: num(row.count != null ? row.count : row.sentences),
  }
}

/**
 * Trim one stored sentence to the transport budget.
 * @param {unknown} body - stored sentence text.
 * @returns {{ body: string, truncated: boolean }} bounded text and its flag.
 */
function boundBody(body) {
  const text = typeof body === 'string' ? body : String(body == null ? '' : body)
  if (text.length <= BODY_LIMIT) return { body: text, truncated: false }
  return { body: `${text.slice(0, BODY_LIMIT)}\n…`, truncated: true }
}

/**
 * Map one row of the checkpoint/note query into the wire item shape.
 * @param {object} row - raw database row.
 * @param {Set<string>} unrefinedIds - topic ids that still have unrefined notes.
 * @returns {object} wire item.
 */
function toItem(row, unrefinedIds) {
  const bounded = boundBody(row.body)
  const topicName = String(row.topicName == null ? '' : row.topicName)
  const topicId = String(row.topicId == null ? '' : row.topicId)
  return {
    id: num(row.id),
    topic: topicName,
    topicId,
    ws: topicName.indexOf('/') >= 0 ? topicName.slice(0, topicName.indexOf('/')) : topicName,
    at: num(row.at),
    chars: num(row.chars),
    body: bounded.body,
    truncated: bounded.truncated,
    unrefined: unrefinedIds ? unrefinedIds.has(topicId) : false,
  }
}

/** Zero overview shape. */
function emptyOverview() {
  return {
    topics: 0,
    sentences: 0,
    checkpointTopics: 0,
    checkpointSentences: 0,
    noteTopics: 0,
    unrefinedNotes: 0,
    needsReview: 0,
    unmapped: 0,
    overLimit: 0,
    sentencesSource: 'stats',
    checkpointSource: 'db',
  }
}

/** Zero state-distribution shape. */
function emptyStates() {
  return { draft: 0, active: 0, dormant: 0, archived: 0, needs_review: 0 }
}

/**
 * Mask drive-letter paths in one string (URLs are preserved verbatim).
 * The privacy gate (`(^|[^A-Za-z0-9])[A-Za-z]:[\\/]`, after stripping
 * `https?://`) must find zero hits in the serialized payload.
 * @param {string} text - source text.
 * @returns {string} masked text.
 */
function maskText(text) {
  if (typeof text !== 'string' || text === '') return text
  const parts = text.split(/(https?:\/\/[^\s"'<>)\]]+)/g)
  for (let index = 0; index < parts.length; index += 1) {
    if (index % 2 === 1) continue // URL segment, keep verbatim
    parts[index] = parts[index].replace(/([A-Za-z]):([\\/])/g, '…$2')
  }
  return parts.join('')
}

/**
 * Apply {@link maskText} to every string of the payload (deep, cycle-free data).
 * @param {unknown} value - payload node.
 * @returns {unknown} masked copy.
 */
function maskDeep(value) {
  if (typeof value === 'string') return maskText(value)
  if (Array.isArray(value)) return value.map((item) => maskDeep(item))
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value)) out[key] = maskDeep(value[key])
    return out
  }
  return value
}

/**
 * Workspace lines: prefer the stats.json hierarchy domains, fall back to the
 * parent-line counts derived from the database.
 * @param {object | null} db - successful DB read, or null.
 * @param {object | null} topicdb - stats.json topicdb sub-object.
 * @returns {Array<{ name: string, topics: number, updatedAt: number }>} lines.
 */
function buildLines(db, topicdb) {
  const hierarchy = topicdb && topicdb.hierarchy && typeof topicdb.hierarchy === 'object' ? topicdb.hierarchy : null
  const domains = hierarchy && Array.isArray(hierarchy.domains) ? hierarchy.domains : null
  if (domains && domains.length) {
    const stamps = db && db.nameUpdatedAt instanceof Map ? db.nameUpdatedAt : new Map()
    return domains
      .slice()
      .sort((a, b) => num(b && b.detailCount) - num(a && a.detailCount))
      .slice(0, MAX_LINES)
      .map((domain) => {
        const name = String((domain && domain.name) || '')
        return {
          name,
          topics: num(domain && domain.projectCount) + num(domain && domain.detailCount),
          updatedAt: stamps.get(name) || 0,
        }
      })
  }
  return db && Array.isArray(db.lines) ? db.lines : []
}

/**
 * Build the whole snapshot.
 *
 * @param {object} [options] - build options.
 * @param {string} [options.root] - memory root override (tests).
 * @param {number} [options.port] - stats loopback port override (tests).
 * @param {Function} [options.fetch] - fetch implementation override (tests).
 * @param {boolean} [options.fresh] - bypass the 30 s caches (manual refresh).
 * @param {number|Function} [options.now] - clock override (tests).
 * @param {object} [options.sqlite] - `node:sqlite` module override (tests).
 * @returns {Promise<object>} the JSON payload served to the Client half.
 */
export async function buildSnapshot(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const root = memoryRoot(opts)
  const now = nowOf(opts)
  const config = readConfig(root)
  const localEnabled = config.memoryTopicDbEnabled !== false
  const stats = await readStats(root, opts)
  const topicdb = stats && stats.topicdb && typeof stats.topicdb === 'object' ? stats.topicdb : null
  const ledger = readJsonCached(path.join(root, '.integrate.json'), opts)
  const monitor = readJsonCached(path.join(root, '.monitor.json'), opts)
  const dream = buildDream(ledger, config, now)
  const events = buildEvents(monitor)
  const cost = buildCost(stats)
  const upgradeRaw = topicdb && topicdb.upgrade && typeof topicdb.upgrade === 'object' ? topicdb.upgrade : null
  const healthBase = {
    global: readDocUsage(root, 'global.md'),
    index: readDocUsage(root, 'index.md'),
    dangling: String((ledger && ledger.progress && ledger.progress.dangling) || ''),
    // [panel-effective-overlimit 2026-12-19] 滞留数只在「当前仍有效超限」的 id 上计；初值 0，待有效清单算出后回填。
    overLimitStuck: 0,
    upgrade: {
      state: String((upgradeRaw && upgradeRaw.state) || 'unknown'),
      command: upgradeRaw && typeof upgradeRaw.command === 'string' ? upgradeRaw.command : null,
    },
  }
  const statsSaysOff = stats !== null && topicdb === null
  const topicDbEnabled = topicdb ? topicdb.enabled !== false : localEnabled

  // ── empty state: topic database off ⇒ do NOT fall back to the DB ─────────
  if (!localEnabled || statsSaysOff || !topicDbEnabled) {
    return maskDeep({
      ok: true,
      generatedAt: now,
      source: stats !== null ? 'stats' : 'db-physical',
      topicDbEnabled: false,
      empty: true,
      overview: emptyOverview(),
      counts: { effective: 0, details: 0, unmapped: 0, system: 0 },
      topicsByState: emptyStates(),
      lines: [],
      overLimit: [],
      reviewQueue: [],
      noteUnrefined: { topics: 0, sentences: 0, total: 0, items: [] },
      dream,
      cost,
      health: healthBase,
      checkpoints: [],
      notes: [],
      events,
    })
  }

  const dreamedMap = ledger && ledger.dreamed && typeof ledger.dreamed === 'object' ? ledger.dreamed : null
  const db = await readDatabase(root, { ...opts, dreamedMap })
  if (!db.ok && stats === null) {
    // Both sources are gone: keep the historical error contract for the Client.
    return {
      ok: false,
      code: db.code,
      message: db.message || '',
      topicDbEnabled: true,
      generatedAt: now,
    }
  }

  const safe = db.ok ? db : null
  const digestedIds = safe && safe.digestedIds instanceof Set ? safe.digestedIds : new Set()
  // [panel-effective-overlimit 2026-12-19] 超限口径以 DSH 插件 stats.topicdb.overLimitTopics 为权威：
  //   它由 index.js 的 effectiveOverLimitTopicsFromRows(store.topics()) 得出 —— chars 是有效值（已扣墓碑/取代/合并视图），
  //   与本地控制台 Dream 扫描的 collectOverlimitTopicsFromStore、DSH Dream 体检同源。
  //   safe.overLimit 的裸 SQL sum(sentences.chars) 只作 stats 不可用时的物理回退（含墓碑旧行，可能偏大）。
  const statsOverLimit = topicdb && Array.isArray(topicdb.overLimitTopics) ? topicdb.overLimitTopics : null
  const effectiveOverLimit = (statsOverLimit !== null ? statsOverLimit : (safe && Array.isArray(safe.overLimit) ? safe.overLimit : []))
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      id: String(item.id || ''),
      name: String(item.name || ''),
      chars: num(item.chars),
      limit: num(item.limit),
      tier: String(item.tier || ''),
    }))
    .filter((item) => item.id.length > 0)
  if (ledger && ledger.overLimitStuck && typeof ledger.overLimitStuck === 'object') {
    const activeOverIds = new Set(effectiveOverLimit.map((item) => item.id))
    healthBase.overLimitStuck = Object.keys(ledger.overLimitStuck).filter((k) => activeOverIds.has(k)).length
  }
  const topicdbCount = (key) => (topicdb && Number.isFinite(Number(topicdb[key])) ? Number(topicdb[key]) : null)
  const overview = {
    topics: topicdbCount('topics') !== null ? topicdbCount('topics') : safe ? safe.topicCount : 0,
    sentences: topicdbCount('sentences') !== null ? topicdbCount('sentences') : safe ? safe.physicalSentences : 0,
    checkpointTopics: safe ? safe.checkpointTopics.length : 0,
    checkpointSentences: safe ? safe.checkpointSentenceCount : 0,
    noteTopics:
      topicdbCount('noteTopics') !== null ? topicdbCount('noteTopics') : safe ? safe.noteTopicCount : 0,
    unrefinedNotes: safe
      ? safe.noteUnrefined.topics
      : topicdb && topicdb.noteUnrefined && Number.isFinite(Number(topicdb.noteUnrefined.topics))
        ? Number(topicdb.noteUnrefined.topics)
        : 0,
    needsReview:
      topicdbCount('needsReview') !== null ? topicdbCount('needsReview') : safe ? safe.reviewQueue.length : 0,
    unmapped:
      topicdb && topicdb.hierarchy && topicdb.hierarchy.counts && Number.isFinite(Number(topicdb.hierarchy.counts.unmapped))
        ? Number(topicdb.hierarchy.counts.unmapped)
        : 0,
    overLimit: effectiveOverLimit.length,
    sentencesSource: topicdb ? 'stats' : 'db-physical',
    checkpointSource: 'db',
  }

  const rawStates = topicdb && topicdb.topicsByState && typeof topicdb.topicsByState === 'object' ? topicdb.topicsByState : null
  const topicsByState = emptyStates()
  if (rawStates) {
    for (const key of Object.keys(topicsByState)) topicsByState[key] = num(rawStates[key])
  } else if (safe) {
    for (const key of Object.keys(topicsByState)) topicsByState[key] = num(safe.topicsByState[key])
  }

  const reviewSource =
    topicdb && Array.isArray(topicdb.reviewQueue) && topicdb.reviewQueue.length
      ? topicdb.reviewQueue
      : safe
        ? safe.reviewQueue
        : []
  const rawUnrefinedSource =
    topicdb && topicdb.noteUnrefined && Array.isArray(topicdb.noteUnrefined.items) && topicdb.noteUnrefined.items.length
      ? topicdb.noteUnrefined.items
      : safe
        ? safe.noteUnrefined.items
        : []
  const unrefinedSource = rawUnrefinedSource.filter((item) => !digestedIds.has(String((item && item.id) || '')))
  const unrefinedIds = new Set(unrefinedSource.map((item) => String((item && item.id) || '')))

  const snapshot = {
    ok: true,
    generatedAt: now,
    source: topicdb ? 'stats' : 'db-physical',
    topicDbEnabled: true,
    overview,
    counts: {
      effective:
        topicdb && Number.isFinite(Number(topicdb.effectiveTopics))
          ? Number(topicdb.effectiveTopics)
          : safe
            ? safe.effectiveCount
            : 0,
      details:
        topicdb && Number.isFinite(Number(topicdb.details)) ? Number(topicdb.details) : safe ? safe.detailCount : 0,
      unmapped: overview.unmapped,
      system:
        topicdb && Number.isFinite(Number(topicdb.systemTopics))
          ? Number(topicdb.systemTopics)
          : safe
            ? safe.systemCount
            : 0,
    },
    topicsByState,
    lines: buildLines(safe, topicdb),
    overLimit: effectiveOverLimit,
    reviewQueue: reviewSource.map(toReviewEntry),
    noteUnrefined: {
      topics: topicdb && topicdb.noteUnrefined ? num(topicdb.noteUnrefined.topics) : safe ? safe.noteUnrefined.topics : 0,
      sentences:
        topicdb && topicdb.noteUnrefined ? num(topicdb.noteUnrefined.sentences) : safe ? safe.noteUnrefined.sentences : 0,
      total: topicdb && topicdb.noteUnrefined ? num(topicdb.noteUnrefined.total) : safe ? safe.noteUnrefined.total : 0,
      items: unrefinedSource.map(toUnrefinedEntry),
    },
    dream,
    cost,
    health: healthBase,
    checkpoints: safe ? safe.checkpointRows.map((row) => toItem(row, unrefinedIds)) : [],
    notes: safe ? safe.noteRows.map((row) => toItem(row, unrefinedIds)) : [],
    events,
  }
  if (safe) snapshot.dbPath = safe.dbPath
  if (!db.ok) snapshot.dbError = { code: db.code, message: db.message || '' }
  return maskDeep(snapshot)
}

/**
 * Whether the request asked to bypass the 30 s caches (manual refresh).
 * Uses a header so the route path never needs a query string.
 * @param {object} request - inbound request.
 * @returns {boolean} true when a manual refresh was requested.
 */
function isRefreshRequest(request) {
  try {
    const headers = (request && request.headers) || {}
    return String(headers['x-dshmp-refresh'] || '') === '1'
  } catch {
    return false
  }
}

/**
 * Answer one snapshot request (GET/HEAD only, never cached).
 * @param {import('node:http').IncomingMessage} request - inbound request.
 * @param {import('node:http').ServerResponse} response - outbound response.
 * @returns {Promise<void>} resolves once the response is closed.
 */
export async function handleSnapshot(request, response) {
  const method = request && request.method ? String(request.method).toUpperCase() : 'GET'
  if (method !== 'GET' && method !== 'HEAD') {
    response.statusCode = 405
    response.setHeader('allow', 'GET, HEAD')
    response.end()
    return
  }
  response.setHeader('content-type', 'application/json; charset=utf-8')
  response.setHeader('cache-control', 'no-store')
  if (method === 'HEAD') {
    response.end()
    return
  }
  let payload
  try {
    payload = await buildSnapshot({ fresh: isRefreshRequest(request), statsHeaders: statsAuthHeadersFromRequest(request) })
  } catch (error) {
    payload = { ok: false, code: 'internal', message: String((error && error.message) || error) }
  }
  let body
  try {
    body = JSON.stringify(payload)
  } catch (error) {
    body = JSON.stringify({ ok: false, code: 'serialize-failed', message: String((error && error.message) || error) })
  }
  response.end(body)
}

/**
 * Register the read-only snapshot route while a Web server is present.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 * @returns {void}
 */
export function apply(ctx) {
  ctx.inject(['webServer'], (webCtx) => {
    const server = webCtx && webCtx.webServer
    if (!server || typeof server.register !== 'function') return
    webPortProvider = () => {
      try {
        return Number(server.port) || 0
      } catch {
        return 0
      }
    }
    ctx.effect(
      () => server.register({ kind: 'exact', path: SNAPSHOT_PATH, handler: handleSnapshot }),
      'memory-panel: snapshot route (v2)',
    )
  })
}
