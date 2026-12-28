// "Send to all of a lead's emails" for Bulk Email and drips (John, 2026-12-08): a combined
// couple profile holds both spouses' addresses (main + alt_emails). SendGrid is faked: every
// fetch is captured here, nothing leaves the machine.
import { test, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'

// These tests are about addresses, not dates. Pin an ordinary weekday so a holiday or the
// Dec 24 - Jan 2 no-email days cannot refuse the sends (they failed in CI from Dec 24, 2026).
beforeEach(() => mock.timers.enable({ apis: ['Date'], now: new Date('2027-02-10T18:00:00Z') }))
afterEach(() => mock.timers.reset())
import os from 'os'
import { join } from 'path'
import { mkdirSync, readFileSync } from 'fs'

const DIR = join(os.tmpdir(), 'huballem_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR
process.env.SENDGRID_API_KEY = 'test-key-not-real'

const sent = []
globalThis.fetch = async (url, opts = {}) => {
  if (String(url).includes('api.sendgrid.com/v3/mail/send')) {
    const body = JSON.parse(opts.body)
    const to = body.personalizations[0].to[0].email
    sent.push(to)
    if (to.startsWith('fails')) return new Response('nope', { status: 400 })
    return new Response('', { status: 202, headers: { 'x-message-id': 'm' + sent.length } })
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
}

const { default: db, initDb } = await import('../server/database.js')
await initDb()
const { recipientEmails, sendSequenceEmail } = await import('../server/routes/email.js')

const lead = (f = {}) => ({ id: 1, first_name: 'Test', last_name: 'Account', email: 'main@example.com', alt_emails: 'spouse@example.com', status: 'closed', ...f })

test('recipientEmails: main only by default; main + others when asked, once each', () => {
  assert.deepEqual(recipientEmails(lead()), ['main@example.com'])
  assert.deepEqual(recipientEmails(lead(), { all: true }), ['main@example.com', 'spouse@example.com'])
  assert.deepEqual(recipientEmails(lead({ alt_emails: 'Main@Example.com, spouse@example.com; spouse@example.com' }), { all: true }), ['main@example.com', 'spouse@example.com'], 'no duplicates, case-insensitive')
  assert.deepEqual(recipientEmails(lead({ alt_emails: 'noemail-x@notvalidemail.com' }), { all: true }), ['main@example.com'], 'placeholders skipped')
  assert.deepEqual(recipientEmails(lead({ email_status: 'WrongAddress' }), { all: true }), ['spouse@example.com'], 'a bad MAIN address drops only that address')
})

test('a drip step with all_emails sends one email per address and logs each', async () => {
  const id = db.run(`INSERT INTO clients (type, first_name, last_name, email, alt_emails, status) VALUES (?,?,?,?,?,?)`,
    ['buyer', 'Test', 'Account', 'couple.main@example.com', 'couple.spouse@example.com', 'closed']).lastInsertRowid
  const client = db.get('SELECT * FROM clients WHERE id = ?', [id])
  sent.length = 0
  const r = await sendSequenceEmail(client, { subject: 'Hi', body: '<p>Hello</p>', all_emails: true }, 'drip_99')
  assert.equal(r.ok, true)
  assert.deepEqual(sent, ['couple.main@example.com', 'couple.spouse@example.com'])
  const logged = db.all('SELECT to_email FROM email_log WHERE client_id = ? ORDER BY id', [id]).map(x => x.to_email)
  assert.deepEqual(logged, ['couple.main@example.com', 'couple.spouse@example.com'])
})

test('without the option a drip step still goes to the main email only', async () => {
  const id = db.run(`INSERT INTO clients (type, first_name, last_name, email, alt_emails, status) VALUES (?,?,?,?,?,?)`,
    ['buyer', 'Test', 'Account', 'only.main@example.com', 'only.spouse@example.com', 'closed']).lastInsertRowid
  sent.length = 0
  const r = await sendSequenceEmail(db.get('SELECT * FROM clients WHERE id = ?', [id]), { subject: 'Hi', body: '<p>Hello</p>' }, 'drip_99')
  assert.equal(r.ok, true)
  assert.deepEqual(sent, ['only.main@example.com'])
})

test('a bad main address with the option still reaches the spouse; without it, the lead is skipped', async () => {
  const id = db.run(`INSERT INTO clients (type, first_name, last_name, email, alt_emails, status, email_status) VALUES (?,?,?,?,?,?,?)`,
    ['buyer', 'Test', 'Account', 'bounced.main@example.com', 'working.spouse@example.com', 'closed', 'WrongAddress']).lastInsertRowid
  const c = db.get('SELECT * FROM clients WHERE id = ?', [id])
  sent.length = 0
  assert.equal((await sendSequenceEmail(c, { subject: 'Hi', body: '<p>x</p>' }, 'drip_99')).ok, false)
  assert.deepEqual(sent, [])
  const r = await sendSequenceEmail(c, { subject: 'Hi', body: '<p>x</p>', all_emails: true }, 'drip_99')
  assert.equal(r.ok, true)
  assert.deepEqual(sent, ['working.spouse@example.com'])
})

test('one failing extra address does not fail the step', async () => {
  const id = db.run(`INSERT INTO clients (type, first_name, last_name, email, alt_emails, status) VALUES (?,?,?,?,?,?)`,
    ['buyer', 'Test', 'Account', 'ok.main@example.com', 'fails.spouse@example.com', 'closed']).lastInsertRowid
  sent.length = 0
  const r = await sendSequenceEmail(db.get('SELECT * FROM clients WHERE id = ?', [id]), { subject: 'Hi', body: '<p>x</p>', all_emails: true }, 'drip_99')
  assert.equal(r.ok, true)
  assert.equal(r.sent_to, 1)
})

test('the option is wired through Bulk Email and drip campaigns', () => {
  const src = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8')
  assert.match(src('server/routes/email.js'), /runBulkSend\(client_ids, subject, body, template, !!all_emails\)/)
  assert.match(src('server/routes/drips.js'), /drip\.all_emails \? \{ \.\.\.step, all_emails: true \} : step/)
  assert.match(src('server/routes/drips.js'), /all_emails=\?, updated_at/)
  assert.match(src('src/pages/Clients.jsx'), /all_emails: bulkAllEmails/)
  assert.match(src('src/components/DripCampaigns.jsx'), /all_emails: allEmails/)
})
