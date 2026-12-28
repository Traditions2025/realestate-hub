// A human takeover from the FSBO ACTIVE conversation must not freeze the Off Market campaign.
//
// Live, 2026-12-14: 10 Off Market leads had 0 texts in 4 weeks. Every sweep deferred them with
// "COLLISION: a human is handling this lead" because ai_lead_state still said HUMAN_TAKEOVER
// from September, when they replied to the FSBO Active texts. John: the takeover was only for
// that conversation, never for the Off Market one. Only a takeover older than a person's
// override is forgiven; one set later, or on a lead with no override, still blocks.
import { test } from 'node:test'
import './helpers/ordinary-day.mjs'   // not a date test: pin an ordinary weekday (see helper)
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

// ---- the Off Market send-time check, end to end ----------------------------------------
// Quiet hours off, so a pass means the whole check passed, not just this rule.
db.setSetting('ai_quiet_hours_start', '00:00'); db.setSetting('ai_quiet_hours_end', '00:00')
const reply = (id, phone, at = '2026-09-21T20:08:11.122Z') =>
  db.run("INSERT INTO communications (channel, direction, client_id, from_addr, body, occurred_at) VALUES ('text','incoming',?,?,?,?)",
    [id, phone, 'If you would like to schedule a showing, let me know what day works', at])
const sendCheck = async c => {   // exactly what the sweep does
  const en = db.get('SELECT history_override FROM fsbo_om_campaign WHERE client_id=?', [c.id])
  return OM.evaluateEligibility(db.get('SELECT * FROM clients WHERE id=?', [c.id]), { override: !!en?.history_override })
}

test('off market: the real case - replied to FSBO Active, John overrode it, old takeover - sends', async () => {
  const c = mk(); reply(c.id, c.phone); takeover(c.id, '2026-09-21T20:10:25.107Z')
  const r = await OM.enrollClient(c.id, 'john', { override: true })
  assert.equal(r.ok, true, JSON.stringify(r))
  const ev = await sendCheck(c)
  assert.equal(ev.ok, true, JSON.stringify(ev))
})

test('off market: the same lead WITHOUT the override is still held back', async () => {
  const c = mk(); takeover(c.id, '2026-09-21T20:10:25.107Z')
  assert.equal((await OM.enrollClient(c.id, 'auto')).ok, true)
  const ev = await sendCheck(c)
  assert.equal(ev.ok, false); assert.equal(ev.code, 'COLLISION'); assert.match(ev.detail, /human is handling/)
})

test('off market: a takeover after the override still holds it back', async () => {
  const c = mk(); reply(c.id, c.phone)
  assert.equal((await OM.enrollClient(c.id, 'john', { override: true })).ok, true)
  takeover(c.id, new Date(Date.now() + 1000).toISOString())
  const ev = await sendCheck(c)
  assert.equal(ev.ok, false); assert.match(ev.detail, /human is handling/)
})

test('off market: removing and re-enrolling never forgives a takeover on its own', async () => {
  const c = mk()
  db.run("INSERT INTO fsbo_om_campaign (client_id, status, attempt_count, enrolled_at) VALUES (?, 'active', 0, '2026-11-01T15:00:00.000Z')", [c.id])
  takeover(c.id, '2026-11-20T15:00:00.000Z')                          // an agent claimed the lead
  assert.match((await sendCheck(c)).detail, /human is handling/)
  OM.remove(c.id, 'agent', 'test'); assert.equal((await OM.enrollClient(c.id, 'auto')).ok, true)
  const ev = await sendCheck(c)
  assert.equal(ev.ok, false); assert.match(ev.detail, /human is handling/)
})

test('off market: an override row with no enrolment time still holds it back', async () => {
  const c = mk(); takeover(c.id, '2026-09-21T20:10:25.107Z')
  db.run("INSERT INTO fsbo_om_campaign (client_id, status, attempt_count, enrolled_at, history_override) VALUES (?, 'active', 0, NULL, 'PRIOR_RESPONSE forgiven by john')", [c.id])
  assert.match((await sendCheck(c)).detail, /human is handling/)
})

test('only Off Market passes a cut-off; every other caller keeps the old rule', async () => {
  const { readFileSync, readdirSync, statSync } = await import('node:fs')
  const { join } = await import('node:path')
  const { fileURLToPath } = await import('node:url')
  const root = fileURLToPath(new URL('../server', import.meta.url))
  const users = []
  const walk = d => { for (const n of readdirSync(d)) { const p = join(d, n); if (n === 'node_modules') continue
    if (statSync(p).isDirectory()) walk(p); else if (p.endsWith('.js') && /takeoverBefore/.test(readFileSync(p, 'utf8'))) users.push(p.slice(root.length + 1).replace(/\\/g, '/')) } }
  walk(root)
  assert.deepEqual(users.sort(), ['ai-followup/policy.js', 'fsbo-offmarket.js'])
})
