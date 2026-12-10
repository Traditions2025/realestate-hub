// The same drip email went out two, three and four times (2026-12-10, 4:25 to 4:48 PM CT).
//
// scheduler.js starts dripTick every 60 seconds whether or not the last one has finished.
// The Hub had slowed down after a deploy, so several ticks ran at once, each read the same
// due enrollments, and the "already sent" row is only written after the send completes.
// 11 people were affected; Eric Ventura got four copies.
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
process.env.SENDGRID_API_KEY = 'test-key'
const sends = []
let failNext = false
mock.method(globalThis, 'fetch', async (url, opts = {}) => {
  assert.ok(String(url).includes('api.sendgrid.com'), 'nothing else is called: ' + url)
  sends.push(JSON.parse(opts.body).personalizations[0].to[0].email)
  await new Promise(r => setTimeout(r, 150))          // a slow send, as on the day
  if (failNext) { failNext = false; return new Response('busy', { status: 500 }) }
  return new Response('', { status: 202, headers: { 'x-message-id': 'm' + sends.length } })
})
const { default: db, initDb } = await import('../server/database.js')
await initDb()
const { dripTick } = await import('../server/routes/drips.js')

let seq = 0
const due = new Date(Date.now() - 60000).toISOString()
const drip = Number(db.run('INSERT INTO drip_campaigns (name, steps) VALUES (?,?)', ['Double send', JSON.stringify([
  { subject: 'one', body: '<p>one</p>', delay_days: 0, send_time: '00:00', send_time_end: '23:59' },
  { subject: 'two', body: '<p>two</p>', delay_days: 7, send_time: '09:00', send_time_end: '17:00' }])]).lastInsertRowid)
const enrol = () => {
  const cid = Number(db.run('INSERT INTO clients (first_name, last_name, type, status, email, email_status) VALUES (?,?,?,?,?,?)',
    ['Double', 'Case' + (++seq), 'seller', 'new', `double${seq}@example.com`, 'ValidAddress']).lastInsertRowid)
  const id = db.run("INSERT INTO drip_enrollments (drip_id, client_id, status, current_step, next_run_at) VALUES (?,?,'active',0,?)", [drip, cid, due]).lastInsertRowid
  return { id, email: `double${seq}@example.com` }
}
const row = (id) => db.get('SELECT * FROM drip_enrollments WHERE id=?', [id])

// A frozen date that is not a holiday or a no-email day, so the test passes all year.
const today = new Date()
const blocked = (await import('../server/holidays.js')).isNoEmailDay(today)
const opts = { skip: blocked && 'no drip email goes out today' }

test('four ticks running at once send each person one email', opts, async () => {
  const people = [enrol(), enrol(), enrol()]
  sends.length = 0
  await Promise.all([dripTick(), dripTick(), dripTick(), dripTick()])
  for (const p of people) {
    assert.equal(sends.filter(e => e === p.email).length, 1, p.email)
    assert.equal(row(p.id).current_step, 1)
    assert.equal(row(p.id).status, 'active')
    assert.ok(Date.parse(row(p.id).next_run_at) > Date.now() + 5 * 86400000, 'step two is a week out')
  }
})

test('a send that fails is still retried', opts, async () => {
  const p = enrol()
  sends.length = 0; failNext = true
  await dripTick()
  assert.equal(row(p.id).current_step, 0)
  assert.equal(row(p.id).status, 'active')
  assert.ok(Date.parse(row(p.id).next_run_at) > Date.now(), 'queued again for later')
  db.run('UPDATE drip_enrollments SET next_run_at=? WHERE id=?', [due, p.id])
  await dripTick()
  assert.equal(row(p.id).current_step, 1, 'and goes through')
})

test('someone taken off the drip while the tick runs is not emailed', opts, async () => {
  const a = enrol(), b = enrol()
  sends.length = 0
  const running = dripTick()
  await new Promise(r => setTimeout(r, 50))           // first send is in flight
  db.run("UPDATE drip_enrollments SET status='removed' WHERE id=?", [b.id])
  await running
  assert.equal(sends.includes(b.email), false)
  assert.equal(row(b.id).status, 'removed')
  assert.ok(sends.includes(a.email))
})
