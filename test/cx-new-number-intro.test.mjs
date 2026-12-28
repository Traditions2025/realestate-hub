// A follow-up only goes to a number that got the intro (John, 2026-12-09: Heidi Martin).
// If the lead's current number never received a campaign text, the next send is the intro.
import { test, mock } from 'node:test'
import './helpers/ordinary-day.mjs'   // not a date test: pin an ordinary weekday (see helper)
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'

const DIR = join(os.tmpdir(), 'hubcxnn_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR

const { default: db, initDb } = await import('../server/database.js')
await initDb()
const real = await import('../server/twilio.js')
const sent = []
mock.module('../server/twilio.js', {
  exports: { ...real, sendSms: async (to, body) => { sent.push({ to, body }); return { sid: 'SMnn' + sent.length, status: 'queued', from: '+13193431562' } } },
})
const CX = await import('../server/cx-connect.js')

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)
let seq = 0
// A lead who got text #1 at `firstTo` with `firstStatus`, and whose phone is now `phone`.
function lead({ phone, firstTo, firstStatus }) {
  const id = 960000 + (++seq)
  db.run(`INSERT INTO clients (id, first_name, last_name, phone, address, city, status, type, mls_status, off_market_date)
          VALUES (?,?,?,?,?,?,?,?,?,?)`, [id, 'Test', 'Account ' + seq, phone, '1158 Test St SE', 'Cedar Rapids', 'watch', 'seller', 'Cancelled', daysAgo(34)])
  const co = db.run(`INSERT INTO communications (channel, direction, client_id, to_addr, body, thread_key, delivery_status, agent, sent_by_type, occurred_at)
          VALUES ('text','outgoing',?,?,?,?,?,'CX Connect','cx_connect',?)`, [id, firstTo, 'intro', `c${id}_text`, firstStatus, new Date(Date.now() - 22 * 86400000).toISOString()])
  db.run("INSERT INTO cx_campaign_log (client_id, event, message_number, angle, comm_id) VALUES (?, 'sent', 1, 'INTRO', ?)", [id, co.lastInsertRowid])
  db.run(`INSERT INTO cx_campaign (client_id, status, enrolled_at, enrolled_by, attempt_count, last_angle, next_send_at, updated_at)
          VALUES (?, 'active', ?, 'bulk', 1, 'INTRO', ?, ?)`, [id, daysAgo(22), new Date(Date.now() - 60000).toISOString(), daysAgo(0)])
  return id
}
const en = (id) => db.get('SELECT * FROM cx_campaign WHERE client_id=?', [id])
const lastSentLog = (id) => db.get("SELECT * FROM cx_campaign_log WHERE client_id=? AND event='sent' ORDER BY id DESC LIMIT 1", [id])

test('Heidi case: new number, intro went to the old one: the next text is the intro', async () => {
  const id = lead({ phone: '515-729-4155', firstTo: '319-512-2566', firstStatus: 'undelivered' })
  const n = sent.length
  await CX.sendNextForEnrollment(en(id))
  assert.equal(sent.length, n + 1, 'a text went out')
  assert.equal(lastSentLog(id).angle, 'INTRO')
  assert.equal(lastSentLog(id).message_number, 1)
  assert.doesNotMatch(sent.at(-1).body, /follow up on my message/i)
  assert.equal(en(id).attempt_count, 1)
  assert.ok(db.get("SELECT id FROM cx_campaign_log WHERE client_id=? AND event='restarted'", [id]))
})

test('same number but the intro was never delivered: intro again', async () => {
  const id = lead({ phone: '(319) 555-0301', firstTo: '3195550301', firstStatus: 'undelivered' })
  await CX.sendNextForEnrollment(en(id))
  assert.equal(lastSentLog(id).angle, 'INTRO')
})

test('the intro reached this number: the follow-up goes out as before', async () => {
  const id = lead({ phone: '(319) 555-0302', firstTo: '+13195550302', firstStatus: 'delivered' })
  await CX.sendNextForEnrollment(en(id))
  assert.equal(lastSentLog(id).angle, 'FOLLOW_UP')
  assert.equal(lastSentLog(id).message_number, 2)
  assert.equal(en(id).attempt_count, 2)
})

test('an intro with no delivery report yet counts as received (no double intro)', async () => {
  const id = lead({ phone: '(319) 555-0303', firstTo: '(319) 555-0303', firstStatus: 'queued' })
  await CX.sendNextForEnrollment(en(id))
  assert.equal(lastSentLog(id).angle, 'FOLLOW_UP')
})
