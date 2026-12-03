// Guards around the P0-1 fix (no network inside a transaction). Companion to
// test/sync-transaction-durability.test.mjs, which proves the end-to-end crash case.
//
//   - withTransaction(): commits, rolls back, refuses async work, nests as a savepoint
//   - the deprecated beginBulk()/endBulk() can no longer span an await, and a stray
//     endBulk() can no longer commit somebody else's transaction
//   - every provider request has a timeout; only idempotent GETs are retried, with
//     Retry-After honoured
//   - partial syncs resume from a checkpoint without duplicates, and a cursor only moves
//     once the data it covers is committed (Sierra incremental, FUB activity)
//   - processLead() really is idempotent, which is what makes re-running safe
//   - a failed heavy FUB scan backs off instead of re-running on every boot
//
// The network is faked: globalThis.fetch is replaced per test and refuses every host it
// does not serve. The database is this file's private temp database (server/db-dir.js).
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import Database from 'better-sqlite3'

process.env.FUB_API_KEY = 'fake-key-for-tests'   // fubConfigured(); every request is faked
process.env.SIERRA_API_KEY = 'fake-key-for-tests' // Release 2 removed the built-in fallback key
const db = (await import('../server/database.js')).default
const { initDb, withTransaction, beginBulk, endBulk, inTransaction } = await import('../server/database.js')
await initDb()
const { fetchWithTimeout, retryAfterMs } = await import('../server/outbound-fetch.js')
const { processLead, sierraGet } = await import('../server/sierra-helper.js')
const { fubGet } = await import('../server/fub-helper.js')
const sched = await import('../server/scheduler.js')

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch; delete process.env.HUB_FETCH_TIMEOUT_MS })
const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } })
const hang = (signal) => new Promise((_, reject) => { signal?.addEventListener('abort', () => reject(signal.reason), { once: true }) })
const blocked = (u) => { throw new Error(`network blocked in test: ${u.hostname}`) }
// A second, independent connection: sees only what has been COMMITTED to the file.
const committed = (sql, params = []) => {
  const c = new Database(join(process.env.DB_DIR, 'realestate-hub.db'), { readonly: true })
  try { return c.prepare(sql).get(...params) } finally { c.close() }
}
const sqliteUtc = (d) => d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')

db.run("CREATE TABLE IF NOT EXISTS _txn_probe (id INTEGER PRIMARY KEY, v TEXT)")

// ---------------------------------------------------------------- withTransaction
test('withTransaction commits the batch and rolls it back on a throw', () => {
  withTransaction(() => { db.run('INSERT INTO _txn_probe (v) VALUES (?)', ['commit-1']); db.run('INSERT INTO _txn_probe (v) VALUES (?)', ['commit-2']) })
  assert.equal(committed("SELECT COUNT(*) n FROM _txn_probe WHERE v LIKE 'commit-%'").n, 2)
  assert.throws(() => withTransaction(() => { db.run('INSERT INTO _txn_probe (v) VALUES (?)', ['rolled-back']); throw new Error('boom') }), /boom/)
  assert.equal(db.get("SELECT COUNT(*) n FROM _txn_probe WHERE v = 'rolled-back'").n, 0)
  assert.equal(inTransaction(), false)
})

test('withTransaction refuses an async function before running any of it', () => {
  assert.throws(() => withTransaction(async () => { db.run('INSERT INTO _txn_probe (v) VALUES (?)', ['async']) }), /synchronous/)
  assert.equal(db.get("SELECT COUNT(*) n FROM _txn_probe WHERE v = 'async'").n, 0)
  assert.equal(inTransaction(), false)
})

test('withTransaction rolls back a function that returns a promise', () => {
  assert.throws(() => withTransaction(() => { db.run('INSERT INTO _txn_probe (v) VALUES (?)', ['promise']); return Promise.resolve(1) }), /promise/)
  assert.equal(db.get("SELECT COUNT(*) n FROM _txn_probe WHERE v = 'promise'").n, 0)
  assert.equal(inTransaction(), false)
})

test('nested withTransaction is a savepoint: an inner failure does not lose the outer batch', () => {
  withTransaction(() => {
    db.run('INSERT INTO _txn_probe (v) VALUES (?)', ['outer'])
    try { withTransaction(() => { db.run('INSERT INTO _txn_probe (v) VALUES (?)', ['inner']); throw new Error('inner') }) } catch {}
  })
  assert.equal(committed("SELECT COUNT(*) n FROM _txn_probe WHERE v = 'outer'").n, 1)
  assert.equal(committed("SELECT COUNT(*) n FROM _txn_probe WHERE v = 'inner'").n, 0)
})

// ---------------------------------------------------------------- legacy beginBulk/endBulk
test('a beginBulk() batch cannot stay open across an await: it is committed at the end of the turn', async () => {
  const origErr = console.error; console.error = () => {}
  try {
    beginBulk()
    db.run('INSERT INTO _txn_probe (v) VALUES (?)', ['leaked-bulk'])
    await new Promise(r => setTimeout(r, 20))        // what the four sync jobs did
    assert.equal(inTransaction(), false, 'no transaction is held while the caller waits')
    assert.equal(committed("SELECT COUNT(*) n FROM _txn_probe WHERE v = 'leaked-bulk'").n, 1, 'the write before the await is durable')
    endBulk()                                         // the late endBulk is now a harmless no-op
    assert.equal(inTransaction(), false)
  } finally { console.error = origErr }
})

test('a stray endBulk() cannot commit somebody else\'s transaction', () => {
  assert.throws(() => withTransaction(() => {
    db.run('INSERT INTO _txn_probe (v) VALUES (?)', ['owned-by-outer'])
    beginBulk(); endBulk(); endBulk()                 // legacy code running inside, with a doubled end
    throw new Error('outer fails')
  }), /outer fails/)
  assert.equal(db.get("SELECT COUNT(*) n FROM _txn_probe WHERE v = 'owned-by-outer'").n, 0, 'the outer transaction was rolled back as a whole')
  assert.equal(inTransaction(), false)
})

test('a synchronous beginBulk()/endBulk() batch still works as one transaction', () => {
  beginBulk()
  db.run('INSERT INTO _txn_probe (v) VALUES (?)', ['sync-bulk'])
  assert.equal(inTransaction(), true)
  endBulk()
  assert.equal(inTransaction(), false)
  assert.equal(committed("SELECT COUNT(*) n FROM _txn_probe WHERE v = 'sync-bulk'").n, 1)
})

// ---------------------------------------------------------------- timeouts and retries
test('a hung Sierra request times out, and the sync holds no transaction while it waits', { timeout: 15_000 }, async () => {
  process.env.HUB_FETCH_TIMEOUT_MS = '300'
  let asked = false
  globalThis.fetch = async (input, opts = {}) => {
    const u = new URL(String(input))
    if (/sierrainteractive/.test(u.hostname)) { asked = true; return hang(opts.signal) }
    blocked(u)
  }
  const t0 = Date.now()
  const pending = sched.runIncrementalNow()
  await new Promise(r => setTimeout(r, 100))
  assert.ok(asked, 'the sync is waiting on Sierra')
  assert.equal(inTransaction(), false, 'nothing is held open during the hung request')
  const r = await pending
  assert.equal(r.success, false)
  assert.match(r.error, /timed out after 300 ms/)
  assert.ok(Date.now() - t0 < 5000, `released promptly (${Date.now() - t0} ms)`)
  assert.equal(inTransaction(), false)
})

test('a hung FUB request times out', { timeout: 15_000 }, async () => {
  process.env.HUB_FETCH_TIMEOUT_MS = '300'
  globalThis.fetch = async (input, opts = {}) => hang(opts.signal)
  await assert.rejects(fubGet('/identity'), (e) => e.code === 'ETIMEDOUT' && /api\.followupboss\.com timed out/.test(e.message))
})

test('GET is retried on 429, honouring Retry-After', async () => {
  let calls = 0
  globalThis.fetch = async () => (++calls === 1 ? json({}, 429, { 'retry-after': '0' }) : json({ ok: 1 }))
  const r = await fetchWithTimeout('https://api.followupboss.com/v1/x')
  assert.equal(r.status, 200); assert.equal(calls, 2)
})

test('GET retries are bounded', async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; return json({}, 503) }
  const r = await fetchWithTimeout('https://api.followupboss.com/v1/x', {}, { retries: 2, baseDelayMs: 1 })
  assert.equal(r.status, 503); assert.equal(calls, 3)
})

test('a Retry-After longer than we will wait returns the 429 instead of sleeping', async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; return json({}, 429, { 'retry-after': '600' }) }
  const r = await fetchWithTimeout('https://api.followupboss.com/v1/x')
  assert.equal(r.status, 429); assert.equal(calls, 1)
})

test('POST/PUT/DELETE are never retried, on a status or a dropped connection', async () => {
  for (const method of ['POST', 'PUT', 'DELETE']) {
    let calls = 0
    globalThis.fetch = async () => { calls++; return json({}, 503) }
    assert.equal((await fetchWithTimeout('https://x.invalid/a', { method }, { baseDelayMs: 1 })).status, 503)
    assert.equal(calls, 1, `${method} on 503`)
    calls = 0
    globalThis.fetch = async () => { calls++; throw new TypeError('fetch failed') }
    await assert.rejects(fetchWithTimeout('https://x.invalid/a', { method }, { baseDelayMs: 1 }), /fetch failed/)
    assert.equal(calls, 1, `${method} on a dropped connection`)
  }
  let calls = 0
  globalThis.fetch = async () => { calls++; if (calls < 3) throw new TypeError('fetch failed'); return json({ ok: 1 }) }
  assert.equal((await fetchWithTimeout('https://x.invalid/a', {}, { baseDelayMs: 1 })).status, 200)
  assert.equal(calls, 3, 'a GET is retried after a dropped connection')
})

test('a 500 is not retried (not a transient status)', async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; return json({}, 500) }
  assert.equal((await fetchWithTimeout('https://x.invalid/a', {}, { baseDelayMs: 1 })).status, 500)
  assert.equal(calls, 1)
})

test('Retry-After parses seconds and HTTP dates', () => {
  assert.equal(retryAfterMs('3'), 3000)
  assert.equal(retryAfterMs(new Date(10_000 + 5000).toUTCString(), 10_000), 5000)
  assert.equal(retryAfterMs(''), null)
  assert.equal(retryAfterMs('soon'), null)
})

// ---------------------------------------------------------------- processLead idempotency
const lead = (id, extra = {}) => ({ id, firstName: 'Test', lastName: `Account${id}`, email: `test.account.${id}@example.invalid`, leadStatus: 'New', leadType: 'Buyer', tags: ['Alpha'], ...extra })

test('processLead is idempotent: a re-run updates in place and logs nothing new', () => {
  assert.equal(processLead(lead(920001)), 'added')
  const id = db.get("SELECT id FROM clients WHERE sierra_lead_id = '920001'").id
  const acts = db.get('SELECT COUNT(*) n FROM activity_log WHERE entity_id = ?', [id]).n
  const tags = db.get('SELECT COUNT(*) n FROM client_tag_history WHERE client_id = ?', [id]).n
  for (let i = 0; i < 3; i++) assert.equal(processLead(lead(920001)), 'updated')
  assert.equal(db.get("SELECT COUNT(*) n FROM clients WHERE sierra_lead_id = '920001'").n, 1)
  assert.equal(db.get('SELECT COUNT(*) n FROM activity_log WHERE entity_id = ?', [id]).n, acts)
  assert.equal(db.get('SELECT COUNT(*) n FROM client_tag_history WHERE client_id = ?', [id]).n, tags)
})

test('processLead adoption is idempotent: the existing Hub record is claimed once, never duplicated', () => {
  db.run("INSERT INTO clients (first_name, last_name, email, type, status) VALUES ('Test','Account920002','test.account.920002@example.invalid','buyer','new')")
  const id = db.get("SELECT id FROM clients WHERE email = 'test.account.920002@example.invalid'").id
  assert.equal(processLead(lead(920002)), 'updated')
  const acts = db.get("SELECT COUNT(*) n FROM activity_log WHERE entity_id = ? AND details LIKE '%adopted%'", [id]).n
  assert.equal(acts, 1)
  assert.equal(processLead(lead(920002)), 'updated')
  assert.equal(db.get("SELECT COUNT(*) n FROM clients WHERE email = 'test.account.920002@example.invalid'").n, 1)
  assert.equal(db.get("SELECT COUNT(*) n FROM activity_log WHERE entity_id = ? AND details LIKE '%adopted%'", [id]).n, 1)
  assert.equal(db.get('SELECT sierra_lead_id FROM clients WHERE id = ?', [id]).sierra_lead_id, '920002')
})

// ---------------------------------------------------------------- Sierra incremental resume
test('Sierra incremental: a failed page keeps the committed pages, the pointer does not move, a re-run completes without duplicates', { timeout: 30_000 }, async () => {
  const pages = { 1: [lead(930001), lead(930002)], 2: [lead(930003)] }
  let failPage2 = true
  globalThis.fetch = async (input) => {
    const u = new URL(String(input))
    if (!/sierrainteractive/.test(u.hostname)) blocked(u)
    const p = Number(u.searchParams.get('pageNumber'))
    if (p === 2 && failPage2) return json({ error: 'upstream' }, 500)
    if (p === 2) await new Promise(r => setTimeout(r, 1500))   // a slow page: the run lasts > 1 s
    return json({ data: { leads: pages[p] || [], totalPages: 2 } })
  }
  const okRows = () => db.get("SELECT COUNT(*) n FROM sierra_sync_log WHERE sync_type = 'incremental'").n
  const before = okRows()
  const r1 = await sched.runIncrementalNow()
  assert.equal(r1.success, false)
  assert.equal(committed("SELECT COUNT(*) n FROM clients WHERE sierra_lead_id IN ('930001','930002')").n, 2, 'page 1 is committed')
  assert.equal(okRows(), before, 'the since pointer did not advance past uncommitted data')

  failPage2 = false
  const start = new Date()
  const r2 = await sched.runIncrementalNow()
  assert.equal(r2.success, true)
  const dups = db.all("SELECT sierra_lead_id, COUNT(*) n FROM clients WHERE sierra_lead_id LIKE '93000%' GROUP BY sierra_lead_id HAVING n > 1")
  assert.deepEqual(dups, [])
  assert.equal(db.get("SELECT COUNT(*) n FROM clients WHERE sierra_lead_id LIKE '93000%'").n, 3)
  const row = db.get("SELECT synced_at FROM sierra_sync_log WHERE sync_type = 'incremental' ORDER BY id DESC LIMIT 1")
  assert.ok(row.synced_at <= sqliteUtc(new Date(start.getTime() + 1000)), `pointer = when the run STARTED (${row.synced_at} vs start ${sqliteUtc(start)})`)
})

// ---------------------------------------------------------------- FUB activity checkpoints
function fubFeed(ids, { failAt = null } = {}) {
  const sorted = [...ids].sort((a, b) => b - a)
  let calls = 0
  const fetch = async (input) => {
    const u = new URL(String(input))
    if (u.hostname !== 'api.followupboss.com' || u.pathname !== '/v1/events') blocked(u)
    calls++
    const page = Number(u.searchParams.get('next') || 1)
    if (failAt === page) return json({ errorMessage: 'upstream' }, 500)
    const slice = sorted.slice((page - 1) * 100, page * 100)
    const more = page * 100 < sorted.length
    return json({ events: slice.map(id => ({ id, personId: 7000 + (id % 200), type: 'Viewed Property', occurred: `2026-11-30T10:00:00Z`, property: { mlsNumber: `M${id}`, street: `${id} Test St`, city: 'Marion' } })),
      _metadata: { nextLink: more ? `https://api.followupboss.com/v1/events?limit=100&sort=-created&next=${page + 1}` : null } })
  }
  return { fetch, calls: () => calls }
}
const range = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
const fubRows = (lo, hi) => db.get('SELECT COUNT(*) n, COUNT(DISTINCT fub_event_id) d FROM fub_activity WHERE fub_event_id BETWEEN ? AND ?', [lo, hi])

test('FUB activity: setup linked clients', () => {
  withTransaction(() => {
    for (let p = 7000; p < 7200; p++) db.run("INSERT INTO clients (first_name, last_name, email, type, fub_person_id) VALUES ('Test', ?, ?, 'buyer', ?)", [`Account${p}`, `test.account.${p}@example.invalid`, p])
  })
})

test('FUB activity: an error mid-scan keeps the committed pages; the resume skips them and the cursor moves only at the end', { timeout: 60_000 }, async () => {
  db.setSetting('fub_last_event_id', '1000'); db.setSetting('fub_activity_scan', '')
  const f1 = fubFeed(range(1001, 1300), { failAt: 2 })
  globalThis.fetch = f1.fetch
  await sched.syncFubActivityIncremental()
  assert.equal(fubRows(1201, 1300).n, 100, 'page 1 committed')
  assert.equal(db.getSetting('fub_last_event_id'), '1000', 'cursor not advanced')
  const [seg, ...rest] = JSON.parse(db.getSetting('fub_activity_scan'))
  assert.deepEqual({ high: seg.high, low: seg.low }, { high: 1300, low: 1201 }, 'done segment committed with its page')
  assert.equal(seg.resume, '/events?limit=100&sort=-created', 'and the link of the page holding its low end (a jump must land back on it)')
  assert.deepEqual(rest, [])

  // Ten new events arrived on top in the meantime.
  const f2 = fubFeed(range(1000, 1310))
  globalThis.fetch = f2.fetch
  await sched.syncFubActivityIncremental()
  const r = fubRows(1001, 1310)
  assert.equal(r.n, 310); assert.equal(r.d, 310, 'no duplicates')
  assert.equal(fubRows(1000, 1000).n, 0, 'nothing at or below the old cursor')
  assert.equal(db.getSetting('fub_last_event_id'), '1310')
  assert.equal(db.getSetting('fub_activity_scan'), '', 'checkpoint cleared once complete')
})

test('FUB activity: a backlog longer than the page cap is finished on the next run, never skipped', { timeout: 120_000 }, async () => {
  db.setSetting('fub_last_event_id', '10000'); db.setSetting('fub_activity_scan', '')
  const ids = range(10000, 16500)            // 65 pages above the cursor, then the cursor itself
  globalThis.fetch = fubFeed(ids).fetch
  await sched.syncFubActivityIncremental()
  assert.equal(db.getSetting('fub_last_event_id'), '10000', 'the cursor did not jump over the unread pages')
  assert.equal(fubRows(10501, 16500).n, 6000, '60 pages committed')

  const f = fubFeed(ids)
  globalThis.fetch = f.fetch
  await sched.syncFubActivityIncremental()
  const r = fubRows(10001, 16500)
  assert.equal(r.n, 6500, 'the remaining 5 pages were picked up'); assert.equal(r.d, 6500)
  assert.equal(db.getSetting('fub_last_event_id'), '16500')
  assert.ok(f.calls() <= 66, `resume paged through the done window without re-writing it (${f.calls()} requests)`)
})

// ---------------------------------------------------------------- heavy FUB scan backoff
test('a failed FUB budget scan stamps its attempt and does not re-run on the next boot', async () => {
  db.setSetting('fub_budget_last_run', String(Date.now() - 7 * 24 * 3600 * 1000))
  db.setSetting('fub_budget_last_attempt', '0')
  let calls = 0
  globalThis.fetch = async (input) => { const u = new URL(String(input)); if (u.hostname !== 'api.followupboss.com') blocked(u); calls++; return json({ errorMessage: 'nope' }, 401) }
  const origErr = console.error; console.error = () => {}
  try {
    await sched.syncFubBudgetRanges()
    assert.equal(calls, 1)
    assert.ok(Number(db.getSetting('fub_budget_last_attempt')) > Date.now() - 60_000, 'attempt stamped')
    await sched.syncFubBudgetRanges()          // the next boot, minutes later
    assert.equal(calls, 1, 'backed off instead of rescanning')
  } finally { console.error = origErr }
  assert.equal(sched.fubScanBackingOff(Date.now() - 13 * 3600 * 1000, 0), false, 'tries again after the backoff window')
  assert.equal(sched.fubScanBackingOff(Date.now() - 3600 * 1000, Date.now()), false, 'a success after the attempt clears it')
})
