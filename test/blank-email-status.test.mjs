// A blank email status counts as Unknown (John, 2026-12-08). Replacing a bad address used to
// leave the status blank, and an Email Status filter (an IN list) can never match a blank, so
// every fixed lead fell out of "Valid + Unknown" lists and out of Home Value enrollment.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync, readFileSync } from 'fs'

const DIR = join(os.tmpdir(), 'hubblankes_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR

const { default: db, initDb } = await import('../server/database.js')
await initDb()
const { buildClientFilter } = await import('../server/routes/clients.js')

const mk = (status) => db.run('INSERT INTO clients (type, first_name, last_name, email, status, email_status) VALUES (?,?,?,?,?,?)',
  ['buyer', 'Test', 'Account', 'test.account@example.com', 'new', status]).lastInsertRowid
const ids = { valid: mk('ValidAddress'), unknown: mk('Unknown'), blank: mk(null), empty: mk(''), wrong: mk('WrongAddress') }
const match = (q) => {
  const { where, params } = buildClientFilter(q)
  return new Set(db.all(`SELECT id FROM clients${where}`, params).map(r => r.id))
}

test('ticking Unknown also matches a blank status', () => {
  const got = match({ email_statuses: 'ValidAddress,Unknown' })
  for (const k of ['valid', 'unknown', 'blank', 'empty']) assert.ok(got.has(ids[k]), k + ' should match')
  assert.ok(!got.has(ids.wrong), 'Wrong Address stays out')
})

test('without Unknown, a blank status is not swept in', () => {
  const got = match({ email_statuses: 'ValidAddress' })
  assert.ok(got.has(ids.valid))
  assert.ok(!got.has(ids.blank) && !got.has(ids.empty) && !got.has(ids.unknown))
})

test('replacing a bad address marks it Unknown, not blank; Home Value reads blank as unknown', () => {
  const src = f => readFileSync(new URL('../server/' + f, import.meta.url), 'utf8')
  assert.match(src('routes/clients.js'), /UPDATE clients SET email_status = 'Unknown', updated_at = \? WHERE id = \?/)
  assert.match(src('home-value-enroll.js'), /String\(c\.email_status \|\| ''\)\.trim\(\)\.toLowerCase\(\) \|\| 'unknown'/)
})
