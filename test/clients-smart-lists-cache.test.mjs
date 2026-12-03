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

test('the badge counts never read the messages table on a page open (the 20-minute freeze, 2026-12-03)', async () => {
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
})

test('an old cached Clients page asking for a slow list by name is refused, not run (Release 1.1)', async () => {
  const seen = []
  const orig = db.get, origAll = db.all
  db.get = (sql, p) => { seen.push(sql); return orig(sql, p) }
  db.all = (sql, p) => { seen.push(sql); return origAll(sql, p) }
  let slow, slowIds, fast
  try {
    slow = await get('/?smart=responded_email')
    slowIds = await get('/ids?smart=cx_no_response')
    fast = await get('/?smart=home_value_requested')
  } finally { db.get = orig; db.all = origAll }
  assert.equal(slow.status, 409)
  assert.equal(slowIds.status, 409)
  assert.equal(seen.filter(q => /communications co/i.test(q)).length, 0, 'no list query may read messages')
  assert.equal(fast.status, 200, 'the fast lists still answer')
  assert.ok(Array.isArray(fast.body))
})
