// Sierra listing-alert unsubscribes are not unsubscribes from US (John, 2026-12-08).
//
// Sierra rewrites marketing_email_opt_out / email_status on every sync, and a listing-alert
// unsubscribe in Sierra sets them too. server/email-optout.js decides who is really opted out
// of our email; these tests pin its rules, check the SQL and the JS versions agree on every
// case, and check the Hub-owned flag is filled from our own SendGrid history.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync, readFileSync } from 'fs'

const DIR = join(os.tmpdir(), 'huboptout_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR

const { default: db, initDb } = await import('../server/database.js')
await initDb()
const { isMarketingBlocked, isAlertOnly, marketingBlockedSql, backfillHubUnsubscribed, markHubUnsubscribed } = await import('../server/email-optout.js')

const ALERT_TAG = '["E-Alert Unsubscribed"]'
const CASES = [
  // [label, fields, blocked?]
  ['no opt-out at all', {}, false],
  ['Sierra marketing flag + listing-alert tag = alerts only', { marketing_email_opt_out: 1, tags: ALERT_TAG }, false],
  ['Sierra OptedOut + ealert flag = alerts only', { email_status: 'OptedOut', ealert_opt_out: 1 }, false],
  ['Past-client alert tag counts as alerts only', { marketing_email_opt_out: 1, tags: '["Past Client Unsubscribed to E-Alerts"]' }, false],
  ['Sierra opt-out with no alert sign stays blocked (the unclear group)', { marketing_email_opt_out: 1, tags: '["Opted Out - Emails"]' }, true],
  ['Sierra OptedOut alone stays blocked', { email_status: 'OptedOut' }, true],
  ['alerts-only but old "Imported Stage: Do Not Contact" tag is held', { marketing_email_opt_out: 1, tags: '["E-Alert Unsubscribed","Imported Stage: Do Not Contact"]' }, true],
  ['unsubscribed from OUR email wins over an alert tag', { hub_email_unsubscribed: 1, marketing_email_opt_out: 1, tags: ALERT_TAG }, true],
  ['our unsubscribe survives Sierra resetting its flag to 0', { hub_email_unsubscribed: 1, marketing_email_opt_out: 0 }, true],
  ['spam report is blocked', { email_status: 'ReportedAsSpam' }, true],
  ['alerts off with no Sierra marketing flag is fine', { ealert_opt_out: 1 }, false],
]

test('the rules: who is opted out of OUR email', () => {
  for (const [label, f, blocked] of CASES) assert.equal(isMarketingBlocked(f), blocked, label)
  assert.equal(isAlertOnly({ ealert_opt_out: 1 }), true)
  assert.equal(isAlertOnly({ tags: '["E-Alert Unsubscribed","Imported Stage: Do Not Contact"]' }), false)
})

test('the SQL agrees with the JS on every case', () => {
  for (const [label, f, blocked] of CASES) {
    const r = db.run(`INSERT INTO clients (type, first_name, last_name, email, status, marketing_email_opt_out, email_status, ealert_opt_out, tags, hub_email_unsubscribed)
      VALUES ('buyer', 'Test', 'Account', 'test.account@example.com', 'new', ?, ?, ?, ?, ?)`,
      [f.marketing_email_opt_out || 0, f.email_status || null, f.ealert_opt_out || 0, f.tags || null, f.hub_email_unsubscribed || 0])
    const row = db.get(`SELECT ${marketingBlockedSql()} AS b FROM clients WHERE id = ?`, [r.lastInsertRowid])
    assert.equal(!!row.b, blocked, 'SQL: ' + label)
    const aliased = db.get(`SELECT ${marketingBlockedSql('c')} AS b FROM clients c WHERE c.id = ?`, [r.lastInsertRowid])
    assert.equal(!!aliased.b, blocked, 'SQL with alias: ' + label)
  }
})

test('the Hub-owned flag is filled from our SendGrid history, once, and only from our events', () => {
  const mk = (name) => db.run(`INSERT INTO clients (type, first_name, last_name, email, status) VALUES ('buyer', ?, 'Account', ?, 'new')`, [name, name.toLowerCase() + '@example.com']).lastInsertRowid
  const unsub = mk('Unsub'), spam = mk('Spam'), dropped = mk('Dropped'), bounced = mk('Bounced'), opened = mk('Opened')
  const ev = (cid, type, reason) => db.run('INSERT INTO email_events (client_id, event_type, reason, sg_event_id) VALUES (?,?,?,?)', [cid, type, reason || null, 'e' + cid + type + Math.random()])
  ev(unsub, 'unsubscribe'); ev(spam, 'spamreport'); ev(dropped, 'dropped', 'Unsubscribed Address')
  ev(bounced, 'dropped', 'Bounced Address'); ev(opened, 'open')
  assert.equal(backfillHubUnsubscribed(db), 3)
  const flag = id => db.get('SELECT hub_email_unsubscribed f FROM clients WHERE id = ?', [id]).f
  assert.deepEqual([unsub, spam, dropped, bounced, opened].map(flag), [1, 1, 1, 0, 0])
  assert.equal(backfillHubUnsubscribed(db), 0, 'a second run changes nothing')
})

test('markHubUnsubscribed sets the flag and is safe to repeat', () => {
  const id = db.run(`INSERT INTO clients (type, first_name, last_name, status) VALUES (?, ?, ?, ?)`, ['buyer', 'Mark', 'Account', 'new']).lastInsertRowid
  markHubUnsubscribed(db, id); markHubUnsubscribed(db, id)
  assert.equal(db.get('SELECT hub_email_unsubscribed f FROM clients WHERE id = ?', [id]).f, 1)
})

test('every check that used the Sierra flag now goes through the shared rule', () => {
  const src = f => readFileSync(new URL('../server/' + f, import.meta.url), 'utf8')
  assert.match(src('routes/clients.js'), /exclude_optouts[\s\S]{0,200}marketingBlockedSql\(\)/)
  assert.match(src('routes/clients.js'), /past_client_blast_ready:[\s\S]{0,300}marketingBlockedSql\('clients'\)/)
  assert.match(src('routes/campaign-match.js'), /isOptedOut = \(c\) => isMarketingBlocked\(c\)/)
  assert.match(src('routes/listings.js'), /NOT \$\{marketingBlockedSql\(\)\}/)
  assert.match(src('routes/lists.js'), /exclude_optouts\) where \+= ` AND NOT \$\{marketingBlockedSql\(\)\}`/)
  assert.match(src('home-value-enroll.js'), /isMarketingBlocked\(c\)\) return 'opted out of marketing email'/)
  assert.match(src('smart-audience.js'), /email_opt_out:\s+\{ sql: `\(CASE WHEN \$\{marketingBlockedSql\('c'\)\}/)
  assert.match(src('routes/email.js'), /markHubUnsubscribed\(db, row\.client_id\)/)
  assert.match(src('bounce-policy.js'), /markHubUnsubscribed\(db, clientId\)/)
  // and the Sierra sync never writes the Hub-owned flag
  assert.doesNotMatch(src('sierra-helper.js'), /hub_email_unsubscribed/)
})
