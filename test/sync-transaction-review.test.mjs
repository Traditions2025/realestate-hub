// Independent-review findings on the P0-1 fix (F1-F8), each reproduced here first.
// Companion to sync-transaction-durability / sync-transaction-guards. Fake network only
// (globalThis.fetch replaced per test; 127.0.0.1 passes through to a bare Express app);
// the database is this file's private temp database (server/db-dir.js).
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import express from 'express'
import Database from 'better-sqlite3'

process.env.FUB_API_KEY = 'fake-key-for-tests'
process.env.SIERRA_API_KEY = 'fake-key-for-tests' // Release 2 removed the built-in fallback key
const db = (await import('../server/database.js')).default
const { initDb, withTransaction, beginBulk, endBulk, inTransaction, inBulkMode } = await import('../server/database.js')
await initDb()
const outbound = await import('../server/outbound-fetch.js')
const { fetchWithTimeout, retryAfterMs } = outbound
const { fubGet } = await import('../server/fub-helper.js')
const sched = await import('../server/scheduler.js')

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch; delete process.env.HUB_FETCH_TIMEOUT_MS; delete process.env.HUB_FETCH_WRITE_TIMEOUT_MS })
const json = (o, s = 200, h = {}) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json', ...h } })
const hang = (signal) => new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason), { once: true }) })
const quiet = async (fn) => { const e = console.error, w = console.warn; console.error = () => {}; console.warn = () => {}; try { return await fn() } finally { console.error = e; console.warn = w } }
const lead = (id, extra = {}) => ({ id, firstName: 'Test', lastName: 'Account' + id, email: `test.account.${id}@example.invalid`, leadStatus: 'New', leadType: 'Buyer', tags: [], ...extra })
const range = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
const failure = (ref) => db.get("SELECT * FROM failed_jobs WHERE ref = ? AND state = 'open'", [ref])

// ---------------------------------------------------------------- F1 poison lead
function sierraPages(pages) {
  return async (input, opts) => {
    const u = new URL(String(input instanceof Request ? input.url : input))
    if (u.hostname === '127.0.0.1') return realFetch(input, opts)
    if (!/sierrainteractive/.test(u.hostname)) throw new Error('network blocked in test: ' + u.hostname)
    return json({ data: { leads: pages[Number(u.searchParams.get('pageNumber'))] || [], totalPages: 2 } })
  }
}

test('F1 Sierra incremental: one unsaveable lead is skipped and recorded; the rest of its page, later pages and the pointer go on', async () => {
  globalThis.fetch = sierraPages({ 1: [lead(940001), lead(940002, { source: { weird: 1 } }), lead(940003)], 2: [lead(940004)] })
  const before = db.get("SELECT COUNT(*) n FROM sierra_sync_log WHERE sync_type = 'incremental'").n
  const r = await quiet(() => sched.runIncrementalNow())
  assert.equal(r.success, true, JSON.stringify(r))
  const got = db.all("SELECT sierra_lead_id FROM clients WHERE sierra_lead_id LIKE '94000%' ORDER BY 1").map(x => x.sierra_lead_id)
  assert.deepEqual(got, ['940001', '940003', '940004'])
  assert.equal(db.get("SELECT COUNT(*) n FROM sierra_sync_log WHERE sync_type = 'incremental'").n, before + 1, 'the since pointer advanced')
  assert.ok(failure('sierra_lead:940002'), 'the skipped lead is visible in failed_jobs')
  assert.equal(inTransaction(), false)
})

test('F1 Watch sweep: same isolation', async () => {
  globalThis.fetch = sierraPages({ 1: [lead(941001), lead(941002, { source: { weird: 1 } })], 2: [lead(941003)] })
  const r = await quiet(() => sched.watchStatusSweep())
  assert.equal(r.total, 2)
  assert.equal(db.get("SELECT COUNT(*) n FROM clients WHERE sierra_lead_id IN ('941001','941003')").n, 2)
  assert.ok(failure('sierra_lead:941002'))
})

test('F1 POST /api/sierra/sync-since: same isolation', async () => {
  globalThis.fetch = sierraPages({ 1: [lead(942001, { source: { weird: 1 } }), lead(942002)], 2: [lead(942003)] })
  const app = express(); app.use(express.json()); app.use('/api/sierra', (await import('../server/routes/sierra.js')).default)
  const srv = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
  try {
    const res = await quiet(() => realFetch(`http://127.0.0.1:${srv.address().port}/api/sierra/sync-since`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ since: '2026-11-01' }) }))
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    assert.equal(db.get("SELECT COUNT(*) n FROM clients WHERE sierra_lead_id IN ('942002','942003')").n, 2)
    assert.ok(failure('sierra_lead:942001'))
  } finally { srv.close() }
})

// ---------------------------------------------------------------- F2 FUB checkpoint liveness
// A fake newest-first /events feed. FUB's real `next` semantics are not verified here
// (no provider calls), so both shapes are covered: 'keyset' (next = the last id seen,
// exact under new arrivals) and 'offset' (next = a row offset, which shifts when new
// events arrive on top).
function fubFeed(ids, { failPage = null, mode = 'keyset' } = {}) {
  const sorted = [...ids].sort((a, b) => b - a)
  let calls = 0
  return {
    calls: () => calls,
    fetch: async (input) => {
      const u = new URL(String(input))
      if (u.hostname !== 'api.followupboss.com' || u.pathname !== '/v1/events') throw new Error('network blocked in test: ' + u.hostname)
      calls++
      const next = u.searchParams.get('next')
      const start = next == null ? 0 : (mode === 'keyset' ? sorted.findIndex(id => id < Number(next)) : Number(next))
      if (start < 0) return json({ events: [], _metadata: { nextLink: null } })
      if (failPage && Math.floor(start / 100) + 1 === failPage) return json({ errorMessage: 'upstream' }, 500)
      const slice = sorted.slice(start, start + 100)
      const more = start + 100 < sorted.length
      const token = mode === 'keyset' ? slice[slice.length - 1] : start + 100
      return json({ events: slice.map(id => ({ id, personId: 8000 + (id % 400), type: 'Viewed Property', occurred: '2026-11-30T10:00:00Z', property: { mlsNumber: 'M' + id, street: id + ' Test St' } })),
        _metadata: { nextLink: more ? `https://api.followupboss.com/v1/events?limit=100&sort=-created&next=${token}` : null } })
    },
  }
}
const stored = (lo, hi) => db.get('SELECT COUNT(*) n, COUNT(DISTINCT fub_event_id) d FROM fub_activity WHERE fub_event_id BETWEEN ? AND ?', [lo, hi])

test('F2 setup: 400 linked clients', () => {
  withTransaction(() => { for (let p = 8000; p < 8400; p++) db.run("INSERT INTO clients (first_name, last_name, email, type, fub_person_id) VALUES ('Test', ?, ?, 'buyer', ?)", ['Account' + p, `test.account.${p}@example.invalid`, p]) })
})

test('F2a a backlog far beyond one run finishes in bounded runs, each run bounded in requests, no page re-read twice', { timeout: 300_000 }, async () => {
  db.setSetting('fub_last_event_id', '100000'); db.setSetting('fub_activity_scan', '')
  const ids = range(100000, 115000)                    // 150 pages above the cursor
  const hist = []
  for (let run = 1; run <= 5 && db.getSetting('fub_last_event_id') !== '115000'; run++) {
    const f = fubFeed(ids); globalThis.fetch = f.fetch
    await quiet(() => sched.syncFubActivityIncremental())
    hist.push(f.calls())
  }
  assert.equal(db.getSetting('fub_last_event_id'), '115000', `finished (requests per run: ${hist})`)
  for (const n of hist) assert.ok(n <= 60, `a run made ${n} requests (cap 60): ${hist}`)
  assert.ok(hist.reduce((a, b) => a + b, 0) <= 150 + 2 * hist.length, `done pages are jumped over, not re-read: ${hist}`)
  const s = stored(100001, 115000); assert.equal(s.n, 15000); assert.equal(s.d, 15000)
})

test('F2b more than 60 pages of new events above an existing checkpoint still make progress', { timeout: 300_000 }, async () => {
  // A checkpoint left by an interrupted run, then 70 pages of newer events arrive on top.
  db.setSetting('fub_last_event_id', '200000'); db.setSetting('fub_activity_scan', '')
  const older = range(200000, 201000)
  globalThis.fetch = fubFeed(older, { failPage: 6 }).fetch
  await quiet(() => sched.syncFubActivityIncremental())          // pages 1-5 done, then an error
  assert.equal(stored(200501, 201000).n, 500)
  const ids = range(200000, 208000)
  const hist = []
  for (let run = 1; run <= 4 && db.getSetting('fub_last_event_id') !== '208000'; run++) {
    const f = fubFeed(ids); globalThis.fetch = f.fetch
    await quiet(() => sched.syncFubActivityIncremental())
    hist.push(f.calls())
  }
  assert.equal(db.getSetting('fub_last_event_id'), '208000', `finished (requests per run: ${hist})`)
  for (const n of hist) assert.ok(n <= 60, `a run made ${n} requests: ${hist}`)
  const s = stored(200001, 208000); assert.equal(s.n, 8000); assert.equal(s.d, 8000)
})

test('F2b a checkpoint in the old {high, low} format is not trusted blindly and does not stall the scan', { timeout: 300_000 }, async () => {
  db.setSetting('fub_last_event_id', '300000'); db.setSetting('fub_activity_scan', JSON.stringify({ high: 301000, low: 300500 }))
  const ids = range(300000, 308000)
  for (let run = 1; run <= 4 && db.getSetting('fub_last_event_id') !== '308000'; run++) {
    globalThis.fetch = fubFeed(ids).fetch
    await quiet(() => sched.syncFubActivityIncremental())
  }
  assert.equal(db.getSetting('fub_last_event_id'), '308000')
  assert.equal(stored(300001, 308000).d, 8000)
})

test('F2 offset-style links: a stale resume link re-reads done events (bounded), never skips any', { timeout: 300_000 }, async () => {
  db.setSetting('fub_last_event_id', '500000'); db.setSetting('fub_activity_scan', '')
  globalThis.fetch = fubFeed(range(500000, 501000), { failPage: 6, mode: 'offset' }).fetch
  await quiet(() => sched.syncFubActivityIncremental())               // 5 pages done, offset link saved
  const ids = range(500000, 503000)                                    // 2,000 newer events push every offset down
  const hist = []
  for (let run = 1; run <= 6 && db.getSetting('fub_last_event_id') !== '503000'; run++) {
    const f = fubFeed(ids, { mode: 'offset' }); globalThis.fetch = f.fetch
    await quiet(() => sched.syncFubActivityIncremental())
    hist.push(f.calls())
  }
  assert.equal(db.getSetting('fub_last_event_id'), '503000', `finished (requests per run: ${hist})`)
  for (const n of hist) assert.ok(n <= 60, `a run made ${n} requests: ${hist}`)
  const s = stored(500001, 503000); assert.equal(s.n, 3000); assert.equal(s.d, 3000)
})

test('F2 a scan that stops making progress is reported after 3 stalled runs', { timeout: 120_000 }, async () => {
  db.setSetting('fub_last_event_id', '400000'); db.setSetting('fub_activity_scan', ''); db.setSetting('fub_activity_stalled_runs', '0')
  const ids = range(400000, 400300)
  for (let run = 1; run <= 4; run++) {
    globalThis.fetch = fubFeed(ids, { failPage: 2 }).fetch   // page 2 is permanently broken
    await quiet(() => sched.syncFubActivityIncremental())
    if (run === 3) assert.equal(failure('fub_activity'), null, 'not yet: run 1 made progress, runs 2-3 are 2 stalls')
  }
  assert.ok(failure('fub_activity'), 'visible failure after 3 runs without progress')
  assert.equal(db.getSetting('fub_last_event_id'), '400000', 'the cursor never jumps over unread events')
})

// ---------------------------------------------------------------- F3 one layer of retries for user-facing FUB calls
test('F3 fubGet takes a deadline: a persistent 429 gives up within it', { timeout: 30_000 }, async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; return json({}, 429, { 'retry-after': '3' }) }
  const t0 = Date.now()
  await assert.rejects(fubGet('/events', { personId: 1 }, { deadlineMs: 2500 }), (e) => e.status === 429)
  assert.ok(Date.now() - t0 < 2500, `took ${Date.now() - t0} ms (a 3 s Retry-After does not fit a 2.5 s deadline)`)
  assert.equal(calls, 1, `${calls} attempts`)
})

test('F3 the two user-facing FUB callers no longer wrap fubGet in their own retry loop', () => {
  for (const f of ['server/index.js', 'server/routes/email.js']) {
    const src = readFileSync(new URL('../' + f, import.meta.url), 'utf8')
    const call = "fubGet('/events', { personId: client.fub_person_id, limit: 100, sort: '-created' }"
    let at = -1, withDeadline = 0
    while ((at = src.indexOf(call, at + 1)) > 0) {
      assert.doesNotMatch(src.slice(Math.max(0, at - 300), at), /for \(let (attempt|i) = 0; (attempt|i) < 3/, `${f}: no second retry layer around fubGet`)
      if (/deadlineMs/.test(src.slice(at, at + 160))) withDeadline++
    }
    assert.ok(withDeadline >= 1, `${f}: the user-facing call passes a deadline`)
  }
})

// ---------------------------------------------------------------- F4 / F6 legacy shim
test('F4 beginBulk inside withTransaction that throws does not leave bulk mode stuck on', () => {
  try { withTransaction(() => { beginBulk(); throw new Error('x') }) } catch {}
  assert.equal(inBulkMode(), false)
  beginBulk(); const opened = inTransaction(); endBulk()
  assert.equal(opened, true, 'the next legacy batch is a real transaction again')
  assert.equal(inTransaction(), false)
})

test('F6 a failed COMMIT in endBulk is reported, not swallowed', { timeout: 30_000 }, async () => {
  db.run('CREATE TABLE IF NOT EXISTS _commit_probe (v TEXT)')
  // A second connection holding a read lock makes our COMMIT fail with SQLITE_BUSY.
  const other = new Database(join(process.env.DB_DIR, 'realestate-hub.db'))
  other.prepare('BEGIN').run(); other.prepare('SELECT COUNT(*) FROM _commit_probe').get()
  const logged = []
  const e = console.error; console.error = (...a) => logged.push(a.join(' '))
  try {
    beginBulk(); db.run("INSERT INTO _commit_probe VALUES ('lost')"); endBulk()
  } finally { console.error = e; other.prepare('ROLLBACK').run(); other.close() }
  assert.ok(logged.some(l => /COMMIT failed/.test(l) && /Batch opened at/.test(l)), `logged with call sites: ${logged}`)
  // The row is written as soon as the lock that broke the COMMIT is gone.
  await new Promise(r => setTimeout(r, 1500))
  assert.ok(db.get("SELECT id FROM failed_jobs WHERE kind = 'db_commit' AND state = 'open'"), 'recorded in failed_jobs')
  assert.equal(inTransaction(), false)
})

// ---------------------------------------------------------------- F7 writes: longer timeout, outcome unknown
test('F7 a write that times out says its outcome is unknown, and writes get a longer default timeout', { timeout: 30_000 }, async () => {
  assert.ok(outbound.writeTimeoutMs() >= 120_000, 'default write timeout is at least 120 s')
  assert.equal(outbound.fetchTimeoutMs(), 30_000)
  process.env.HUB_FETCH_WRITE_TIMEOUT_MS = '200'
  globalThis.fetch = async (input, opts = {}) => hang(opts.signal)
  await assert.rejects(fetchWithTimeout('https://api.followupboss.com/v1/notes', { method: 'POST' }),
    (e) => e.code === 'ETIMEDOUT' && e.outcomeUnknown === true && /outcome unknown/i.test(e.message))
  globalThis.fetch = async () => { throw new TypeError('fetch failed') }
  await assert.rejects(fetchWithTimeout('https://api.followupboss.com/v1/notes', { method: 'POST' }), (e) => e.outcomeUnknown === true)
})

// ---------------------------------------------------------------- F8 Retry-After parsing
test('F8 Retry-After accepts only whole seconds or an HTTP-date', () => {
  assert.equal(retryAfterMs(' '), null)
  assert.equal(retryAfterMs('0x10'), null)
  assert.equal(retryAfterMs('-5'), null)
  assert.equal(retryAfterMs('1.5'), null)
  assert.equal(retryAfterMs('1e3'), null)
  assert.equal(retryAfterMs('2026'), 2026000, 'an integer is seconds, not a year')
  assert.equal(retryAfterMs('soon'), null)
  assert.equal(retryAfterMs(' 3 '), 3000)
  assert.equal(retryAfterMs('Wed, 21 Oct 2015 07:28:05 GMT', Date.parse('Wed, 21 Oct 2015 07:28:00 GMT')), 5000)
  assert.equal(retryAfterMs('2015-10-21'), null, 'not an HTTP-date')
})
