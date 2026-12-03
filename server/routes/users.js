// User management (Phase 1). Owner/Admin only. Creating accounts, setting roles,
// enabling/disabling, resetting passwords. No hard deletes (preserve audit integrity —
// disable instead). Every mutation is written to the audit log.
import { Router } from 'express'
import db from '../database.js'
import { hashPassword } from '../auth/passwords.js'
import { ROLES, PERMISSIONS, isValidRole, can } from '../auth/rbac.js'
import { logAudit, recentAudit } from '../auth/audit.js'
import { requirePermission } from './auth.js'

const router = Router()
const pub = (u) => u && ({ id: u.id, name: u.name, username: u.username || null, email: u.email, phone: u.phone, role: u.role, status: u.status, two_factor_enabled: !!u.two_factor_enabled, last_login_at: u.last_login_at, created_at: u.created_at })
const takenUsername = (username, exceptId = null) => db.get('SELECT id FROM users WHERE lower(username)=lower(?)' + (exceptId ? ' AND id<>?' : ''), exceptId ? [username, exceptId] : [username])

// ── Self-service profile (any authenticated user, own row only) ──────────────
// Registered BEFORE the '/:id' admin routes so '/me' never falls through to them.
// The user id always comes from the session principal (req.user), never the body.

// Who am I, with avatar — powers the /profile page + header avatar.
router.get('/me', (req, res) => {
  const u = db.get('SELECT id, name, email, phone, role, avatar FROM users WHERE id=?', [req.user?.id])
  if (!u) return res.status(404).json({ error: 'User not found.' })
  res.json(u)
})

// Edit own display name / phone. Email, role, and status stay admin-managed
// (Settings → Team & Users) — self-service can't touch them.
router.put('/me', (req, res) => {
  const u = db.get('SELECT * FROM users WHERE id=?', [req.user?.id]); if (!u) return res.status(404).json({ error: 'User not found.' })
  const b = req.body || {}
  const sets = [], vals = []
  if (b.name !== undefined) { if (!String(b.name).trim()) return res.status(400).json({ error: 'Name is required.' }); sets.push('name=?'); vals.push(String(b.name).trim().slice(0, 120)) }
  if (b.phone !== undefined) { sets.push('phone=?'); vals.push(b.phone ? String(b.phone).trim().slice(0, 40) : null) }
  if (!sets.length) return res.json({ success: true })
  sets.push("updated_at=datetime('now')"); vals.push(u.id)
  db.run(`UPDATE users SET ${sets.join(', ')} WHERE id=?`, vals)
  logAudit({ user_id: u.id, actor: u.email, action: 'user.profile_updated', entity_type: 'user', entity_id: u.id, req })
  res.json({ success: true })
})

// Upload / replace own profile photo. The client sends a small square-cropped
// data URI (canvas-resized to ~256px); the server re-validates the MIME from the
// data URI header (never a file extension) and caps the payload size.
router.post('/me/avatar', (req, res) => {
  const u = db.get('SELECT id, email FROM users WHERE id=?', [req.user?.id]); if (!u) return res.status(404).json({ error: 'User not found.' })
  const data = String(req.body?.data || '')
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(data)) return res.status(400).json({ error: 'Unsupported image. Use a JPG, PNG, or WEBP photo.' })
  if (data.length > 400000) return res.status(400).json({ error: 'Photo too large after processing. Try a smaller image.' })
  // Sanity-check the payload actually decodes as base64 (rejects malformed uploads).
  try { Buffer.from(data.split(',')[1], 'base64') } catch { return res.status(400).json({ error: 'Malformed image data.' }) }
  db.run("UPDATE users SET avatar=?, updated_at=datetime('now') WHERE id=?", [data, u.id])
  logAudit({ user_id: u.id, actor: u.email, action: 'user.avatar_updated', entity_type: 'user', entity_id: u.id, req })
  res.json({ success: true })
})

// Remove own profile photo — back to initials.
router.delete('/me/avatar', (req, res) => {
  const u = db.get('SELECT id, email FROM users WHERE id=?', [req.user?.id]); if (!u) return res.status(404).json({ error: 'User not found.' })
  db.run("UPDATE users SET avatar=NULL, updated_at=datetime('now') WHERE id=?", [u.id])
  logAudit({ user_id: u.id, actor: u.email, action: 'user.avatar_removed', entity_type: 'user', entity_id: u.id, req })
  res.json({ success: true })
})

// Reference data for the UI, including the full role -> permission matrix.
router.get('/roles', requirePermission('users.manage'), (_req, res) => {
  const matrix = {}; for (const r of ROLES) matrix[r] = PERMISSIONS.filter(p => can(r, p))
  res.json({ roles: ROLES, permissions: PERMISSIONS, matrix })
})

// System audit log (separate permission).
router.get('/audit', requirePermission('audit.view'), (req, res) => res.json(recentAudit(Number(req.query.limit) || 200, { action: req.query.action || null })))

router.get('/', requirePermission('users.manage'), (_req, res) => res.json(db.all('SELECT * FROM users ORDER BY name').map(pub)))

router.post('/', requirePermission('users.manage'), (req, res) => {
  const { name, email, username, phone, role, password } = req.body || {}
  if (!name || !String(name).trim()) return res.status(400).json({ error: 'Name is required.' })
  if (!email || !/^\S+@\S+\.\S+$/.test(String(email))) return res.status(400).json({ error: 'A valid email is required.' })
  const r = (role && isValidRole(role)) ? String(role).toLowerCase() : 'agent'
  const un = username ? String(username).trim() : null
  if (un && !/^[a-zA-Z0-9._-]{3,30}$/.test(un)) return res.status(400).json({ error: 'Username must be 3-30 characters (letters, numbers, . _ -).' })
  if (db.get('SELECT id FROM users WHERE lower(email)=lower(?)', [String(email).trim()])) return res.status(409).json({ error: 'A user with that email already exists.' })
  if (un && takenUsername(un)) return res.status(409).json({ error: 'That username is already taken.' })
  let hash = null, status = 'invited'
  if (password) { try { hash = hashPassword(password) } catch (e) { return res.status(400).json({ error: e.message }) } status = 'active' }
  const out = db.run('INSERT INTO users (name, username, email, phone, password_hash, role, status, password_changed_at) VALUES (?,?,?,?,?,?,?,?)',
    [String(name).trim(), un, String(email).trim(), phone ? String(phone).trim() : null, hash, r, status, hash ? new Date().toISOString() : null])
  logAudit({ action: 'user.created', entity_type: 'user', entity_id: out.lastInsertRowid, metadata: { email: String(email).trim(), username: un, role: r }, req })
  res.json({ success: true, id: out.lastInsertRowid })
})

router.put('/:id', requirePermission('users.manage'), (req, res) => {
  const id = Number(req.params.id)
  const u = db.get('SELECT * FROM users WHERE id=?', [id]); if (!u) return res.status(404).json({ error: 'User not found.' })
  const b = req.body || {}
  const sets = [], vals = [], changed = {}
  if (b.name !== undefined) { if (!String(b.name).trim()) return res.status(400).json({ error: 'Name is required.' }); sets.push('name=?'); vals.push(String(b.name).trim()); changed.name = String(b.name).trim() }
  if (b.email !== undefined) {
    const em = String(b.email || '').trim()
    if (!/^\S+@\S+\.\S+$/.test(em)) return res.status(400).json({ error: 'A valid email is required.' })
    if (db.get('SELECT id FROM users WHERE lower(email)=lower(?) AND id<>?', [em, id])) return res.status(409).json({ error: 'That email is already in use.' })
    sets.push('email=?'); vals.push(em); changed.email = em
  }
  if (b.username !== undefined) {
    const un = b.username ? String(b.username).trim() : null
    if (un && !/^[a-zA-Z0-9._-]{3,30}$/.test(un)) return res.status(400).json({ error: 'Username must be 3-30 characters (letters, numbers, . _ -).' })
    if (un && takenUsername(un, id)) return res.status(409).json({ error: 'That username is already taken.' })
    sets.push('username=?'); vals.push(un); changed.username = un
  }
  if (b.phone !== undefined) { sets.push('phone=?'); vals.push(b.phone ? String(b.phone).trim() : null) }
  if (b.role !== undefined) { if (!isValidRole(b.role)) return res.status(400).json({ error: 'Invalid role.' }); sets.push('role=?'); vals.push(String(b.role).toLowerCase()); changed.role = String(b.role).toLowerCase() }
  if (b.status !== undefined) { if (!['active', 'disabled', 'invited'].includes(b.status)) return res.status(400).json({ error: 'Invalid status.' }); sets.push('status=?'); vals.push(b.status); changed.status = b.status }
  // Never let the last active owner be demoted/disabled out of existence.
  if ((changed.role && u.role === 'owner' && changed.role !== 'owner') || (changed.status && u.role === 'owner' && changed.status !== 'active')) {
    const owners = db.get("SELECT COUNT(*) n FROM users WHERE role='owner' AND status='active'")?.n || 0
    if (owners <= 1) return res.status(400).json({ error: 'Cannot remove the last active owner.' })
  }
  if (!sets.length) return res.json({ success: true })
  sets.push("updated_at=datetime('now')"); vals.push(id)
  db.run(`UPDATE users SET ${sets.join(', ')} WHERE id=?`, vals)
  logAudit({ action: 'user.updated', entity_type: 'user', entity_id: id, metadata: changed, req })
  res.json({ success: true })
})

router.post('/:id/password', requirePermission('users.manage'), (req, res) => {
  const id = Number(req.params.id)
  const u = db.get('SELECT id FROM users WHERE id=?', [id]); if (!u) return res.status(404).json({ error: 'User not found.' })
  let hash; try { hash = hashPassword(req.body?.password) } catch (e) { return res.status(400).json({ error: e.message }) }
  db.run("UPDATE users SET password_hash=?, status=CASE WHEN status='invited' THEN 'active' ELSE status END, password_changed_at=datetime('now'), updated_at=datetime('now') WHERE id=?", [hash, id])
  // Password change revokes existing sessions for that user.
  try { db.run("UPDATE user_sessions SET revoked_at=datetime('now') WHERE user_id=? AND revoked_at IS NULL", [id]) } catch {}
  logAudit({ action: 'user.password_reset', entity_type: 'user', entity_id: id, req })
  res.json({ success: true })
})

// Revoke all of a user's sessions (force re-login).
router.post('/:id/revoke-sessions', requirePermission('users.manage'), (req, res) => {
  const id = Number(req.params.id)
  db.run("UPDATE user_sessions SET revoked_at=datetime('now') WHERE user_id=? AND revoked_at IS NULL", [id])
  logAudit({ action: 'user.sessions_revoked', entity_type: 'user', entity_id: id, req })
  res.json({ success: true })
})

// Seed an initial OWNER if the users table is empty. Runs on boot. The legacy shared
// password keeps working regardless; this just makes per-user owner login available.
export function ensureOwnerSeed() {
  try {
    if ((db.get('SELECT COUNT(*) n FROM users')?.n || 0) > 0) return
    const email = (process.env.OWNER_EMAIL || 'mattsmithremax@gmail.com').trim()
    // No default password (P0-7, 2026-12-02): the old literal was committed to git and printed in
    // HUB-ROADMAP-AUDIT.md. Without one, seed nothing rather than an owner anyone could log into.
    const pw = process.env.OWNER_PASSWORD || process.env.TEAM_PASSWORD
    if (!pw) { console.error('[users] no users exist and OWNER_PASSWORD is not set: not seeding an owner. Set OWNER_EMAIL + OWNER_PASSWORD and restart.'); return }
    const hash = hashPassword(pw)
    db.run('INSERT INTO users (name, email, password_hash, role, status, password_changed_at) VALUES (?,?,?,?,?,datetime(\'now\'))',
      ['Matt Smith Team (Owner)', email, hash, 'owner', 'active'])
    logAudit({ actor: 'system', action: 'user.seeded_owner', entity_type: 'user', metadata: { email } })
    console.log('[users] seeded initial owner account:', email)
  } catch (e) { console.error('[users] owner seed failed:', e.message) }
}

export default router
