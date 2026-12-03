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

test('production conditions: both inbox indexes exist and there is no sqlite_stat1', () => {
  const idx = db.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='communications'").map(r => r.name)
  assert.ok(idx.includes('idx_comm_dir_time') && idx.includes('idx_comm_dir_status'), idx.join(', '))
  assert.equal(db.get("SELECT name FROM sqlite_master WHERE name='sqlite_stat1'"), null)
})

test('no inbox query full-scans communications', async () => {
  const cid = db.run('INSERT INTO clients (first_name, last_name, type, phone) VALUES (?,?,?,?)', ['Plan', 'Test Account', 'buyer', '+13195550190']).lastInsertRowid
  db.run(`INSERT INTO communications (channel, direction, client_id, preview, body, external_id, thread_key, status, conversation_sid, occurred_at)
          VALUES ('text','incoming',?, 'p','b','test_plan_1', ?, 'unread', 'CHtestplan', ?)`, [cid, `c${cid}_text`, new Date().toISOString()])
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

test('group detection on a thread open reads one index entry per group, not every group message', () => {
  const det = [...seen.keys()].filter(s => /group_meta IS NOT NULL/.test(s) && /conversation_sid > ''/.test(s) && !/LIMIT/.test(s))
  assert.ok(det.length >= 1, 'the thread route sent the participant-list query')
  for (const sql of det) assert.match(plan(sql, seen.get(sql)).join(' | '), /COVERING INDEX idx_comm_group_meta/)
  const own = [...seen.keys()].find(s => /DISTINCT conversation_sid/.test(s) && /client_id = \?/.test(s))
  assert.ok(own, 'the own-rows membership query was sent')
  assert.match(plan(own, seen.get(own)).join(' | '), /idx_comm_client \(client_id=\?\)/)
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
