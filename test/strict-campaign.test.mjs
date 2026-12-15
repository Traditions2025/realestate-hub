// Potential Seller Education (2026-12-15): a "strict" campaign never emails opt-outs and looks
// at the person again before EVERY email. Every other campaign must behave exactly as before.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'

const DIR = join(os.tmpdir(), 'hubstrict_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR
process.env.SENDGRID_API_KEY = 'test-key'
process.env.ANTHROPIC_API_KEY = ''

// Every outbound request is captured here. Nothing leaves the machine.
const sent = []
globalThis.fetch = async (url, init) => {
  if (/sendgrid/.test(String(url)) && init?.method === 'POST') sent.push(JSON.parse(init.body))
  return new Response('', { status: 202, headers: { 'x-message-id': 'm' + sent.length } })
}
mock.timers.enable({ apis: ['Date'], now: new Date('2027-02-10T16:00:00Z') })   // a Wednesday, 10 AM Central

const { initDb } = await import('../server/database.js')
await initDb()
const db = (await import('../server/database.js')).default
const { enrollInDrip, dripBlockReason, dripTick } = await import('../server/routes/drips.js')

const G7 = 'fsbo-education/07 - Understanding Buyer Psychology.pdf', G14 = 'fsbo-education/14 - Which Home Improvements Are Actually Worth the Money.pdf'
const drip = (strict, files = [G14, G7], reply = 0) => db.run('INSERT INTO drip_campaigns (name, steps, strict_checks, pause_on_reply) VALUES (?,?,?,?)',
  ['D' + Math.random(), JSON.stringify(files.map((f, i) => ({ subject: 'Guide', body: '<p>Hi {{first_name}},</p>', attachments: [f], delay_days: i ? 30 : 0, send_time: '09:00', send_time_end: '17:00' }))), strict, reply]).lastInsertRowid
let n = 0
const lead = (f = {}) => {
  const c = { first_name: 'Test', last_name: 'Account', type: 'seller', status: 'watch', email: `t${++n}@example.com`, email_status: 'ValidAddress', tags: '[]', ...f }
  return db.run(`INSERT INTO clients (${Object.keys(c).join(',')}) VALUES (${Object.keys(c).map(() => '?').join(',')})`, Object.values(c)).lastInsertRowid
}
const enr = (d, c) => db.get('SELECT * FROM drip_enrollments WHERE drip_id=? AND client_id=? ORDER BY id DESC', [d, c])
const due = async (d, c) => { db.run("UPDATE drip_enrollments SET next_run_at='2027-02-10T15:00:00.000Z' WHERE drip_id=? AND client_id=?", [d, c]); sent.length = 0; await dripTick(); return enr(d, c) }

const STOPS = {
  'unsubscribed from our email': { hub_email_unsubscribed: 1 },
  'Sierra opt-out, reason unclear': { marketing_email_opt_out: 1 },
  'email status OptedOut': { email_status: 'OptedOut' },
  'imported Do Not Contact tag': { tags: '["Imported Stage: Do Not Contact"]' },
  'Do_Not_Contact tag': { tags: '["Do_Not_Contact"]' },
  'no marketing tag (cold imports)': { tags: '["Realist","NO_MARKETING"]' },
  'Opted Out - Emails tag': { tags: '["Opted Out - Emails"]' },
  'not in market': { status: 'not_in_market' },
  'archived': { status: 'archived' },
  'active client': { status: 'active' },
  'prime client': { status: 'prime' },
  'pending client': { status: 'pending' },
  'past client': { status: 'closed' },
  'listed with another agent': { mls_status: 'Active' },
  'sold on MLS': { mls_status: 'Sold' },
  'now an FSBO': { fsbo_status: 'Available' },
}
for (const [name, f] of Object.entries(STOPS)) {
  test(`strict: cannot enroll, and is pulled out before the next email: ${name}`, async () => {
    const d = drip(1)
    assert.equal(enrollInDrip(d, lead(f)), null)
    assert.ok(dripBlockReason(d, lead(f)).reason)
    const c = lead(); assert.ok(enrollInDrip(d, c))
    for (const [k, v] of Object.entries(f)) db.run(`UPDATE clients SET ${k}=? WHERE id=?`, [v, c])
    const e = await due(d, c)
    assert.equal(sent.length, 0); assert.equal(e.status, 'removed'); assert.ok(e.last_error)
    assert.ok(db.get("SELECT id FROM activity_log WHERE action='drip_removed' AND entity_id=?", [c]), 'reason and date are on the record')
  })
}

test('strict: a bad address found mid-campaign stops it', async () => {
  const d = drip(1), c = lead(); enrollInDrip(d, c)
  db.run("UPDATE clients SET email_status='WrongAddress' WHERE id=?", [c])
  const e = await due(d, c); assert.equal(sent.length, 0); assert.equal(e.status, 'removed')
})

test('strict: our own open listing or open deal stops it; a closed deal does not', () => {
  const d = drip(1), a = lead(), b = lead(), ok = lead()
  db.run("INSERT INTO listings (property_address, stage, client_id) VALUES ('1 A St','active',?)", [a])
  db.run("INSERT INTO transactions (property_address, property_status, client_id) VALUES ('1 B St','Under Contract',?)", [b])
  db.run("INSERT INTO transactions (property_address, property_status, client_id) VALUES ('1 C St','Closed',?)", [ok])
  db.run("INSERT INTO transactions (property_address, property_status, client_id) VALUES ('1 D St','Terminated Sale Contract',?)", [ok])
  assert.match(dripBlockReason(d, a).reason, /listing/); assert.match(dripBlockReason(d, b).reason, /transaction/)
  assert.ok(enrollInDrip(d, ok))
})

test('strict: what they told our texts is respected', () => {
  const d = drip(1), a = lead(), b = lead()
  db.run("INSERT INTO cx_campaign (client_id, response_class) VALUES (?, 'LISTED_WITH_AGENT')", [a])
  db.run("INSERT INTO fsbo_followups (client_id, response_class) VALUES (?, 'NOT_INTERESTED')", [b])
  assert.match(dripBlockReason(d, a).reason, /agent/); assert.match(dripBlockReason(d, b).reason, /not interested/)
})

test('strict: someone who only stopped listing alerts can still get it, as John decided 2026-12-08', () => {
  assert.ok(enrollInDrip(drip(1), lead({ marketing_email_opt_out: 1, ealert_opt_out: 1 })))
})

test('strict: a cancelled or expired listing is not a stop by itself', () => {
  assert.ok(enrollInDrip(drip(1), lead({ mls_status: 'Expired' })))
})

test('strict: one email address gets one copy, even on two lead records', () => {
  const d = drip(1); assert.ok(enrollInDrip(d, lead({ email: 'Pair@example.com' })))
  assert.match(dripBlockReason(d, lead({ email: 'pair@example.com ' })).reason, /same email/)
})

test('strict: sends the email with its guide, then waits 30 days', async () => {
  const d = drip(1), c = lead(); enrollInDrip(d, c)
  const e = await due(d, c)
  assert.equal(sent.length, 1); assert.equal(sent[0].attachments[0].filename, G14.split('/').pop())
  assert.equal(e.current_step, 1)
  const days = (Date.parse(e.next_run_at) - Date.now()) / 86400000
  assert.ok(days > 29 && days < 31, `next in ${days} days`)
})

test('strict: a guide already sent by another campaign is not sent again', async () => {
  const d = drip(1, [G7, G14]), c = lead(); enrollInDrip(d, c)
  db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment) VALUES (?,?,?,?,?,1)",
    [c, 'x@example.com', 'drip_22', 'sent', JSON.stringify([{ filename: G7.split('/').pop() }])])
  const e = await due(d, c)
  assert.equal(sent.length, 0); assert.equal(e.current_step, 1); assert.equal(e.status, 'active')
  await due(d, c)
  assert.equal(sent.length, 1); assert.equal(sent[0].attachments[0].filename, G14.split('/').pop())
  assert.equal(enr(d, c).status, 'completed')
})

test('strict: a test send or a bounced email does not count as having the guide', async () => {
  const d = drip(1, [G7]), c = lead(); enrollInDrip(d, c)
  const row = (t, s) => db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment,delivery_status) VALUES (?,?,?,'sent',?,1,?)", [c, 'x@example.com', t, JSON.stringify([{ filename: G7.split('/').pop() }]), s])
  row('drip_test_24', 'delivered'); row('drip_22', 'bounce')
  await due(d, c); assert.equal(sent.length, 1)
})

test('strict: if every remaining guide was already sent, the campaign completes without an email', async () => {
  const d = drip(1, [G7]), c = lead(); enrollInDrip(d, c)
  db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment) VALUES (?,?,'drip_22','sent',?,1)", [c, 'x@example.com', JSON.stringify([{ filename: G7.split('/').pop() }])])
  const e = await due(d, c); assert.equal(sent.length, 0); assert.equal(e.status, 'completed')
})

test('strict: a reply still pauses it and hands over, even if their status changed too', async () => {
  const d = drip(1, [G14, G7], 1), c = lead(); enrollInDrip(d, c)
  db.run("UPDATE drip_enrollments SET entered_at='2027-01-01 10:00:00' WHERE client_id=?", [c])
  db.run("INSERT INTO communications (client_id, direction, channel, occurred_at, preview) VALUES (?,'incoming','email','2027-02-01T10:00:00Z','Interested')", [c])
  db.run("UPDATE clients SET status='prime' WHERE id=?", [c])
  const e = await due(d, c); assert.equal(sent.length, 0); assert.equal(e.status, 'paused')
})

test('every other campaign is unchanged: opt-outs and statuses do not stop it', async () => {
  const d = drip(0), c = lead({ marketing_email_opt_out: 1, email_status: 'OptedOut', status: 'prime', mls_status: 'Active' })
  assert.ok(enrollInDrip(d, c)); await due(d, c); assert.equal(sent.length, 1)
})

test('every other campaign still sends a guide the person already has', async () => {
  const d = drip(0, [G7]), c = lead(); enrollInDrip(d, c)
  db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment) VALUES (?,?,'drip_22','sent',?,1)", [c, 'x@example.com', JSON.stringify([{ filename: G7.split('/').pop() }])])
  await due(d, c); assert.equal(sent.length, 1)
})

test('the guide lookup uses its index, not the whole email log', () => {
  const plan = db.all("EXPLAIN QUERY PLAN SELECT attachments FROM email_log WHERE client_id = 1 AND has_attachment = 1 AND status = 'sent'").map(r => r.detail).join(' ')
  assert.match(plan, /idx_email_log_attach/)
})
