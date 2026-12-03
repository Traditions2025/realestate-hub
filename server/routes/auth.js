import { Router } from 'express'
import crypto from 'crypto'
import db from '../database.js'
import { verifyPassword, hashPassword } from '../auth/passwords.js'
import { logAudit } from '../auth/audit.js'

const esc = (s) => String(s == null ? '' : s).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))

const router = Router()

// Session-token signing key. NO FALLBACK (P0-7, 2026-12-02): the old default literal was
// committed to git, so anyone holding the repo could mint an owner session wherever the env
// var was missing. Unset = fail closed: no token is issued (login answers 503) and none is
// accepted, while the process stays up so webhooks and the health probe keep working.
const TOKEN_SECRET = process.env.TOKEN_SECRET || ''
if (!TOKEN_SECRET) console.error('[auth] TOKEN_SECRET is not set: sign-in is disabled and no session token is accepted until it is configured.')
const TOKEN_EXPIRY_DAYS = 30

// Sign a token from an arbitrary payload: base64url(payload).signature
function signToken(payload) {
  if (!TOKEN_SECRET) throw new Error('TOKEN_SECRET is not configured')
  const body = { iat: Date.now(), exp: Date.now() + TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000, ...payload }
  const payloadB64 = Buffer.from(JSON.stringify(body)).toString('base64url')
  const signature = crypto.createHmac('sha256', TOKEN_SECRET).update(payloadB64).digest('base64url')
  return `${payloadB64}.${signature}`
}
// Per-user token, tied to a revocable session (jti).
function generateUserToken(user, req) {
  const jti = crypto.randomBytes(16).toString('hex')
  const expires = new Date(Date.now() + TOKEN_EXPIRY_DAYS * 24 * 60 * 60 * 1000).toISOString()
  try {
    const ip = (req?.headers['x-forwarded-for'] || '').split(',')[0].trim() || req?.socket?.remoteAddress || null
    const ua = String(req?.headers['user-agent'] || '').slice(0, 300)
    db.run('INSERT INTO user_sessions (id, user_id, expires_at, ip_address, user_agent, last_seen_at) VALUES (?,?,?,?,?,datetime(\'now\'))', [jti, user.id, expires, ip, ua])
  } catch {}
  return signToken({ t: 'user', uid: user.id, role: user.role, jti })
}

// Decode + verify a token. Returns the payload object, or null if invalid/expired.
function decodeToken(token) {
  if (!TOKEN_SECRET || !token || typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [payloadB64, signature] = parts
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payloadB64).digest('base64url')
  const sigBuf = Buffer.from(signature), expBuf = Buffer.from(expected)
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null
  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString())
    if (!payload.exp || payload.exp < Date.now()) return null
    return payload
  } catch { return null }
}
// Boolean check (kept for the query-token media/recording/stream proxies). Principal-based,
// so retired/revoked tokens fail here too — not just signature-valid ones.
export function verifyToken(token) { return !!principalFor(decodeToken(token)) }

// Resolve the principal for a decoded token: legacy team → owner; user → the DB row.
function principalFor(payload) {
  if (!payload) return null
  // A user token must name a live session that belongs to that user (P0-7, 2026-12-02). Before
  // this, a signed token WITHOUT a jti skipped the session check entirely, so anyone holding
  // the signing key could mint a permanent, unrevocable owner token. Every token this code has
  // ever issued carries a jti (since 523b714, the commit that introduced user tokens), so no
  // legitimately issued session is affected.
  if (payload.t === 'user' && payload.uid && payload.jti) {
    const sess = db.get('SELECT id, user_id, revoked_at, expires_at FROM user_sessions WHERE id=?', [payload.jti])
    if (!sess || sess.revoked_at || Number(sess.user_id) !== Number(payload.uid)) return null   // unknown / logged out / revoked / not theirs
    const u = db.get('SELECT id, name, email, role, status FROM users WHERE id=?', [payload.uid])
    if (!u || u.status !== 'active') return null
    try { db.run('UPDATE user_sessions SET last_seen_at=datetime(\'now\') WHERE id=?', [payload.jti]) } catch {}
    return { id: u.id, name: u.name, email: u.email, role: u.role, jti: payload.jti }
  }
  // Legacy shared-login tokens are DEAD (retired 2026-09-04): they were stateless,
  // irrevocable, and owner-equivalent. Rejecting them here invalidates every outstanding one.
  // Any other token type (e.g. a password-reset token) is NOT a valid auth principal.
  return null
}

// Short-lived, single-purpose token for password reset (distinct type so it can never
// authenticate a session — principalFor() rejects t !== 'team'|'user').
function signResetToken(uid) {
  if (!TOKEN_SECRET) throw new Error('TOKEN_SECRET is not configured')
  const body = { t: 'reset', uid, iat: Date.now(), exp: Date.now() + 60 * 60 * 1000 } // 1 hour
  const p = Buffer.from(JSON.stringify(body)).toString('base64url')
  return `${p}.${crypto.createHmac('sha256', TOKEN_SECRET).update(p).digest('base64url')}`
}

// Login: accepts { email, password } for a per-user account, OR { password } for the
// legacy shared team password. Both issue a 30-day token.
router.post('/login', (req, res) => {
  const { username, email, password } = req.body || {}
  if (!TOKEN_SECRET) return res.status(503).json({ success: false, error: 'Sign-in is unavailable: the server is missing its TOKEN_SECRET configuration.' })
  // A per-user identifier can be a username OR an email.
  const ident = String(username || email || '').trim()
  if (ident) {
    const u = db.get('SELECT * FROM users WHERE lower(username)=lower(?) OR lower(email)=lower(?)', [ident, ident])
    const ok = u && u.status === 'active' && u.password_hash && verifyPassword(password, u.password_hash)
    if (!ok) { logAudit({ actor: ident, action: 'login.failed', metadata: { ident }, req }); return res.status(401).json({ success: false, error: 'Wrong username or password' }) }
    try { db.run('UPDATE users SET last_login_at=datetime(\'now\') WHERE id=?', [u.id]) } catch {}
    const token = generateUserToken(u, req)
    logAudit({ user_id: u.id, actor: u.email, action: 'login', req })
    return res.json({ success: true, token, user: { id: u.id, name: u.name, email: u.email, role: u.role } })
  }
  // Shared team login RETIRED 2026-09-04: everyone has a personal account now, and the old
  // shared password minted irrevocable owner tokens. Password-only logins are refused.
  logAudit({ actor: 'team', action: 'login.failed', metadata: { reason: 'shared login retired' }, req })
  return res.status(401).json({ success: false, error: 'The shared team login has been retired. Sign in with your personal email and password.' })
})

// Verify token (used by the client on boot).
router.get('/verify', (req, res) => {
  const p = principalFor(decodeToken(req.headers['x-auth-token']))
  if (p) return res.json({ valid: true, user: p.team ? null : { id: p.id, name: p.name, email: p.email, role: p.role } })
  return res.status(401).json({ valid: false })
})

// Who am I. NOTE: this router mounts BEFORE requireAuth (login must be reachable without a
// token), so req.user is never populated here — resolve the principal from the token directly.
// (This was the long-standing bug that made /me always return null and left the dashboard
// greeting nameless even on a valid personal login.)
router.get('/me', (req, res) => {
  const p = principalFor(decodeToken(req.headers['x-auth-token']))
  if (!p) return res.json({ user: null })
  if (p.team) return res.json({ user: { team: true, role: p.role } })
  // Avatar rides along so the header can render the profile photo on boot.
  let avatar = null
  try { avatar = db.get('SELECT avatar FROM users WHERE id=?', [p.id])?.avatar || null } catch {}
  res.json({ user: { id: p.id, name: p.name, email: p.email, role: p.role, avatar } })
})

// Logout: revoke the current per-user session (legacy team tokens are stateless no-ops).
router.post('/logout', (req, res) => {
  const p = decodeToken(req.headers['x-auth-token'])
  if (p?.jti) { try { db.run('UPDATE user_sessions SET revoked_at=datetime(\'now\') WHERE id=?', [p.jti]) } catch {} logAudit({ user_id: p.uid, action: 'logout', req }) }
  res.json({ success: true })
})

// Forgot password: email a reset link to the matching account. Always returns success
// (never reveals whether an email is on file).
router.post('/forgot-password', async (req, res) => {
  const email = String(req.body?.email || '').trim()
  try {
    const u = email ? db.get('SELECT id, name, email, status FROM users WHERE lower(email)=lower(?)', [email]) : null
    if (u && u.status === 'active') {
      const token = signResetToken(u.id)
      const hub = process.env.HUB_BASE_URL || 'https://realestate-hub-1rzu.onrender.com'
      const link = `${hub.replace(/\/+$/, '')}/reset-password?token=${encodeURIComponent(token)}`
      const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#0f172a;line-height:1.6">
        <p>Hi ${esc(u.name || '')},</p>
        <p>We received a request to reset your Matt Smith Team Hub password. Click below to set a new one — this link expires in 1 hour:</p>
        <p><a href="${link}" style="display:inline-block;background:#2563eb;color:#fff;padding:11px 20px;border-radius:8px;text-decoration:none;font-weight:600">Reset my password</a></p>
        <p style="color:#64748b;font-size:12px">If you didn't request this, you can safely ignore this email — your password won't change.</p></div>`
      const { sendViaSendGrid } = await import('./email.js')
      await sendViaSendGrid(u.email, 'Matt Smith Team', 'Reset your Hub password', html, null, [], [], [], 'password_reset').catch(() => {})
      logAudit({ user_id: u.id, actor: u.email, action: 'password.reset_requested', req })
    }
  } catch (e) { console.error('[forgot-password]', e.message) }
  res.json({ success: true })
})

// Complete a reset with the emailed token.
router.post('/reset-password', (req, res) => {
  const { token, password } = req.body || {}
  const p = decodeToken(token)
  if (!p || p.t !== 'reset' || !p.uid) return res.status(400).json({ error: 'This reset link is invalid or has expired. Request a new one.' })
  const u = db.get('SELECT id, email, status FROM users WHERE id=?', [p.uid])
  if (!u || u.status !== 'active') return res.status(400).json({ error: 'Account not found or inactive.' })
  let hash; try { hash = hashPassword(password) } catch (e) { return res.status(400).json({ error: e.message }) }
  db.run("UPDATE users SET password_hash=?, password_changed_at=datetime('now'), updated_at=datetime('now') WHERE id=?", [hash, u.id])
  try { db.run("UPDATE user_sessions SET revoked_at=datetime('now') WHERE user_id=? AND revoked_at IS NULL", [u.id]) } catch {}
  logAudit({ user_id: u.id, actor: u.email, action: 'password.reset_completed', req })
  res.json({ success: true })
})

// ---------------------------------------------------------------------------------------
// PUBLIC (no-token) ROUTES. Everything else under /api requires a session: DENY BY DEFAULT.
//
// P0-5 (2026-12-02): the old gate asked "does the path start with '/api/'?" case-SENSITIVELY,
// while Express routes case-INSENSITIVELY, so GET /API/clients reached the clients router
// with no token. Its exemptions were method-agnostic exact strings, so PUT /api/clients/
// fb-webhook landed on the authenticated PUT /:id handler, and /api/voice/Token or
// /api/voice/token/ dodged the "except /api/voice/token" carve-out.
//
// The gate now evaluates the SAME path Express routes on (req.path: the raw, undecoded
// pathname), with the same slack Express allows (case-insensitive, one optional trailing
// slash). As defence in depth against a proxy that decodes or normalises before forwarding,
// it also evaluates a decoded, dot-resolved, slash-collapsed form: a request is public only
// if BOTH forms are on this list, and protected if EITHER form is under /api.
//
// Each entry is [methods, path]; methods are the ones the real handler is registered for
// (HEAD is routed as GET). Transcribed from the previous gate; the only narrowing is where
// the old exemption was itself a bypass (method-agnostic paths; the /api/voice/ prefix, now
// the exact Twilio callback URLs the code hands Twilio - every /api/voice route that exists
// except token/setup/backfill-call-clients, which were already excluded).
// /api/auth/* is not listed: authRouter mounts BEFORE this gate and checks tokens itself.
// Booking pages and /uploads are served before this gate too (server/index.js).
const PUBLIC_ROUTES = [
  [['GET'], '/api/db-status'],                     // public diagnostics
  [['GET'], '/api/health'],                        // Render health probe — must be unauth
  [['POST'], '/api/sierra/webhook'],               // Sierra calls this
  [['POST'], '/api/clients/fb-webhook'],           // Zapier Facebook Lead Ads intake (checks its own shared key)
  [['POST'], '/api/inbox/parse-inbound'],          // SendGrid Inbound Parse posts here (no token)
  [['POST'], '/api/email/events'],                 // SendGrid Event Webhook (signature-verified when key configured)
  [['POST'], '/api/inbox/twilio-inbound'],         // Twilio posts incoming texts here (no token)
  [['POST'], '/api/inbox/twilio-status'],          // Twilio posts delivery status here (no token)
  [['POST'], '/api/inbox/conversations-webhook'],  // Twilio Conversations (group MMS) inbound (no token)
  [['GET'], '/api/gdrive/connect'], [['GET'], '/api/gdrive/callback'],   // Google OAuth browser redirects
  // Twilio Voice webhooks (signature-validated): voice.js wires inbound/status/outbound;
  // index.js TwiML points at the rest; routes/conference.js owns the conference-* three.
  ...['outbound', 'inbound', 'status', 'child-status', 'dial-complete', 'voicemail-fallback', 'voicemail-done',
    'transcription', 'recording', 'outbound-dial-complete', 'conference-join', 'conference-status', 'conference-recording']
    .map(p => [['POST'], '/api/voice/' + p]),
  [['GET'], /^\/api\/social-media\/img\/[^/]+$/],  // public images so Meta/LinkedIn can fetch them
  [['GET'], '/api/social-media/queue'], [['POST'], '/api/social-media/result'],   // n8n (checks its own shared key)
  [['POST', 'OPTIONS'], '/api/track/beacon'],      // tracking pixel beacons (public)
  [['GET'], '/track.js'],                          // tracking snippet served to public sites
]

const isApiPath = (p) => p === '/api' || p.startsWith('/api/')
// Lower-case and drop ONE trailing slash: exactly what Express's default router ignores.
const routeForm = (p) => { const s = String(p).toLowerCase(); return s.length > 1 && s.endsWith('/') ? s.slice(0, -1) : s }
// Decoded form: percent-decoded, backslashes as slashes, empty and '.' segments dropped, '..'
// resolved. Returns null for a malformed encoding.
function decodedForm(p) {
  let d
  try { d = decodeURIComponent(p) } catch { return null }
  const out = []
  for (const seg of d.replace(/\\/g, '/').split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') out.pop(); else out.push(seg)
  }
  return ('/' + out.join('/')).toLowerCase()
}
function isPublicRoute(method, p) {
  return PUBLIC_ROUTES.some(([methods, path]) => methods.includes(method) && (typeof path === 'string' ? path === p : path.test(p)))
}
const isTokenInQueryPath = (p) => p.startsWith('/api/inbox/recording/') || p.startsWith('/api/inbox/media/') || p === '/api/inbox/stream'

// Middleware. Attaches req.user (principal). Mount at the app root, before every protected router.
export function requireAuth(req, res, next) {
  const pathname = (req.baseUrl || '') + (req.path || '/')   // what the router matches on
  const raw = routeForm(pathname)
  const decoded = decodedForm(pathname)
  if (decoded === null) return res.status(400).json({ error: 'Bad request' })
  const method = req.method === 'HEAD' ? 'GET' : req.method
  if (isPublicRoute(method, raw) && isPublicRoute(method, decoded)) return next()
  // Recording/voicemail media proxy: <audio> can't set headers, so accept a token
  // in the query string (validated the same way) as well as the header.
  if (isTokenInQueryPath(raw) && isTokenInQueryPath(decoded)) {
    if (verifyToken(req.query.token) || verifyToken(req.headers['x-auth-token'])) return next()
    return res.status(401).json({ error: 'Unauthorized' })
  }
  if (!isApiPath(raw) && !isApiPath(decoded)) return next()   // static assets / SPA shell
  const principal = principalFor(decodeToken(req.headers['x-auth-token']))
  if (!principal) return res.status(401).json({ error: 'Unauthorized' })
  req.user = principal
  next()
}

// Route-level authorization guard: require a specific permission. Usage:
//   router.post('/x', requirePermission('clients.delete'), handler)
export function requirePermission(permission) {
  return (req, res, next) => {
    // Load lazily to avoid a require cycle at module init.
    import('../auth/rbac.js').then(({ can }) => {
      if (req.user && can(req.user.role, permission)) return next()
      logAudit({ action: 'authz.denied', entity_type: 'permission', entity_id: permission, req })
      res.status(403).json({ error: 'You do not have permission to do that.' })
    }).catch(() => res.status(403).json({ error: 'Forbidden' }))
  }
}

// Route guard for operations limited to named people rather than a role. `envName` holds a
// comma-separated list of user emails, read on every request. Unset or empty means nobody.
// Used for database restore: the Hub Automation account is an admin and must not be able to
// replace the live database (owner decision 2026-12-03).
export function requireListedEmail(envName) {
  return (req, res, next) => {
    const allowed = String(process.env[envName] || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
    if (req.user?.email && allowed.includes(String(req.user.email).toLowerCase())) return next()
    logAudit({ action: 'authz.denied', entity_type: 'allowlist', entity_id: envName, req })
    res.status(403).json({ error: `This is limited to the people named in ${envName}.` })
  }
}

export default router
