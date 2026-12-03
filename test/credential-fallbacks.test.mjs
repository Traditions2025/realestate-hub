// P0-7: NO HARDCODED CREDENTIAL FALLBACKS (Stream 1, 2026-12-02).
//
// Three secrets had a literal fallback committed to the repo: the session-token signing key
// (anyone holding the repo could mint an owner session if the env var was missing), the
// Sierra API key, and the initial owner password (also printed in HUB-ROADMAP-AUDIT.md).
// The fix is fail-closed: with the env var missing the Hub refuses to issue or accept
// sessions, makes Sierra calls without a key, and seeds no owner. These tests never print,
// compare against, or embed any secret value - they only check that NO literal is there and
// that the missing-env behaviour is closed.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import crypto from 'node:crypto'

const saved = { TOKEN_SECRET: process.env.TOKEN_SECRET, OWNER_PASSWORD: process.env.OWNER_PASSWORD, TEAM_PASSWORD: process.env.TEAM_PASSWORD }
delete process.env.TOKEN_SECRET
delete process.env.OWNER_PASSWORD
delete process.env.TEAM_PASSWORD
after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } })

const { initDb } = await import('../server/database.js')
await initDb()
const db = (await import('../server/database.js')).default
const express = (await import('express')).default
const { hashPassword } = await import('../server/auth/passwords.js')

const src = (p) => readFileSync(new URL(p, import.meta.url), 'utf8')

test('no string literal backs TOKEN_SECRET, SIERRA_API_KEY or the owner seed password', () => {
  // assert.ok, never doesNotMatch: a failing doesNotMatch prints the whole file, secret included.
  // A NON-EMPTY literal after `||` is a committed secret; `|| ''` (fail closed) is the fix.
  assert.ok(!/process\.env\.TOKEN_SECRET\s*\|\|\s*['"`][^'"`]+['"`]/.test(src('../server/routes/auth.js')), 'auth.js TOKEN_SECRET fallback')
  assert.ok(!/process\.env\.SIERRA_API_KEY\s*\|\|\s*['"`][^'"`]+['"`]/.test(src('../server/sierra-helper.js')), 'sierra-helper.js key fallback')
  assert.ok(!/process\.env\.TEAM_PASSWORD\s*\|\|\s*['"`][^'"`]+['"`]/.test(src('../server/routes/users.js')), 'users.js seed password fallback')
})

test('the roadmap doc no longer prints the default team password', () => {
  const doc = src('../HUB-ROADMAP-AUDIT.md')
  assert.ok(!/TEAM_PASSWORD`?\s*\(env,\s*default\s*`[^`]+`\)/.test(doc), 'HUB-ROADMAP-AUDIT.md still shows a default value')
})

test('with TOKEN_SECRET unset, no session token is issued and none is accepted', async () => {
  // A fresh module instance evaluated with the env var missing.
  const auth = await import('../server/routes/auth.js?token-secret-unset')
  const pw = 'test-account-pw-' + crypto.randomBytes(6).toString('hex')
  db.run("INSERT INTO users (name, email, password_hash, role, status) VALUES ('Test Account NoSecret','nosecret.test@example.invalid',?,'owner','active')", [hashPassword(pw)])
  const app = express()
  app.use(express.json())
  app.use('/api/auth', auth.default)
  app.use(auth.requireAuth)
  app.get('/api/clients', (_req, res) => res.json({ data: 'PROTECTED' }))
  const srv = app.listen(0); await new Promise(r => srv.once('listening', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  try {
    const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'nosecret.test@example.invalid', password: pw }) })
    const j = await r.json().catch(() => ({}))
    assert.notEqual(r.status, 200, 'login must not succeed without a signing key')
    assert.ok(!j.token, 'no token may be issued without a signing key')
    // A token "signed" with an empty key must not authenticate.
    const p = Buffer.from(JSON.stringify({ t: 'user', uid: 1, role: 'owner', jti: 'x', exp: Date.now() + 1e6 })).toString('base64url')
    const forged = `${p}.${crypto.createHmac('sha256', '').update(p).digest('base64url')}`
    const g = await fetch(base + '/api/clients', { headers: { 'x-auth-token': forged } })
    assert.equal(g.status, 401)
    // The boolean verifier used by the media proxies refuses it too.
    assert.equal(auth.verifyToken(forged), false)
  } finally { srv.close() }
})

test('with OWNER_PASSWORD and TEAM_PASSWORD unset, no owner account is seeded', async () => {
  db.run('DELETE FROM users')
  const { ensureOwnerSeed } = await import('../server/routes/users.js')
  ensureOwnerSeed()
  assert.equal(db.get('SELECT COUNT(*) n FROM users').n, 0, 'an owner must not be created with a default password')
  // ...and with a password provided, seeding still works.
  process.env.OWNER_PASSWORD = 'test-account-pw-' + crypto.randomBytes(6).toString('hex')
  process.env.OWNER_EMAIL = 'seed.test@example.invalid'
  try {
    ensureOwnerSeed()
    assert.equal(db.get("SELECT COUNT(*) n FROM users WHERE role='owner'").n, 1)
  } finally { delete process.env.OWNER_PASSWORD; delete process.env.OWNER_EMAIL }
})

test('with SIERRA_API_KEY unset, Sierra calls fail before any request is sent', async () => {
  const { spawnSync } = await import('node:child_process')
  const url = new URL('../server/sierra-helper.js', import.meta.url).href
  const body = `let calls = 0; globalThis.fetch = async () => { calls++; return { ok: true, json: async () => ({}) } };
    const m = await import(${JSON.stringify(url)});
    const out = [];
    for (const f of [() => m.sierraGet('/leads'), () => m.sierraPost('/leads', {}), () => m.sierraPut('/leads/1', {})]) {
      try { await f(); out.push('resolved') } catch (e) { out.push(/SIERRA_API_KEY is not set/.test(e.message) ? 'refused' : 'other:' + e.message) }
    }
    console.log('RESULT=' + out.join(',') + ' CALLS=' + calls); process.exit(0)`
  const env = { ...process.env }; delete env.SIERRA_API_KEY
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], { env, encoding: 'utf8', timeout: 60000 })
  const out = (r.stdout || '') + (r.stderr || '')
  assert.match(out, /RESULT=refused,refused,refused CALLS=0/, out.slice(-1500))
})
