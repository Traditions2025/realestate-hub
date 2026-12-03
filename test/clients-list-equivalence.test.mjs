// THE CLIENTS LIST MUST RETURN EXACTLY WHAT IT RETURNED BEFORE, JUST WITHOUT THE STALL
// (P0-2, 2026-12-02)
//
// GET /api/clients used to build every page with ONE statement:
//     SELECT *, <11 correlated subqueries> FROM clients WHERE ... ORDER BY <sort> LIMIT ? OFFSET ?
// SQLite computes result columns for every row that enters the ORDER BY sorter, not just the
// rows it finally returns, and better-sqlite3 is synchronous, so each Clients page load froze
// the whole server while it walked the communications of hundreds of leads nobody would see.
//
// The route now works in two passes: (1) the ordered page of ids, with only the columns the
// ORDER BY actually needs, (2) the full rows + the 11 communication columns for just those ids.
// That is only acceptable if it changes NOTHING the user sees. So this file compares the new
// route, row for row, against the old single statement (the "oracle") for:
//   - every key in SORT_OPTIONS, on every status tab,
//   - a representative set of filters, including the communications recency filters,
//   - every smart list in SMART_LIST_SQL,
//   - paging: pages 1..N concatenated equal the full ordering, no duplicates, no gaps.
//
// TIES. Most sorts tie (thousands of NULL sierra_update_date, visits = 0, bulk-stamped
// updated_at), and the old statement left tie order to SQLite: whatever order rows reached
// its sorter. With LIMIT/OFFSET that is not even consistent from one page to the next (the
// top-N sorter keeps an arbitrary subset of a tie group), which is how paging skipped and
// repeated leads (see stable-paging.test.mjs). Every sort now ends on `id ASC`, the order the
// old statement produced for ties on a full ordering, and the oracle carries the same
// tiebreak. This is a documented, deliberate difference: ties are now ordered, not arbitrary.
//
// Scale: 2,500 leads / 8,250 messages by default (same ratio as production's 46k / 151k), so
// it runs in the normal suite. CLIENTS_EQ_SCALE=full runs it at 46,000 / 151,000.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import http from 'node:http'
import express from 'express'
import db, { initDb } from '../server/database.js'
import { seedClientsScale } from './clients-scale-seed.mjs'

await initDb()
assert.equal(db.get('SELECT COUNT(*) n FROM clients').n, 0, 'expects a fresh private test database')
const FULL = process.env.CLIENTS_EQ_SCALE === 'full'
const seeded = seedClientsScale(join(process.env.DB_DIR, 'realestate-hub.db'),
  FULL ? { clients: 46000, comms: 151000, bodyScale: 0.02 } : { clients: 2500, comms: 8250, bodyScale: 0.02 })

const mod = await import('../server/routes/clients.js')
const { SORT_OPTIONS, COMM_RECENCY_SELECT, SMART_LIST_SQL, buildClientFilter } = mod
const app = express()
app.use('/api/clients', mod.default)
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
// The oracle runs synchronously between requests and can take seconds at full scale; without
// this the server drops the idle keep-alive socket just as the client reuses it (ECONNRESET).
server.keepAliveTimeout = 10 * 60 * 1000
const base = `http://127.0.0.1:${server.address().port}/api/clients`
// Plain http.get on a keep-alive agent: on Windows, fetch() adds ~11 ms per loopback request,
// which across ~4,000 requests is most of this file's runtime.
const agent = new http.Agent({ keepAlive: true })
test.after(() => { agent.destroy(); server.close() })

const get = (path, q) => new Promise((resolve, reject) => {
  const url = `${base}${path}?${new URLSearchParams(q)}`
  http.get(url, { agent }, r => {
    let text = ''
    r.setEncoding('utf8')
    r.on('data', d => { text += d })
    r.on('end', () => {
      try {
        assert.equal(r.statusCode, 200, `${url} -> ${r.statusCode} ${text.slice(0, 200)}`)
        resolve({ body: JSON.parse(text), total: r.headers['x-total-count'] })
      } catch (e) { reject(e) }
    })
  }).on('error', reject)
})
// The old statement, verbatim, plus the documented id tiebreak.
const ordered = (ob) => /\bid (ASC|DESC)$/.test(ob) ? ob : `${ob}, id ASC`
const oracle = (q, extra = '', p = []) => {
  const { where, params } = buildClientFilter(q)
  const ob = ordered(SORT_OPTIONS[q.sort] || SORT_OPTIONS.recent_activity)
  return db.all(`SELECT *${COMM_RECENCY_SELECT} FROM clients${where} ORDER BY ${ob}${extra}`, [...params, ...p])
}
const oracleIds = (q) => {
  const { where, params } = buildClientFilter(q)
  const ob = ordered(SORT_OPTIONS[q.sort] || SORT_OPTIONS.recent_activity)
  return db.all(`SELECT id FROM (SELECT *${COMM_RECENCY_SELECT} FROM clients${where} ORDER BY ${ob})`, params).map(r => r.id)
}
const oracleCount = (q) => { const { where, params } = buildClientFilter(q); return db.get(`SELECT COUNT(*) c FROM clients${where}`, params).c }
const plain = (rows) => JSON.parse(JSON.stringify(rows))

// Assert the route's page and its full ordering both match the old statement for one query.
async function samePageAndOrder(q, label, pageSize = 40) {
  const full = oracleIds(q)
  const { body: ids } = await get('/ids', { ...q, limit: 50000 })
  assert.deepEqual(ids.ids, full, `${label}: full ordering differs from the old statement`)
  for (const offset of [0, Math.max(0, Math.floor(full.length / 2) - 7)]) {
    const { body, total } = await get('', { ...q, limit: pageSize, offset })
    assert.deepEqual(body, plain(oracle(q, ' LIMIT ? OFFSET ?', [pageSize, offset])), `${label}: page at offset ${offset} differs`)
    assert.equal(Number(total), full.length, `${label}: X-Total-Count`)
  }
  return full.length
}

const TABS = ['all', 'prime', 'active', 'new', 'qualify', 'watch', 'pending', 'closed', 'not_in_market', 'archived', 'junk', 'donotcontact']

test('the seeded data has the shapes that matter (ties, NULLs, heavy and empty comm histories)', () => {
  assert.ok(seeded.clients >= 2500 && seeded.communications >= 8250, JSON.stringify(seeded))
  assert.ok(db.get('SELECT COUNT(*) n FROM clients WHERE sierra_update_date IS NULL').n > 100, 'NULL sort keys tie')
  assert.ok(db.get('SELECT MAX(n) m FROM (SELECT COUNT(*) n FROM communications GROUP BY client_id)').m > 50, 'a lead with a long history')
  assert.ok(db.get('SELECT COUNT(*) n FROM clients WHERE merged_into IS NOT NULL').n > 10, 'merged records are hidden')
  for (const st of TABS.slice(1)) assert.ok(db.get('SELECT COUNT(*) n FROM clients WHERE status = ?', [st]).n > 0, `status ${st} present`)
})

test('every sort, on every status tab: same rows, same order, same total as the old statement', async () => {
  let cases = 0
  for (const sort of Object.keys(SORT_OPTIONS)) {
    for (const tab of TABS) {
      const q = tab === 'all' ? { sort } : { sort, status: tab }
      await samePageAndOrder(q, `sort=${sort} tab=${tab}`)
      cases++
    }
  }
  assert.equal(cases, Object.keys(SORT_OPTIONS).length * TABS.length)
})

test('an unknown or missing sort falls back to recent_activity exactly as before', async () => {
  const want = plain(oracle({ sort: 'recent_activity' }, ' LIMIT 25'))
  assert.deepEqual((await get('', { limit: 25 })).body, want)
  assert.deepEqual((await get('', { limit: 25, sort: 'no_such_sort' })).body, want)
})

test('paging: pages 1..N concatenated equal the full ordering, with no duplicates or gaps', async () => {
  const tabs = ['all', 'new', 'closed']
  for (const sort of Object.keys(SORT_OPTIONS)) {
    for (const tab of tabs) {
      const q = tab === 'all' ? { sort } : { sort, status: tab }
      const full = oracleIds(q)
      // Odd size, so pages split tie groups; never above the route's 5,000 cap.
      const size = Math.min(4999, Math.max(97, Math.ceil(full.length / 9)))
      const walked = []
      for (let offset = 0; ; offset += size) {
        const { body, total } = await get('', { ...q, limit: size, offset })
        assert.equal(Number(total), full.length)
        walked.push(...body.map(r => r.id))
        if (body.length < size) break
      }
      assert.equal(new Set(walked).size, walked.length, `sort=${sort} tab=${tab}: a lead appeared on two pages`)
      assert.deepEqual(walked, full, `sort=${sort} tab=${tab}: paging skipped or reordered leads`)
    }
  }
})

const FILTERS = [
  ['last email sent within 30d', { last_email_op: 'less', last_email_days: '30' }],
  ['no email sent in 90d', { last_email_op: 'more', last_email_days: '90' }],
  ['last text sent within 14d', { last_text_op: 'less', last_text_days: '14' }],
  ['no text sent in 60d', { last_text_op: 'more', last_text_days: '60' }],
  ['never texted', { texted_out: 'never' }],
  ['has been texted', { texted_out: 'yes' }],
  ['AI applied', { ai_applied: 'yes' }],
  ['AI never applied', { ai_applied: 'no' }],
  ['coverage unprotected/at risk', { coverage_status: 'unprotected,at_risk' }],
  ['relationship connected', { relationship_level: 'connected,qualified' }],
  ['coverage overdue', { coverage_overdue: '1' }],
  ['no next action', { next_action: 'none' }],
  ['days since contact >= 90', { days_since_contact_min: '90' }],
  ['search by name', { search: 'Account' }],
  ['search by phone', { search: '319555' }],
  ['tags include', { tags_include: 'Buyer,Seller' }],
  ['tags exclude', { tags_exclude: 'NO_TEXT' }],
  ['statuses include', { statuses_include: 'new,watch' }],
  ['statuses exclude', { statuses_exclude: 'junk,donotcontact' }],
  ['type seller', { type: 'seller' }],
  ['agents incl unassigned', { agents_include: 'John,__unassigned__' }],
  ['has email + no opt-outs', { has_email: '1', exclude_optouts: '1' }],
  ['has phone 0', { has_phone: '0' }],
  ['active in 90d', { activity_days: '90' }],
  ['inactive 365d', { inactive_days: '365' }],
  ['created 180d', { created_days: '180' }],
  ['visits >= 5', { visits_min: '5' }],
  ['score 20..80', { score_min: '20', score_max: '80' }],
  ['listing views', { has_listing_views: '1' }],
  ['viewed >= 2 properties', { properties_viewed_min: '2' }],
  ['fub visit within 30d', { fub_days_max: '30' }],
  ['in a drip', { in_drip: '1' }],
  ['not in a drip', { in_drip: '0' }],
  ['saved search', { has_saved_search: '1' }],
  ['realist value', { has_realist: '1', realist_value_min: '200000' }],
  ['fsbo only', { fsbo_mode: 'only' }],
  ['cx exclude', { cx_mode: 'exclude' }],
  ['fsbo dom > 14', { fsbo_dom_op: 'more', fsbo_dom_days: '14' }],
  ['off market < 60d', { off_market_op: 'less', off_market_days: '60' }],
  ['email opened ever', { email_opened: 'ever' }],
  ['email clicked 30d', { email_clicked: '30' }],
  ['zips include', { zips_include: '52302,52402' }],
  ['cities exclude', { cities_exclude: 'Marion' }],
  ['snoozed', { snoozed: '1' }],
  ['include merged', { include_merged: '1' }],
  ['combined: watch + texted + no email 30d', { status: 'watch', texted_out: 'yes', last_email_op: 'more', last_email_days: '30' }],
]
const FILTER_SORTS = ['recent_activity', 'name_az', 'recent_update', 'most_overdue', 'last_email_out_recent', 'last_text_oldest']

test('filters (incl. the communications recency filters): same rows and order as the old statement', async () => {
  let nonEmpty = 0
  for (const [label, f] of FILTERS) {
    for (const sort of FILTER_SORTS) {
      if (await samePageAndOrder({ ...f, sort }, `filter "${label}" sort=${sort}`) > 0) nonEmpty++
    }
  }
  assert.ok(nonEmpty >= FILTERS.length * FILTER_SORTS.length - 3 * FILTER_SORTS.length, `filters must actually select leads (${nonEmpty})`)
})

test('every smart list: same rows and order as the old statement', async () => {
  let nonEmpty = 0
  for (const smart of Object.keys(SMART_LIST_SQL)) {
    for (const sort of ['recent_activity', 'last_text_recent', 'coverage_risk', 'name_za']) {
      if (await samePageAndOrder({ smart, sort }, `smart=${smart} sort=${sort}`) > 0) nonEmpty++
    }
  }
  // Most lists must select someone, or the comparison proves little.
  assert.ok(nonEmpty >= 4 * Math.floor(Object.keys(SMART_LIST_SQL).length * 0.6), `smart lists selecting leads: ${nonEmpty / 4}`)
})

// ---- the performance property itself ----
function capture(fn) {
  const seen = []
  const orig = db.all
  db.all = (sql, p) => { seen.push(sql); return orig(sql, p) }
  return Promise.resolve(fn()).finally(() => { db.all = orig }).then(() => seen)
}

test('the statement that sorts and pages never touches communications unless the sort needs it', async () => {
  for (const sort of ['recent_activity', 'name_az', 'recent_update', 'most_overdue']) {
    for (const status of [undefined, 'new']) {
      const seen = await capture(() => get('', status ? { sort, status, limit: 100 } : { sort, limit: 100 }))
      const paging = seen.filter(s => /\bLIMIT\b/.test(s))
      assert.equal(paging.length, 1, 'one paging statement')
      assert.doesNotMatch(paging[0], /communications/, `sort=${sort}: the paging statement must not compute communication columns for every row it sorts`)
      assert.doesNotMatch(paging[0], /SELECT \*/, `sort=${sort}: the paging statement must not drag whole rows through the sorter`)
    }
  }
  // A communications sort must still compute ITS column for every candidate (that is what it
  // sorts by) - but only that one, not all eleven.
  const seen = await capture(() => get('', { sort: 'last_email_out_recent', limit: 100 }))
  const paging = seen.find(s => /\bLIMIT\b/.test(s))
  assert.equal((paging.match(/FROM communications/g) || []).length, 1)
  assert.match(paging, /AS last_email_out/)
})

test('the default page is an ordered index walk, with no sort of the whole table (no sqlite_stat1, as in production)', () => {
  assert.equal(db.get("SELECT COUNT(*) n FROM sqlite_master WHERE name = 'sqlite_stat1'").n, 0)
  const { where } = buildClientFilter({})
  const ob = ordered(SORT_OPTIONS.recent_activity)
  const plan = db.all(`EXPLAIN QUERY PLAN SELECT id FROM clients${where} ORDER BY ${ob} LIMIT 100`).map(r => r.detail).join(' | ')
  assert.match(plan, /USING INDEX idx_clients_sierra_upd/, plan)
  assert.doesNotMatch(plan, /TEMP B-TREE/, plan)
})

test('with idx_clients_status_live_upd: a status tab page and the COUNTs read only that index', () => {
  const ob = ordered(SORT_OPTIONS.recent_activity)
  const plan = (sql, p = []) => db.all(`EXPLAIN QUERY PLAN ${sql}`, p).map(r => r.detail).join(' | ')
  const tab = buildClientFilter({ status: 'new' })
  const page = plan(`SELECT id FROM clients${tab.where} ORDER BY ${ob} LIMIT 100`, tab.params)
  assert.match(page, /COVERING INDEX idx_clients_status_live_upd \(status=\? AND merged_into=\?\)/, page)
  assert.doesNotMatch(page, /TEMP B-TREE/, page)
  assert.match(plan(`SELECT COUNT(*) c FROM clients${tab.where}`, tab.params), /COVERING INDEX idx_clients_status_live_upd/)
  const all = buildClientFilter({})
  assert.match(plan(`SELECT COUNT(*) c FROM clients${all.where}`), /COVERING INDEX idx_clients_status_live_upd/)
})

test('a negative, zero or fractional limit gives a normal page, never every row (review finding, 2026-12-03)', async () => {
  const def = (await get('', {})).body
  assert.equal(def.length, Math.min(100, def.length))
  for (const limit of ['-1', '0', 'abc', '-5000']) {
    assert.deepEqual((await get('', { limit })).body, def, `limit=${limit} must fall back to the default page`)
  }
  assert.equal((await get('', { limit: '1.5' })).body.length, 1)
  const ids = (await get('/ids', { limit: '-1' })).body
  assert.ok(Array.isArray(ids.ids ?? ids), '/ids still answers')
})
