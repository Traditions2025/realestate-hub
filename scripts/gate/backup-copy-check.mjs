// RELEASE GATE, part 2: the code of THIS checkout against a disposable copy of a real backup.
// Run by scripts/release-gate.mjs in its own process (DB_DIR must point at a temp folder that
// holds a COPY named realestate-hub.db; this process starts the database there, never the live
// one). Not the Hub server: only the page routes are mounted, on 127.0.0.1, with every API key
// removed from the environment. Prints timings and plans, never data. Exit 1 on any failure.
//
// Why: the 2-3 Dec freezes came from query plans that only go wrong on production-sized data
// (a leftover index plus no planner statistics). Unit tests on small databases cannot see that.
import http from 'node:http'
import express from 'express'

for (const k of Object.keys(process.env)) if (/KEY|TOKEN|SECRET|PASSWORD|SID|AUTH/i.test(k)) delete process.env[k]
if (!process.env.DB_DIR) { console.error('DB_DIR is not set'); process.exit(2) }

// Budgets on a developer machine. Render's disk is slower (about 2-10x), so these leave room.
const PAGES = [
  ['/api/clients?limit=100', 1500], ['/api/clients/status-counts', 500], ['/api/clients/smart-lists', 4000],
  ['/api/clients?smart=responded_email&limit=100', 1500], ['/api/clients?smart=cx_no_response&limit=100', 1500],
  ['/api/clients?sort=last_text_recent&limit=100', 2000],
  ['/api/inbox', 1500], ['/api/inbox?folder=sent', 1500], ['/api/inbox?unread=1', 1500], ['/api/inbox/counts', 500],
  ['/api/dashboard', 4000], ['/api/dashboard/totals', 1000],
]
// Per-lead message lookups must use the per-lead index, whatever other indexes exist.
const PLAN_CHECKS = [
  ['latest text from a lead', "SELECT MAX(co.occurred_at) FROM communications co WHERE co.client_id = ? AND co.channel = 'text' AND co.direction = 'incoming'", /idx_comm_client/],
  ['has the lead replied by email', "SELECT 1 FROM communications co WHERE co.client_id = ? AND co.channel = 'email' AND co.direction = 'incoming' LIMIT 1", /idx_comm_client/],
]

const dbm = await import('../../server/database.js')
const t0 = Date.now()
await dbm.initDb()
const db = dbm.default
console.log(`startup on the copy: ${((Date.now() - t0) / 1000).toFixed(1)} s`)
try {
  const cs = await import('../../server/comm-summary.js')
  while (cs.fillTotalsStep && !cs.fillTotalsStep(db).done) {}
  while (!cs.fillStep(db).done) {}
  while (cs.recomputeStale(db, 500)) {}
} catch (e) { console.log(`(summary fill skipped: ${e.message})`) }

let failed = 0
for (const [label, sql, want] of PLAN_CHECKS) {
  const plan = db.all('EXPLAIN QUERY PLAN ' + sql, [1]).map(r => r.detail).join(' | ')
  const ok = want.test(plan)
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} plan: ${label}: ${plan}`)
}

const app = express()
app.use((req, _res, next) => { req.user = { id: 1, role: 'admin', email: 'test-account@example.com', name: 'Test Account' }; next() })
app.use('/api/clients', (await import('../../server/routes/clients.js')).default)
app.use('/api/inbox', (await import('../../server/routes/inbox.js')).default)
app.use('/api/dashboard', (await import('../../server/routes/dashboard.js')).default)
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
const get = (path) => new Promise(resolve => {
  const s = Date.now()
  http.get(`http://127.0.0.1:${server.address().port}${path}`, res => { res.resume(); res.on('end', () => resolve({ status: res.statusCode, ms: Date.now() - s })) })
    .on('error', e => resolve({ status: 'ERR ' + e.message, ms: Date.now() - s }))
})
for (const [path, budget] of PAGES) {
  const a = await get(path)
  const ok = a.status === 200 && a.ms <= budget
  if (!ok) failed++
  console.log(`${ok ? 'PASS' : 'FAIL'} page ${path.padEnd(48)} ${String(a.ms).padStart(6)} ms (budget ${budget}) status ${a.status}`)
}
server.close()
console.log(failed ? `BACKUP-COPY CHECK FAILED: ${failed} problem(s)` : 'BACKUP-COPY CHECK PASSED')
process.exit(failed ? 1 : 0)
