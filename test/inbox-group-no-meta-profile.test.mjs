// A GROUP TEXT CREATED OUTSIDE THE HUB STILL SHOWS ON EVERY MEMBER'S PROFILE (review of
// df9a8da, 2026-12-03)
//
// Only the Hub's own group send row carries group_meta (the participant list). A group the
// Hub did not create has none: its rows come from the conversations webhook and
// healGroupThread, which set client_id from matchClient (ONE lead, or NULL when no lead
// matched yet) and from_addr from the sender's number. df9a8da found a lead's groups from
// group_meta and the lead's own client_id only, so two members lost groups they saw before:
//   B: a duplicate lead with the same phone as the lead the reply was matched to;
//   C: a lead created after their reply arrived (the row has client_id NULL).
// D (a phoneless participant of a Hub group, found by client_id in group_meta) was missing
// before df9a8da and must stay fixed.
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

const lead = (first, phone) => db.run('INSERT INTO clients (first_name, last_name, type, phone) VALUES (?,?,?,?)', [first, 'Test Account', 'buyer', phone]).lastInsertRowid
let seq = 0
const row = (client_id, from_addr, sid, body, group_meta = null, direction = 'incoming') => db.run(
  `INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, conversation_sid, group_meta, occurred_at)
   VALUES ('text',?,?,?,?,'',?,?,?,?,'read',?,?,?)`,
  [direction, client_id, 'Test Account', from_addr, body, body, 'test_nometa_' + (++seq), 'grp_' + sid, sid, group_meta,
    new Date(Date.parse('2026-11-30T12:00:00Z') + seq * 60000).toISOString()])
const groupBodies = async (cid) => {
  const r = await fetch(`${base}/thread/${cid}`)
  assert.equal(r.status, 200)
  return (await r.json()).filter(m => m.conversation_sid).map(m => m.body)
}

// Duplicate leads share a phone (stored in two formats); the webhook matched the reply to A.
const A = lead('DupA', '+13195550301'), B = lead('DupB', '(319) 555-0301')
row(A, '+13195550301', 'CHtestnometa1', 'group reply by the shared-phone lead')
row(null, '+13195550309', 'CHtestnometa1', 'another member of the same group')
// The reply arrived before the lead existed (client_id NULL); the lead was created later.
row(null, '+13195550302', 'CHtestnometa2', 'group reply before the lead existed')
const C = lead('Later', '319-555-0302')
// A Hub-created group (group_meta on the send row): D is a phoneless participant.
const D = lead('Phoneless', null)
row(null, '', 'CHtestmeta3', 'hub group send', JSON.stringify({ participants: [{ phone: '+13195550399', client_id: D }, { phone: '+13195550398' }] }), 'outgoing')
// Not a member of any of these groups.
const E = lead('Outsider', '+13195550388')

test('A: the lead the group reply was matched to sees the group', async () => {
  assert.deepEqual(await groupBodies(A), ['group reply by the shared-phone lead', 'another member of the same group'])
})

test('B: a duplicate lead with the same phone sees the same group (shown before df9a8da)', async () => {
  assert.deepEqual(await groupBodies(B), ['group reply by the shared-phone lead', 'another member of the same group'])
})

test('C: a lead created after their group reply arrived sees the group (shown before df9a8da)', async () => {
  assert.deepEqual(await groupBodies(C), ['group reply before the lead existed'])
})

test('D: a phoneless participant of a Hub-created group still sees it (fixed in df9a8da)', async () => {
  assert.deepEqual(await groupBodies(D), ['hub group send'])
})

test('a lead in none of the groups sees none of them', async () => {
  assert.deepEqual(await groupBodies(E), [])
})

test('the sender match reads only the groups that have no participant list', async () => {
  const seen = []
  const orig = db.all
  db.all = (sql, p = []) => { if (/from_addr FROM communications/.test(sql)) seen.push(p); return orig(sql, p) }
  try { await groupBodies(B) } finally { db.all = orig }
  assert.equal(seen.length, 1, 'one sender query')
  assert.ok(!seen[0].includes('CHtestmeta3'), 'the Hub group (it has group_meta) is not re-read')
  assert.ok(seen[0].includes('CHtestnometa2'), 'a group without group_meta is')
})
