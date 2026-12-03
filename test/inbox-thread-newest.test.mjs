// AN OPEN CONVERSATION MUST SHOW THE NEWEST MESSAGES (owner checklist: "Inbox displays
// latest messages correctly", 2026-12-02)
//
// Every thread endpoint in routes/inbox.js was `ORDER BY occurred_at ASC LIMIT 500` (the
// group detection pass `ASC LIMIT 1000`). For any conversation longer than the limit that
// returns the START of the history and silently drops everything recent. A fix for one of
// the three locations (eb11626) was reverted during an unrelated incident; this file
// covers all of them so a revert of any one fails the suite.
//
// It also covers the second half of the defect: communications.occurred_at is stored in
// two formats. Almost every writer stores `new Date().toISOString()`
// ('2026-12-01T15:00:00.000Z'), but POST /api/email/backfill-thread-log copies
// email_log.sent_at, which defaults to SQLite datetime('now') ('2026-12-01 15:00:00').
// As strings, 'T' sorts after ' ', so within one day every ISO row sorts after every
// space-format row regardless of the actual time. A fix that only flips ASC to DESC still
// shows that day out of order and can cut the truly-newest row at the limit.
//
// Runs the REAL inbox router on a bare Express app against this file's private database.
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

const LIMIT = 500
const HOUR = 3600000
// The true instant a stored occurred_at denotes. Space-format values come from SQLite
// datetime('now'), which is UTC.
const toMs = (s) => Date.parse(/^\d{4}-\d{2}-\d{2} \d/.test(String(s)) ? String(s).replace(' ', 'T') + 'Z' : String(s))
const getJson = async (path) => { const r = await fetch(base + path); assert.equal(r.status, 200, path); return r.json() }

function newClient(first, phone = null) {
  return db.run('INSERT INTO clients (first_name, last_name, type, phone) VALUES (?,?,?,?)', [first, 'Test Account', 'buyer', phone]).lastInsertRowid
}
let extSeq = 0
function insertComms(rows) {
  db.run('BEGIN')
  try {
    for (const r of rows) {
      db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body,
                external_id, thread_key, status, conversation_sid, group_meta, occurred_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [r.channel || 'text', r.direction || 'incoming', r.client_id ?? null, 'Test Account', r.from_addr || '', r.to_addr || '',
          r.body, r.body, `test_thread_${++extSeq}`, r.thread_key || null, 'read', r.conversation_sid || null,
          r.group_meta || null, r.occurred_at])
    }
    db.run('COMMIT')
  } catch (e) { db.run('ROLLBACK'); throw e }
}

// n messages, one every 7 hours ending at `end`: ~6 months for 600 messages.
function history(n, end, extra) {
  const rows = []
  for (let i = n - 1; i >= 0; i--) {
    const at = new Date(end - i * 7 * HOUR).toISOString()
    rows.push({ ...extra, body: `msg ${n - 1 - i} @ ${at}`, occurred_at: at, direction: i % 2 ? 'incoming' : 'outgoing' })
  }
  return rows
}

// The contract every thread endpoint must keep: the newest LIMIT messages, oldest first.
function assertNewestAscending(got, seeded, label) {
  const expected = [...seeded].sort((a, b) => toMs(a.occurred_at) - toMs(b.occurred_at)).slice(-LIMIT)
  const newest = expected[expected.length - 1]
  const cutoff = toMs(expected[0].occurred_at)
  assert.equal(got.length, Math.min(LIMIT, seeded.length), `${label}: returns ${LIMIT} messages`)
  assert.ok(got.some(m => m.body === newest.body),
    `${label}: the newest message (${newest.occurred_at}) is missing; the response ends at ${got[got.length - 1]?.occurred_at}`)
  const tooOld = got.filter(m => toMs(m.occurred_at) < cutoff)
  assert.equal(tooOld.length, 0,
    `${label}: ${tooOld.length} message(s) older than the ${LIMIT}th-newest, e.g. ${tooOld[0]?.occurred_at}`)
  for (let i = 1; i < got.length; i++) {
    assert.ok(toMs(got[i - 1].occurred_at) <= toMs(got[i].occurred_at),
      `${label}: not ascending at ${i}: ${got[i - 1].occurred_at} then ${got[i].occurred_at}`)
  }
  assert.equal(got[got.length - 1].body, newest.body, `${label}: the last message is the newest`)
}

const END = Date.parse('2026-11-30T18:00:00.000Z')

test('GET /thread/:clientId returns the newest 500, oldest first, for a 650-message history', async () => {
  const cid = newClient('Long')
  const seeded = history(650, END, { client_id: cid, thread_key: `c${cid}_text` })
  insertComms(seeded)
  assertNewestAscending(await getJson(`/thread/${cid}`), seeded, 'client thread')
})

test('GET /unknown-thread returns the newest 500, oldest first', async () => {
  const key = 'u_3195550101'
  const seeded = history(620, END, { client_id: null, thread_key: key, from_addr: '+13195550101' })
  insertComms(seeded)
  assertNewestAscending(await getJson(`/unknown-thread?key=${key}`), seeded, 'unknown thread')
})

test('GET /group-thread returns the newest 500, oldest first', async () => {
  const sid = 'CHtestgroupnewest0000000000000001'
  const seeded = history(610, END, { client_id: null, conversation_sid: sid, thread_key: 'grp_' + sid })
  insertComms(seeded)
  assertNewestAscending(await getJson(`/group-thread?sid=${sid}`), seeded, 'group thread')
})

test('mixed occurred_at formats: a later space-format row is ordered by time, not by the T', async () => {
  // Same UTC day: an ISO row at 08:00 and a backfilled (datetime('now') format) row at
  // 20:00. As strings the 08:00 row sorts AFTER the 20:00 one.
  const cid = newClient('Mixed')
  const seeded = history(20, Date.parse('2026-11-29T12:00:00.000Z'), { client_id: cid })
  seeded.push({ client_id: cid, body: 'iso 08:00', occurred_at: '2026-11-30T08:00:00.000Z', direction: 'incoming' })
  seeded.push({ client_id: cid, body: 'space 20:00 (newest)', occurred_at: '2026-11-30 20:00:00', channel: 'email', direction: 'outgoing' })
  insertComms(seeded)
  const got = await getJson(`/thread/${cid}`)
  assert.deepEqual(got.slice(-2).map(m => m.body), ['iso 08:00', 'space 20:00 (newest)'],
    'the 20:00 message must come after the 08:00 one')
  assertNewestAscending(got, seeded, 'mixed-format thread')
})

test('mixed occurred_at formats: the 500 cut keeps the truly-newer space-format row', async () => {
  // 499 newer ISO rows, then on the boundary day an ISO row at 01:00 and a space-format
  // row at 23:00. The true newest 500 include the 23:00 row and NOT the 01:00 one; string
  // order picks the opposite.
  const cid = newClient('Boundary')
  const seeded = history(499, END, { client_id: cid })
  const firstDay = new Date(toMs(seeded[0].occurred_at) - 2 * 24 * HOUR).toISOString().slice(0, 10)
  seeded.push({ client_id: cid, body: 'boundary iso 01:00', occurred_at: `${firstDay}T01:00:00.000Z` })
  seeded.push({ client_id: cid, body: 'boundary space 23:00', occurred_at: `${firstDay} 23:00:00`, channel: 'email', direction: 'outgoing' })
  insertComms(seeded)
  const got = await getJson(`/thread/${cid}`)
  const bodies = new Set(got.map(m => m.body))
  assert.ok(bodies.has('boundary space 23:00'), 'the truly-newer 23:00 row is inside the newest 500')
  assert.ok(!bodies.has('boundary iso 01:00'), 'the truly-older 01:00 row is the one cut')
  assertNewestAscending(got, seeded, 'boundary thread')
})

test('a lead in a RECENT group text sees it on their thread, even with >1000 older group messages', async () => {
  // The profile merges in every group conversation the lead belongs to. Detection used to
  // read only the OLDEST 1000 group messages in the whole database, so once the team had
  // sent more than that, any newer group was invisible on the lead's profile.
  const phone = '+13195550177'
  const cid = newClient('Grouped', phone)
  insertComms(history(1100, Date.parse('2026-09-01T12:00:00.000Z'),
    { client_id: null, conversation_sid: 'CHtestoldergroups000000000000000', thread_key: 'grp_old' }))
  const sid = 'CHtestrecentgroup0000000000000002'
  const meta = JSON.stringify({ participants: [{ phone, client_id: cid, name: 'Grouped Test Account' }, { phone: '+13195550178' }] })
  insertComms([
    { client_id: null, conversation_sid: sid, thread_key: 'grp_' + sid, direction: 'outgoing', group_meta: meta,
      body: 'recent group send', occurred_at: '2026-11-28T15:00:00.000Z' },
    { client_id: null, conversation_sid: sid, thread_key: 'grp_' + sid, direction: 'incoming', from_addr: '+13195550178',
      body: 'recent group reply', occurred_at: '2026-11-28T16:00:00.000Z' },
  ])
  insertComms([{ client_id: cid, body: 'own text', occurred_at: '2026-11-27T10:00:00.000Z' }])
  const got = await getJson(`/thread/${cid}`)
  assert.deepEqual(got.map(m => m.body), ['own text', 'recent group send', 'recent group reply'],
    'the lead\'s own message and their recent group conversation, in time order')
})

// ---- Review findings on 1bf5494 (2026-12-03) ----

test('F1: a date-shaped but impossible occurred_at at the cut does not 500 any thread endpoint', async () => {
  // '0000-00-00 00:00:00' / '2026-00-10 00:00:00' match ^\d{4}-\d{2}-\d{2} but Date.parse
  // gives NaN, and building the window bound from it threw: profile history went blank.
  for (const bad of ['0000-00-00 00:00:00', '2026-00-10 00:00:00']) {
    const cid = newClient('BadDate')
    const key = 'u_bad' + cid, sid = 'CHtestbaddate' + cid
    const rows = []
    for (let i = 0; i < 499; i++) {
      const at = new Date(END - i * HOUR).toISOString()
      rows.push({ client_id: cid, body: 'c' + i, occurred_at: at },
        { client_id: null, thread_key: key, body: 'u' + i, occurred_at: at },
        { client_id: null, conversation_sid: sid, thread_key: 'grp_' + sid, body: 'g' + i, occurred_at: at })
    }
    for (let i = 0; i < 2; i++) rows.push({ client_id: cid, body: 'cbad', occurred_at: bad },
      { client_id: null, thread_key: key, body: 'ubad', occurred_at: bad },
      { client_id: null, conversation_sid: sid, thread_key: 'grp_' + sid, body: 'gbad', occurred_at: bad })
    insertComms(rows)
    for (const [path, first] of [[`/thread/${cid}`, 'c0'], [`/unknown-thread?key=${key}`, 'u0'], [`/group-thread?sid=${sid}`, 'g0']]) {
      const r = await fetch(base + path)
      assert.equal(r.status, 200, `${bad} ${path}: ${r.status} ${r.status !== 200 ? (await r.text()).slice(0, 120) : ''}`)
      const got = await r.json()
      assert.equal(got.length, LIMIT, `${bad} ${path}`)
      assert.equal(got[got.length - 1].body, first, `${bad} ${path}: newest valid message last`)
    }
  }
})

test('F4: 600 messages with one identical timestamp keep the newest-inserted 500', async () => {
  const cid = newClient('Ties')
  const at = '2026-11-30T12:00:00.000Z'
  insertComms(Array.from({ length: 600 }, (_, i) => ({ client_id: cid, body: 'T' + i, occurred_at: at })))
  const got = await getJson(`/thread/${cid}`)
  const n = got.map(m => Number(m.body.slice(1)))
  assert.equal(got.length, LIMIT)
  assert.equal(Math.min(...n), 100, 'T0..T99 are the ones cut')
  assert.equal(n[n.length - 1], 599, 'the last-inserted row is present and last')
  assert.deepEqual(n, [...n].sort((a, b) => a - b), 'ties stay in insertion order')
})

test('F2: opening a thread reads a bounded number of rows, however much group history exists', async () => {
  // Detection used to read every group row in the table on every thread open (2 ms per
  // 1,000 rows, blocking). By now this database holds 2,300+ group rows from earlier tests.
  const phone = '+13195550199'
  const cid = newClient('Bounded', phone)
  // member by phone only, written differently in the group's participant list
  const sidA = 'CHtestboundedphone00000000000001'
  insertComms([
    { client_id: null, conversation_sid: sidA, thread_key: 'grp_' + sidA, direction: 'outgoing', body: 'phone-group send',
      group_meta: JSON.stringify({ participants: [{ phone: '(319) 555-0199' }, { phone: '+13195550100' }] }), occurred_at: '2026-11-29T10:00:00.000Z' },
    { client_id: null, conversation_sid: sidA, thread_key: 'grp_' + sidA, from_addr: '+13195550100', body: 'phone-group reply', occurred_at: '2026-11-29T11:00:00.000Z' },
  ])
  // member because one of the group's inbound rows was matched to this lead (no metadata)
  const sidB = 'CHtestboundedclient0000000000001'
  insertComms([
    { client_id: cid, conversation_sid: sidB, thread_key: 'grp_' + sidB, from_addr: phone, body: 'matched group reply', occurred_at: '2026-11-29T12:00:00.000Z' },
    { client_id: null, conversation_sid: sidB, thread_key: 'grp_' + sidB, from_addr: '+13195550101', body: 'other member reply', occurred_at: '2026-11-29T13:00:00.000Z' },
  ])
  const groupRows = db.get("SELECT COUNT(*) n FROM communications WHERE conversation_sid > ''").n
  assert.ok(groupRows > 2000, `fixture has ${groupRows} group rows`)
  let read = 0
  const orig = db.all
  db.all = (sql, p = []) => { const r = orig(sql, p); if (/FROM communications/.test(sql)) read += r.length; return r }
  let got
  try { got = await getJson(`/thread/${cid}`) } finally { db.all = orig }
  assert.deepEqual(got.map(m => m.body), ['phone-group send', 'phone-group reply', 'matched group reply', 'other member reply'])
  assert.ok(read < 40, `read ${read} communications rows to open a 4-message thread (group rows in table: ${groupRows})`)
})
