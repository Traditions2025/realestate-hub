// No email on Dec 24, 25, 31 or Jan 1, 2 (John, 2026-12-10: "block all emails on dec 24
// and 25 and 31 and January 1 and 2").
//
// Since 2026-12-18 automated texts stop on the same five days too (isUsHoliday includes
// them): "should be no emails, no auto text, no drip, on those days".
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import db, { initDb } from '../server/database.js'
await initDb()
const { isUsHoliday, isEmailBlackoutDay, isNoEmailDay, bumpPastNoEmailDays, bumpPastHolidays } = await import('../server/holidays.js')
const { default: emailRouter, sendSequenceEmail } = await import('../server/routes/email.js')
const { enrollInDrip, dripTick } = await import('../server/routes/drips.js')

const noonCT = (ymd) => new Date(ymd + 'T18:00:00Z')
const ctDay = (iso) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso))
const at = (ymd) => mock.timers.enable({ apis: ['Date'], now: noonCT(ymd) })
const BLOCKED = ['2026-12-24', '2026-12-25', '2026-12-31', '2027-01-01', '2027-01-02']
const OPEN = ['2026-12-23', '2027-01-04', '2027-12-23', '2027-12-30']

let seq = 0
const mkClient = () => Number(db.run(
  'INSERT INTO clients (first_name, last_name, type, status, email, email_status) VALUES (?,?,?,?,?,?)',
  ['Blackout', 'Case' + (++seq), 'seller', 'new', `blackout${seq}@example.com`, 'ValidAddress']).lastInsertRowid)
const client = (id) => db.get('SELECT * FROM clients WHERE id=?', [id])

test('the five days are blocked for email, the days around them are not', () => {
  for (const d of BLOCKED) assert.equal(isNoEmailDay(noonCT(d)), true, d)
  for (const d of OPEN) assert.equal(isNoEmailDay(noonCT(d)), false, d)
  assert.equal(isNoEmailDay(noonCT('2030-12-24')), true, 'every year')
})

test('the day is the Central day, start to finish', () => {
  assert.equal(isEmailBlackoutDay(new Date('2026-12-24T05:59:00Z')), false, 'Dec 23, 11:59 PM CT')
  assert.equal(isEmailBlackoutDay(new Date('2026-12-24T06:00:00Z')), true, 'Dec 24, midnight CT')
  assert.equal(isEmailBlackoutDay(new Date('2028-01-03T05:59:00Z')), true, 'Jan 2, 11:59 PM CT')
  assert.equal(isEmailBlackoutDay(new Date('2028-01-03T06:00:00Z')), false, 'Jan 3, midnight CT')
})

test('automated texts stop on the same five days (John, 2026-12-18), and not around them', () => {
  for (const d of BLOCKED) assert.equal(isUsHoliday(noonCT(d)), true, d)
  for (const d of OPEN) assert.equal(isUsHoliday(noonCT(d)), false, d)
  assert.equal(isUsHoliday(noonCT('2030-12-24')), true, 'every year')
})

test('2026 break: no email or drip Dec 24 - Jan 3; texts off too except Dec 28-30; all back Mon Jan 4 (John, 2026-12-24 and 12-28)', async () => {
  const { automationBlockedToday } = await import('../server/routes/automations.js')
  const c = client(mkClient())
  const BREAK = ['2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']
  const TEXTS_ON = new Set(['2026-12-28', '2026-12-29', '2026-12-30'])
  for (const d of BREAK) {
    const textOff = !TEXTS_ON.has(d)
    assert.equal(isUsHoliday(noonCT(d)), textOff, `automated text ${textOff ? 'off' : 'on'} on ${d}`)
    assert.equal(isNoEmailDay(noonCT(d)), true, `no email or drip on ${d}`)
    assert.equal(automationBlockedToday('send_text', noonCT(d)), textOff)
    assert.equal(automationBlockedToday('send_email', noonCT(d)), true)
    at(d)
    try {
      const r = await sendSequenceEmail(c, { subject: 's', body: 'b' }, 'drip_20')
      assert.equal(r.ok, false, `drip email refused on ${d}`)
    } finally { mock.timers.reset() }
  }
  assert.equal(isUsHoliday(noonCT('2027-01-04')), false, 'texts back on Monday Jan 4')
  assert.equal(isNoEmailDay(noonCT('2027-01-04')), false, 'emails and drips back on Monday Jan 4')
  assert.equal(isUsHoliday(noonCT('2026-12-23')), false, 'Dec 23 was a normal day')
  assert.equal(isUsHoliday(noonCT('2027-12-26')), false, 'a one-off, not every year')
  assert.equal(isNoEmailDay(noonCT('2027-12-28')), false, 'a one-off, not every year')
  assert.equal(isUsHoliday(noonCT('2028-01-03')), false, 'a one-off, not every year')
})

test('an email due on a blocked day moves to the next open day at the same time', () => {
  assert.equal(bumpPastNoEmailDays('2026-12-24T18:00:00.000Z'), '2027-01-04T18:00:00.000Z', '2026 break: held until Mon Jan 4')
  assert.equal(bumpPastNoEmailDays('2027-12-24T18:00:00.000Z'), '2027-12-26T18:00:00.000Z', 'other years: Dec 26')
  assert.equal(bumpPastNoEmailDays('2026-12-31T18:00:00.000Z'), '2027-01-04T18:00:00.000Z')
  assert.equal(bumpPastHolidays('2026-12-26T18:00:00.000Z'), '2026-12-28T18:00:00.000Z', 'texts: back on Dec 28')
  assert.equal(bumpPastHolidays('2026-12-31T18:00:00.000Z'), '2027-01-04T18:00:00.000Z', 'texts: Dec 31 - Jan 3 off')
  assert.equal(bumpPastNoEmailDays('2026-12-28T18:00:00.000Z'), '2027-01-04T18:00:00.000Z', 'emails: still off Dec 28')
  assert.equal(bumpPastNoEmailDays('2026-12-23T18:00:00.000Z'), '2026-12-23T18:00:00.000Z')
})

test('sendSequenceEmail refuses on every blocked day, for drips and the home value sequence', async () => {
  const c = client(mkClient())
  for (const d of BLOCKED) {
    at(d)
    try {
      for (const cat of ['drip_20', 'home_value_response', 'fb_ad_email']) {
        const r = await sendSequenceEmail(c, { subject: 's', body: 'b' }, cat)
        assert.equal(r.ok, false, `${cat} on ${d}`)
        assert.match(r.reason, /no emails|holiday/i)
      }
    } finally { mock.timers.reset() }
  }
})

test('an answer to something the lead just did still goes', async () => {
  const c = client(mkClient())
  at('2026-12-24')
  try {
    for (const cat of ['appointment_confirmation', 'appointment_reminder', 'home_value_followup', 'home_value_report']) {
      // No SendGrid key in tests, so "let through" shows up as the send being attempted.
      await assert.rejects(() => sendSequenceEmail(c, { subject: 's', body: 'b' }, cat), /SENDGRID_API_KEY/, cat)
    }
  } finally { mock.timers.reset() }
})

test('a drip step due on Dec 24 waits for Mon Jan 4 (2026 break) and keeps its place', async () => {
  const drip = Number(db.run('INSERT INTO drip_campaigns (name, steps) VALUES (?,?)',
    ['Blackout drip', JSON.stringify([{ subject: 'hi', body: 'x', delay_days: 0, send_time: '09:00', send_time_end: '17:00' }])]).lastInsertRowid)
  const cid = mkClient()
  const eid = db.run("INSERT INTO drip_enrollments (drip_id, client_id, status, current_step, next_run_at) VALUES (?,?,'active',0,?)",
    [drip, cid, '2026-12-24T16:00:00.000Z']).lastInsertRowid
  at('2026-12-24')
  try { await dripTick() } finally { mock.timers.reset() }
  const e = db.get('SELECT * FROM drip_enrollments WHERE id=?', [eid])
  assert.equal(e.status, 'active')
  assert.equal(e.current_step, 0, 'the step was not used up')
  assert.equal(ctDay(e.next_run_at), '2027-01-04')
})

test('someone enrolled on Dec 31 is first emailed Jan 4 (2026 break)', () => {
  const drip = Number(db.run('INSERT INTO drip_campaigns (name, steps) VALUES (?,?)',
    ['Blackout drip 2', JSON.stringify([{ subject: 'hi', body: 'x', delay_days: 0, send_time: '09:00', send_time_end: '17:00' }])]).lastInsertRowid)
  const cid = mkClient()
  at('2026-12-31')
  let id
  try { id = enrollInDrip(drip, cid) } finally { mock.timers.reset() }
  assert.equal(ctDay(db.get('SELECT next_run_at FROM drip_enrollments WHERE id=?', [id]).next_run_at), '2027-01-04')
})

test('Bulk Email refuses on a blocked day and sends nothing', async () => {
  const app = express(); app.use(express.json()); app.use('/api/email', emailRouter)
  const srv = http.createServer(app); await new Promise(r => srv.listen(0, r))
  const cid = mkClient(), before = db.get('SELECT COUNT(*) c FROM email_campaigns').c
  at('2026-12-25')
  try {
    const post = (client_ids) => fetch(`http://127.0.0.1:${srv.address().port}/api/email/bulk`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_ids, subject: 's', body: 'b' }) })
    const r = await post([cid, mkClient()])
    assert.equal(r.status, 400)
    assert.match((await r.json()).error, /paused/i)
    assert.equal(db.get('SELECT COUNT(*) c FROM email_campaigns').c, before, 'no campaign was created')
    // One person writing to one lead by hand uses the same route and is not refused.
    assert.equal((await post([cid])).status, 200)
  } finally { mock.timers.reset(); srv.close() }
})

test('the Inbox refuses one email to several leads on a blocked day', async () => {
  const { default: inboxRouter } = await import('../server/routes/inbox.js')
  const app = express(); app.use(express.json()); app.use('/api/inbox', inboxRouter)
  const srv = http.createServer(app); await new Promise(r => srv.listen(0, r))
  const ids = [mkClient(), mkClient()]
  at('2027-01-02')
  try {
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/inbox/send`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'email', client_ids: ids, subject: 's', body: 'b' }) })
    assert.equal(r.status, 400)
    assert.match((await r.json()).error, /paused/i)
  } finally { mock.timers.reset(); srv.close() }
})

test('the Facebook ad follow-up email is postponed to the next open day at 9 AM, not lost', async () => {
  const { runDueAiActions } = await import('../server/ai-followup/scheduler.js')
  db.setSetting('ai_followup_enabled', '1')
  const cases = [['2026-12-24T15:05:00.000Z', '2027-01-04T15:00:00.000Z'], ['2026-12-31T20:00:00.000Z', '2027-01-04T15:00:00.000Z'], ['2027-01-01T20:00:00.000Z', '2027-01-04T15:00:00.000Z']]
  for (const [when, expected] of cases) {
    const id = db.run("INSERT INTO ai_scheduled_actions (client_id, action_type, execute_at, state, payload_json, dedup_key) VALUES (?,?,?,'pending','{}',?)",
      [mkClient(), 'AI_FB_AD_EMAIL', when, 'blackout_' + when]).lastInsertRowid
    mock.timers.enable({ apis: ['Date'], now: new Date(when) })
    try { await runDueAiActions() } finally { mock.timers.reset() }
    const a = db.get('SELECT * FROM ai_scheduled_actions WHERE id=?', [id])
    assert.equal(a.state, 'pending', `still queued (${a.error})`)
    assert.equal(a.execute_at, expected)
  }
})

test('an automation holds both its email and its text on Dec 24', async () => {
  const { automationBlockedToday } = await import('../server/routes/automations.js')
  assert.equal(automationBlockedToday('send_email', noonCT('2026-12-24')), true)
  assert.equal(automationBlockedToday('send_property_recommendation', noonCT('2026-12-24')), true)
  assert.equal(automationBlockedToday('send_text', noonCT('2026-12-24')), true)
  assert.equal(automationBlockedToday('send_text', noonCT('2026-12-23')), false)
  assert.equal(automationBlockedToday('send_text', noonCT('2026-12-25')), true, 'the holiday rule still covers texts')
  assert.equal(automationBlockedToday('send_email', noonCT('2026-12-23')), false)
  assert.equal(automationBlockedToday('add_tag', noonCT('2026-12-24')), false)
})
