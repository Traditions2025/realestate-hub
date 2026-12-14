// A deleted deadline task stays deleted (John, 2026-12-14).
//
// "I'm 100% sure that I've deleted this task ... however it keeps coming back even when I
// delete the task." The Final Walkthrough and Home Inspection tasks for 1625 Ranmar Dr were
// deleted, then rewritten by the hourly deadline-task sync: it only checks whether a task
// row exists, so a deleted one looks like one that was never made. Activity log: task 327
// deleted 2026-12-01 20:01, task 329 (same deadline) created 20:45.
//
// Rule: deleting a deadline task dismisses THAT deadline (transaction + kind + date). If the
// date later changes (a new offer, a moved walkthrough), it is a new deadline and shows again.
//
// Runs the real tasks route and the real sync against the local test database.
import { test, mock, before, after } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import db, { initDb } from '../server/database.js'

await initDb()

mock.module('../server/routes/email.js', {
  exports: { sendViaSendGrid: async () => ({ ok: true, mocked: true }) },
})

const tasksRouter = (await import('../server/routes/tasks.js')).default
const { syncTransactionDeadlineTasks } = await import('../server/routes/transactions.js')

const app = express()
app.use(express.json())
app.use((req, _res, next) => { req.user = { id: 1, name: 'Test Account', email: 'test@local' }; next() })
app.use('/api/tasks', tasksRouter)

const ADDR = 'Test Account 1 Deadline Test St, Ely, IA 52227'
const ymd = (offset) => {
  const d = new Date(); d.setDate(d.getDate() + offset)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

let srv, base, txId
before(async () => {
  srv = app.listen(0)
  await new Promise(r => srv.once('listening', r))
  base = `http://127.0.0.1:${srv.address().port}/api/tasks`
  txId = db.run(
    "INSERT INTO transactions (property_address, type, property_status, final_walkthrough, inspection_contingency_date, home_inspection) VALUES (?,?,?,?,?,?)",
    [ADDR, 'listing', 'Under Contract', ymd(-21), ymd(-14), 'Not Started']).lastInsertRowid
})
after(() => {
  try { srv.close() } catch {}
  try { db.run("DELETE FROM tasks WHERE related_type = 'transaction_deadline' AND related_id = ?", [txId]) } catch {}
  try { db.run('DELETE FROM dismissed_deadline_tasks WHERE transaction_id = ?', [txId]) } catch {}
  try { db.run('DELETE FROM transactions WHERE id = ?', [txId]) } catch {}
})

const taskFor = (category) => db.get(
  "SELECT * FROM tasks WHERE related_type = 'transaction_deadline' AND related_id = ? AND category = ?", [txId, category])
const del = async (id) => {
  const r = await fetch(`${base}/${id}`, { method: 'DELETE' })
  assert.equal(r.status, 200)
}

test('the sync makes the overdue walkthrough and inspection tasks', () => {
  syncTransactionDeadlineTasks(txId)
  assert.ok(taskFor('Final Walkthrough Signed'), 'walkthrough task made')
  assert.ok(taskFor('Home Inspection'), 'inspection task made')
})

test('a deleted deadline task is NOT rewritten by the next sync', async () => {
  await del(taskFor('Final Walkthrough Signed').id)
  await del(taskFor('Home Inspection').id)
  syncTransactionDeadlineTasks(txId)
  syncTransactionDeadlineTasks(txId)
  assert.ok(!taskFor('Final Walkthrough Signed'), 'walkthrough came back after delete')
  assert.ok(!taskFor('Home Inspection'), 'inspection came back after delete')
})

test('a NEW date is a new deadline, so its task shows again', () => {
  db.run('UPDATE transactions SET final_walkthrough = ? WHERE id = ?', [ymd(0), txId])
  syncTransactionDeadlineTasks(txId)
  const t = taskFor('Final Walkthrough Signed')
  assert.ok(t, 'moved walkthrough should surface again')
  assert.equal(t.due_date, ymd(0))
  assert.ok(!taskFor('Home Inspection'), 'the inspection date did not change, stays gone')
})

test('deleting an ordinary task records no dismissal', async () => {
  const id = db.run("INSERT INTO tasks (title, priority, status) VALUES ('Test Account manual task', 'low', 'todo')").lastInsertRowid
  const before = db.get('SELECT COUNT(*) n FROM dismissed_deadline_tasks').n
  await del(id)
  assert.equal(db.get('SELECT COUNT(*) n FROM dismissed_deadline_tasks').n, before)
  assert.ok(!db.get('SELECT id FROM tasks WHERE id = ?', [id]))
})

// Reviewer finding: a deadline task MARKED DONE was reopened by the same hourly sync, so
// Closing and the walkthrough sign-off (no status field to make them "terminal") could never
// stay done. Likely why John fell back to deleting them.
const put = async (id, body) => {
  const r = await fetch(`${base}/${id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  assert.equal(r.status, 200)
}

test('a deadline task marked done STAYS done through the sync', async () => {
  db.run('UPDATE transactions SET closing_date = ? WHERE id = ?', [ymd(1), txId])
  syncTransactionDeadlineTasks(txId)
  const t = taskFor('Closing')
  assert.ok(t, 'closing task made')
  await put(t.id, { status: 'done' })
  syncTransactionDeadlineTasks(txId)
  syncTransactionDeadlineTasks(txId)
  const after = taskFor('Closing')
  assert.equal(after.status, 'done', 'the sync reopened a task John marked done')
  assert.ok(after.completed_at, 'completion time kept')
})

test('a done task reopens when its deadline date moves', () => {
  db.run('UPDATE transactions SET closing_date = ? WHERE id = ?', [ymd(2), txId])
  syncTransactionDeadlineTasks(txId)
  const t = taskFor('Closing')
  assert.equal(t.status, 'todo')
  assert.equal(t.due_date, ymd(2))
  assert.ok(!t.completed_at)
})

test('a task whose date was edited in Tasks, then deleted, still stays gone', async () => {
  const t = taskFor('Closing')
  await put(t.id, { due_date: ymd(5) })      // edited by hand before the hourly sync rewrites it
  await del(t.id)
  syncTransactionDeadlineTasks(txId)
  assert.ok(!taskFor('Closing'), 'came back because the edited date was recorded instead of the deal date')
})
