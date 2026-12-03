// TODAY'S APPOINTMENTS MUST SHOW ON THE DASHBOARD (owner checklist: "Calendar appointments
// display correctly", 2026-12-02)
//
// The query behind todays_events ordered by COALESCE(start_time, "99:99"). better-sqlite3
// is built with SQLITE_DQS=0, so "99:99" is read as a COLUMN NAME and SQLite throws
// `no such column`. The route's safe() wrapper swallowed the error and returned [], so the
// Dashboard said "No appointments scheduled today", the appointments KPI read 0 and the
// Today's Schedule list was empty, every day, while calendar events synced fine.
// Production logged that error on every Dashboard poll.
//
// Runs the REAL dashboard router on a bare Express app against this file's private DB.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import db, { initDb } from '../server/database.js'

for (const k of ['ANTHROPIC_API_KEY', 'TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'SENDGRID_API_KEY', 'FUB_API_KEY'])
  delete process.env[k]

await initDb()
const dashboardRouter = (await import('../server/routes/dashboard.js')).default

const app = express()
app.use(express.json())
app.use('/api/dashboard', dashboardRouter)

let srv, base
const logged = []
const origError = console.error
before(async () => {
  console.error = (...a) => { logged.push(a.join(' ')); origError(...a) }
  srv = app.listen(0)
  await new Promise(r => srv.once('listening', r))
  base = `http://127.0.0.1:${srv.address().port}/api/dashboard`
})
after(() => { console.error = origError; try { srv.close() } catch {} })

// The dashboard's "today" is the America/Chicago calendar day.
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago' }).format(new Date())
const add = (title, start) => db.run(
  'INSERT INTO calendar_events (title, event_type, event_date, start_time, location) VALUES (?,?,?,?,?)',
  [title, 'Showing', today, start, 'Test Account address']).lastInsertRowid

// Runs first, on a schema where scheduling.js has NOT yet added appt_status, so a cancelled
// filter that assumed the column would bring the always-empty failure straight back.
test('today\'s calendar events are returned, timed ones first, the untimed one last', async () => {
  add('Test Account showing 2pm', '14:00')
  add('Test Account all-day', null)
  add('Test Account showing 9am', '09:00')
  db.run('INSERT INTO calendar_events (title, event_type, event_date, start_time) VALUES (?,?,?,?)',
    ['Test Account tomorrow', 'Showing', '2999-01-01', '08:00'])

  const r = await fetch(base + '/')
  assert.equal(r.status, 200)
  const d = await r.json()

  assert.deepEqual(d.todays_events.map(e => e.title),
    ['Test Account showing 9am', 'Test Account showing 2pm', 'Test Account all-day'],
    'all three of today\'s events, in start-time order, the event with no time last')
  assert.equal(d.cards.appointments_today, 3, 'the appointments KPI counts them')
  const sched = d.schedule.filter(s => /^Test Account/.test(s.title)).map(s => s.title)
  assert.deepEqual(sched, ['Test Account showing 9am', 'Test Account showing 2pm', 'Test Account all-day'],
    'Today\'s Schedule lists them too')
  assert.ok(!logged.some(l => /no such column/i.test(l)), `no SQL error was swallowed: ${logged.filter(l => /no such column/i.test(l)).join(' | ')}`)
})

test('a cancelled appointment is not counted or listed (review finding F6)', async () => {
  // appt_status is added to calendar_events by scheduling.js initScheduling(), as in production.
  const { initScheduling } = await import('../server/scheduling.js')
  initScheduling()
  const id = add('Test Account cancelled 11am', '11:00')
  db.run("UPDATE calendar_events SET appt_status = 'cancelled' WHERE id = ?", [id])
  const kept = add('Test Account confirmed 4pm', '16:00')
  db.run("UPDATE calendar_events SET appt_status = 'confirmed' WHERE id = ?", [kept])

  const d = await (await fetch(base + '/')).json()
  const titles = d.todays_events.map(e => e.title)
  assert.ok(!titles.includes('Test Account cancelled 11am'), 'cancelled event is not in todays_events')
  assert.ok(titles.includes('Test Account confirmed 4pm'), 'a confirmed appointment still shows')
  assert.equal(d.cards.appointments_today, 4, 'three plain events + the confirmed one')
  assert.ok(!d.schedule.some(s => s.title === 'Test Account cancelled 11am'), 'not on Today\'s Schedule either')
})
