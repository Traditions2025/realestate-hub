// Closed Date on the lead profile: the day they closed on their home (John, 2026-12-11).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import express from 'express'
import db, { initDb } from '../server/database.js'
await initDb()
const { default: clientsRouter } = await import('../server/routes/clients.js')
const app = express(); app.use(express.json()); app.use('/api/clients', clientsRouter)
const srv = http.createServer(app); await new Promise(r => srv.listen(0, r))
after(() => srv.close())
const url = (p) => `http://127.0.0.1:${srv.address().port}/api/clients${p}`
const put = (id, body) => fetch(url('/' + id), { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
let seq = 0
const mk = (closed = null) => Number(db.run('INSERT INTO clients (first_name, last_name, type, status, email, closed_date) VALUES (?,?,?,?,?,?)',
  ['Closing', 'Case' + (++seq), 'buyer', 'closed', `closing${seq}@example.com`, closed]).lastInsertRowid)
const stored = (id) => db.get('SELECT closed_date FROM clients WHERE id=?', [id]).closed_date

test('a closed date saves on the profile and comes back with the lead', async () => {
  const id = mk()
  assert.equal((await put(id, { closed_date: '2026-05-14' })).status, 200)
  assert.equal(stored(id), '2026-05-14')
  assert.equal((await (await fetch(url('/' + id))).json()).closed_date, '2026-05-14')
})

test('a typed 5/14/2026 is stored in the one date format', async () => {
  const id = mk()
  await put(id, { closed_date: '5/14/2026' })
  assert.equal(stored(id), '2026-05-14')
})

test('it can be cleared, and saving another field leaves it alone', async () => {
  const id = mk('2026-05-14')
  await put(id, { city: 'Marion' })
  assert.equal(stored(id), '2026-05-14')
  await put(id, { closed_date: '' })
  assert.ok(!stored(id))
})

test('merging two records keeps the closed date when only the duplicate has it', async () => {
  const keep = mk(), dup = mk('2021-07-30')
  const r = await fetch(url('/merge'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ primary_id: keep, duplicate_ids: [dup] }) })
  assert.equal(r.status, 200, await r.text())
  assert.equal(stored(keep), '2021-07-30')
})
