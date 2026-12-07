// Off Market Date sort on Cancelled/Expired (John, 2026-12-07).
//
// off_market_date is stored two ways: 'YYYY-MM-DD' (typed in the Hub) and 'MM/DD/YYYY' (the
// Expired master sheet, written as-is). The sort used SQLite's date(), which reads only the
// first, so every sheet date was NULL and sank to the bottom of "newest first": December's new
// leads never reached the top. The "off market more/less than N days" filter had the same hole.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'

const DIR = join(os.tmpdir(), 'huboffmkt_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR

const { default: db, initDb } = await import('../server/database.js')
await initDb()
const { SORT_OPTIONS, buildClientFilter, OFF_MARKET_DAY } = await import('../server/routes/clients.js')
const { toOffMarketDay, convertStoredOffMarketDates } = await import('../server/off-market-date.js')
const { withTransaction } = await import('../server/database.js')

const rows = [
  ['Sheet', 'Dec', '12/03/2026'],
  ['Typed', 'Aug', '2026-08-27'],
  ['Sheet', 'Nov', '11/30/2026'],
  ['Typed', 'Dec', '2026-12-01'],
  ['Sheet', 'Jan', '1/5/2026'],      // single-digit month and day
  ['None', 'Blank', ''],
  ['None', 'Null', null],
]
for (const [first, last, off] of rows) {
  db.run('INSERT INTO clients (first_name, last_name, status, type, off_market_date) VALUES (?,?,?,?,?)', [first, last, 'new', 'seller', off])
}
const order = (sort, q = {}) => {
  const { where, params } = buildClientFilter(q)
  return db.all(`SELECT last_name FROM clients ${where} ORDER BY ${SORT_OPTIONS[sort]}, id ASC`, params).map(r => r.last_name)
}

test('both stored formats read as the same calendar day', () => {
  const day = (v) => db.get(`SELECT ${OFF_MARKET_DAY} d FROM (SELECT ? AS off_market_date)`, [v]).d
  assert.equal(day('12/03/2026'), '2026-12-03')
  assert.equal(day('1/5/2026'), '2026-01-05')
  assert.equal(day('2026-12-03'), '2026-12-03')
  assert.equal(day('2026-12-03 10:00:00'), '2026-12-03')
  assert.equal(day('13/45/2026'), null)
  assert.equal(day('n/a'), null)
})

test('newest first puts December sheet dates at the top, blanks last', () => {
  assert.deepEqual(order('off_market_recent'), ['Dec', 'Dec', 'Nov', 'Aug', 'Jan', 'Blank', 'Null'])
})

test('oldest first reverses the dated rows, blanks still last', () => {
  assert.deepEqual(order('off_market_oldest'), ['Jan', 'Aug', 'Nov', 'Dec', 'Dec', 'Blank', 'Null'])
})

test('the off market recency filter sees sheet dates too', () => {
  // "More than 1 day ago" must include every dated row whose day has passed, whichever format
  // it was stored in (before the fix it returned only the typed ones).
  const past = order('off_market_recent', { off_market_op: 'more', off_market_days: '1' })
  const today = new Date().toISOString().slice(0, 10)
  const expected = [['Dec', '2026-12-03'], ['Dec', '2026-12-01'], ['Nov', '2026-11-30'], ['Aug', '2026-08-27'], ['Jan', '2026-01-05']]
    .filter(([, d]) => d <= new Date(Date.now() - 86400000).toISOString().slice(0, 10)).map(([n]) => n)
  assert.deepEqual(past, expected, `as of ${today}`)
  assert.ok(!past.includes('Blank') && !past.includes('Null'))
})

// ONE stored format (John, 2026-12-07): every writer saves YYYY-MM-DD and boot converts the rest.
test('the converter turns sheet dates into YYYY-MM-DD and leaves everything else alone', () => {
  assert.equal(toOffMarketDay('12/03/2026'), '2026-12-03')
  assert.equal(toOffMarketDay('1/5/2026'), '2026-01-05')
  assert.equal(toOffMarketDay(' 10/05/26 '), '2026-10-05')
  assert.equal(toOffMarketDay('2026-12-03'), '2026-12-03')
  assert.equal(toOffMarketDay('2026-12-03T14:05:00.000Z'), '2026-12-03T14:05:00.000Z', 'the Cancelled hold reads the time, so a timestamp is kept')
  assert.equal(toOffMarketDay('13/45/2026'), '13/45/2026', 'not a real date: kept as it arrived')
  assert.equal(toOffMarketDay('2/30/2026'), '2/30/2026')
  assert.equal(toOffMarketDay(''), '')
  assert.equal(toOffMarketDay(null), null)
})

test('stored sheet dates are rewritten once, and a second run changes nothing', () => {
  const n = convertStoredOffMarketDates(db, withTransaction)
  assert.equal(n, 3, 'the three MM/DD/YYYY rows seeded above')
  const left = db.all("SELECT off_market_date v FROM clients WHERE off_market_date LIKE '%/%'")
  assert.deepEqual(left, [])
  assert.equal(db.get("SELECT off_market_date v FROM clients WHERE last_name='Jan'").v, '2026-01-05')
  assert.equal(convertStoredOffMarketDates(db, withTransaction), 0)
  // and the sort is unchanged by the rewrite
  assert.deepEqual(order('off_market_recent'), ['Dec', 'Dec', 'Nov', 'Aug', 'Jan', 'Blank', 'Null'])
})

test('the Expired sheet sync and profile edits both save through the converter', async () => {
  const fs = await import('fs')
  const master = fs.readFileSync(new URL('../server/expired-master.js', import.meta.url), 'utf8')
  assert.match(master, /off_market_date: toOffMarketDay\(cell\(row, iOff\)\)/)
  const routes = fs.readFileSync(new URL('../server/routes/clients.js', import.meta.url), 'utf8')
  assert.match(routes, /fields\.off_market_date = toOffMarketDay\(fields\.off_market_date\)/)
})
