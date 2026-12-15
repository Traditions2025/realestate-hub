// FSBO owners are on an email plan and a texting plan at once (John, 2026-12-15): "it should work
// both plans as normal and do not delay text, only remove the email campaign if they say Stop on
// text then pause on email reply". Live that day: Misti Pearson's 9:53 AM education email counted
// as personal outreach and pushed her text three days.
import express from 'express'
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'

const DIR = join(os.tmpdir(), 'hubemtx_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR
process.env.SENDGRID_API_KEY = 'test-key'
process.env.ANTHROPIC_API_KEY = ''
const sent = [], realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (/127\.0\.0\.1/.test(String(url))) return realFetch(url, init)
  if (/sendgrid/.test(String(url)) && init?.method === 'POST') sent.push(JSON.parse(init.body))
  return new Response('', { status: 202, headers: { 'x-message-id': 'm' + sent.length } })
}
mock.timers.enable({ apis: ['Date'], now: new Date('2027-02-10T16:00:00Z') })   // a Wednesday, 10 AM Central
const { initDb } = await import('../server/database.js')
await initDb()
const db = (await import('../server/database.js')).default
const drips = await import('../server/routes/drips.js')
const { applyOptOut } = await import('../server/ai-followup/policy.js')
const PLANS = {
  'Off Market': [{ fsbo_status: 'Off Market', off_market_date: '2026-09-01' }, async c => (await (await import('../server/fsbo-offmarket.js')).evaluateEligibility(c, {})).code],
  'Cancelled/Expired': [{ mls_status: 'Expired', off_market_date: '2026-09-01' }, async c => (await (await import('../server/cx-connect.js')).evaluateEligibility(c, {})).code],
  'FSBO Active': [{ fsbo_status: 'Available', fsbo_dom: '30' }, async c => (await (await import('../server/fsbo-followup.js')).evaluateFsboCampaignEligibility(c.id)).reason_code],
}
const app = express(); app.use(express.json()); app.use('/d', drips.default)
const srv = app.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r)); srv.unref()
const api = async (m, p, b) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}/d${p}`, { method: m, headers: { 'content-type': 'application/json' }, body: b && JSON.stringify(b) }); return r.json() }
const steps = [0, 7, 7].map(d => ({ subject: 'Guide', body: '<p>Hi there,</p>', delay_days: d, send_time: '09:00', send_time_end: '17:00' }))
const mkDrip = async mode => (await api('POST', '/', { name: 'Edu ' + Math.random(), steps, pause_on_reply: mode })).id
let n = 0
const lead = (f = {}) => {
  const c = { first_name: 'Test', last_name: 'Account', type: 'seller', status: 'watch', email: `t${++n}@example.com`, email_status: 'ValidAddress', phone: `(319) 555-${String(1000 + n)}`, address: `${n} Main St`, tags: '[]', ...f }
  const id = db.run(`INSERT INTO clients (${Object.keys(c).join(',')}) VALUES (${Object.keys(c).map(() => '?').join(',')})`, Object.values(c)).lastInsertRowid
  return db.get('SELECT * FROM clients WHERE id=?', [id])
}
const enroll = (d, c) => { const id = drips.enrollInDrip(d, c.id); db.run("UPDATE drip_enrollments SET entered_at='2027-02-10 14:00:00' WHERE id=?", [id]); return id }
const row = id => db.get('SELECT * FROM drip_enrollments WHERE id=?', [id])
const due = async id => { db.run("UPDATE drip_enrollments SET next_run_at='2027-02-10T15:00:00.000Z' WHERE id=?", [id]); sent.length = 0; await drips.dripTick(); return row(id) }
const inbound = (c, channel, at, body = 'Thanks, tell me more') => db.run("INSERT INTO communications (client_id, direction, channel, occurred_at, preview, body, from_addr) VALUES (?,'incoming',?,?,?,?,?)", [c.id, channel, at, body, body, 'x'])
const HELD = /RECENT_MANUAL_CONTACT|RECENT_HUMAN_ACTIVITY/

for (const [name, [f, check]] of Object.entries(PLANS)) {
  test(`${name} texts: a campaign email does not hold them back, an email a person wrote still does`, async () => {
    const c = lead(f), before = await check(c), id = enroll(await mkDrip(2), c)
    await due(id); assert.equal(sent.length, 1, 'the campaign email really went out')
    assert.equal(await check(c), before); assert.doesNotMatch(String(before), HELD)
    db.run("INSERT INTO communications (client_id, direction, channel, external_id, occurred_at, preview) VALUES (?,'outgoing','email',?,?,'Hi')", [c.id, 'out_' + c.id, new Date().toISOString()])
    assert.match(String(await check(c)), HELD)
  })
}

test('FSBO Education: a text reply does not pause the emails', async () => {
  const c = lead(), id = enroll(await mkDrip(2), c)
  inbound(c, 'text', '2027-02-10T15:30:00.000Z', 'Will relist in April')
  const e = await due(id); assert.equal(sent.length, 1); assert.equal(e.status, 'active')
})

test('FSBO Education: an email reply pauses them and alerts; after a person resumes, only a NEW reply pauses again', async () => {
  const c = lead(), id = enroll(await mkDrip(2), c)
  inbound(c, 'email', '2027-02-10T15:30:00.000Z')
  assert.equal((await due(id)).status, 'paused'); assert.equal(sent.length, 0)
  const alerts = () => db.get("SELECT COUNT(*) n FROM notifications WHERE type='drip_reply' AND client_id=?", [c.id]).n
  assert.equal(alerts(), 1)
  await api('POST', `/enrollments/${id}/resume`)
  assert.equal((await due(id)).status, 'active'); assert.equal(sent.length, 1, 'resuming really resumes')
  inbound(c, 'email', '2027-02-10T16:00:01.000Z', 'One more question')
  assert.equal((await due(id)).status, 'paused'); assert.equal(alerts(), 2)
})

test('FSBO Education: an email from before they joined, even that same day, does not pause them', async () => {
  const c = lead(), id = enroll(await mkDrip(2), c)
  inbound(c, 'email', '2027-02-10T13:00:00.000Z')
  assert.equal((await due(id)).status, 'active'); assert.equal(sent.length, 1)
})

test('a STOP text takes them out of the emails', async () => {
  const c = lead(), id = enroll(await mkDrip(2), c)
  applyOptOut(c.id, 'stop'); for (let i = 0; i < 50 && row(id).status === 'active'; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(row(id).status, 'removed'); await due(id); assert.equal(sent.length, 0)
})

test('a STOP text also removes someone whose emails are paused, so a later resume sends nothing', async () => {
  const c = lead(), id = enroll(await mkDrip(2), c)
  inbound(c, 'email', '2027-02-10T15:30:00.000Z'); assert.equal((await due(id)).status, 'paused')
  applyOptOut(c.id, 'stop'); for (let i = 0; i < 50 && row(id).status === 'paused'; i++) await new Promise(r => setTimeout(r, 20))
  assert.equal(row(id).status, 'removed')
  db.run("UPDATE clients SET status='watch' WHERE id=?", [c.id]); await api('POST', `/enrollments/${id}/resume`)
  await due(id); assert.equal(sent.length, 0)
})

test('a reply that came in while somebody had them paused by hand still pauses and alerts after Resume', async () => {
  for (const mode of [1, 2]) {
    const c = lead(), id = enroll(await mkDrip(mode), c)
    await api('POST', `/enrollments/${id}/pause`); inbound(c, 'email', '2027-02-10T15:30:00.000Z'); await api('POST', `/enrollments/${id}/resume`)
    assert.equal((await due(id)).status, 'paused'); assert.equal(sent.length, 0)
    assert.ok(db.get("SELECT id FROM notifications WHERE type='drip_reply' AND client_id=?", [c.id]))
  }
})

test('a text a person sent still holds the texts back', async () => {
  for (const [f, check] of Object.values(PLANS)) {
    const c = lead(f)
    db.run("INSERT INTO communications (client_id, direction, channel, external_id, occurred_at, preview, sent_by_type) VALUES (?,'outgoing','text',?,?,'Hi','human')", [c.id, 'sms_' + c.id, new Date().toISOString()])
    assert.match(String(await check(c)), HELD)
  }
})

test('campaigns that pause on any reply still pause on a text, and the setting survives an unrelated edit', async () => {
  const one = await mkDrip(1), two = await mkDrip(2), c = lead(), id = enroll(one, c)
  inbound(c, 'text', '2027-02-10T15:30:00.000Z')
  assert.equal((await due(id)).status, 'paused')
  for (const d of [one, two]) await api('PUT', `/${d}`, { description: 'x' })
  assert.deepEqual([(await api('GET', `/${one}`)).pause_on_reply, (await api('GET', `/${two}`)).pause_on_reply], [1, 2])
})
