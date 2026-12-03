// THE DASHBOARD RUNS scheduling.js initScheduling() ONCE PER PROCESS, NOT ON EVERY POLL
// (review of df9a8da, 2026-12-03)
//
// df9a8da made GET /api/dashboard call initScheduling() (its schema DDL) so that the
// cancelled-appointment filter never meets a missing appt_status column. The Dashboard
// polls, so that was the DDL on every request. A module-level flag now runs it once; a
// failed run is retried on the next request.
//
// Needs --experimental-test-module-mocks (as `npm test` passes). scheduling.js is replaced
// by its real exports with a counting initScheduling, so only the dashboard's own calls
// are counted (appointmentScoreboard() calls the real one internally, unchanged).
import { test, mock, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import db, { initDb } from '../server/database.js'

for (const k of ['ANTHROPIC_API_KEY', 'TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'SENDGRID_API_KEY', 'FUB_API_KEY'])
  delete process.env[k]

await initDb()
const real = await import('../server/scheduling.js?real')
let calls = 0, failNext = false
mock.module('../server/scheduling.js', {
  namedExports: {
    ...real,
    initScheduling: () => {
      calls++
      if (failNext) { failNext = false; throw new Error('test: simulated initScheduling failure') }
      return real.initScheduling()
    },
  },
})
const dashboardRouter = (await import('../server/routes/dashboard.js')).default

const app = express()
app.use(express.json())
app.use('/api/dashboard', dashboardRouter)
let srv, base
const origError = console.error
before(async () => {
  console.error = () => {}   // the simulated failure is logged by the route's safe()
  srv = app.listen(0)
  await new Promise(r => srv.once('listening', r))
  base = `http://127.0.0.1:${srv.address().port}/api/dashboard`
})
after(() => { console.error = origError; try { srv.close() } catch {} })

test('a failed first run is retried, then initScheduling runs once for any number of polls', async () => {
  failNext = true
  assert.equal((await fetch(base + '/')).status, 200)
  assert.equal(calls, 1, 'first poll tried')
  for (let i = 0; i < 5; i++) assert.equal((await fetch(base + '/')).status, 200)
  assert.equal(calls, 2, `one retry after the failure, then none: ${calls} calls for 6 polls`)
  assert.ok(db.all('PRAGMA table_info(calendar_events)').some(c => c.name === 'appt_status'), 'the column the filter needs exists')
})
