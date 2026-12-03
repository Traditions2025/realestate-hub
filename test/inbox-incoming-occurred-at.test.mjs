// POST /api/inbox/incoming STORES occurred_at AS ISO 8601 UTC (review finding F5, 2026-12-03)
//
// It stored the caller's occurred_at verbatim. A value that does not begin with a date
// ('Tue, 01 Dec 2026 15:00:00 GMT') sorts after every '2026-...' string, so it sat in the
// top 500 of its thread for ever. The route now normalises to toISOString() form, reads a
// zone-less 'YYYY-MM-DD HH:MM:SS' as UTC (as SQLite datetime() writes it), and rejects a
// value it cannot parse with 400 instead of storing it.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import db, { initDb } from '../server/database.js'

for (const k of ['ANTHROPIC_API_KEY', 'TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'SENDGRID_API_KEY', 'FUB_API_KEY'])
  delete process.env[k]

await initDb()
const inboxRouter = (await import('../server/routes/inbox.js')).default
const app = express()
app.use(express.json())
app.use('/api/inbox', inboxRouter)
let srv, base
before(async () => {
  srv = app.listen(0)
  await new Promise(r => srv.once('listening', r))
  base = `http://127.0.0.1:${srv.address().port}/api/inbox`
})
after(() => { try { srv.close() } catch {} })

const PHONE = '+13195550144'
const cid = db.run('INSERT INTO clients (first_name, last_name, type, phone) VALUES (?,?,?,?)', ['Incoming', 'Test Account', 'buyer', PHONE]).lastInsertRowid
let n = 0
const post = (occurred_at) => fetch(base + '/incoming', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ channel: 'text', from: PHONE, body: 'Test Account message', external_id: `test_incoming_${++n}`, occurred_at }),
})
const stored = (id) => db.get('SELECT occurred_at FROM communications WHERE id = ?', [id]).occurred_at

test('RFC 2822, ISO with offset and SQLite format are all stored as ISO UTC', async () => {
  for (const [input, want] of [
    ['Tue, 01 Dec 2026 15:00:00 GMT', '2026-12-01T15:00:00.000Z'],
    ['2026-12-01T09:00:00-06:00', '2026-12-01T15:00:00.000Z'],
    ['2026-12-01 15:00:00', '2026-12-01T15:00:00.000Z'],
    ['2026-12-01T15:00:00.000Z', '2026-12-01T15:00:00.000Z'],
  ]) {
    const r = await post(input)
    assert.equal(r.status, 201, input)
    assert.equal(stored((await r.json()).id), want, input)
  }
})

test('an unparseable occurred_at is rejected with 400 and nothing is stored', async () => {
  const before = db.get('SELECT COUNT(*) c FROM communications WHERE client_id = ?', [cid]).c
  for (const bad of ['yesterday-ish', '2026-00-10 00:00:00', '0000-00-00 00:00:00']) {
    const r = await post(bad)
    assert.equal(r.status, 400, bad)
  }
  assert.equal(db.get('SELECT COUNT(*) c FROM communications WHERE client_id = ?', [cid]).c, before)
})

test('no occurred_at still means now', async () => {
  const r = await post(undefined)
  assert.equal(r.status, 201)
  const at = stored((await r.json()).id)
  assert.match(at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.ok(Math.abs(Date.parse(at) - Date.now()) < 60000)
})
