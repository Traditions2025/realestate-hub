// FUB activity checkpoint: a stored resume link is never trusted (review 2026-12-03, F2a-F2c).
//
// The invariant: the cursor (fub_last_event_id) never moves past an event that was not
// stored. FUB's real `next` link format, token expiry and offset caps cannot be checked
// from here, so every scenario runs under both link shapes a newest-first feed could use:
//   'token'  next = k<id>.<epoch>: "events below <id>"; a token from an older epoch has
//            expired and FUB answers it with an empty page or a 400;
//   'offset' next = o<n>: a row offset, which shifts when events are added or deleted
//            above it, and can run past the end of the feed (empty page or 400).
// After EVERY run the test checks the invariant directly against the fake feed.
// Fake network only (globalThis.fetch replaced per test); the database is this file's
// private temp database (server/db-dir.js).
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'

process.env.FUB_API_KEY = 'fake-key-for-tests'
const db = (await import('../server/database.js')).default
const { initDb, withTransaction } = await import('../server/database.js')
await initDb()
const sched = await import('../server/scheduler.js')

const realFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = realFetch })
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } })
const range = (lo, hi) => Array.from({ length: hi - lo + 1 }, (_, i) => lo + i)
const quiet = async (fn) => { const e = console.error, w = console.warn; console.error = () => {}; console.warn = () => {}; try { return await fn() } finally { console.error = e; console.warn = w } }
const BASE = 'https://api.followupboss.com/v1/events?limit=100&sort=-created'
const P0 = 6000, PEOPLE = 2000     // enough linked people that the 40-rows-per-client prune never bites

function feed(shape, { staleTokens = 'ok', pastEnd = 'empty', cap = Infinity } = {}) {
  const f = { ids: [], epoch: 0, calls: 0, failNext: null, failAfter: null }
  f.add = (arr) => { f.ids = [...new Set([...f.ids, ...arr])].sort((a, b) => b - a) }
  f.del = (arr) => { const s = new Set(arr); f.ids = f.ids.filter(i => !s.has(i)) }
  const ev = (id) => ({ id, personId: P0 + (id % PEOPLE), type: 'Viewed Property', occurred: '2026-11-30T10:00:00Z', property: { mlsNumber: 'M' + id, street: id + ' Test St' } })
  f.fetch = async (input) => {
    const u = new URL(String(input))
    if (u.hostname !== 'api.followupboss.com' || u.pathname !== '/v1/events') throw new Error('network blocked in test: ' + u.hostname)
    f.calls++
    const next = u.searchParams.get('next')
    if (f.failNext && next === f.failNext) { f.failNext = null; return json({ errorMessage: 'bad request' }, 400) }
    let slice, token = null
    if (shape === 'offset') {
      const off = next ? Number(next.slice(1)) : 0
      if (off >= cap) return json({ events: [], _metadata: { nextLink: null } })                 // FUB caps offsets
      if (off >= f.ids.length && pastEnd === '400') return json({ errorMessage: 'offset out of range' }, 400)
      slice = f.ids.slice(off, off + 100)
      if (off + 100 < f.ids.length) token = 'o' + (off + 100)
    } else {
      let below = f.ids
      if (next) {
        const [anchor, epoch] = next.slice(1).split('.').map(Number)
        if (epoch < f.epoch && staleTokens === 'empty') return json({ events: [], _metadata: { nextLink: null } })
        if (epoch < f.epoch && staleTokens === '400') return json({ errorMessage: 'invalid next token' }, 400)
        below = f.ids.filter(i => i < anchor)
      }
      slice = below.slice(0, 100)
      if (below.length > 100) token = `k${slice[slice.length - 1]}.${f.epoch}`
    }
    if (f.failAfter && next === f.failAfter) { f.failAfter = null; f.failNext = token }   // fail the page after this one
    return json({ events: slice.map(ev), _metadata: { nextLink: token ? `${BASE}&next=${token}` : null } })
  }
  return f
}

const FLOOR = 1000
const cursor = () => Number(db.getSetting('fub_last_event_id'))
const storedIds = () => new Set(db.all('SELECT fub_event_id id FROM fub_activity').map(r => Number(r.id)))
const missing = (f) => { const s = storedIds(); return f.ids.filter(i => i > FLOOR && !s.has(i)) }
const segs = () => JSON.parse(db.getSetting('fub_activity_scan') || '[]')
const alert = () => db.get("SELECT * FROM failed_jobs WHERE kind = 'sync' AND ref = 'fub_activity' AND state = 'open'")
function reset() {
  db.run('DELETE FROM fub_activity'); db.run("DELETE FROM failed_jobs WHERE kind = 'sync'")
  for (const [k, v] of [['fub_last_event_id', String(FLOOR)], ['fub_activity_scan', ''], ['fub_activity_stalled_runs', '0'], ['fub_activity_reached', '']]) db.setSetting(k, v)
}
// One scheduled run, then the invariant: every event that exists at or below the cursor is stored.
async function run(f) {
  globalThis.fetch = f.fetch
  await quiet(() => sched.syncFubActivityIncremental())
  const s = storedIds(), c = cursor()
  const skipped = f.ids.filter(i => i > FLOOR && i <= c && !s.has(i))
  assert.equal(skipped.length, 0, `cursor ${c} moved past ${skipped.length} events that were never stored (${skipped[skipped.length - 1]}..${skipped[0]})`)
}
async function runUntil(f, top, maxRuns) {
  for (let r = 1; r <= maxRuns; r++) { await run(f); if (cursor() === top) return r }
  return null
}

test('setup: linked clients', () => {
  withTransaction(() => { for (let p = P0; p < P0 + PEOPLE; p++) db.run("INSERT INTO clients (first_name, last_name, email, type, fub_person_id) VALUES ('Test', ?, ?, 'buyer', ?)", ['Account' + p, `test.account.${p}@example.invalid`, p]) })
})

// ------------------------------------------------------------------ S1 / F2a: an empty page
test('S1 token: an expired token answered with 200 + empty page is not the end of the feed', { timeout: 300_000 }, async () => {
  reset(); const f = feed('token', { staleTokens: 'empty' })
  f.add(range(1001, 9000))
  await run(f)                                        // 60 of 80 pages, checkpoint [3001, 9000]
  assert.deepEqual(segs().map(s => [s.low, s.high]), [[3001, 9000]])
  f.epoch++; f.add(range(9001, 9050))                 // the stored token expires
  const runs = await runUntil(f, 9050, 4)
  assert.ok(runs, `finished (cursor ${cursor()})`)
  assert.equal(missing(f).length, 0)
  assert.equal(alert() ?? null, null, 'a one-off expiry is not a stall')
})

test('S1 offset: a stored offset past the end of the feed (events deleted) returns an empty page; nothing is skipped', { timeout: 300_000 }, async () => {
  reset(); const f = feed('offset')
  f.add(range(1001, 9000))
  await run(f)
  assert.deepEqual(segs().map(s => [s.low, s.high]), [[3001, 9000]])
  f.del(range(4001, 7000))                            // 3,000 deleted above it: the stored offset is now past the end
  const runs = await runUntil(f, 9000, 4)
  assert.ok(runs, `finished (cursor ${cursor()})`)
  assert.equal(missing(f).length, 0)
})

test('S1 offset: FUB capping offsets (empty page for a next link) stops the scan and alerts; the cursor never jumps', { timeout: 300_000 }, async () => {
  reset(); const f = feed('offset', { cap: 5000 })
  f.add(range(1001, 9000))
  for (let r = 1; r <= 4; r++) await run(f)
  assert.equal(cursor(), FLOOR, 'events below the cap were never read, so the cursor stays')
  assert.ok(alert(), 'reported after 3 runs that got no closer to the cursor')
})

// ------------------------------------------------------------------ S2 / F2b: a 4xx
test('S2 token: an expired token answered with 400 is dropped, the range re-read, and the scan finishes', { timeout: 300_000 }, async () => {
  reset(); const f = feed('token', { staleTokens: '400' })
  f.add(range(1001, 9000))
  await run(f)
  f.epoch++; f.add(range(9001, 9010))
  const runs = await runUntil(f, 9010, 4)
  assert.ok(runs, `finished, not stuck on the dead link (cursor ${cursor()}, checkpoint ${JSON.stringify(segs())})`)
  assert.equal(missing(f).length, 0)
})

test('S2 offset: a stored offset answered with 400 is dropped, the range re-read, and the scan finishes', { timeout: 300_000 }, async () => {
  reset(); const f = feed('offset', { pastEnd: '400' })
  f.add(range(1001, 9000))
  await run(f)
  f.del(range(4001, 7000))
  const runs = await runUntil(f, 9000, 4)
  assert.ok(runs, `finished, not stuck on the dead link (cursor ${cursor()}, checkpoint ${JSON.stringify(segs())})`)
  assert.equal(missing(f).length, 0)
})

test('S2 token: tokens that expire before every run (backlog too big to re-read in one run) raise the stall alert', { timeout: 300_000 }, async () => {
  reset(); const f = feed('token', { staleTokens: '400' })
  f.add(range(1001, 9000))
  await run(f)
  for (let r = 0; r < 4; r++) { f.epoch++; f.add(range(20000 + r * 10, 20009 + r * 10)); await run(f) }
  assert.equal(cursor(), FLOOR, 'events 1001-3000 cannot be reached, so the cursor stays')
  assert.ok(Number(db.getSetting('fub_activity_stalled_runs')) >= 3, `stalled runs: ${db.getSetting('fub_activity_stalled_runs')}`)
  assert.ok(alert(), 'the stall is visible in failed_jobs, even though new events were processed every run')
})

// ------------------------------------------------------------------ S3 / F2c: deletions above
for (const shape of ['offset', 'token']) {
  test(`S3 ${shape}: 150 events deleted above the resume point are not a reason to skip any`, { timeout: 300_000 }, async () => {
    reset(); const f = feed(shape)
    f.add(range(1001, 9000))
    await run(f)
    f.del(range(5000, 5149))
    const runs = await runUntil(f, 9000, 4)
    assert.ok(runs, `finished (cursor ${cursor()})`)
    assert.deepEqual(missing(f), [], 'every remaining event was stored')
  })
}

// ------------------------------------------------------------------ kept behaviour
for (const shape of ['offset', 'token']) {
  test(`S5 ${shape}: a 400 on the page after a jump stops that run; the next run finishes`, { timeout: 300_000 }, async () => {
    reset(); const f = feed(shape)
    f.add(range(1001, 9000))
    await run(f)
    f.add(range(9001, 9100))
    f.failAfter = segs()[0].resume.split('next=')[1]   // the page the jump lands on; the one after it fails
    await run(f)
    assert.equal(f.failAfter, null, 'the jump was taken'); assert.equal(f.failNext, null, 'the failing link was requested')
    assert.equal(cursor(), FLOOR)
    const runs = await runUntil(f, 9100, 2)
    assert.ok(runs, `finished (cursor ${cursor()})`)
    assert.equal(missing(f).length, 0)
  })
}

test('offset catch-up after heavy arrivals: re-reading overlap pages is progress, not a stall', { timeout: 600_000 }, async () => {
  reset(); const f = feed('offset')
  f.add(range(1001, 9000))
  let top = 9000
  for (let r = 0; r < 5; r++) { await run(f); f.add(range(top + 1, top + 6500)); top += 6500 }
  const runs = await runUntil(f, top, 40)
  assert.ok(runs, `finished (cursor ${cursor()} of ${top})`)
  assert.equal(missing(f).length, 0)
  assert.equal(alert() ?? null, null, 'no false stall alert')
})

// ------------------------------------------------------------------ burst (second review, should-fix)
// More than a page of new events arriving BETWEEN two page requests shifts an offset feed: the
// second page then holds brand-new events above everything read so far. Treating them as part
// of the done range would mark the unread events between as done and move the cursor past them.
test('burst: >100 new events arriving mid-run never let the cursor skip them', { timeout: 300_000 }, async () => {
  reset(); const f = feed('offset')
  f.add(range(1001, 1300))
  const inner = f.fetch
  let calls = 0
  f.fetch = async (input) => {
    const r = await inner(input)
    if (++calls === 1) f.add(range(5001, 5150))       // 150 new events land right after the first page
    return r
  }
  await run(f)                                        // the invariant check inside run() is the test
  globalThis.fetch = inner
  const runs = await runUntil({ ...f, fetch: inner }, 5150, 4)
  assert.ok(runs, `finished (cursor ${cursor()})`)
  assert.equal(missing(f).length, 0)
})
