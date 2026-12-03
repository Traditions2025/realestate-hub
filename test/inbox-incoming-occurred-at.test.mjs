// POST /api/inbox/incoming STORES occurred_at AS ISO 8601 UTC (review finding F5, 2026-12-03)
//
// It stored the caller's occurred_at verbatim. A value that does not begin with a date
// ('Tue, 01 Dec 2026 15:00:00 GMT') sorts after every '2026-...' string, so it sat in the
// top 500 of its thread for ever. The route now normalises to toISOString() form and reads
// a zone-less 'YYYY-MM-DD HH:MM:SS' as UTC (as SQLite datetime() writes it).
//
// Review of df9a8da (2026-12-03): it answered 400 and stored NOTHING for a value it could
// not parse, which drops a real message. Now: numeric epochs (s or ms, number or string)
// are accepted; an unreadable value stores the message at the current time and logs a
// warning naming the field only; and the zone-less ISO form '2026-12-01T15:00:00' is read
// as UTC exactly like '2026-12-01 15:00:00' (Date.parse alone reads it as server-local).
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import db, { initDb } from '../server/database.js'

for (const k of ['ANTHROPIC_API_KEY', 'TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'SENDGRID_API_KEY', 'FUB_API_KEY'])
  delete process.env[k]
// A non-UTC server zone, so "zone-less read as server-local" would show up on any machine.
process.env.TZ = 'America/Chicago'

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

test('an unreadable occurred_at still stores the message, at the current time, with a field-only warning', async () => {
  const warned = []
  const origWarn = console.warn
  console.warn = (...a) => { warned.push(a.join(' ')) }
  try {
    for (const bad of ['yesterday-ish', '2026-00-10 00:00:00', '0000-00-00 00:00:00', { nested: 1 }]) {
      const r = await post(bad)
      assert.equal(r.status, 201, JSON.stringify(bad))
      const at = stored((await r.json()).id)
      assert.match(at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, JSON.stringify(bad))
      assert.ok(Math.abs(Date.parse(at) - Date.now()) < 60000, `${JSON.stringify(bad)} stored at now, got ${at}`)
    }
  } finally { console.warn = origWarn }
  assert.equal(warned.length, 4, warned.join(' | '))
  for (const w of warned) {
    assert.match(w, /occurred_at/)
    assert.doesNotMatch(w, /Test Account message|yesterday-ish|0000-00-00|2026-00-10|nested/, 'the warning holds no message content or value')
  }
})

test('numeric epochs are accepted: seconds and milliseconds, as a number or a string', async () => {
  const want = '2026-12-01T15:00:00.000Z', ms = Date.parse(want)
  for (const input of [ms, ms / 1000, String(ms), String(ms / 1000)]) {
    const r = await post(input)
    assert.equal(r.status, 201, String(input))
    assert.equal(stored((await r.json()).id), want, `${typeof input} ${input}`)
  }
})

test('zone-less ISO and SQLite format are the same instant, read as UTC', async () => {
  const a = await (await post('2026-12-01T15:00:00')).json()
  const b = await (await post('2026-12-01 15:00:00')).json()
  assert.equal(stored(a.id), '2026-12-01T15:00:00.000Z')
  assert.equal(stored(b.id), '2026-12-01T15:00:00.000Z')
})

test('no occurred_at still means now', async () => {
  const r = await post(undefined)
  assert.equal(r.status, 201)
  const at = stored((await r.json()).id)
  assert.match(at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.ok(Math.abs(Date.parse(at) - Date.now()) < 60000)
})

test('a value that reads as a date outside 2000 .. now + 2 days is stored at the current time, with a warning', async () => {
  const warned = []
  const origWarn = console.warn
  console.warn = (...a) => { warned.push(a.join(' ')) }
  try {
    for (const bad of ['20261201150000', 99999999999, 1764601200123456, '20261201', '2026', 0, 100000000000, '2999-01-01T00:00:00Z', '1999-12-31T23:59:59Z']) {
      const r = await post(bad)
      assert.equal(r.status, 201, String(bad))
      const at = stored((await r.json()).id)
      assert.ok(Math.abs(Date.parse(at) - Date.now()) < 60000, `${JSON.stringify(bad)} must be stored at now, got ${at}`)
    }
  } finally { console.warn = origWarn }
  assert.equal(warned.length, 9, warned.join(' | '))
})
