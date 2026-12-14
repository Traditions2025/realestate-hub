// A human takeover from the FSBO ACTIVE conversation must not freeze the Off Market campaign.
//
// Live, 2026-12-14: 10 Off Market leads had 0 texts in 4 weeks. Every sweep deferred them with
// "COLLISION: a human is handling this lead" because ai_lead_state still said HUMAN_TAKEOVER
// from September, when they replied to the FSBO Active texts. John: the takeover was only for
// that conversation, never for the Off Market one. A takeover set AFTER enrolment still blocks.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'

const DIR = join(os.tmpdir(), 'hubomtake_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR
process.env.ANTHROPIC_API_KEY = ''

const { initDb } = await import('../server/database.js')
await initDb()
const db = (await import('../server/database.js')).default
const { canAutomatedSend } = await import('../server/ai-followup/policy.js')
const OM = await import('../server/fsbo-offmarket.js')

let seq = 5551000
const NO_TIME = { dedupMinutes: 0, respectQuietHours: false }
const mk = () => {
  const r = db.run(`INSERT INTO clients (first_name,last_name,phone,type,status,address,fsbo_status)
    VALUES ('T','L',?,'seller','watch','123 Main St','Off Market')`, ['+1319' + (seq++)])
  return db.get('SELECT * FROM clients WHERE id=?', [r.lastInsertRowid])
}
const takeover = (id, at, state = 'HUMAN_TAKEOVER') =>
  db.run('INSERT INTO ai_lead_state (client_id, ai_state, ai_state_changed_at) VALUES (?,?,?)', [id, state, at])
const enroll = (id, at) =>
  db.run("INSERT INTO fsbo_om_campaign (client_id, status, attempt_count, enrolled_at) VALUES (?, 'active', 0, ?)", [id, at])

test('policy: a takeover with no cut-off still blocks, exactly as before', () => {
  const c = mk(); takeover(c.id, '2026-09-21T20:10:25.107Z')
  const r = canAutomatedSend(c, NO_TIME)
  assert.equal(r.ok, false); assert.match(r.reason, /human is handling/)
})

test('policy: a takeover set before the cut-off no longer blocks', () => {
  const c = mk(); takeover(c.id, '2026-09-21T20:10:25.107Z')
  assert.equal(canAutomatedSend(c, { ...NO_TIME, takeoverBefore: '2026-11-18T22:28:31.153Z' }).ok, true)
})

test('policy: a handoff set before the cut-off no longer blocks either', () => {
  const c = mk(); takeover(c.id, '2026-09-21T20:10:25.107Z', 'HUMAN_HANDOFF_REQUIRED')
  assert.equal(canAutomatedSend(c, { ...NO_TIME, takeoverBefore: '2026-11-18T22:28:31.153Z' }).ok, true)
})

test('policy: a takeover set after the cut-off still blocks', () => {
  const c = mk(); takeover(c.id, '2026-11-20T15:00:00.000Z')
  const r = canAutomatedSend(c, { ...NO_TIME, takeoverBefore: '2026-11-18T22:28:31.153Z' })
  assert.equal(r.ok, false); assert.match(r.reason, /human is handling/)
})

test('policy: SQLite "YYYY-MM-DD HH:MM:SS" times are read as UTC, not local', () => {
  const c = mk(); takeover(c.id, '2026-11-18 22:30:00')            // 2 minutes AFTER enrolment
  assert.equal(canAutomatedSend(c, { ...NO_TIME, takeoverBefore: '2026-11-18T22:28:31.153Z' }).ok, false)
  const d = mk(); takeover(d.id, '2026-11-18 22:20:00')            // 8 minutes BEFORE
  assert.equal(canAutomatedSend(d, { ...NO_TIME, takeoverBefore: '2026-11-18T22:28:31.153Z' }).ok, true)
})

test('policy: a takeover with no readable time still blocks', () => {
  const c = mk(); takeover(c.id, null)
  assert.equal(canAutomatedSend(c, { ...NO_TIME, takeoverBefore: '2026-11-18T22:28:31.153Z' }).ok, false)
})

test('off market: an old FSBO Active takeover does not defer the send', async () => {
  const c = mk(); takeover(c.id, '2026-09-21T20:10:25.107Z'); enroll(c.id, '2026-11-18T22:28:31.153Z')
  const ev = await OM.evaluateEligibility(c, {})
  assert.doesNotMatch(String(ev.detail || ''), /human is handling/, JSON.stringify(ev))
})

test('off market: a takeover after enrolment still defers it', async () => {
  const c = mk(); enroll(c.id, '2026-11-18T22:28:31.153Z'); takeover(c.id, '2026-12-01T16:00:00.000Z')
  const ev = await OM.evaluateEligibility(c, {})
  assert.equal(ev.ok, false); assert.equal(ev.code, 'COLLISION'); assert.match(ev.detail, /human is handling/)
})

test('only Off Market passes a cut-off; every other campaign keeps the old rule', async () => {
  const { readFileSync } = await import('node:fs')
  for (const f of ['cx-connect.js', 'fb-listing-campaign.js', 'fsbo-followup.js', 'home-value-sms.js', 'seller-campaign.js', 'routes/automations.js', 'routes/inbox.js', 'ai-followup/presend.js']) {
    assert.doesNotMatch(readFileSync(new URL('../server/' + f, import.meta.url), 'utf8'), /takeoverBefore/, f)
  }
})
