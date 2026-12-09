// Start over (John, 2026-12-09): after a corrected phone number, the Cancelled/Expired
// campaign must be able to begin again at text #1. Re-enroll keeps its place.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'

const DIR = join(os.tmpdir(), 'hubcxso_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR

const { default: db, initDb } = await import('../server/database.js')
await initDb()
const CX = await import('../server/cx-connect.js')

const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10)
let seq = 0
function mkStopped() {
  const id = 940000 + (++seq)
  db.run(`INSERT OR REPLACE INTO clients (id, first_name, last_name, phone, address, city, status, type, mls_status, off_market_date)
          VALUES (?,?,?,?,?,?,?,?,?,?)`,
    [id, 'Test', 'Account ' + seq, '3195551212', '1158 Test St SE', 'Cedar Rapids', 'watch', 'seller', 'Cancelled', daysAgo(34)])
  db.run(`INSERT OR REPLACE INTO cx_campaign (client_id, status, enrolled_at, enrolled_by, attempt_count, last_sent_at, last_angle, next_send_at, stop_reason, stopped_at, updated_at)
          VALUES (?, 'ineligible', ?, 'bulk', 1, ?, 'INTRO', NULL, 'WRONG_NUMBER: number undeliverable (likely landline)', ?, ?)`,
    [id, daysAgo(22), daysAgo(22), daysAgo(22), daysAgo(22)])
  return id
}
const row = (id) => db.get('SELECT * FROM cx_campaign WHERE client_id=?', [id])

test('Start over puts the lead back at text #1', async () => {
  const id = mkStopped()
  const r = await CX.resumeCampaign(id, { restart: true })
  assert.equal(r.ok, true, JSON.stringify(r))
  const en = row(id)
  assert.equal(en.status, 'active')
  assert.equal(en.attempt_count, 0, 'next send must be attempt 1, the intro')
  assert.equal(en.last_angle, null)
  assert.equal(en.stop_reason, null)
  assert.ok(en.next_send_at, 'scheduled to send')
  assert.ok(db.get("SELECT id FROM cx_campaign_log WHERE client_id=? AND event='restarted'", [id]), 'logged')
})

test('Re-enroll still keeps its place (unchanged behaviour)', async () => {
  const id = mkStopped()
  const r = await CX.resumeCampaign(id)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(row(id).attempt_count, 1)
  assert.equal(row(id).last_angle, 'INTRO')
})

test('Start over runs the same safety checks (a Do Not Contact lead is refused)', async () => {
  const id = mkStopped()
  db.run("UPDATE clients SET status='donotcontact' WHERE id=?", [id])
  const r = await CX.resumeCampaign(id, { restart: true })
  assert.equal(r.ok, false)
  assert.equal(row(id).attempt_count, 1, 'nothing reset when refused')
  assert.equal(row(id).status, 'ineligible')
})
