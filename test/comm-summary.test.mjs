// Per-lead message summary (Release 1.3). The eight message-based smart lists must pick exactly
// the same leads from comm_summary as from the messages table, and the summary must stay equal
// to a full recount through new, moved and deleted messages and a first fill from scratch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import db, { initDb } from '../server/database.js'

await initDb()
const cs = await import('../server/comm-summary.js')
const { SMART_LIST_SQL_SUMMARY: SUM, SMART_LIST_SQL_MESSAGES: MSG, SMART_LIST_SQL } = await import('../server/routes/clients.js')

const lead = (f) => db.run(
  `INSERT INTO clients (first_name, last_name, type, status, tags, fsbo_status, fsbo_dom, last_email_clicked_at)
   VALUES ('Test', 'Account', 'buyer', ?, ?, ?, ?, ?)`,
  [f.status || 'new', JSON.stringify(f.tags || []), f.fsbo || null, f.dom || null, f.clicked || null]).lastInsertRowid
let ext = 0
const msg = (client_id, channel, direction, daysAgo, iso = false) => {
  const at = db.get(`SELECT ${iso ? "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)" : "datetime('now', ?)"} t`, [`-${daysAgo} days`]).t
  return db.run(`INSERT INTO communications (channel, direction, client_id, preview, external_id, occurred_at) VALUES (?, ?, ?, 'test', ?, ?)`,
    [channel, direction, client_id, 'cs-test-' + (++ext), at]).lastInsertRowid
}
const ids = sql => db.all(`SELECT id FROM clients WHERE merged_into IS NULL AND ${sql} ORDER BY id`).map(r => r.id)
const sameLists = (label) => {
  let nonEmpty = 0
  for (const k of Object.keys(SUM)) {
    const a = ids(MSG[k]), b = ids(SUM[k])
    assert.deepEqual(b, a, `${label}: ${k} must pick the same leads from the summary as from the messages`)
    if (a.length) nonEmpty++
  }
  return nonEmpty
}
// What the summary should hold: a full recount from the messages.
const recount = () => db.all(`SELECT client_id,
    SUM(channel='text' AND direction='incoming') text_in_n, SUM(channel='text' AND direction='outgoing') text_out_n,
    SUM(channel='email' AND direction='incoming') email_in_n, SUM(channel='email' AND direction='outgoing') email_out_n,
    MAX(CASE WHEN channel='text' AND direction='incoming' THEN occurred_at END) last_text_in,
    MAX(CASE WHEN channel='text' AND direction='outgoing' THEN occurred_at END) last_text_out,
    MAX(CASE WHEN channel='email' AND direction='incoming' THEN occurred_at END) last_email_in,
    MAX(CASE WHEN channel='email' AND direction='outgoing' THEN occurred_at END) last_email_out,
    MAX(CASE WHEN direction='incoming' THEN occurred_at END) last_in_any
  FROM communications WHERE client_id IS NOT NULL GROUP BY client_id ORDER BY client_id`)
const summary = () => db.all(`SELECT client_id, text_in_n, text_out_n, email_in_n, email_out_n,
    last_text_in, last_text_out, last_email_in, last_email_out, last_in_any
  FROM comm_summary ORDER BY client_id`)
const CE = ['MLS: Expired']

// A cast that exercises every list, both ways.
const L = {}
L.pastOld = lead({ status: 'closed' }); msg(L.pastOld, 'email', 'outgoing', 100)
L.pastNew = lead({ status: 'closed' }); msg(L.pastNew, 'email', 'outgoing', 10)
L.pastNone = lead({ status: 'closed' })
L.repliedEmail = lead({}); msg(L.repliedEmail, 'email', 'incoming', 40)
L.repliedText = lead({}); msg(L.repliedText, 'text', 'incoming', 2, true)
L.junkReplied = lead({ status: 'junk' }); msg(L.junkReplied, 'email', 'incoming', 1)
L.clickedQuiet = lead({ clicked: db.get("SELECT datetime('now','-2 days') t").t }); msg(L.clickedQuiet, 'text', 'incoming', 5)
L.clickedReplied = lead({ clicked: db.get("SELECT datetime('now','-2 days') t").t }); msg(L.clickedReplied, 'call', 'incoming', 1)
L.fsboNever = lead({ fsbo: 'Available', dom: '20' })
L.fsboOld = lead({ fsbo: 'Available', dom: '30' }); msg(L.fsboOld, 'text', 'outgoing', 20)
L.fsboRecent = lead({ fsbo: 'Available', dom: '25' }); msg(L.fsboRecent, 'text', 'outgoing', 3)
L.ceSilent = lead({ tags: CE }); msg(L.ceSilent, 'text', 'outgoing', 4)
L.ceAnswered = lead({ tags: CE }); msg(L.ceAnswered, 'text', 'incoming', 6)
L.nimBack = lead({ status: 'not_in_market' }); msg(L.nimBack, 'voicemail', 'incoming', 3)
L.nimQuiet = lead({ status: 'not_in_market' }); msg(L.nimQuiet, 'email', 'incoming', 60)
msg(null, 'text', 'incoming', 1)   // unmatched message: belongs to nobody

test('on a fresh database the summary is ready at once, and every new message is folded in', () => {
  assert.equal(cs.commSummaryReady(), true)
  assert.deepEqual(summary(), recount())
})

test('all 8 lists pick the same leads from the summary as from the messages', () => {
  assert.ok(sameLists('after inserts') >= 7, 'the cast must make (almost) every list non-empty')
  assert.deepEqual(ids(SUM.past_client_no_email), [L.pastOld, L.pastNone].sort((a, b) => a - b))
  assert.deepEqual(ids(SUM.fsbo_dom14_no_text_2w), [L.fsboNever, L.fsboOld])
})

test('messages moved to another lead (a merge) and deleted messages are corrected by the recompute', () => {
  db.run('UPDATE communications SET client_id = ? WHERE client_id = ?', [L.ceSilent, L.ceAnswered])  // ceSilent now has a reply
  db.run('DELETE FROM communications WHERE client_id = ?', [L.pastNew])                               // pastNew loses its email
  const stale = db.all('SELECT client_id FROM comm_summary WHERE stale = 1').map(r => r.client_id).sort((a, b) => a - b)
  assert.deepEqual(stale, [L.pastNew, L.ceSilent, L.ceAnswered].sort((a, b) => a - b))
  while (cs.recomputeStale(db, 2)) { /* small batches, as in production */ }
  assert.deepEqual(summary(), recount())
  assert.equal(db.get('SELECT COUNT(*) n FROM comm_summary WHERE stale = 1').n, 0)
  sameLists('after move + delete')
  assert.ok(!ids(SUM.cx_no_response).includes(L.ceSilent), 'a moved-in reply counts')
  assert.ok(ids(SUM.past_client_no_email).includes(L.pastNew), 'a deleted email no longer counts')
})

test('a first fill from scratch, with new messages arriving during it, counts every message exactly once', () => {
  // Start over as a production database would: triggers on, summary empty, fill target = max id.
  const target = db.get('SELECT MAX(id) m FROM communications').m
  db.run('DELETE FROM comm_summary')
  db.setSetting('comm_summary_target', String(target))
  db.setSetting('comm_summary_hwm', '0')
  db.setSetting('comm_summary_ready', '0')
  cs._setCommSummaryReadyForTest(false)
  // While not ready, the lists use the messages table (no wrong answers from a half-filled summary).
  assert.match(SMART_LIST_SQL.responded_text, /communications/)
  // New activity mid-fill: counted by the trigger, never again by the fill.
  let steps = 0
  msg(L.fsboNever, 'text', 'outgoing', 0)
  while (!cs.fillStep(db, 3).done) {
    if (++steps === 2) { msg(L.repliedEmail, 'email', 'incoming', 0); db.run('DELETE FROM communications WHERE client_id = ?', [L.nimQuiet]) }
    assert.ok(steps < 1000)
  }
  assert.equal(cs.commSummaryReady(), true)
  assert.equal(db.getSetting('comm_summary_ready'), '1')
  while (cs.recomputeStale(db)) { /* the delete during the fill */ }
  assert.deepEqual(summary(), recount())
  assert.doesNotMatch(SMART_LIST_SQL.responded_text, /communications/, 'ready: the lists read the summary')
  sameLists('after a fill from scratch')
})


test('the recompute waits for the first fill (a recount before it would be counted twice)', () => {
  cs._setCommSummaryReadyForTest(false)
  db.run("UPDATE comm_summary SET stale = 1 WHERE client_id = ?", [L.repliedText])
  assert.equal(cs.recomputeStale(db), 0)
  cs._setCommSummaryReadyForTest(true)
  assert.equal(cs.recomputeStale(db), 1)
})

// ---- Release 1.4: running totals by channel and direction ----
const totalsNow = () => db.all("SELECT channel, direction, n FROM comm_totals WHERE n <> 0 ORDER BY channel, direction")
const totalsRecount = () => db.all("SELECT COALESCE(channel,'') channel, COALESCE(direction,'') direction, COUNT(*) n FROM communications GROUP BY 1, 2 ORDER BY 1, 2")

test('message totals equal a full recount through new, re-typed and deleted messages', () => {
  assert.equal(cs.commTotalsReady(), true)
  assert.deepEqual(totalsNow(), totalsRecount())
  const id = msg(L.repliedText, 'text', 'incoming', 1)
  db.run("UPDATE communications SET channel = 'email' WHERE id = ?", [id])
  db.run("UPDATE communications SET status = 'read' WHERE id = ?", [id])        // not a re-type: no change
  db.run('DELETE FROM communications WHERE client_id = ?', [L.fsboOld])
  assert.deepEqual(totalsNow(), totalsRecount())
  assert.equal(cs.commTotal(db, 'email', 'incoming'), db.get("SELECT COUNT(*) n FROM communications WHERE channel='email' AND direction='incoming'").n)
})

test('a totals first fill from scratch, with deletes and re-types of not-yet-counted messages mid-fill, ends exact', () => {
  const target = db.get('SELECT MAX(id) m FROM communications').m
  db.run('DELETE FROM comm_totals')
  db.setSetting('comm_totals_target', String(target))
  db.setSetting('comm_totals_hwm', '0')
  db.setSetting('comm_totals_ready', '0')
  cs._setCommTotalsReadyForTest(false)
  assert.equal(cs.commTotal(db, 'text', 'outgoing'), null, 'not ready: callers fall back to counting')
  const late = db.all('SELECT id FROM communications ORDER BY id DESC LIMIT 4').map(r => r.id)   // the fill reaches these last
  let steps = 0
  while (!cs.fillTotalsStep(db, 2).done) {
    if (++steps === 1) {
      db.run('DELETE FROM communications WHERE id = ?', [late[0]])                       // not counted yet
      db.run("UPDATE communications SET direction = 'outgoing' WHERE id = ?", [late[1]])  // not counted yet
      db.run('DELETE FROM communications WHERE id = (SELECT MIN(id) FROM communications)')  // already counted
      msg(L.repliedEmail, 'email', 'outgoing', 0)                                         // new: trigger counts it
    }
    assert.ok(steps < 1000)
  }
  assert.equal(cs.commTotalsReady(), true)
  assert.deepEqual(totalsNow(), totalsRecount())
})
