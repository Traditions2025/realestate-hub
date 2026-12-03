// P0-6: SQL INJECTION THROUGH REQUEST-BODY KEYS (Stream 1, 2026-12-02).
//
// The generic PUT /:id handlers built `UPDATE <table> SET ${key} = ?` from Object.keys(req.body).
// These tests run the REAL routers (bare Express app, authenticated stand-in user, private temp
// DB, email sending replaced by a recorder) and prove three things per table:
//   1. an injection key is refused with 400 and NO statement containing it reaches SQLite;
//   2. every field the UI sends still saves (field sets read from the frontend source where
//      the forms declare them, so a new form field without an allowlist entry fails here);
//   3. the row an edit form echoes back (id, created_at, updated_at, decorations) still saves.
// All fixtures are synthetic "Test Account" rows.
import { test, mock, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { initDb } = await import('../server/database.js')
await initDb()
const db = (await import('../server/database.js')).default

const sent = []
const realEmail = await import('../server/routes/email.js')
mock.module('../server/routes/email.js', {
  exports: { ...realEmail, sendViaSendGrid: async (to, ...rest) => { sent.push({ to }); return { ok: true, mocked: true } } },
})

const express = (await import('express')).default
const ROUTERS = {
  clients: ['../server/routes/clients.js', '/api/clients'],
  calendar_events: ['../server/routes/calendar.js', '/api/calendar'],
  marketing: ['../server/routes/marketing.js', '/api/marketing'],
  notes: ['../server/routes/notes.js', '/api/notes'],
  partners: ['../server/routes/partners.js', '/api/partners'],
  pre_listings: ['../server/routes/prelistings.js', '/api/pre-listings'],
  projects: ['../server/routes/projects.js', '/api/projects'],
  showings: ['../server/routes/showings.js', '/api/showings'],
  templates: ['../server/routes/templates.js', '/api/templates'],
  transactions: ['../server/routes/transactions.js', '/api/transactions'],
  vendors: ['../server/routes/vendors.js', '/api/vendors'],
  tasks: ['../server/routes/tasks.js', '/api/tasks'],
  listings: ['../server/routes/listings.js', '/api/listings'],
  social_posts: ['../server/routes/socialmedia.js', '/api/social-media'],
}
const app = express()
app.use(express.json())
app.use((req, _res, next) => { req.user = { id: 1, name: 'Test Account', email: 'test.account@example.invalid', role: 'owner' }; next() })
for (const [, [mod, mount]] of Object.entries(ROUTERS)) app.use(mount, (await import(mod)).default)

let srv, base
before(async () => { srv = app.listen(0); await new Promise(r => srv.once('listening', r)); base = `http://127.0.0.1:${srv.address().port}` })
after(() => { try { srv.close() } catch {} })

// Record every SQL statement db.run sees during a request.
async function put(path, body) {
  const seen = []
  const orig = db.run
  db.run = function (sql, params) { seen.push(String(sql)); return orig.call(this, sql, params) }
  try {
    const r = await fetch(base + path, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) })   // an async handler that throws never answers: fail, do not hang
    const text = await r.text()
    await new Promise(r2 => setTimeout(r2, 30))   // let fire-and-forget side effects settle
    return { status: r.status, text, seen }
  } finally { db.run = orig }
}

// One synthetic row per table (NOT NULL columns only).
db.run("INSERT INTO users (name, email, password_hash, role, status) VALUES ('Test Account Hash','hash.test@example.invalid','scrypt$deadbeef$cafebabe','owner','active')")
const FIX = {
  clients: ["INSERT INTO clients (first_name, last_name, type, notes) VALUES ('Test','Account','buyer','orig')", 'notes', 'first_name'],
  calendar_events: ["INSERT INTO calendar_events (title, event_type, event_date, description) VALUES ('Test Account','Showing','2026-12-01','orig')", 'description', 'title'],
  marketing: ["INSERT INTO marketing (name, notes) VALUES ('Test Account','orig')", 'notes', 'name'],
  notes: ["INSERT INTO notes (title, content) VALUES ('Test Account','orig')", 'content', 'title'],
  partners: ["INSERT INTO partners (name, role, notes) VALUES ('Test Account','Lender','orig')", 'notes', 'name'],
  pre_listings: ["INSERT INTO pre_listings (property_address, notes) VALUES ('1 Test Account St','orig')", 'notes', 'owner_name'],
  projects: ["INSERT INTO projects (name, description) VALUES ('Test Account','orig')", 'description', 'name'],
  showings: ["INSERT INTO showings (address, notes) VALUES ('1 Test Account St','orig')", 'notes', 'feedback'],
  templates: ["INSERT INTO templates (name, body) VALUES ('Test Account','orig')", 'body', 'name'],
  transactions: ["INSERT INTO transactions (property_address, notes) VALUES ('1 Test Account St','orig')", 'notes', 'buyer_name'],
  vendors: ["INSERT INTO vendors (company_name, category, notes) VALUES ('Test Account','Inspector','orig')", 'notes', 'contact_name'],
  tasks: ["INSERT INTO tasks (title, description) VALUES ('Test Account','orig')", 'description', 'title'],
  listings: ["INSERT INTO listings (property_address, notes) VALUES ('1 Test Account St','orig')", 'notes', 'description'],
  social_posts: ["INSERT INTO social_posts (title, platform, notes) VALUES ('Test Account','Instagram','orig')", 'notes', 'title'],
}
const ID = {}
// (db.run without params goes through exec(), which reports no lastInsertRowid)
for (const [t, [sql]] of Object.entries(FIX)) { db.run(sql); ID[t] = db.get(`SELECT max(id) AS id FROM ${t}`).id }
const row = (t) => db.get(`SELECT * FROM ${t} WHERE id=?`, [ID[t]])
const url = (t) => `${ROUTERS[t][1]}/${ID[t]}`

const STRICT = ['clients', 'calendar_events', 'marketing', 'notes', 'partners', 'pre_listings', 'projects', 'showings', 'templates', 'transactions', 'vendors', 'social_posts']

test('P0-6: an injection key cannot read another table into a record (every PUT handler)', async () => {
  for (const t of Object.keys(FIX)) {
    const [, col, col2] = FIX[t]
    const key = `${col} /*INJ*/ = (SELECT password_hash FROM users WHERE email='hash.test@example.invalid'), ${col2}`
    const r = await put(url(t), { [key]: 'x' })
    const now = row(t)
    assert.ok(!String(now[col]).includes('scrypt$'), `${t}: password hash copied into ${col} (status ${r.status})`)
    assert.ok(!r.seen.some(s => s.includes('/*INJ*/')), `${t}: the injected key reached SQLite`)
    if (STRICT.includes(t)) assert.equal(r.status, 400, `${t}: unknown key must be refused, got ${r.status}`)
  }
})

test('P0-6: an injection key cannot rewrite every row', async () => {
  db.run("INSERT INTO clients (first_name, last_name, type) VALUES ('Bystander','Test Account','buyer')"); const other = db.get('SELECT max(id) AS id FROM clients').id
  const r = await put(url('clients'), { "first_name = 'PWNED' WHERE ? IS NOT NULL OR ? IS NOT NULL OR ? IS NOT NULL --": 'x' })
  assert.equal(r.status, 400)
  assert.equal(db.get('SELECT first_name FROM clients WHERE id=?', [other]).first_name, 'Bystander')
})

test('rejections log key NAMES only, never values', async () => {
  const lines = []
  const warn = console.warn
  console.warn = (...a) => { lines.push(a.join(' ')) }
  try {
    const r = await put(url('marketing'), { bogus_field: 'SECRET-VALUE-MUST-NOT-BE-LOGGED', name: 'Test Account' })
    assert.equal(r.status, 400)
    assert.deepEqual(JSON.parse(r.text).fields, ['bogus_field'])
  } finally { console.warn = warn }
  const log = lines.join('\n')
  assert.match(log, /bogus_field/)
  assert.ok(!log.includes('SECRET-VALUE'), 'a value was logged')
  assert.equal(row('marketing').name, 'Test Account', 'a refused request writes nothing')
})

// ---------- every field the UI sends still saves ----------
const SRC = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')
function literalKeys(file, name) {
  const s = SRC(file); const a = s.indexOf(`const ${name} = {`)
  assert.ok(a >= 0, `${name} not found in ${file}`)
  let i = s.indexOf('{', a), d = 0, j = i
  for (; j < s.length; j++) { if (s[j] === '{') d++; else if (s[j] === '}' && !--d) break }
  return [...s.slice(i + 1, j).matchAll(/(?:^|[,{\s])([a-z_][a-z0-9_]*)\s*:/g)].map(m => m[1])
}
const inlineFields = [...SRC('../src/pages/ClientProfile.jsx').matchAll(/<InlineField[^>]*\bfield="([a-z_]+)"/g),
  ...SRC('../src/pages/Clients.jsx').matchAll(/<InlineField[^>]*\bfield="([a-z_]+)"/g)].map(m => m[1])
const checklist = [...SRC('../src/pages/PreListings.jsx').matchAll(/^\s*\['([a-z_]+)', '/mg)].map(m => m[1])

const UI = {
  clients: [...literalKeys('../src/pages/Clients.jsx', 'emptyClient'), ...inlineFields,
    'lead_score', 'status', 'agent_assigned', 'type', 'notes', 'alt_phones', 'alt_emails', 'alt_phone_labels', 'first_name', 'last_name', 'tags'],
  calendar_events: literalKeys('../src/pages/Calendar.jsx', 'emptyEvent'),
  marketing: literalKeys('../src/pages/Marketing.jsx', 'emptyCampaign'),
  notes: ['title', 'content', 'color', 'pinned', 'tags'],
  partners: literalKeys('../src/pages/Partners.jsx', 'emptyPartner'),
  pre_listings: ['property_address', 'owner_name', 'walkthrough', 'status', 'notes', 'marketing_tasks', ...checklist],
  projects: [...literalKeys('../src/pages/Projects.jsx', 'emptyProject'), 'canvas_data'],
  templates: [...literalKeys('../src/pages/Templates.jsx', 'emptyTemplate')],
  transactions: literalKeys('../src/pages/Transactions.jsx', 'emptyTx')
    .filter(k => !/_invite_(signature|sent_at)$/.test(k)),   // echoed, deliberately not writable: tested below
  vendors: literalKeys('../src/pages/Vendors.jsx', 'emptyVendor'),
  social_posts: literalKeys('../src/pages/SocialMedia.jsx', 'emptyPost'),
}
const sample = (t, k) => (t === 'clients' && k === 'type') ? 'seller' : (t === 'templates' && k === 'type') ? 'email'
  : (t === 'social_posts' && k === 'targets') ? ['facebook']   // the editor sends an array
  : /(_min|_max|_amount|_price|budget|spent|leads_generated|referral_count|progress|reminder_minutes|rating|preferred|pinned|completed|is_html|_count)$/.test(k) ? 7
  : /date$/.test(k) ? '2026-12-01' : /time$/.test(k) ? '10:30' : /^state$/.test(k) ? 'IA'
  : k === 'lead_score' ? '87' : k === 'email' ? 'test.account@example.invalid' : k === 'phone' ? '(319) 555-0100'
  : `Test Account ${k}`

test('every field the UI sends still saves', async () => {
  for (const [t, keys] of Object.entries(UI)) {
    const uniq = [...new Set(keys)]
    assert.ok(uniq.length >= 4, `${t}: field list looks wrong (${uniq.length})`)
    const body = Object.fromEntries(uniq.map(k => [k, sample(t, k)]))
    const r = await put(url(t), body)
    assert.equal(r.status, 200, `${t}: save failed ${r.status} ${r.text.slice(0, 200)}`)
    const now = row(t)
    for (const k of uniq) assert.ok(now[k] !== null && now[k] !== undefined, `${t}.${k} did not save`)
  }
})

test('a form that echoes the whole loaded row back still saves, and echoed stamps are not written', async () => {
  // Only Marketing and Projects open the editor with {...empty, ...row}; the other pages copy
  // just their own form keys, so only these two send whole rows back.
  for (const t of ['marketing']) {
    const loaded = row(t)
    const r = await put(url(t), { ...loaded, [FIX[t][2]]: `Test Account echoed ${t}` })
    assert.equal(r.status, 200, `${t}: ${r.status} ${r.text.slice(0, 200)}`)
    assert.equal(row(t)[FIX[t][2]], `Test Account echoed ${t}`)
    assert.equal(row(t).id, ID[t])
  }
  // Projects: the list endpoint adds task_counts, and the edit form sends it back.
  const p = await put(url('projects'), { ...row('projects'), task_counts: [{ status: 'todo', count: 1 }], name: 'Test Account project echo' })
  assert.equal(p.status, 200, p.text)
  assert.equal(row('projects').name, 'Test Account project echo')
  // Showings: the list joins client_name.
  const s = await put(url('showings'), { ...row('showings'), client_name: 'Test Account', feedback: 'liked it' })
  assert.equal(s.status, 200, s.text)
  // Transactions: the form echoes the invite stamps; the stored stamp must survive the save.
  db.run("UPDATE transactions SET final_walkthrough_invite_signature='SIG-STORED' WHERE id=?", [ID.transactions])
  const tx = await put(url('transactions'), { final_walkthrough_invite_signature: '', final_walkthrough_invite_sent_at: '', buyer_name: 'Test Account echo' })
  assert.equal(tx.status, 200, tx.text)
  assert.equal(row('transactions').final_walkthrough_invite_signature, 'SIG-STORED')
  assert.equal(row('transactions').buyer_name, 'Test Account echo')
  // An id in the body never changes the primary key.
  const v = await put(url('vendors'), { id: 999999, contact_name: 'Test Account id' })
  assert.equal(v.status, 200)
  assert.ok(row('vendors'), 'row still at its id')
})

test('clients PUT keeps its derived fields (address split, grade, cleared list) working', async () => {
  assert.equal((await put(url('clients'), { address: '10 Test Account St' })).status, 200)
  const r = await put(url('clients'), { lead_score: '91', address: '', state: 'ia' })
  assert.equal(r.status, 200, r.text)
  const c = row('clients')
  assert.equal(c.lead_score, '91')
  assert.ok(c.lead_grade, 'grade derived')
  assert.equal(c.state, 'IA')
  assert.match(String(c.cleared_fields), /address/)
})

test('social posts: the publish state belongs to the n8n queue, not to a post edit', async () => {
  db.run("UPDATE social_posts SET publish_status='idle' WHERE id=?", [ID.social_posts])
  const r = await put(url('social_posts'), { publish_status: 'published', published_at: '2026-12-01T00:00:00Z' })
  assert.equal(r.status, 400)
  assert.equal(row('social_posts').publish_status, 'idle')
  const ok = await put(url('social_posts'), { title: 'Test Account post', targets: ['facebook', 'instagram'] })
  assert.equal(ok.status, 200, ok.text)
  assert.equal(row('social_posts').targets, JSON.stringify(['facebook', 'instagram']))
})
