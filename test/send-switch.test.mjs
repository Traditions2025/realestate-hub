// The Settings OFF switch for automated texts and emails (John, 2026-12-28: "a dedicated
// switch for Drip text and emails and this applies to all kinds of plans").
//
// What matters most: a switched-off message is HELD, never used up, cancelled or failed.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
delete process.env.SENDGRID_API_KEY
import db, { initDb } from '../server/database.js'
await initDb()
const sw = await import('../server/send-switch.js')
const { canSendSms } = await import('../server/ai-followup/policy.js')
const { isTransientBlock, runDueAiActions } = await import('../server/ai-followup/scheduler.js')
const { default: emailRouter, sendSequenceEmail } = await import('../server/routes/email.js')
const { dripTick } = await import('../server/routes/drips.js')
const { automationSwitchedOff } = await import('../server/routes/automations.js')
const { runDueScheduledTexts } = await import('../server/scheduled-texts.js')

// An ordinary Wednesday at noon Central: no holiday, no blackout day.
const NORMAL = new Date('2027-02-10T18:00:00Z')
const onNormalDay = () => mock.timers.enable({ apis: ['Date'], now: NORMAL })

let seq = 0
const mkClient = () => Number(db.run(
  'INSERT INTO clients (first_name, last_name, type, status, email, email_status, phone) VALUES (?,?,?,?,?,?,?)',
  ['Test', 'Account' + (++seq), 'seller', 'new', `switch${seq}@example.com`, 'ValidAddress', `319555${String(1000 + seq).slice(-4)}`]).lastInsertRowid)
const client = (id) => db.get('SELECT * FROM clients WHERE id=?', [id])
const allOn = () => sw.setSendSwitch({ texts_off: false, emails_off: false }, 'test')

test('both switches start ON, and a change records when and who', () => {
  assert.equal(sw.automatedTextsOff(), false)
  assert.equal(sw.automatedEmailsOff(), false)
  const s = sw.setSendSwitch({ texts_off: true }, 'Test Account')
  assert.equal(s.texts_off, true)
  assert.equal(s.emails_off, false, 'the email switch is separate')
  assert.equal(s.texts_changed_by, 'Test Account')
  assert.ok(s.texts_changed_at)
  // Saving the same value again is not a change: the original time and person stay.
  const again = sw.setSendSwitch({ texts_off: true }, 'Someone Else')
  assert.equal(again.texts_changed_by, 'Test Account')
  allOn()
})

test('texts off: every automated text channel is refused, as a temporary hold', () => {
  onNormalDay()
  try {
    const c = client(mkClient())
    assert.equal(canSendSms(c, { channel: 'automation' }).ok, true, 'on before the switch')
    sw.setSendSwitch({ texts_off: true }, 'test')
    for (const ctx of [{ channel: 'automation' }, { channel: 'ai', mode: 'proactive' }, { channel: 'automation', transactional: true }]) {
      const g = canSendSms(c, ctx)
      assert.equal(g.ok, false, JSON.stringify(ctx))
      assert.equal(g.reason, sw.TEXTS_OFF_REASON)
    }
    assert.equal(isTransientBlock(sw.TEXTS_OFF_REASON), true, 'postponed, never cancelled')
    assert.equal(canSendSms(c, { channel: 'manual' }).ok, true, 'a text a person sends by hand still goes')
    assert.equal(canSendSms(c, { channel: 'automation', transactional: true, appointment: true }).ok, true, 'appointment confirmations and reminders still go')
    allOn()
    assert.equal(canSendSms(c, { channel: 'automation' }).ok, true, 'back on')
  } finally { allOn(); mock.timers.reset() }
})

test('emails off: plan emails are refused; answers to the lead still go', async () => {
  onNormalDay()
  try {
    const c = client(mkClient())
    sw.setSendSwitch({ emails_off: true }, 'test')
    for (const cat of ['drip_24', 'home_value_response', 'fb_ad_email', 'fb_listing_campaign']) {
      const r = await sendSequenceEmail(c, { subject: 's', body: 'b' }, cat)
      assert.equal(r.ok, false, cat)
      assert.equal(r.reason, sw.EMAILS_OFF_REASON)
    }
    assert.equal(isTransientBlock(sw.EMAILS_OFF_REASON), true)
    for (const cat of ['appointment_confirmation', 'appointment_reminder', 'home_value_report', 'home_value_followup']) {
      // No SendGrid key in tests, so "let through" shows up as the send being attempted.
      await assert.rejects(() => sendSequenceEmail(c, { subject: 's', body: 'b' }, cat), /SENDGRID_API_KEY/, cat)
    }
    assert.equal(canSendSms(c, { channel: 'automation' }).ok, true, 'the text switch is separate')
  } finally { allOn(); mock.timers.reset() }
})

test('a drip step held by the switch keeps its place and looks again in an hour', async () => {
  const drip = Number(db.run('INSERT INTO drip_campaigns (name, steps) VALUES (?,?)',
    ['Switch drip', JSON.stringify([{ subject: 'hi', body: 'x', delay_days: 0, send_time: '09:00', send_time_end: '17:00' }])]).lastInsertRowid)
  const eid = db.run("INSERT INTO drip_enrollments (drip_id, client_id, status, current_step, next_run_at) VALUES (?,?,'active',0,?)",
    [drip, mkClient(), '2027-02-10T16:00:00.000Z']).lastInsertRowid
  onNormalDay()
  try {
    sw.setSendSwitch({ emails_off: true }, 'test')
    await dripTick()
  } finally { allOn(); mock.timers.reset() }
  const e = db.get('SELECT * FROM drip_enrollments WHERE id=?', [eid])
  assert.equal(e.status, 'active')
  assert.equal(e.current_step, 0, 'the step was not used up')
  assert.equal(e.next_run_at, new Date(NORMAL.getTime() + sw.SWITCH_RECHECK_MS).toISOString())
  assert.equal(db.get("SELECT COUNT(*) c FROM drip_executions WHERE idempotency_key = ?", [`drip${eid}_step0`]).c, 0, 'nothing recorded as sent or failed')
})

test('AI steps are left untouched while their channel is off, so they can never be cancelled', async () => {
  db.setSetting('ai_followup_enabled', '1')
  const text = db.run("INSERT INTO ai_scheduled_actions (client_id, action_type, execute_at, state, payload_json, dedup_key) VALUES (?,?,?,'pending','{}',?)",
    [mkClient(), 'AI_NURTURE_TOUCH', '2027-02-10T15:00:00.000Z', 'switch_text']).lastInsertRowid
  const email = db.run("INSERT INTO ai_scheduled_actions (client_id, action_type, execute_at, state, payload_json, dedup_key) VALUES (?,?,?,'pending','{}',?)",
    [mkClient(), 'AI_FB_AD_EMAIL', '2027-02-10T15:00:00.000Z', 'switch_email']).lastInsertRowid
  onNormalDay()
  try {
    sw.setSendSwitch({ texts_off: true, emails_off: true }, 'test')
    for (let i = 0; i < 15; i++) await runDueAiActions()   // more ticks than MAX_DEFERRALS
  } finally { allOn(); mock.timers.reset() }
  for (const id of [text, email]) {
    const a = db.get('SELECT * FROM ai_scheduled_actions WHERE id=?', [id])
    assert.equal(a.state, 'pending', a.action_type)
    assert.equal(Number(a.attempt_count) || 0, 0, 'no attempt counted')
    assert.equal(a.execute_at, '2027-02-10T15:00:00.000Z', 'not even re-dated')
  }
})

test('automations hold text and email steps on their own switch; enrolling in a drip is not held', () => {
  try {
    sw.setSendSwitch({ texts_off: true }, 'test')
    assert.equal(automationSwitchedOff('send_text'), true)
    assert.equal(automationSwitchedOff('send_email'), false)
    sw.setSendSwitch({ texts_off: false, emails_off: true }, 'test')
    assert.equal(automationSwitchedOff('send_text'), false)
    assert.equal(automationSwitchedOff('send_email'), true)
    assert.equal(automationSwitchedOff('send_property_recommendation'), true)
    assert.equal(automationSwitchedOff('send_drip'), false, 'the drip itself waits on the email switch')
    assert.equal(automationSwitchedOff('add_tag'), false)
  } finally { allOn() }
})

test('a scheduled text stays scheduled while texts are off', async () => {
  const cid = mkClient()
  const id = db.run("INSERT INTO scheduled_texts (client_id, phone, body, send_at, status) VALUES (?,?,?,?,'scheduled')",
    [cid, client(cid).phone, 'hello', '2027-02-10T15:00:00.000Z']).lastInsertRowid
  onNormalDay()
  try {
    sw.setSendSwitch({ texts_off: true }, 'test')
    await runDueScheduledTexts()
  } finally { allOn(); mock.timers.reset() }
  assert.equal(db.get('SELECT status FROM scheduled_texts WHERE id=?', [id]).status, 'scheduled')
})

test('mass texts and emails to several people are refused with a clear reason; one-to-one is not', async () => {
  const { default: inboxRouter } = await import('../server/routes/inbox.js')
  const app = express(); app.use(express.json()); app.use('/api/inbox', inboxRouter); app.use('/api/email', emailRouter)
  const srv = http.createServer(app); await new Promise(r => srv.listen(0, r))
  const base = `http://127.0.0.1:${srv.address().port}`
  const post = (path, body) => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  onNormalDay()
  try {
    sw.setSendSwitch({ texts_off: true, emails_off: true }, 'test')
    const t = await post('/api/inbox/bulk-text', { client_ids: [mkClient(), mkClient()], body: 'hi' })
    assert.equal(t.status, 400)
    assert.match((await t.json()).error, /switched off in Settings/)
    const before = db.get('SELECT COUNT(*) c FROM email_campaigns').c
    const b = await post('/api/email/bulk', { client_ids: [mkClient(), mkClient()], subject: 's', body: 'b' })
    assert.equal(b.status, 400)
    assert.match((await b.json()).error, /switched off in Settings/)
    assert.equal(db.get('SELECT COUNT(*) c FROM email_campaigns').c, before, 'no campaign was created')
    const i = await post('/api/inbox/send', { channel: 'email', client_ids: [mkClient(), mkClient()], subject: 's', body: 'b' })
    assert.equal(i.status, 400)
    assert.match((await i.json()).error, /switched off in Settings/)
    // One person writing to one lead by hand uses the same Bulk route and is not refused.
    assert.equal((await post('/api/email/bulk', { client_ids: [mkClient()], subject: 's', body: 'b' })).status, 200)
  } finally { allOn(); mock.timers.reset(); srv.close() }
})
