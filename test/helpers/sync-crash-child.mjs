// Child process for test/sync-transaction-durability.test.mjs. NOT a test file itself.
//
// Runs ONE background sync job against a private temp database (DB_DIR is set by the
// parent to a directory it created), with the network replaced by a fake: Sierra / FUB
// pages are served from fixtures, and every other host is refused. Nothing in here can
// reach a real API, send an email or a text.
//
//   node sync-crash-child.mjs <job> crash   - serve page 1, then HANG on page 2. While the
//       job is suspended at that await, post an inbound text through the real
//       /api/inbox/twilio-inbound route, print READY, and wait to be killed.
//   node sync-crash-child.mjs <job> resume  - serve every page, run the job to completion,
//       print RESULT {...} and exit.
//
// <job> is one of: sierra-incremental | watch-sweep | sierra-sync-since | fub-activity
import express from 'express'

const [job, mode] = process.argv.slice(2)
const realFetch = globalThis.fetch
const outbound = []          // every non-local host the code tried to reach
let page2Asked
const page2Requested = new Promise(r => { page2Asked = r })

const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } })
const hang = (signal) => new Promise((_, reject) => {
  if (signal) signal.addEventListener('abort', () => reject(signal.reason), { once: true })
})
const lead = (id, extra = {}) => ({
  id, firstName: 'Test', lastName: `Account${id}`, email: `test.account.${id}@example.invalid`,
  leadStatus: 'New', leadType: 'Buyer', tags: [], ...extra,
})
const SIERRA_PAGES = { 1: [lead(910001), lead(910002)], 2: [lead(910003)] }

globalThis.fetch = async (input, opts = {}) => {
  const u = new URL(String(input instanceof Request ? input.url : input))
  if (u.hostname === '127.0.0.1') return realFetch(input, opts)
  outbound.push(`${String(opts.method || 'GET').toUpperCase()} ${u.hostname}`)
  if (/sierrainteractive/.test(u.hostname) && u.pathname === '/leads/find') {
    const page = Number(u.searchParams.get('pageNumber') || 1)
    if (page === 2) { page2Asked(); if (mode === 'crash') return hang(opts.signal) }
    return json({ success: true, data: { leads: SIERRA_PAGES[page] || [], totalPages: 2 } })
  }
  if (u.hostname === 'api.followupboss.com' && u.pathname === '/v1/events') {
    const p2 = u.searchParams.get('next') === 'p2'
    const ev = (id) => ({ id, personId: 777, type: 'Viewed Property', occurred: `2026-11-30T10:${String(id % 60).padStart(2, '0')}:00Z`,
      property: { mlsNumber: `MLS${id}`, street: `${id} Test St`, city: 'Cedar Rapids', state: 'IA', code: '52402', price: 250000 } })
    if (!p2) return json({ events: [210, 209, 208, 207, 206].map(ev), _metadata: { nextLink: 'https://api.followupboss.com/v1/events?limit=100&sort=-created&next=p2' } })
    page2Asked()
    if (mode === 'crash') return hang(opts.signal)
    return json({ events: [205, 204, 203, 202, 201, 200, 199].map(ev), _metadata: { nextLink: null } })
  }
  throw new Error(`network blocked in test: ${u.hostname}`)
}

const db = (await import('../../server/database.js')).default
const { initDb } = await import('../../server/database.js')
await initDb()
// Is a transaction open on the shared connection right now? (inTransaction is the new
// export; on the unmodified code fall back to its bulk-depth flag.)
const inTx = () => (db.inTransaction ? db.inTransaction() : db.inBulkMode())
// Turn the fresh-lead AI hook on (processLead fires it for every NEW lead), so the test
// can check a resumed sync does not fire it a second time for a lead it already added.
db.setSetting('ai_auto_enroll_mode', 'fresh')

if (job === 'fub-activity' && mode === 'crash') {
  // A linked client and an existing cursor, so the incremental feed has work to do.
  if (!db.get('SELECT id FROM clients WHERE fub_person_id = 777')) {
    db.run("INSERT INTO clients (first_name, last_name, email, type, fub_person_id) VALUES ('Test','Account777','test.account.777@example.invalid','buyer',777)")
  }
  db.setSetting('fub_last_event_id', '200')
}

// A bare Express app with only the routers this scenario needs (never server/index.js).
const app = express()
app.use(express.json())
app.use(express.urlencoded({ extended: false }))
app.use('/api/inbox', (await import('../../server/routes/inbox.js')).default)
app.use('/api/sierra', (await import('../../server/routes/sierra.js')).default)
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
const base = `http://127.0.0.1:${server.address().port}`

async function startJob() {
  const sched = await import('../../server/scheduler.js')
  if (job === 'sierra-incremental') return sched.runIncrementalNow()
  if (job === 'watch-sweep') return sched.watchStatusSweep()
  if (job === 'fub-activity') {
    if (typeof sched.syncFubActivityIncremental !== 'function') { console.log('NOT_EXPORTED'); process.exit(3) }
    return sched.syncFubActivityIncremental()
  }
  if (job === 'sierra-sync-since') {
    const r = await realFetch(`${base}/api/sierra/sync-since`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ since: '2026-11-01' }) })
    return r.json()
  }
  throw new Error('unknown job ' + job)
}

if (mode === 'crash') {
  startJob().catch(() => {})
  await page2Requested
  // The job is now suspended at `await fetch(page 2)`. An unrelated inbound text arrives
  // through the production webhook route, exactly as Twilio would deliver it.
  const form = new URLSearchParams({ From: '+13195550199', To: '+13193431562', Body: 'Is the house on Test St still available?', MessageSid: 'SMdurability0001', NumMedia: '0' })
  const r = await realFetch(`${base}/api/inbox/twilio-inbound`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form })
  await r.text()
  const seen = db.get("SELECT COUNT(*) n FROM communications WHERE external_id = 'twilio_SMdurability0001'").n
  console.log(`READY inTransaction=${inTx()} inboundVisibleInChild=${seen}`)
  setInterval(() => {}, 1 << 30)   // stay alive until the parent kills us mid-sync
} else {
  const result = await startJob()
  await new Promise(r => setTimeout(r, 500))   // let fire-and-forget hooks (import().then) finish
  console.log('RESULT ' + JSON.stringify({ result, outbound, inTransaction: inTx() }))
  server.close()
  process.exit(0)
}
