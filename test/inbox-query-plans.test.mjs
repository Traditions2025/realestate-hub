// EVERY INBOX QUERY STAYS ON AN INDEX, WITH THE PLANNER PRODUCTION ACTUALLY HAS (2026-12-02)
//
// Production has no sqlite_stat1 (nothing runs ANALYZE), so the planner chooses indexes by
// fixed heuristics, and adding an index can make an unrelated query slower. That already
// happened twice here: with idx_comm_dir_time alone the unread counts moved off their
// index and went 0.1 ms -> 139 ms, and with both direction indexes the unread-only LIST
// walked every incoming row (59 ms; 155 ms in Sent) until it was steered back.
//
// This drives the REAL inbox router (list in every folder/filter, counts, all three thread
// endpoints), records every SQL statement it sends to `communications`, and checks the
// plan of each one. Without statistics the plan does not depend on row counts, so a small
// private database gives the same plans as production.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import db, { initDb } from '../server/database.js'

for (const k of ['ANTHROPIC_API_KEY', 'TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'SENDGRID_API_KEY', 'FUB_API_KEY'])
  delete process.env[k]

await initDb()
// Since Release 1.2 (2026-12-03) production runs ANALYZE at every boot, and on the 3 Dec backup
// copy with statistics every Inbox page answers in 0.06-0.2 s. A tiny test database WITH
// statistics would not plan like production, so these plan checks now pin the FALLBACK: the
// planner with no statistics (what production gets if ANALYZE ever fails at boot).
db.run('DELETE FROM sqlite_stat1'); db.run('ANALYZE sqlite_schema')
const inboxRouter = (await import('../server/routes/inbox.js')).default

const seen = new Map()   // sql -> params
for (const m of ['all', 'get']) {
  const orig = db[m]
  db[m] = (sql, params = []) => {
    if (/\bFROM communications\b/i.test(sql) && !/^\s*EXPLAIN\b/i.test(sql)) seen.set(sql, params)
    return orig(sql, params)
  }
}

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

const plan = (sql, params) => db.all('EXPLAIN QUERY PLAN ' + sql, params).map(r => r.detail)

test('fallback conditions: both inbox indexes exist and the planner has no statistics', () => {
  const idx = db.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='communications'").map(r => r.name)
  assert.ok(idx.includes('idx_comm_dir_time') && idx.includes('idx_comm_dir_status'), idx.join(', '))
  assert.equal(db.get('SELECT COUNT(*) n FROM sqlite_stat1').n, 0)
})

test('no inbox query full-scans communications', async () => {
  const cid = db.run('INSERT INTO clients (first_name, last_name, type, phone) VALUES (?,?,?,?)', ['Plan', 'Test Account', 'buyer', '+13195550190']).lastInsertRowid
  db.run(`INSERT INTO communications (channel, direction, client_id, preview, body, external_id, thread_key, status, conversation_sid, occurred_at)
          VALUES ('text','incoming',?, 'p','b','test_plan_1', ?, 'unread', 'CHtestplan', ?)`, [cid, `c${cid}_text`, new Date().toISOString()])
  // a group with no participant list that this lead is not matched to, so the sender query runs
  db.run(`INSERT INTO communications (channel, direction, client_id, from_addr, preview, body, external_id, thread_key, status, conversation_sid, occurred_at)
          VALUES ('text','incoming',NULL,'+13195550191','p','b','test_plan_2','grp_CHtestplan2','unread','CHtestplan2',?)`, [new Date().toISOString()])
  const paths = ['?folder=inbox', '?folder=inbox&unread=1', '?folder=inbox&channels=text', '?folder=inbox&unread=1&channels=text,email',
    '?folder=sent', '?folder=sent&unread=1', '?folder=closed', '?folder=closed&unread=1',
    '/counts', `/thread/${cid}`, '/unknown-thread?key=u_3195550190', '/group-thread?sid=CHtestplan']
  for (const p of paths) assert.equal((await fetch(base + (p.startsWith('?') ? '/' + p : p))).status, 200, p)
  assert.ok(seen.size >= 10, `recorded ${seen.size} statements`)
  const scans = []
  for (const [sql, params] of seen) {
    const steps = plan(sql, params)
    if (steps.some(s => /^SCAN communications\b/.test(s))) scans.push(`${sql.replace(/\s+/g, ' ').slice(0, 140)}  =>  ${steps.join(' | ')}`)
  }
  assert.deepEqual(scans, [])
})

test('group detection on a thread open: distinct groups from the covering index, one seek per group', () => {
  // Review of df9a8da: no dedicated index (its first build on a production-shaped copy
  // added an estimated 10-45 s to boot). The existing idx_comm_conversation does it.
  const det = [...seen.keys()].filter(s => /group_meta IS NOT NULL/.test(s) && /SELECT DISTINCT conversation_sid FROM communications WHERE conversation_sid > ''/.test(s))
  assert.equal(det.length, 1, 'the thread route sent the participant-list query')
  const p = plan(det[0], seen.get(det[0])).join(' | ')
  assert.match(p, /SEARCH communications USING COVERING INDEX idx_comm_conversation \(conversation_sid>\?\)/, p)
  assert.match(p, /CORRELATED SCALAR SUBQUERY[^|]*\| SEARCH m USING INDEX idx_comm_conversation \(conversation_sid=\?\)/, p)
  assert.doesNotMatch(p, /idx_comm_group_meta/, p)
  const own = [...seen.keys()].find(s => /DISTINCT conversation_sid/.test(s) && /client_id = \?/.test(s))
  assert.ok(own, 'the own-rows membership query was sent')
  assert.match(plan(own, seen.get(own)).join(' | '), /idx_comm_client \(client_id=\?\)/)
  const senders = [...seen.keys()].find(s => /SELECT DISTINCT conversation_sid, from_addr FROM communications WHERE conversation_sid IN/.test(s))
  assert.ok(senders, 'the sender query for groups without a participant list was sent')
  assert.match(plan(senders, seen.get(senders)).join(' | '), /SEARCH communications USING INDEX idx_comm_conversation \(conversation_sid=\?\)/)
})

test('the schema does not create idx_comm_group_meta (boot must not build a new index)', () => {
  assert.equal(db.get("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_comm_group_meta'"), null)
})

test('the unread counts use the covering (direction, status) index', () => {
  const unread = "SELECT COUNT(*) c FROM communications WHERE direction='incoming' AND status='unread'"
  assert.match(plan(unread, []).join(' | '), /COVERING INDEX idx_comm_dir_status/)
  const byChannel = "SELECT COUNT(*) n FROM communications WHERE direction='incoming' AND status='unread' AND channel=?"
  assert.match(plan(byChannel, ['text']).join(' | '), /idx_comm_dir_status/)
})

test('the unread-only list walks idx_comm_status in time order, not every incoming row', () => {
  const unreadList = [...seen.keys()].filter(s => /\+direction/.test(s))
  assert.ok(unreadList.length >= 3, 'the list route sent the unread variants')
  for (const sql of unreadList) {
    const p = plan(sql, seen.get(sql)).join(' | ')
    assert.match(p, /USING INDEX idx_comm_status \(status=\?\)/, p)
    assert.doesNotMatch(p, /TEMP B-TREE/, p)
  }
})

test('the ordinary inbox and sent lists walk idx_comm_dir_time with no sort step', () => {
  const lists = [...seen.keys()].filter(s => /ORDER BY occurred_at DESC LIMIT 1000/.test(s) && /\bdirection = '(incoming|outgoing)'/.test(s) && !/\+direction/.test(s))
  assert.ok(lists.length >= 3)
  for (const sql of lists) {
    const p = plan(sql, seen.get(sql)).join(' | ')
    assert.match(p, /idx_comm_dir_time/, p)
    assert.doesNotMatch(p, /TEMP B-TREE/, p)
  }
})
