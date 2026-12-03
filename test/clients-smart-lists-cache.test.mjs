// The 33 smart-list BADGE counts are cached for 2 minutes (re-landed from 3d7f1dc).
// Each badge is a COUNT(*) over every lead, and the whole set ran on every mount of the
// Clients tab. A repeat visit within the TTL must not run them again; ?timing=1 (the
// diagnostic) must always measure real work; the cached answer must equal a fresh one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import db, { initDb } from '../server/database.js'

await initDb()
db.run("INSERT INTO clients (first_name, last_name, type, status, tags) VALUES ('Test', 'Account', 'buyer', 'closed', '[]')")
const mod = await import('../server/routes/clients.js')
const cs = await import('../server/comm-summary.js')
const app = express()
app.use('/api/clients', mod.default)
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
const agent = new http.Agent({ keepAlive: true })
test.after(() => { agent.destroy(); server.close() })
const get = (path) => new Promise((resolve, reject) => {
  http.get(`http://127.0.0.1:${server.address().port}/api/clients${path}`, { agent }, r => {
    let t = ''; r.setEncoding('utf8'); r.on('data', d => { t += d })
    r.on('end', () => resolve({ status: r.statusCode, cache: r.headers['x-cache'], body: JSON.parse(t) }))
  }).on('error', reject)
})
const countQueries = async (fn) => {
  let n = 0
  const orig = db.get
  db.get = (sql, p) => { if (/SELECT COUNT\(\*\) n FROM clients/.test(sql)) n++; return orig(sql, p) }
  try { await fn() } finally { db.get = orig }
  return n
}

test('the first call computes every badge; a repeat within 2 minutes runs no counts', async () => {
  let first, second
  const n1 = await countQueries(async () => { first = await get('/smart-lists') })
  assert.equal(n1, Object.keys(mod.SMART_LIST_SQL).length - mod.HEAVY_SMART_LISTS().length, 'one COUNT per light smart list')
  assert.equal(first.cache, 'miss')
  const n2 = await countQueries(async () => { second = await get('/smart-lists') })
  assert.equal(n2, 0, 'a cached repeat runs no COUNT queries')
  assert.equal(second.cache, 'hit')
  assert.deepEqual(second.body, first.body)
  assert.equal(first.body.past_clients_due, 0)
})

test('?timing=1 always measures real work', async () => {
  const n = await countQueries(async () => {
    const r = await get('/smart-lists?timing=1')
    assert.ok(r.body.counts && r.body.ms, 'the diagnostic shape')
    assert.equal(r.cache, undefined)
  })
  assert.equal(n, Object.keys(mod.SMART_LIST_SQL).length - mod.HEAVY_SMART_LISTS().length)
})

test('while the summary is still filling, the 8 message-based badges are skipped, not counted (2026-12-03)', async () => {
  cs._setCommSummaryReadyForTest(false)
  const heavy = mod.HEAVY_SMART_LISTS()
  assert.deepEqual([...heavy].sort(), ['cx_no_response', 'email_clicked_no_reply', 'fsbo_dom14_no_text_2w', 'fsbo_dom14_untexted',
    'nim_possible_return', 'past_client_no_email', 'responded_email', 'responded_text'])
  const seen = []
  const orig = db.get
  db.get = (sql, p) => { seen.push(sql); return orig(sql, p) }
  let r
  try { r = await get('/smart-lists?timing=1') } finally { db.get = orig }
  assert.equal(seen.filter(q => /communications/i.test(q)).length, 0, 'no badge count may touch communications')
  for (const k of heavy) assert.ok(!(k in r.body.counts), `${k} must have no badge number (the page shows a dot)`)
  const all = await get('/smart-lists?heavy=1')
  for (const k of heavy) assert.ok(k in all.body, `?heavy=1 still counts ${k}`)
  cs._setCommSummaryReadyForTest(true)
})

test('once the summary is ready, NO smart list reads the messages table and all 33 badges are counted (Release 1.3)', async () => {
  cs._setCommSummaryReadyForTest(true)
  assert.deepEqual(mod.HEAVY_SMART_LISTS(), [])
  const seen = []
  const orig = db.get
  db.get = (sql, p) => { seen.push(sql); return orig(sql, p) }
  let r
  try { r = await get('/smart-lists?timing=1') } finally { db.get = orig }
  assert.equal(seen.filter(q => /communications/i.test(q)).length, 0, 'no badge count may touch communications')
  assert.equal(Object.keys(r.body.counts).length, Object.keys(mod.SMART_LIST_SQL).length, 'every badge has a number')
})

test('every smart list opens when clicked again, the 8 message-based ones included (Release 1.2)', async () => {
  for (const k of ['responded_email', 'cx_no_response', 'home_value_requested']) {
    const r = await get(`/?smart=${k}`)
    assert.equal(r.status, 200, k)
    assert.ok(Array.isArray(r.body), k)
  }
  assert.equal((await get('/ids?smart=cx_no_response')).status, 200)
})

test('the database has planner statistics after startup, so per-lead message lookups use idx_comm_client (Release 1.2)', () => {
  assert.equal(db.get("SELECT COUNT(*) n FROM sqlite_master WHERE name='sqlite_stat1'").n, 1, 'ANALYZE ran in initDb')
  const idx = db.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='communications'").map(r => r.name)
  for (const n of ['idx_comm_client', 'idx_comm_dir_time', 'idx_comm_dir_status']) assert.ok(idx.includes(n), `${n} is declared, as in production`)
})
