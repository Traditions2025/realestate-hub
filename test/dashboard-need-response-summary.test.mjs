// Release 1.4: the Dashboard's "needs response" queue reads the per-lead summary once it is
// filled. It must list the same leads, in the same order, as the original messages query.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import db, { initDb } from '../server/database.js'

await initDb()
const cs = await import('../server/comm-summary.js')
const app = express()
app.use((req, _res, next) => { req.user = { id: 1, role: 'admin', email: 'test-account@example.com', name: 'Test Account' }; next() })
app.use('/api/dashboard', (await import('../server/routes/dashboard.js')).default)
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
test.after(() => server.close())
const get = () => new Promise((resolve, reject) => {
  http.get(`http://127.0.0.1:${server.address().port}/api/dashboard`, r => {
    let t = ''; r.setEncoding('utf8'); r.on('data', d => { t += d }); r.on('end', () => resolve(JSON.parse(t)))
  }).on('error', reject)
})

let ext = 0
const lead = (status = 'new') => db.run("INSERT INTO clients (first_name, last_name, type, status, tags) VALUES ('Test', 'Account', 'buyer', ?, '[]')", [status]).lastInsertRowid
const msg = (cid, channel, direction, minutesAgo) => db.run(
  "INSERT INTO communications (channel, direction, client_id, preview, body, external_id, occurred_at) VALUES (?, ?, ?, 'Is the house still available?', 'Is the house still available?', ?, datetime('now', ?))",
  [channel, direction, cid, 'nr-' + (++ext), `-${minutesAgo} minutes`])

// Waiting on us: their last text/email is newer than ours (or we never answered).
const a = lead(); msg(a, 'text', 'outgoing', 300); msg(a, 'text', 'incoming', 60)
const b = lead(); msg(b, 'email', 'incoming', 120)
const c = lead(); msg(c, 'email', 'outgoing', 500); msg(c, 'text', 'incoming', 30)
// Not waiting: we answered last, a call does not count, junk never counts.
const d = lead(); msg(d, 'text', 'incoming', 200); msg(d, 'email', 'outgoing', 100)
const e = lead(); msg(e, 'call', 'incoming', 10)
const f = lead('junk'); msg(f, 'text', 'incoming', 5)

test('needs-response: the summary gives the same count and the same leads in the same order', async () => {
  cs._setCommSummaryReadyForTest(false)
  const fromMessages = await get()
  cs._setCommSummaryReadyForTest(true)
  const fromSummary = await get()
  assert.equal(fromSummary.cards.need_response, fromMessages.cards.need_response)
  assert.ok(fromMessages.cards.need_response >= 3, 'the fixture makes leads wait on us')
  assert.deepEqual(fromSummary.attention, fromMessages.attention)
})
