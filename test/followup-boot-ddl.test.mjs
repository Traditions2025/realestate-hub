// NO DATABASE WORK BEFORE THE DATABASE EXISTS (2026-12-02)
//
// routes/followup.js ran `CREATE TABLE IF NOT EXISTS followup_recommendations` at module
// scope. server/index.js imports its routers statically, and ESM evaluates every imported
// module BEFORE index.js's own body runs initDb(), so on every production boot that block
// ran against an unopened database and threw "Cannot read properties of undefined (reading
// 'run')", which its try/catch logged and swallowed. The table was always created anyway,
// by the identical statement in database.js initDb(); the module-scope copy was dead code
// that produced a misleading error on every boot.
//
// This file reproduces the boot order: import the router first, initialise second.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'

for (const k of ['ANTHROPIC_API_KEY', 'FUB_API_KEY', 'SENDGRID_API_KEY']) delete process.env[k]

const logged = []
const origError = console.error
console.error = (...a) => { logged.push(a.map(String).join(' ')); origError(...a) }
// Same order as server/index.js: the router module is evaluated before initDb() runs.
const followupRouter = (await import('../server/routes/followup.js')).default
const { default: db, initDb } = await import('../server/database.js')
await initDb()
console.error = origError

const express = (await import('express')).default
const app = express()
app.use(express.json())
app.use('/api/followup', followupRouter)
let srv, base
before(async () => {
  srv = app.listen(0)
  await new Promise(r => srv.once('listening', r))
  base = `http://127.0.0.1:${srv.address().port}/api/followup`
})
after(() => { try { srv.close() } catch {} })

test('importing the followup router before initDb logs no table-init error', () => {
  const bad = logged.filter(l => /\[followup\]/.test(l))
  assert.deepEqual(bad, [], 'the router must not touch the database at import time')
})

test('initDb still creates followup_recommendations with its columns', () => {
  const cols = db.all('PRAGMA table_info(followup_recommendations)').map(c => c.name)
  assert.deepEqual(cols, ['client_id', 'data', 'fub_data', 'fingerprint', 'analyzed_at'])
})

test('the cached-recommendation route works: empty, then with a stored analysis', async () => {
  const cid = db.run('INSERT INTO clients (first_name, last_name, type) VALUES (?,?,?)', ['Followup', 'Test Account', 'buyer']).lastInsertRowid
  let r = await fetch(`${base}/${cid}`)
  assert.equal(r.status, 200)
  assert.equal((await r.json()).exists, false)

  db.run('INSERT INTO followup_recommendations (client_id, data, fingerprint, analyzed_at) VALUES (?,?,?,?)',
    [cid, JSON.stringify({ summary: 'Test Account summary' }), 'x', '2026-12-01T00:00:00.000Z'])
  r = await fetch(`${base}/${cid}`)
  assert.equal(r.status, 200)
  const d = await r.json()
  assert.equal(d.exists, true)
  assert.equal(d.summary, 'Test Account summary')
  assert.equal(d.stale, true, 'fingerprint differs from the client, so it is flagged for refresh')
})
