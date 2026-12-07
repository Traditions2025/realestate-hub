// Texting a number with no profile creates one, in Junk (John, 2026-12-07).
//
// "for unknown contacts this happens when we send a text with just phone numbers and they do
// not have a profile, can we do this though when that happens it automatically creates a
// profile for them but they will be in Junk status and it should allow us to view profile this
// way we can add at least name or sometimes email"
//
// Drives the real POST /api/inbox/send against a private test database with a FAKE Twilio
// (every request to anything but the fake Twilio endpoint fails the test). No text leaves.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import express from 'express'

for (const k of ['ANTHROPIC_API_KEY', 'TWILIO_AUTH_TOKEN', 'TWILIO_ACCOUNT_SID', 'SENDGRID_API_KEY', 'FUB_API_KEY']) delete process.env[k]
const db = (await import('../server/database.js')).default
const { initDb } = await import('../server/database.js')
await initDb()
for (const [k, v] of [['twilio_account_sid', 'ACtest00000000000000000000000000000'], ['twilio_auth_token', 'test-token'], ['twilio_from_number', '+13195550100'], ['twilio_enabled', '1']]) db.setSetting(k, v)

// Fake Twilio: records sends; fails the request when told to.
const sent = []
let twilioFails = false
const realFetch = globalThis.fetch
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url)
  if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts)
  if (/^https:\/\/api\.twilio\.com\/2010-04-01\/Accounts\/[^/]+\/Messages\.json$/.test(u) && opts.method === 'POST') {
    if (twilioFails) return new Response(JSON.stringify({ message: 'test failure' }), { status: 400, headers: { 'content-type': 'application/json' } })
    const to = new URLSearchParams(opts.body).get('To')
    sent.push(to)
    return new Response(JSON.stringify({ sid: 'SMtest' + sent.length + Date.now(), status: 'queued', from: '+13195550100' }), { status: 201, headers: { 'content-type': 'application/json' } })
  }
  throw new Error('network blocked in test: ' + u)
}

const inbox = (await import('../server/routes/inbox.js'))
const app = express()
app.use(express.json())
app.use((req, _res, next) => { req.user = { id: 1, role: 'admin', email: 'test-account@example.com', name: 'Test Account' }; next() })
app.use('/api/inbox', inbox.default)
const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)) })
after(() => { server.close(); globalThis.fetch = realFetch })
const send = (phones, body = 'Hi, this is a test') => new Promise((resolve, reject) => {
  const data = JSON.stringify({ channel: 'text', phones, body })
  const rq = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/inbox/send', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, res => {
    let t = ''; res.setEncoding('utf8'); res.on('data', d => { t += d }); res.on('end', () => resolve(JSON.parse(t)))
  })
  rq.on('error', reject); rq.end(data)
})
const profilesFor = (p10) => db.all("SELECT * FROM clients WHERE replace(replace(replace(replace(replace(phone,'+1',''),'(',''),')',''),'-',''),' ','') LIKE ?", ['%' + p10])

test('the first text to a number with no profile creates one in Junk and files the text on it', async () => {
  const r = await send([{ phone: '3195550111' }])
  assert.equal(r.sent, 1, JSON.stringify(r))
  const res = r.results[0]
  assert.equal(res.profile_created, true)
  assert.ok(res.client_id)
  const c = db.get('SELECT * FROM clients WHERE id = ?', [res.client_id])
  assert.equal(c.status, 'junk')
  assert.equal(c.source, 'Texted by number (Hub)')
  assert.equal(c.first_name, 'Unknown')
  assert.equal(c.last_name, '(319) 555-0111')
  const m = db.get("SELECT * FROM communications WHERE to_addr = '3195550111' AND direction = 'outgoing'")
  assert.equal(m.client_id, c.id)
  assert.equal(m.thread_key, `c${c.id}_text`)
})

test('earlier unattached messages with that number move onto the new profile (we texted first, they replied)', async () => {
  const p = '3195550122'
  const ins = (dir, from, to, text, ago) => db.run("INSERT INTO communications (channel, direction, client_id, from_addr, to_addr, preview, body, external_id, thread_key, status, occurred_at) VALUES ('text',?,NULL,?,?,?,?,?,?, 'read', ?)",
    [dir, from, to, text, text, 'twilio_TEST' + dir + Date.now() + Math.random(), 'u_' + p, new Date(Date.now() - ago).toISOString()])
  ins('outgoing', '+13195550100', '+1' + p, 'Hi, this is a test about the inspection', 2 * 86400000)   // before this feature
  ins('incoming', '+1' + p, '+13195550100', 'Will do. Thanks.', 86400000)
  const r = await send([{ phone: p }])
  const cid = r.results[0].client_id
  assert.ok(cid, JSON.stringify(r))
  assert.equal(db.get("SELECT COUNT(*) n FROM communications WHERE thread_key = ? AND client_id IS NULL", ['u_' + p]).n, 0, 'nothing left under UNKNOWN')
  assert.equal(db.get('SELECT COUNT(*) n FROM communications WHERE client_id = ?', [cid]).n, 3, 'our first text, their reply and the new text are all on the profile')
})

test('a second text to the same number reuses the profile', async () => {
  const before = profilesFor('3195550111').length
  const r = await send([{ phone: '(319) 555-0111' }])
  assert.equal(r.results[0].profile_created, false)
  assert.equal(profilesFor('3195550111').length, before, 'no duplicate profile')
})

test('a number that already belongs to someone is never given a second profile', async () => {
  const id = db.run("INSERT INTO clients (first_name, last_name, type, status, phone) VALUES (?, ?, ?, ?, ?)", ['Test', 'Account', 'buyer', 'active', '+13195550133']).lastInsertRowid
  const r = await send([{ phone: '3195550133' }])
  assert.equal(r.results[0].client_id, id)
  assert.equal(r.results[0].profile_created, false)
  assert.equal(db.get('SELECT status FROM clients WHERE id = ?', [id]).status, 'active', 'the existing person is untouched')
})

test('a failed text creates nothing', async () => {
  twilioFails = true
  const r = await send([{ phone: '3195550144' }])
  twilioFails = false
  assert.equal(r.sent, 0)
  assert.equal(profilesFor('3195550144').length, 0)
})

test('STOP still blocks a hand-typed number, before anything is sent or created', async () => {
  db.run("INSERT INTO clients (first_name, last_name, type, status, phone, hub_text_opt_out) VALUES ('Test', 'Account', 'buyer', 'new', '+13195550155', 1)")
  const n = sent.length
  const r = await send([{ phone: '3195550155' }])
  assert.equal(r.sent, 0)
  assert.match(r.results[0].error, /STOP/)
  assert.equal(sent.length, n, 'Twilio was not called')
  assert.equal(profilesFor('3195550155').length, 1)
})

test('a name typed with the number is used for the new profile', async () => {
  const r = await send([{ phone: '3195550166', name: 'Randy Inspector' }])
  const c = db.get('SELECT first_name, last_name FROM clients WHERE id = ?', [r.results[0].client_id])
  assert.deepEqual([c.first_name, c.last_name], ['Randy', 'Inspector'])
})

test('only a SENT text creates a profile: the inbound handler does not call it', () => {
  const src = fs.readFileSync(new URL('../server/routes/inbox.js', import.meta.url), 'utf8')
  const calls = src.split('createProfileForTextedNumber(').length - 1
  assert.equal(calls, 2, 'one definition and one call (the raw-phone send loop)')
  const sendLoop = src.slice(src.indexOf('for (const rp of rawPhones)'), src.indexOf('// ---- EMAIL'))
  assert.ok(sendLoop.indexOf('await sendSms') < sendLoop.indexOf('createProfileForTextedNumber('), 'created only after Twilio accepted the text')
})

test('the Unknown panel opens the new profile after the first text', () => {
  const ui = fs.readFileSync(new URL('../src/pages/Inbox.jsx', import.meta.url), 'utf8')
  const pane = ui.slice(ui.indexOf('function UnknownPane'))
  assert.match(pane.slice(0, pane.indexOf('const createLead')), /const cid = d\.results\?\.\[0\]\?\.client_id; if \(cid\) onLinked\(cid\)/)
})

// ---------------------------------------------------------------- independent review findings
test('review B1: a contact_created automation never enrolls the new Junk profile, nor gives it a task', async () => {
  const auto = await import('../server/routes/automations.js')
  const graph = { nodes: [
    { id: 't', kind: 'trigger', type: 'contact_created', config: {} },
    { id: 'a1', kind: 'action', type: 'create_task', config: { title: 'Call {{first_name}} today' } },
  ], edges: [{ from: 't', to: 'a1', branch: null }] }
  db.run('INSERT INTO automations (name, status, active_graph, active_version, settings) VALUES (?,?,?,?,?)', ['Test new-contact', 'active', JSON.stringify(graph), 1, '{}'])
  await auto.automationTick()                         // first tick sets the contact cursor
  const r = await send([{ phone: '3195550201' }])
  const cid = r.results[0].client_id
  assert.equal(r.results[0].profile_created, true)
  // a real (non-junk) new client in the same tick IS enrolled: the automation itself works
  const lead = db.run('INSERT INTO clients (first_name, last_name, type, status, phone) VALUES (?,?,?,?,?)', ['Test', 'Account', 'buyer', 'new', '+13195550202']).lastInsertRowid
  await auto.automationTick()
  assert.equal(db.get('SELECT COUNT(*) n FROM automation_enrollments WHERE client_id = ?', [cid]).n, 0, 'Junk is never enrolled')
  assert.equal(db.get("SELECT COUNT(*) n FROM tasks WHERE related_type = 'client' AND related_id = ?", [cid]).n, 0)
  assert.ok(db.get('SELECT COUNT(*) n FROM automation_enrollments WHERE client_id = ?', [lead]).n >= 1, 'a real lead still is')
  db.run("UPDATE automations SET status = 'paused' WHERE name = 'Test new-contact'")
})

test('review B1: someone who becomes Junk after enrolling leaves before the next step', async () => {
  assert.equal((await import('../server/routes/automations.js')).isNoAutomationStatus('Do Not Contact'), true)
  assert.equal((await import('../server/routes/automations.js')).isNoAutomationStatus('donotcontact'), true)
  assert.equal((await import('../server/routes/automations.js')).isNoAutomationStatus('junk'), true)
  assert.equal((await import('../server/routes/automations.js')).isNoAutomationStatus('new'), false)
  const src = fs.readFileSync(new URL('../server/routes/automations.js', import.meta.url), 'utf8')
  const adv = src.slice(src.indexOf('async function advanceEnrollment'))
  assert.ok(adv.indexOf('isNoAutomationStatus(client.status)') > 0 && adv.indexOf('isNoAutomationStatus(client.status)') < adv.indexOf('while (nodeId'), 'checked before any step runs')
})

test('review S2: when the STRANGER texted first, replying does not junk them (they may be a lead)', async () => {
  const p = '3195550211'
  db.run("INSERT INTO communications (channel, direction, client_id, from_addr, to_addr, preview, body, external_id, thread_key, status, occurred_at) VALUES ('text','incoming',NULL,?,?,?,?,?,?, 'unread', ?)",
    ['+1' + p, '+13195550100', 'Is the house on Oak still for sale?', 'Is the house on Oak still for sale?', 'twilio_TESTLEAD' + Date.now(), 'u_' + p, new Date(Date.now() - 3600000).toISOString()])
  const r = await send([{ phone: p }])
  assert.equal(r.sent, 1)
  assert.equal(r.results[0].client_id, null, 'no profile: the thread stays under UNKNOWN with + Create lead')
  assert.equal(profilesFor(p).length, 0)
  assert.equal(db.get("SELECT COUNT(*) n FROM communications WHERE thread_key = ? AND client_id IS NULL", ['u_' + p]).n, 2, 'both messages still under UNKNOWN')
})

test('review S2: a lead form for someone with an auto-made Junk profile promotes it to New with their name', async () => {
  const r = await send([{ phone: '3195550222' }])
  const cid = r.results[0].client_id
  const { ingestFbLead } = await import('../server/lead-intake.js')
  ingestFbLead({ first: 'Test', last: 'Account', phone: '3195550222', email: null, listing: 'Test listing', portal: 'Zillow' })
  const c = db.get('SELECT status, first_name, last_name FROM clients WHERE id = ?', [cid])
  assert.equal(c.status, 'new')
  assert.deepEqual([c.first_name, c.last_name], ['Test', 'Account'])
})

test('review S3: texting a teammate or the Hub\'s own number never creates a client', async () => {
  db.run('INSERT INTO team_agents (name, phone) VALUES (?, ?)', ['Test Account', '(319) 555-0233'])
  const r = await send([{ phone: '3195550233' }])
  assert.equal(r.results[0].client_id, null)
  assert.equal(profilesFor('3195550233').length, 0)
  const own = await send([{ phone: '3195550100' }])
  assert.equal(own.results[0].client_id, null)
})

test('review S4: a stored phone with trailing text is still matched, no duplicate profile', async () => {
  const id = db.run('INSERT INTO clients (first_name, last_name, type, status, phone) VALUES (?,?,?,?,?)', ['Test', 'Account', 'buyer', 'new', '319-555-0244 ']).lastInsertRowid
  const r = await send([{ phone: '3195550244' }])
  assert.equal(r.results[0].client_id, id)
  assert.equal(r.results[0].profile_created, false)
})

test('re-review R1: a Home Value form promotes the auto Junk profile and saves the form\'s email', async () => {
  const r = await send([{ phone: '3195550255' }])
  const cid = r.results[0].client_id
  assert.equal(db.get('SELECT email FROM clients WHERE id = ?', [cid]).email ?? null, null)
  const { handleHomeValueSubmission } = await import('../server/home-value-intake.js')
  await handleHomeValueSubmission({ email: 'test-account@example.com', name: 'Test Account', first_name: 'Test', last_name: 'Account', phone: '(319) 555-0255', address: '1 Test St', submission_id: 'HV-TEST-' + Date.now() }, { recordOnly: true })
  const c = db.get('SELECT status, first_name, last_name, email FROM clients WHERE id = ?', [cid])
  assert.equal(c.status, 'new')
  assert.deepEqual([c.first_name, c.last_name], ['Test', 'Account'])
  assert.equal(c.email, 'test-account@example.com', 'the Day 0 reply needs an address')
})

test('review S5: if creating the profile fails after the text was sent, the text is still logged (under UNKNOWN)', async () => {
  const orig = db.run
  db.run = (sql, p) => { if (/^INSERT INTO clients \(first_name, last_name, phone, type, status, source, notes/.test(String(sql))) throw new Error('simulated failure'); return orig(sql, p) }
  let r
  try { r = await send([{ phone: '3195550266' }]) } finally { db.run = orig }
  assert.equal(r.sent, 1, 'the text went out')
  assert.equal(r.results[0].client_id, null)
  assert.equal(db.get("SELECT COUNT(*) n FROM communications WHERE thread_key = 'u_3195550266' AND client_id IS NULL AND direction = 'outgoing'").n, 1, 'and its record was kept')
  await new Promise(res => setTimeout(res, 50))
  assert.ok(db.get("SELECT COUNT(*) n FROM failed_jobs WHERE kind = 'inbox' AND ref = 'auto-profile'").n >= 1, 'the failure is on the admin list')
})
