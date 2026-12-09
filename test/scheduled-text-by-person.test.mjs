// A text a PERSON scheduled must go out even when the lead is in human takeover
// (John, 2026-12-09: Sara Mosher). Automated scheduled texts keep the old guard,
// and every text keeps the opt-out / Do Not Contact checks.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'

const DIR = join(os.tmpdir(), 'hubschedp_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR

const { default: db, initDb } = await import('../server/database.js')
await initDb()

const real = await import('../server/twilio.js')
const sent = []
mock.module('../server/twilio.js', {
  exports: { ...real, sendSms: async (to, body) => { sent.push({ to, body }); return { sid: 'SMtest' + sent.length, status: 'queued', from: '+13193431562' } } },
})
const { sendScheduledRow, isPersonScheduled } = await import('../server/scheduled-texts.js')

let seq = 0
function lead({ status = 'prime', aiState = 'HUMAN_TAKEOVER' } = {}) {
  const id = 950000 + (++seq)
  db.run('INSERT INTO clients (id, first_name, last_name, phone, status, type) VALUES (?,?,?,?,?,?)',
    [id, 'Test', 'Account ' + seq, '(319) 555-01' + String(10 + seq), status, 'seller'])
  if (aiState) db.run('INSERT INTO ai_lead_state (client_id, ai_state, ai_state_changed_at, updated_at) VALUES (?,?,?,?)',
    [id, aiState, new Date().toISOString(), new Date().toISOString()])
  return id
}
function queue(cid, createdBy) {
  const r = db.run("INSERT INTO scheduled_texts (client_id, phone, body, send_at, status, created_by) VALUES (?,?,?,?,'scheduled',?)",
    [cid, '(319) 555-0100', 'Hi there, checking in.', new Date(Date.now() - 60000).toISOString(), createdBy])
  return db.get('SELECT * FROM scheduled_texts WHERE id=?', [r.lastInsertRowid])
}
const statusOf = (id) => db.get('SELECT status, error FROM scheduled_texts WHERE id=?', [id])

test('who scheduled it: people vs automations', () => {
  assert.equal(isPersonScheduled({ created_by: 'John' }), true)
  assert.equal(isPersonScheduled({ created_by: 'Matt Smith' }), true)
  for (const k of ['home_value_intake', 'cx_connect', 'fsbo_offmarket', null, '']) assert.equal(isPersonScheduled({ created_by: k }), false, String(k))
})

test('Sara case: a text John scheduled sends while the lead is in human takeover', async () => {
  const cid = lead({ aiState: 'HUMAN_TAKEOVER' })
  const s = queue(cid, 'John')
  const n = sent.length
  const r = await sendScheduledRow(s)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(sent.length, n + 1)
  assert.equal(statusOf(s.id).status, 'sent')
})

test('an AUTOMATED scheduled text is still held back in human takeover', async () => {
  const cid = lead({ aiState: 'HUMAN_TAKEOVER' })
  const s = queue(cid, 'home_value_intake')
  const n = sent.length
  const r = await sendScheduledRow(s)
  assert.equal(r.ok, false)
  assert.equal(sent.length, n)
  assert.equal(statusOf(s.id).status, 'canceled')
})

test('a person-scheduled text still respects Do Not Contact', async () => {
  const cid = lead({ status: 'donotcontact' })
  const s = queue(cid, 'John')
  const n = sent.length
  await sendScheduledRow(s)
  assert.equal(sent.length, n)
  assert.equal(statusOf(s.id).status, 'canceled')
})

test('a person-scheduled text stands the AI down, like a text sent by hand', async () => {
  const cid = lead({ aiState: 'AI_ACTIVE' })
  db.run("INSERT INTO ai_scheduled_actions (client_id, action_type, state, execute_at, created_at) VALUES (?, 'AI_FOLLOWUP', 'pending', ?, ?)",
    [cid, new Date(Date.now() + 86400000).toISOString(), new Date().toISOString()])
  const s = queue(cid, 'John')
  const r = await sendScheduledRow(s)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(db.get('SELECT ai_state FROM ai_lead_state WHERE client_id=?', [cid]).ai_state, 'HUMAN_TAKEOVER')
  assert.equal(db.get("SELECT COUNT(*) n FROM ai_scheduled_actions WHERE client_id=? AND state='pending'", [cid]).n, 0)
})
