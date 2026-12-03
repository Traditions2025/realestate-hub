// AUTH GATE REGRESSION SUITE (P0-5, P0-7 jti, admin permission) - Stream 1, 2026-12-02.
//
// The gate used to decide "is this an API call?" with a case-SENSITIVE `startsWith('/api/')`,
// while Express routes case-INSENSITIVELY. So GET /API/clients reached the clients router
// with no token at all. Its public exemptions had the same flaw in the other direction:
// they were method-agnostic and compared paths exactly, so PUT /api/clients/fb-webhook
// (exempt because Zapier POSTs there) reached the authenticated PUT /:id handler, and
// /api/voice/Token or /api/voice/token/ slipped past the "except /api/voice/token" carve-out.
//
// Everything here runs the REAL auth router + requireAuth + the real clients, users and
// social-media routers on a bare Express app wired in the same order as server/index.js.
// server/index.js is never started (it boots the scheduler). Requests go over raw
// http/net sockets on purpose: fetch() normalises `.`/`..` and case-folds nothing, but it
// DOES rewrite dot segments, which would hide exactly the variants under test.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'

// A per-run random signing key. Never printed; never a literal in the repo.
process.env.TOKEN_SECRET = crypto.randomBytes(32).toString('hex')

const { initDb } = await import('../server/database.js')
await initDb()
const db = (await import('../server/database.js')).default
const express = (await import('express')).default
const cors = (await import('cors')).default
const { hashPassword } = await import('../server/auth/passwords.js')
const authMod = await import('../server/routes/auth.js')
const { requireAuth, requirePermission, requireListedEmail } = authMod
const clientsRouter = (await import('../server/routes/clients.js')).default
const usersRouter = (await import('../server/routes/users.js')).default
const socialRouter = (await import('../server/routes/socialmedia.js')).default

// ---- fixtures: synthetic only ("Test Account") -------------------------------------------
const PW = 'test-account-pw-' + crypto.randomBytes(6).toString('hex')
const mkUser = (name, email, role) => db.run(
  "INSERT INTO users (name, email, password_hash, role, status) VALUES (?,?,?,?,'active')",
  [name, email, hashPassword(PW), role]).lastInsertRowid
const OWNER_ID = mkUser('Test Account Owner', 'owner.test@example.invalid', 'owner')
mkUser('Test Account Agent', 'agent.test@example.invalid', 'agent')
mkUser('Test Account ReadOnly', 'readonly.test@example.invalid', 'read_only')
mkUser('Test Account Admin', 'admin.test@example.invalid', 'admin')
const MARK = 'TestAccountGate' + crypto.randomBytes(4).toString('hex')
const mkClient = () => db.run("INSERT INTO clients (first_name, last_name, type, status, notes) VALUES (?,?,'buyer',?,?)",
  [MARK, 'Test Account', 'active', 'untouched']).lastInsertRowid
const CID = mkClient()
const clientRow = (id = CID) => db.get('SELECT * FROM clients WHERE id=?', [id])

// ---- app wired like server/index.js ---------------------------------------------------------
const app = express()
app.use(cors())
app.use(express.json())
app.use(express.urlencoded({ extended: false }))
app.use('/api/auth', authMod.default)
app.use(requireAuth)
app.use('/api/users', usersRouter)
app.use('/api/clients', clientsRouter)
app.use('/api/social-media', socialRouter)
// Routes whose handlers live inside server/index.js (which must never be started) are
// stood in for at the SAME paths and methods; the gate is what is under test.
app.get('/api/health', (_req, res) => res.json({ ok: true }))
app.get('/api/voice/token', (_req, res) => res.json({ voice_token: 'STUB-VOICE-TOKEN' }))
app.post('/api/voice/setup', (_req, res) => res.json({ setup: 'STUB' }))
app.post('/api/voice/status', (_req, res) => res.sendStatus(204))   // a Twilio webhook
app.post('/api/settings/twilio/test-send', requirePermission('settings.edit'), (_req, res) => res.json({ sent: 'STUB' }))
// Destructive admin operations (index.js): database restore/backup and FUB revert/imports.
const ADMIN_ROUTES = ['/api/backup/restore', '/api/backup/now', '/api/fub/revert-push',
  '/api/fub/import-conversations', '/api/fub/import-bulk', '/api/fub/activity/import']
for (const p of ADMIN_ROUTES) app.post(p, requirePermission('settings.edit'), (_req, res) => res.json({ ran: 'STUB' }))
// The restore route's full guard chain, using the real middleware (security review, 2026-12-03).
app.post('/api/test/restore-gate', requirePermission('settings.edit'), requireListedEmail('BACKUP_RESTORE_EMAILS'), (_req, res) => res.json({ ran: 'STUB' }))

let srv, port
before(async () => { srv = app.listen(0); await new Promise(r => srv.once('listening', r)); port = srv.address().port })
after(() => { try { srv.close() } catch {} })

// Raw request: the path goes on the wire exactly as written.
function raw(method, path, { token, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers }
    let payload
    if (body !== undefined) { payload = JSON.stringify(body); h['content-type'] = 'application/json'; h['content-length'] = Buffer.byteLength(payload) }
    if (token) h['x-auth-token'] = token
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
      let data = ''
      res.setEncoding('utf8'); res.on('data', c => { data += c }); res.on('end', () => resolve({ status: res.statusCode, body: data }))
    })
    req.on('error', reject)
    if (payload) req.write(payload)
    req.end()
  })
}
// Absolute-form request target (GET http://host/API/clients HTTP/1.1), which some proxies forward.
function rawLine(line) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`${line}\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`))
    let data = ''
    s.on('data', c => { data += c }); s.on('end', () => resolve(data)); s.on('error', reject)
  })
}
const statusOf = (resp) => Number(String(resp).split(' ')[1])

async function login(email) {
  const r = await raw('POST', '/api/auth/login', { body: { email, password: PW } })
  assert.equal(r.status, 200, 'test login must succeed')
  return JSON.parse(r.body).token
}

// Every way of spelling "the clients API" that Express routes, or a proxy might normalise to it.
const CLIENT_LIST_VARIANTS = [
  '/API/clients', '/Api/clients', '/api/CLIENTS', '/aPi/ClIeNtS',
  '/api/clients/', '/API/clients/', '/api/clients?limit=5', '/API/clients?limit=5',
  '/api//clients', '/api/./clients', '/api/../api/clients', '/x/../api/clients',
  '/%61pi/clients', '/%41PI/clients', '/api%2fclients', '/api/clients%2f',
  '/api', '/API', '/api/',
]

test('P0-5: unauthenticated GET of client data is refused on every path variant', async () => {
  for (const p of CLIENT_LIST_VARIANTS) {
    const r = await raw('GET', p)
    assert.equal(r.status, 401, `${p} must be 401 without a token, got ${r.status}`)
    assert.ok(!r.body.includes(MARK), `${p} leaked client data`)
  }
})

test('P0-5: HEAD is gated exactly like GET', async () => {
  for (const p of ['/API/clients', '/api/clients', '/Api/clients/', `/API/clients/${CID}`]) {
    const r = await raw('HEAD', p)
    assert.equal(r.status, 401, `HEAD ${p} must be 401, got ${r.status}`)
  }
})

test('P0-5: OPTIONS (CORS preflight) never returns data', async () => {
  for (const p of ['/API/clients', '/api/clients', `/API/clients/${CID}`]) {
    const r = await raw('OPTIONS', p, { headers: { origin: 'https://example.invalid', 'access-control-request-method': 'GET' } })
    assert.ok(r.status === 204 || r.status === 401, `OPTIONS ${p} got ${r.status}`)
    assert.ok(!r.body.includes(MARK), `OPTIONS ${p} leaked client data`)
  }
})

test('P0-5: an absolute-form request line is gated', async () => {
  for (const p of ['/API/clients', '/api/clients', `/API/clients/${CID}`]) {
    const resp = await rawLine(`GET http://127.0.0.1:${port}${p} HTTP/1.1`)
    assert.equal(statusOf(resp), 401, `absolute-form ${p}: ${resp.split('\r\n')[0]}`)
    assert.ok(!resp.includes(MARK), `absolute-form ${p} leaked client data`)
  }
})

test('P0-5: unauthenticated read of one client is refused', async () => {
  for (const p of [`/API/clients/${CID}`, `/api/Clients/${CID}`, `/api/clients/${CID}/`, `/API/clients/${CID}/timeline`]) {
    const r = await raw('GET', p)
    assert.equal(r.status, 401, `${p}: ${r.status}`)
    assert.ok(!r.body.includes(MARK), `${p} leaked client data`)
  }
})

test('P0-5: unauthenticated WRITE is refused and nothing changes', async () => {
  for (const p of [`/API/clients/${CID}`, `/Api/clients/${CID}/`, `/api/clients/${CID}`]) {
    const r = await raw('PUT', p, { body: { notes: 'changed by an anonymous caller' } })
    assert.equal(r.status, 401, `PUT ${p}: ${r.status}`)
  }
  const before = db.get('SELECT COUNT(*) n FROM clients').n
  const r = await raw('POST', '/API/clients', { body: { first_name: 'Test Account', last_name: 'Anonymous' } })
  assert.equal(r.status, 401, `POST /API/clients: ${r.status}`)
  assert.equal(db.get('SELECT COUNT(*) n FROM clients').n, before, 'no client may be created anonymously')
  assert.equal(clientRow().notes, 'untouched')
})

test('P0-5: unauthenticated DELETE is refused and the record survives', async () => {
  for (const p of [`/API/clients/${CID}`, `/api/CLIENTS/${CID}/`, `/api/clients/${CID}`]) {
    const r = await raw('DELETE', p)
    assert.equal(r.status, 401, `DELETE ${p}: ${r.status}`)
    assert.ok(clientRow(), `DELETE ${p} removed the client`)
  }
})

test('P0-5: unauthenticated EXPORT is refused', async () => {
  for (const p of ['/API/clients/export', '/api/clients/EXPORT', '/api/clients/export/']) {
    const r = await raw('POST', p, { body: {} })
    assert.equal(r.status, 401, `POST ${p}: ${r.status}`)
    assert.ok(!r.body.includes(MARK), `${p} leaked client data`)
  }
})

test('P0-5: a public webhook path does not open OTHER methods on the same path', async () => {
  // PUT /api/clients/fb-webhook used to be exempt (exact path, any method) and landed on the
  // authenticated PUT /:id handler. With a crafted key it rewrote EVERY client, anonymously.
  const victim = mkClient()
  const massWrite = { "first_name = 'PWNED' WHERE ? IS NOT NULL OR ? IS NOT NULL OR ? IS NOT NULL --": 'x' }
  for (const p of ['/api/clients/fb-webhook', '/API/clients/fb-webhook']) {
    const r = await raw('PUT', p, { body: massWrite })
    assert.equal(r.status, 401, `PUT ${p}: ${r.status}`)
    const d = await raw('DELETE', p)
    assert.equal(d.status, 401, `DELETE ${p}: ${d.status}`)
  }
  assert.equal(clientRow(victim).first_name, MARK, 'no anonymous mass write')
  for (const [m, p] of [['PUT', '/api/social-media/queue'], ['DELETE', '/api/social-media/queue'], ['POST', '/api/social-media/img/queue'], ['POST', '/api/social-media/img/unqueue']]) {
    const r = await raw(m, p, { body: {} })
    assert.equal(r.status, 401, `${m} ${p}: ${r.status}`)
  }
})

test('P0-5: carve-outs from a public prefix cannot be dodged by case or a trailing slash', async () => {
  // /api/voice/* is public for Twilio EXCEPT the token/setup endpoints a person uses.
  for (const [m, p] of [['GET', '/api/voice/Token'], ['GET', '/api/voice/token/'], ['GET', '/API/VOICE/TOKEN'], ['GET', '/api/voice/token'],
    ['POST', '/api/voice/Setup'], ['POST', '/api/voice/setup/']]) {
    const r = await raw(m, p, { body: m === 'POST' ? {} : undefined })
    assert.equal(r.status, 401, `${m} ${p}: ${r.status}`)
    assert.ok(!r.body.includes('STUB'), `${m} ${p} reached the handler`)
  }
})

test('public allowlisted routes still work without a token', async () => {
  for (const p of ['/api/health', '/api/health/', '/API/health']) {
    const r = await raw('GET', p)
    assert.equal(r.status, 200, `GET ${p}: ${r.status}`)
  }
  assert.equal((await raw('HEAD', '/api/health')).status, 200)
  // Twilio voice webhook (signature-guarded in production) is reachable.
  assert.equal((await raw('POST', '/api/voice/status', { body: {} })).status, 204)
  // Zapier lead intake reaches its handler, which enforces its own shared key (403 = handler, not gate).
  const fb = await raw('POST', '/api/clients/fb-webhook', { body: {} })
  assert.equal(fb.status, 403, `fb-webhook should reach its handler: ${fb.status} ${fb.body}`)
  // Public social images reach the handler (404 = no such file, not 401).
  assert.equal((await raw('GET', '/api/social-media/img/does-not-exist.png')).status, 404)
  // n8n queue reaches its handler (which checks its own key).
  // (its own refusal is a 401 too, so tell them apart by the body)
  assert.match((await raw('GET', '/api/social-media/queue')).body, /publishing key/)
  // Login itself is reachable.
  assert.equal((await raw('POST', '/api/auth/login', { body: { email: 'nobody@example.invalid', password: 'x' } })).status, 401)
})

test('authenticated requests still work, on any casing Express routes', async () => {
  const token = await login('owner.test@example.invalid')
  const own = mkClient()   // its own record, so an earlier test's outcome cannot decide this one
  for (const p of ['/api/clients', '/API/clients', `/api/clients/${own}`]) {
    const r = await raw('GET', p, { token })
    assert.equal(r.status, 200, `GET ${p}: ${r.status}`)
    assert.ok(r.body.includes(MARK), `${p} should return the client`)
  }
  const r = await raw('PUT', `/api/clients/${own}`, { token, body: { notes: 'saved by the owner' } })
  assert.equal(r.status, 200)
  assert.match(clientRow(own).notes, /saved by the owner/)
})

test('P0-7: a validly signed user token WITHOUT a session id (jti) is refused', async () => {
  const forge = (payload) => {
    const p = Buffer.from(JSON.stringify({ iat: Date.now(), exp: Date.now() + 3600e3, ...payload })).toString('base64url')
    return `${p}.${crypto.createHmac('sha256', process.env.TOKEN_SECRET).update(p).digest('base64url')}`
  }
  const noJti = forge({ t: 'user', uid: OWNER_ID, role: 'owner' })
  assert.equal((await raw('GET', '/api/clients', { token: noJti })).status, 401, 'token without jti must be refused')
  const unknownJti = forge({ t: 'user', uid: OWNER_ID, role: 'owner', jti: crypto.randomBytes(16).toString('hex') })
  assert.equal((await raw('GET', '/api/clients', { token: unknownJti })).status, 401, 'token for a session that does not exist must be refused')
  // A real session belonging to ANOTHER user cannot be borrowed.
  const agentToken = await login('agent.test@example.invalid')
  const agentJti = JSON.parse(Buffer.from(agentToken.split('.')[0], 'base64url').toString()).jti
  const borrowed = forge({ t: 'user', uid: OWNER_ID, role: 'owner', jti: agentJti })
  assert.equal((await raw('GET', '/api/clients', { token: borrowed })).status, 401, "another user's session id must not authenticate the owner")
  // Garbage and wrong-key tokens.
  assert.equal((await raw('GET', '/api/clients', { token: 'x.y' })).status, 401)
  const wrongKey = (() => { const p = Buffer.from(JSON.stringify({ t: 'user', uid: OWNER_ID, exp: Date.now() + 1e6, jti: 'a' })).toString('base64url'); return `${p}.${crypto.createHmac('sha256', 'not-the-key').update(p).digest('base64url')}` })()
  assert.equal((await raw('GET', '/api/clients', { token: wrongKey })).status, 401)
})

test('logged-out sessions are refused', async () => {
  const token = await login('owner.test@example.invalid')
  assert.equal((await raw('GET', '/api/clients', { token })).status, 200)
  assert.equal((await raw('POST', '/api/auth/logout', { token })).status, 200)
  assert.equal((await raw('GET', '/api/clients', { token })).status, 401)
})

test('admin operations require the right permission', async () => {
  const agent = await login('agent.test@example.invalid')
  const owner = await login('owner.test@example.invalid')
  // Users admin (users.manage): agent refused, owner allowed.
  assert.equal((await raw('GET', '/api/users', { token: agent })).status, 403)
  assert.equal((await raw('GET', '/API/users', { token: agent })).status, 403)
  assert.equal((await raw('POST', '/api/users', { token: agent, body: { name: 'Test Account X', email: 'x.test@example.invalid', role: 'owner', password: 'long-enough-pw' } })).status, 403)
  assert.equal(db.get("SELECT COUNT(*) n FROM users WHERE email='x.test@example.invalid'").n, 0, 'agent must not create an owner')
  assert.equal((await raw('GET', '/api/users', { token: owner })).status, 200)
  // Twilio test-send (settings.edit): unauthenticated 401, agent 403, owner allowed.
  assert.equal((await raw('POST', '/api/settings/twilio/test-send', { body: { to: '+15555550100' } })).status, 401)
  assert.equal((await raw('POST', '/API/settings/twilio/test-send', { body: { to: '+15555550100' } })).status, 401)
  assert.equal((await raw('POST', '/api/settings/twilio/test-send', { token: agent, body: { to: '+15555550100' } })).status, 403)
  assert.equal((await raw('POST', '/api/settings/twilio/test-send', { token: owner, body: { to: '+15555550100' } })).status, 200)
})

test('D: the real test-send route in server/index.js is wired with requirePermission(settings.edit)', () => {
  // index.js cannot be started in a test (it boots the scheduler), so the stand-in above
  // proves the middleware's behaviour and this proves the real route uses it.
  const INDEX = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  // assert.ok, not assert.match: a failing match would dump all of index.js into the output.
  assert.ok(/app\.post\('\/api\/settings\/twilio\/test-send',\s*requirePermission\('settings\.edit'\),/.test(INDEX), 'test-send must require settings.edit')
  assert.ok(/import authRouter, \{[^}]*\brequirePermission\b[^}]*\} from '\.\/routes\/auth\.js'/.test(INDEX), 'index.js must import requirePermission')
})

test('destructive admin operations: no token 401, low-privilege roles 403, owner/admin allowed', async () => {
  const tokens = {}
  for (const r of ['readonly', 'agent', 'admin', 'owner']) tokens[r] = await login(`${r}.test@example.invalid`)
  for (const p of ADMIN_ROUTES) {
    for (const v of [p, p.toUpperCase(), p + '/']) {
      const r = await raw('POST', v, { body: {} })
      assert.equal(r.status, 401, `no token ${v}: ${r.status}`)
      assert.ok(!r.body.includes('STUB'), `${v} reached the handler without a token`)
    }
    for (const role of ['readonly', 'agent']) {
      const r = await raw('POST', p, { token: tokens[role], body: {} })
      assert.equal(r.status, 403, `${role} ${p}: ${r.status}`)
      assert.ok(!r.body.includes('STUB'), `${role} reached ${p}`)
    }
    for (const role of ['admin', 'owner']) {
      const r = await raw('POST', p, { token: tokens[role], body: {} })
      assert.equal(r.status, 200, `${role} ${p}: ${r.status}`)
    }
  }
})

test('the real admin routes in server/index.js carry requirePermission(settings.edit)', () => {
  const INDEX = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  for (const p of ADMIN_ROUTES) {
    const line = `app.post('${p}', requirePermission('settings.edit'), `
    assert.ok(INDEX.includes(line), `${p} must require settings.edit`)   // assert.ok: never dump index.js
  }
})

// ---- security review follow-ups (2026-12-03) ----------------------------------------------

test('restore is limited to the emails in BACKUP_RESTORE_EMAILS, not to a role', async () => {
  const admin = await login('admin.test@example.invalid')
  const owner = await login('owner.test@example.invalid')
  const prev = process.env.BACKUP_RESTORE_EMAILS
  try {
    delete process.env.BACKUP_RESTORE_EMAILS
    let r = await raw('POST', '/api/test/restore-gate', { token: admin, body: {} })
    assert.equal(r.status, 403, `unset list must refuse even an admin, got ${r.status}`)
    process.env.BACKUP_RESTORE_EMAILS = ' Admin.Test@example.invalid , someone@example.invalid'
    r = await raw('POST', '/api/test/restore-gate', { token: admin, body: {} })
    assert.equal(r.status, 200, `the listed admin must be allowed, got ${r.status}`)
    r = await raw('POST', '/api/test/restore-gate', { token: owner, body: {} })
    assert.equal(r.status, 403, `an owner who is not listed must be refused, got ${r.status}`)
    r = await raw('POST', '/api/test/restore-gate', { body: {} })
    assert.equal(r.status, 401)
  } finally {
    if (prev === undefined) delete process.env.BACKUP_RESTORE_EMAILS; else process.env.BACKUP_RESTORE_EMAILS = prev
  }
})

test('the real restore route and the settings routes in server/index.js are guarded', () => {
  const INDEX = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8')
  assert.ok(INDEX.includes("app.post('/api/backup/restore', requirePermission('settings.edit'), requireListedEmail('BACKUP_RESTORE_EMAILS'), "), 'restore must use the named-people list')
  for (const [m, p] of [['post', '/api/slack/config'], ['post', '/api/fub/config'], ['post', '/api/settings/twilio'],
    ['post', '/api/voice/setup'], ['post', '/api/settings/twilio/wire-number'], ['get', '/api/backup/list'], ['get', '/api/backup/candidates']]) {
    assert.ok(INDEX.includes(`app.${m}('${p}', requirePermission('settings.edit'), `), `${m.toUpperCase()} ${p} must require settings.edit`)
  }
})

test('clearing a STOP opt-out needs an admin; setting it does not', async () => {
  const id = mkClient()
  db.run('UPDATE clients SET hub_text_opt_out = 1 WHERE id = ?', [id])
  for (const role of ['readonly', 'agent']) {
    const t = await login(`${role}.test@example.invalid`)
    for (const v of [0, '0', false, null]) {
      const r = await raw('PUT', `/api/clients/${id}`, { token: t, body: { hub_text_opt_out: v } })
      assert.equal(r.status, 403, `${role} clearing with ${JSON.stringify(v)}: ${r.status}`)
      assert.equal(Number(clientRow(id).hub_text_opt_out), 1, `${role} cleared the opt-out`)
    }
  }
  const agent = await login('agent.test@example.invalid')
  const id2 = mkClient()
  let r = await raw('PUT', `/api/clients/${id2}`, { token: agent, body: { hub_text_opt_out: 1 } })
  assert.equal(r.status, 200, `an agent may still opt someone out, got ${r.status}`)
  assert.equal(Number(clientRow(id2).hub_text_opt_out), 1)
  const admin = await login('admin.test@example.invalid')
  r = await raw('PUT', `/api/clients/${id}`, { token: admin, body: { hub_text_opt_out: 0 } })
  assert.equal(r.status, 200, `an admin may clear it, got ${r.status}`)
  assert.equal(Number(clientRow(id).hub_text_opt_out), 0)
})

test("the team's batch scripts can still write their fields (realist-sell-score.js, notify-hub.js)", async () => {
  const t = await login('agent.test@example.invalid')
  const id = mkClient()
  let r = await raw('PUT', `/api/clients/${id}`, { token: t, body: { realist_sell_score: 77, realist_matched_at: '2026-12-03T00:00:00Z', lead_score: 5 } })
  assert.equal(r.status, 200, `realist payload: ${r.status} ${r.body.slice(0, 200)}`)
  r = await raw('PUT', `/api/clients/${id}`, { token: t, body: { off_market_date: '2026-12-01', mls_number: 'TEST-1', listing_agent: 'Test Account Agent' } })
  assert.equal(r.status, 200, `notify-hub payload: ${r.status} ${r.body.slice(0, 200)}`)
  const row = clientRow(id)
  assert.equal(Number(row.realist_sell_score), 77)
  assert.equal(row.listing_agent, 'Test Account Agent')
})

test('a prototype key as the sort order is ignored, not a 500', async () => {
  const t = await login('agent.test@example.invalid')
  for (const s of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    const r = await raw('GET', `/api/clients?sort=${s}&limit=5`, { token: t })
    assert.equal(r.status, 200, `sort=${s}: ${r.status}`)
  }
})

test('a token whose signature has non-ASCII characters of the right length is 401, not 500', async () => {
  const payload = Buffer.from(JSON.stringify({ t: 'user', uid: OWNER_ID, jti: 'x', exp: Date.now() + 60000 })).toString('base64url')
  const r = await raw('GET', '/api/clients', { headers: { 'x-auth-token': payload + '.' + '\u00e9'.repeat(43) } })
  assert.equal(r.status, 401, `got ${r.status}`)
})
