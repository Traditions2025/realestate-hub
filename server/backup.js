// =====================================================================
// Hub data protection — multi-layer backup system.
//
//  1. snapshotLiveDb(prefix)  — consistent copy of the LIVE database with SQLite's
//     online backup API (nightly backups; Phase 0, 2026-12-03).
//     backupDbToDisk(prefix)  — plain file copy, ONLY for the startup snapshot taken
//     before the database is opened (a hot journal is rolled back into the copy).
//     Both write to /data/backups with a timestamped suffix, rotated per prefix, and
//     reserve their disk space first (storage-guard.js).
//
//  2. backupDbViaEmail()      — gzip the DB file and email it as an
//     attachment via SendGrid to BACKUP_RECIPIENTS (default: matt's email).
//     This puts a copy OFF the Render disk, so even if the disk dies or
//     gets wiped, you can restore from your inbox. Cap at 25 MB compressed
//     to stay under SendGrid's 30 MB limit; if larger, disk-only that day.
//
//  3. rotateBackups(prefix, keep) — delete older backup files past N most-
//     recent for the prefix, so the disk doesn't fill up.
// =====================================================================

import {
  readFileSync, writeFileSync, existsSync, mkdirSync,
  statSync, readdirSync, unlinkSync, copyFileSync,
  createReadStream, createWriteStream, renameSync, openSync, readSync, closeSync, utimesSync,
} from 'fs'
import { fork } from 'child_process'
import { pipeline } from 'stream/promises'
import { createGzip, createGunzip } from 'zlib'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import zlib from 'zlib'
import Database from 'better-sqlite3'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

import { DB_DIR } from './db-dir.js'   // single source of truth; see db-dir.js
import { reserve, release, SpaceError } from './storage-guard.js'
const DB_PATH = join(DB_DIR, 'realestate-hub.db')
const BACKUP_DIR = join(DB_DIR, 'backups')

// Hard cap so we don't crash SendGrid's request size limit
const MAX_EMAIL_ATTACHMENT_BYTES = 25 * 1024 * 1024

function ensureBackupDir() {
  if (!existsSync(BACKUP_DIR)) {
    mkdirSync(BACKUP_DIR, { recursive: true })
  }
}

function tsLabel() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

// Copy the current DB file to /data/backups with a timestamped suffix.
// `prefix` becomes part of the filename for rotation grouping.
// `src` is the live database file; tests pass a scratch file.
export function backupDbToDisk(prefix = 'daily', src = DB_PATH) {
  if (!existsSync(src)) return { skipped: 'db-missing' }
  ensureBackupDir()
  const stats = statSync(src)
  if (stats.size < 8 * 1024) return { skipped: 'db-too-small', size: stats.size }
  const filename = `realestate-hub.db.${prefix}-${tsLabel()}`
  const dest = join(BACKUP_DIR, filename)
  const partial = dest + PARTIAL
  // A PLAIN FILE COPY IS ONLY SAFE WHILE NOTHING IS WRITING. That is the startup snapshot
  // (taken before the database is opened) and copies of backups. The live database is
  // copied with snapshotLiveDb() (SQLite's online backup API) instead.
  //
  // A crash mid-write leaves a "hot" rollback journal next to the file; without it the file
  // holds a half-written transaction. The snapshot is made SELF-CONTAINED (review B1,
  // 2026-12-03): the journal is put next to the COPY under the copy's own name, the copy is
  // opened read-write once so SQLite rolls the interrupted write back into it and deletes that
  // journal, and only then is it renamed into place. No journal file is ever left in backups/
  // (rotation would mistake it for a backup). The live files are never touched.
  const journal = src + '-journal'
  const extra = existsSync(journal) ? statSync(journal).size : 0
  const r = reserve(`${prefix} snapshot`, stats.size + extra)
  if (!r.ok) { reportRefusal(`${prefix} snapshot`, r); return { skipped: 'insufficient-space', reason: r.reason } }
  try {
    // copyFileSync, not writeFileSync(readFileSync(...)): no 1 GB Buffer on the startup path.
    copyFileSync(src, partial)
    if (extra) {
      copyFileSync(journal, partial + '-journal')
      const c = new Database(partial)
      try { c.prepare('SELECT COUNT(*) n FROM sqlite_master').get() } finally { c.close() }
      if (existsSync(partial + '-journal')) throw new Error('the interrupted write could not be rolled back into the snapshot')
    }
    renameSync(partial, dest)
  } catch (e) {
    for (const f of [partial, partial + '-journal']) { try { unlinkSync(f) } catch {} }
    throw e
  } finally { release(r.token) }
  return { path: dest, filename, size: stats.size, prefix, rolledBackHotJournal: !!extra }
}

// Names in backups/ that are NOT backups: an in-progress copy, its journal, a gzip in progress.
const PARTIAL = '.partial'
export const isBackupName = (f) => /^realestate-hub\.db\./.test(f) && !/(-journal|\.gztmp|\.partial)$/.test(f)

// A heavy job refused for lack of space is logged and put on the admin failures list
// (review S8). At startup, before the database is open, only the log line is possible;
// database.js records it once the database is up.
function reportRefusal(op, r) {
  console.error(`[storage] ${op} skipped: ${r.reason}`)
  import('./failures.js').then(m => m.recordFailure('storage', { ref: op, summary: `${op} skipped: not enough disk space`, error: r.reason })).catch(() => {})
}

// Consistent copy of the LIVE database (Phase 0, 2026-12-03): SQLite's online backup API,
// in small steps that let the Hub keep serving between them (see database.js onlineBackup).
// Replaces the plain file copy for the nightly backup. Space is reserved first.
export async function snapshotLiveDb(prefix = 'daily') {
  if (!existsSync(DB_PATH)) return { skipped: 'db-missing' }
  ensureBackupDir()
  const size = statSync(DB_PATH).size
  if (size < 8 * 1024) return { skipped: 'db-too-small', size }
  const filename = `realestate-hub.db.${prefix}-${tsLabel()}`
  const dest = join(BACKUP_DIR, filename)
  const partial = dest + PARTIAL   // written under a temporary name, renamed only when complete (review M1)
  const r = reserve(`${prefix} snapshot`, Math.ceil(size * 1.05))
  if (!r.ok) { reportRefusal(`${prefix} snapshot`, r); return { skipped: 'insufficient-space', reason: r.reason } }
  const t0 = Date.now()
  let longestStepMs = 0
  try {
    const { onlineBackup } = await import('./database.js')
    // The longest single step is how long the Hub could not answer during the copy; it is
    // logged so Render's real figure is visible (review S6: only measured on Windows so far).
    await onlineBackup(partial, 256, (ms) => { if (ms > longestStepMs) longestStepMs = ms })
    renameSync(partial, dest)
  } catch (e) {
    for (const f of [partial, partial + '-journal']) { try { unlinkSync(f) } catch {} }
    throw e
  } finally { release(r.token) }
  const out = { path: dest, filename, size: statSync(dest).size, prefix, method: 'online-backup', seconds: Math.round((Date.now() - t0) / 100) / 10, longestStepMs }
  console.log(`[backup] online snapshot ${filename}: ${out.seconds} s, longest step ${longestStepMs} ms`)
  return out
}

export const GZ = '.gz'
const MIN_USABLE = 8 * 1024

/**
 * Keep the newest `keep` USABLE files for a prefix; delete the rest.
 *
 * The old version sorted by mtime alone. On 2026-11-23 a crash-looping backup left five
 * 0-byte files that were NEWER than every good one, so a rotation would have kept the
 * empty ones and deleted real backups. Unusable files (< 8 KB) are now always deleted
 * first, whatever their age, and only real backups count towards `keep`.
 * Matches both raw and .gz names.
 */
export function rotateBackups(prefix, keep) {
  if (!existsSync(BACKUP_DIR)) return { kept: 0, deleted: 0 }
  const matcher = new RegExp(`^realestate-hub\\.db\\.${prefix}-`)
  const all = readdirSync(BACKUP_DIR)
    .filter(f => matcher.test(f) && isBackupName(f))   // never an in-progress copy or a journal (review B1)
    .map(f => { const p = join(BACKUP_DIR, f); const st = statSync(p); return { name: f, path: p, mtime: st.mtimeMs, size: st.size } })
  const junk = all.filter(f => f.size < MIN_USABLE)
  const good = all.filter(f => f.size >= MIN_USABLE).sort((a, b) => b.mtime - a.mtime)
  let deleted = 0, deletedJunk = 0
  for (const f of [...junk, ...good.slice(keep)]) {
    try { unlinkSync(f.path); deleted++; if (f.size < MIN_USABLE) deletedJunk++ } catch {}
  }
  return { kept: Math.min(good.length, keep), deleted, deletedJunk, totalSeen: all.length }
}

/** Is this a real SQLite file? Reads 16 bytes, deliberately WITHOUT the driver:
 *  opening a bogus file with better-sqlite3 leaves a handle that blocks cleanup. */
export function looksLikeSqlite(path) {
  try {
    const b = Buffer.alloc(16)
    const fd = openSync(path, 'r')
    try { readSync(fd, b, 0, 16, 0) } finally { closeSync(fd) }
    return b.toString('latin1') === 'SQLite format 3\u0000'
  } catch { return false }
}

/** Stream-gzip src -> src.gz then remove src. Never holds the file in memory. */
export async function compressFile(src, { level = 6 } = {}) {
  if (!existsSync(src) || src.endsWith(GZ)) return { skipped: true }
  const tmp = src + '.gztmp', dest = src + GZ
  const srcStat = statSync(src)
  const before = srcStat.size
  // A gzip copy of this database is ~18% of the original (0.34 of 1.92 GB measured); 35% is room to spare.
  const r = reserve('compress backup', Math.ceil(before * 0.35))
  if (!r.ok) { reportRefusal('compress backup', r); throw new SpaceError(r) }
  try {
    await pipeline(createReadStream(src), createGzip({ level }), createWriteStream(tmp))
  } finally { release(r.token) }
  const after = statSync(tmp).size
  const head = Buffer.alloc(3)
  const fd = openSync(tmp, 'r'); try { readSync(fd, head, 0, 3, 0) } finally { closeSync(fd) }
  if (after < 20 || head[0] !== 0x1f || head[1] !== 0x8b || head[2] !== 0x08) {
    try { unlinkSync(tmp) } catch {}
    throw new Error('compressed output is not a valid gzip stream')
  }
  renameSync(tmp, dest)
  // Keep the backup's own date: a freshly written .gz must not look newer than backups made
  // after it (review B2: it made the panel's "newest backup" an old, unverified one, and made
  // date-based rotation keep the wrong files).
  try { utimesSync(dest, srcStat.atime, srcStat.mtime) } catch {}
  unlinkSync(src)
  return { src, dest, before, after, ratio: +(before / after).toFixed(2) }
}

/** Stream-gunzip src -> dest. Never holds the file in memory. */
export async function decompressFile(src, dest) {
  await pipeline(createReadStream(src), createGunzip(), createWriteStream(dest))
  return { src, dest, size: statSync(dest).size }
}

/**
 * Compress every backup of `prefix` except the newest `keepRaw`.
 *
 * The newest stays uncompressed on purpose: it is the one you reach for in an
 * emergency, so it restores instantly and verifies without a decompress. The write
 * path is untouched, so if compression ever fails the worst case is "stayed
 * uncompressed", never "unusable backup".
 */
export async function compressOldBackups(prefix, keepRaw = 1) {
  if (!existsSync(BACKUP_DIR)) return { compressed: 0, freedBytes: 0, errors: [] }
  const re = new RegExp(`^realestate-hub\\.db\\.${prefix}-`)
  const files = readdirSync(BACKUP_DIR)
    .filter(f => re.test(f) && !f.endsWith(GZ) && isBackupName(f))
    .map(f => { const p = join(BACKUP_DIR, f); const st = statSync(p); return { name: f, path: p, mtime: st.mtimeMs, size: st.size } })
    .sort((a, b) => b.mtime - a.mtime)
  const out = { compressed: 0, freedBytes: 0, errors: [] }
  for (const f of files.slice(keepRaw)) {
    if (f.size < MIN_USABLE) continue
    try { const r = await compressFile(f.path); out.compressed++; out.freedBytes += r.before - r.after }
    catch (e) { out.errors.push(`${f.name}: ${e.message}`) }
  }
  return out
}

/** Abandoned staging files from an interrupted restore. */
export function sweepStaging(olderThanMs = 3600000) {
  let swept = 0
  try {
    for (const f of readdirSync(DB_DIR)) {
      if (!f.startsWith('restore-staging-')) continue
      const p = join(DB_DIR, f)
      if (Date.now() - statSync(p).mtimeMs < olderThanMs) continue
      try { unlinkSync(p); swept++ } catch {}
    }
  } catch {}
  return swept
}

/** Item 6: dead sidecars beside the live DB (corrupt-/replaced-/broken-) older than `days`. */
export function listStaleSidecars(days = 30) {
  const cutoff = Date.now() - days * 86400000
  if (!existsSync(DB_DIR)) return []
  return readdirSync(DB_DIR)
    .filter(f => /^realestate-hub\.db\.(corrupt|replaced|broken)-/.test(f))
    .map(f => { const p = join(DB_DIR, f); const st = statSync(p); return { name: f, path: p, sizeKb: Math.round(st.size / 1024), mtime: st.mtime.toISOString() } })
    .filter(x => new Date(x.mtime).getTime() < cutoff)
}
export function pruneStaleSidecars(days = 30) {
  const list = listStaleSidecars(days)
  let deleted = 0, freedKb = 0
  for (const f of list) { try { unlinkSync(f.path); deleted++; freedKb += f.sizeKb } catch {} }
  return { deleted, freedKb, names: list.map(f => f.name) }
}

// List recent backups (for diagnostics / a future restore UI).
export function listBackups() {
  if (!existsSync(BACKUP_DIR)) return []
  return readdirSync(BACKUP_DIR)
    .filter(isBackupName)
    .map(f => {
      const p = join(BACKUP_DIR, f)
      const s = statSync(p)
      return { name: f, sizeKb: Math.round(s.size / 1024), mtime: s.mtime.toISOString(), location: 'backups' }
    })
    .sort((a, b) => b.mtime.localeCompare(a.mtime))
}

// List ALL recovery candidates: includes /data/realestate-hub.db.broken-* files
// (left over from the now-disabled auto-rename recovery) AND /data/backups/*.
// Use this to find data wiped by the old recovery path.
export function listRecoveryCandidates() {
  const out = []
  if (existsSync(DB_DIR)) {
    for (const f of readdirSync(DB_DIR)) {
      if (!f.startsWith('realestate-hub.db.')) continue
      // Skip current live file; we want sidecars
      if (f === 'realestate-hub.db') continue
      try {
        const p = join(DB_DIR, f)
        const s = statSync(p)
        if (!s.isFile()) continue
        out.push({
          name: f,
          path: p,
          sizeKb: Math.round(s.size / 1024),
          mtime: s.mtime.toISOString(),
          location: 'data',
          kind: f.includes('broken') ? 'broken' : 'other',
        })
      } catch {}
    }
  }
  for (const b of listBackups()) {
    out.push({ ...b, path: join(BACKUP_DIR, b.name), kind: 'backup' })
  }
  return out.sort((a, b) => b.mtime.localeCompare(a.mtime))
}

// Copy a chosen sidecar file back over /data/realestate-hub.db. The current
// live file is renamed aside first so this is reversible. Returns { restoredFrom, backedUpAs }.
export async function restoreFromFile(sourcePath) {
  if (!existsSync(sourcePath)) throw new Error(`source not found: ${sourcePath}`)
  // Safety: refuse to restore from outside DB_DIR
  if (!sourcePath.startsWith(DB_DIR)) throw new Error('source must be inside data dir')
  const stat = statSync(sourcePath)
  if (!stat.isFile()) throw new Error('source is not a file')
  if (stat.size < 1024) throw new Error('source file too small, likely empty')

  sweepStaging()
  // Phase 0: a restore writes an unpacked staging copy (for a .gz) plus a copy of the current
  // database set aside; reserve both before starting.
  const need = (sourcePath.endsWith(GZ) ? (gzipUncompressedSize(sourcePath) ?? stat.size * 6.5) : 0) + (existsSync(DB_PATH) ? statSync(DB_PATH).size : 0)
  const space = reserve('restore', Math.ceil(need))
  if (!space.ok) { reportRefusal('restore', space); throw new SpaceError(space) }
  try {
  const ts = tsLabel()
  let staged = sourcePath, tmp = null
  if (sourcePath.endsWith(GZ)) {
    tmp = join(DB_DIR, `restore-staging-${ts}.db`)
    await decompressFile(sourcePath, tmp)
    staged = tmp
  }
  // NEVER write something that is not a database over the live database. The header
  // check runs first so the driver never opens a bogus file and leaves a handle on it.
  try {
    if (!looksLikeSqlite(staged)) throw new Error('refusing to restore: source is not a SQLite database')
    // Checked in the worker thread (Phase 0): the Hub keeps serving while the file is read.
    const chk = await integrityInProcess(staged)
    if (chk.error) throw new Error('refusing to restore: ' + chk.error)
    const integ = chk.integrity, clients = chk.clients
    if (integ !== 'ok') throw new Error('refusing to restore: integrity_check says ' + integ)
    if (!(clients > 0)) throw new Error('refusing to restore: source has no clients')
  } catch (e) {
    if (tmp) { try { unlinkSync(tmp) } catch {} }
    throw e
  }
  const aside = `${DB_PATH}.replaced-${ts}`
  if (existsSync(DB_PATH)) copyFileSync(DB_PATH, aside)
  copyFileSync(staged, DB_PATH)
  if (tmp) { try { unlinkSync(tmp) } catch {} }
  return { restoredFrom: sourcePath, backedUpAs: aside, size: statSync(DB_PATH).size, wasCompressed: !!tmp }
  } finally { release(space.token) }
}

// Send the DB as a gzipped email attachment. Off-Render backup.
// Recipients are configurable via BACKUP_RECIPIENTS env var (comma-separated).
export async function backupDbViaEmail() {
  if (!existsSync(DB_PATH)) return { skipped: 'db-missing' }
  const stats = statSync(DB_PATH)
  if (stats.size < 8 * 1024) return { skipped: 'db-too-small', size: stats.size }

  // THE 2 AM CRASH (found 2026-11-23). Below, this used to readFileSync the whole
  // database and gzipSync it, and only THEN compare the result against the 25 MB email
  // limit. At ~1 GB that is a 1 GB raw buffer plus the gzip output plus zlib's own
  // state on a 2 GB instance: Render logged "Ran out of memory (used over 2GB)" four or
  // five times every night, each kill left a 0-byte file in backups/, and the work was
  // discarded anyway because the result could never fit in an email.
  //
  // The size is known from stat without reading anything, so the hopeless cases now
  // cost nothing. The multiplier is deliberately generous - gzip on SQLite gets roughly
  // 3-4x - so any database that could plausibly still fit gets a real attempt.
  const EMAIL_MAX_RAW_BYTES = MAX_EMAIL_ATTACHMENT_BYTES * 8
  if (stats.size > EMAIL_MAX_RAW_BYTES) {
    return {
      skipped: 'too-large-raw',
      rawSize: stats.size,
      limit: MAX_EMAIL_ATTACHMENT_BYTES,
      maxRaw: EMAIL_MAX_RAW_BYTES,
      note: 'database too large to email; the on-disk snapshot and the Render disk snapshot are the backups',
    }
  }

  const recipients = (process.env.BACKUP_RECIPIENTS || 'mattsmithremax@gmail.com')
    .split(',').map(s => s.trim()).filter(Boolean)
  if (!recipients.length) return { skipped: 'no-recipients' }

  // Lazy-import to avoid any circular-load issues with the email module
  const { sendViaSendGrid } = await import('./routes/email.js')

  const raw = readFileSync(DB_PATH)
  const gzipped = zlib.gzipSync(raw, { level: 9 })

  if (gzipped.length > MAX_EMAIL_ATTACHMENT_BYTES) {
    return {
      skipped: 'too-large',
      rawSize: raw.length,
      gzippedSize: gzipped.length,
      limit: MAX_EMAIL_ATTACHMENT_BYTES,
    }
  }

  const filename = `realestate-hub.db.${tsLabel()}.gz`
  const dateStr = new Date().toISOString().slice(0, 10)
  const rawMb = (raw.length / 1024 / 1024).toFixed(2)
  const gzMb  = (gzipped.length / 1024 / 1024).toFixed(2)
  const subject = `[Hub Backup ${dateStr}] ${rawMb} MB raw / ${gzMb} MB compressed`
  const body = `
<p><strong>Automated Matt Smith Team Hub database backup.</strong></p>
<ul>
  <li><strong>Captured:</strong> ${new Date().toISOString()}</li>
  <li><strong>Raw size:</strong> ${rawMb} MB</li>
  <li><strong>Gzipped size:</strong> ${gzMb} MB</li>
  <li><strong>Source:</strong> realestate-hub on Render</li>
</ul>
<p><strong>To restore from this file:</strong></p>
<ol>
  <li>Download the attached <code>.gz</code></li>
  <li>Decompress: <code>gunzip realestate-hub.db.*.gz</code></li>
  <li>Replace <code>/data/realestate-hub.db</code> on Render (via shell or disk mount), or use the hub's <code>POST /api/backup/restore</code> endpoint when added</li>
  <li>Restart the service</li>
</ol>
<p style="font-size:11px;color:#9ca3af;">Keep these emails — they are off-site copies that survive Render disk corruption.</p>`

  await sendViaSendGrid(
    recipients,
    'Matt Smith Team',
    subject,
    body,
    undefined,
    [],
    [{
      filename,
      content: gzipped.toString('base64'),
      type: 'application/gzip',
    }]
  )

  return {
    recipients,
    rawSize: raw.length,
    gzippedSize: gzipped.length,
    sentAt: new Date().toISOString(),
  }
}

// Verify a backup file is a USABLE SQLite database, not just present. Opens it
// read-only, runs PRAGMA integrity_check, and confirms core data is queryable.
// "The job ran" is NOT the same as "a usable backup exists."
//
// Phase 0 (2026-12-03, reworked after review S5): the check runs in a SEPARATE PROCESS
// (backup-verify-worker.js via child_process.fork). The Hub keeps serving while it reads the
// whole file; a timeout really stops it (SIGKILL, awaited before the staging file is deleted
// and its space released); a crash in the checker cannot take the Hub down. Every result is
// RECORDED (app setting backup_last_verify) so the admin health panel reads it instead of
// re-checking. Only the nightly job and a restore call this in production. A .gz is unpacked
// to a staging file first, with its exact size (gzip trailer) reserved; on a full disk the
// check is skipped, never forced.
function integrityInProcess(path, timeoutMs = 30 * 60000, execPath = undefined) {
  return new Promise((resolve) => {
    let settled = false, result = null, stderr = ''
    const done = (fallback) => {
      if (settled) return
      settled = true; clearTimeout(timer)
      resolve(result || fallback)
    }
    let child
    try {
      child = fork(fileURLToPath(new URL('./backup-verify-worker.js', import.meta.url)), [path], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], ...(execPath ? { execPath } : {}) })
    } catch (e) { return resolve({ error: `verifier could not start: ${e.message}` }) }
    const timer = setTimeout(() => { result = result || { error: 'verification timed out' }; try { child.kill('SIGKILL') } catch {} }, timeoutMs)
    child.stderr?.on('data', (d) => { if (stderr.length < 2000) stderr += d })
    child.once('message', (m) => { result = result || m })
    // A process that never STARTED (e.g. out of memory at 2 AM) emits 'error' and 'close' but
    // never 'exit' (re-review N1): finish on any of them, or the nightly run would wait forever.
    child.once('error', (e) => { result = result || { error: `verifier could not run: ${e.message}` }; if (child.pid == null) done(result) })
    // Otherwise resolve only when the process is GONE, so its file handle is closed before cleanup.
    child.once('exit', (code, signal) => done({ error: `verifier exited (${signal || code})${stderr ? ': ' + stderr.trim().slice(0, 300) : ''}` }))
    child.once('close', (code, signal) => done({ error: `verifier closed (${signal || code})` }))
  })
}
// Uncompressed size of a .gz from its trailer (ISIZE, the last 4 bytes; exact below 4 GB).
function gzipUncompressedSize(path) {
  try {
    const size = statSync(path).size
    const b = Buffer.alloc(4)
    const fd = openSync(path, 'r'); try { readSync(fd, b, 0, 4, size - 4) } finally { closeSync(fd) }
    const isize = b.readUInt32LE(0)
    return isize > size ? isize : Math.ceil(size * 6.5)   // fall back to a generous estimate
  } catch { return null }
}
// Saved BEFORE verifyBackupFile returns, so the health panel never reads an older result.
async function recordVerification(path, result) {
  try {
    const { default: dbm } = await import('./database.js')
    dbm.setSetting('backup_last_verify', JSON.stringify({ name: path.split(/[\\/]/).pop(), at: new Date().toISOString(), ...result }))
  } catch {}
}
// opts.record = false: check a temporary copy (e.g. a manual Drive upload) without replacing
// the recorded result of the real backups.
export async function verifyBackupFile(path, opts = {}) {
  const record = opts.record !== false
  const timeoutMs = opts.timeoutMs || 30 * 60000
  const execPath = opts._execPathForTest
  let tmp = null, res = null
  try {
    if (!existsSync(path)) return (res = { ok: false, reason: 'file missing' })
    const s = statSync(path)
    if (!s.isFile() || s.size < 1024) return (res = { ok: false, reason: 'file too small', sizeKb: Math.round(s.size / 1024) })
    let target = path
    if (path.endsWith(GZ)) {
      const need = gzipUncompressedSize(path) ?? Math.ceil(s.size * 6.5)
      const r = reserve('verify staging', need)
      if (!r.ok) { reportRefusal('verify staging', r); return (res = { ok: false, skipped: true, reason: r.reason }) }
      try {
        tmp = join(DB_DIR, `verify-staging-${Date.now()}.db`)
        await decompressFile(path, tmp)
        const v = looksLikeSqlite(tmp) ? await integrityInProcess(tmp, timeoutMs, execPath) : { error: 'not a SQLite database' }
        if (v.error) return (res = { ok: false, reason: v.error })
        return (res = { ok: v.integrity === 'ok' && v.clients != null, integrity: v.integrity, clients: v.clients, sizeKb: Math.round(s.size / 1024), compressed: true })
      } finally {
        try { unlinkSync(tmp) } catch {}
        release(r.token)   // only after the checker has exited and the staging file is gone
      }
    }
    if (!looksLikeSqlite(target)) return (res = { ok: false, reason: 'not a SQLite database' })
    const v = await integrityInProcess(target, timeoutMs, execPath)
    if (v.error) return (res = { ok: false, reason: v.error })
    return (res = { ok: v.integrity === 'ok' && v.clients != null, integrity: v.integrity, clients: v.clients, sizeKb: Math.round(s.size / 1024), compressed: false })
  } catch (e) { return (res = { ok: false, reason: e.message }) }
  finally {
    if (record && res && !res.skipped && res.reason !== 'file missing') await recordVerification(path, res)
  }
}

// Health snapshot for the admin dashboard, from the RECORDED verification only.
// Phase 0 (2026-12-03): opening the panel used to unpack the newest backup (usually a .gz,
// ~1.9 GB) onto the production disk and run a full integrity check on the main thread,
// freezing the Hub for minutes. Reworked after review B2: it reports the newest VERIFIED
// backup (still on disk, raw or compressed) and its age, not "the newest file", which after
// every nightly compression was an older, unverified .gz.
export async function getBackupHealth() {
  const backups = listBackups()
  const newest = backups[0] || null
  let rec = null, verify = null, ageHours = null, onDisk = false
  try {
    const { default: dbm } = await import('./database.js')
    rec = JSON.parse(dbm.getSetting('backup_last_verify', '') || 'null')
  } catch (e) { verify = { ok: false, reason: e.message } }
  if (rec) {
    onDisk = backups.some(b => b.name === rec.name || b.name === rec.name + GZ)
    const made = Date.parse(String(rec.name).replace(/^.*-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z.*$/, '$1T$2:$3:$4.$5Z'))
    const when = Number.isFinite(made) ? made : Date.parse(rec.at)
    ageHours = Math.round(((Date.now() - when) / 3600000) * 10) / 10
    verify = onDisk ? rec : { ...rec, ok: false, reason: `the last verified backup (${rec.name}) is no longer on disk` }
  } else if (!verify) verify = { ok: false, reason: 'no verification recorded yet' }
  const stale = ageHours == null || ageHours > 48
  return {
    ok: !!(verify && verify.ok && onDisk && !stale),
    count: backups.length,
    newest: newest ? { name: newest.name, sizeKb: newest.sizeKb, mtime: newest.mtime } : null,
    newest_verified: rec ? { name: rec.name, verified_at: rec.at, on_disk: onDisk } : null,
    age_hours: ageHours, stale, verified: !!(verify && verify.ok && onDisk), verify,
  }
}

// Top-level runner — called from the scheduler. Composes the layers, VERIFIES the
// disk backup, and records a failure if anything is off. Returns a summary.
// One run at a time (review M7): a manual "back up now" during the 2 AM run would otherwise
// take a second snapshot and compress the same file twice.
let _dailyRunning = null
export async function runDailyBackup() {
  if (_dailyRunning) return { skipped: 'a backup run is already in progress', since: _dailyRunning }
  _dailyRunning = new Date().toISOString()
  try { return await runDailyBackupOnce() } finally { _dailyRunning = null }
}
async function runDailyBackupOnce() {
  const result = { startedAt: new Date().toISOString() }
  try {
    result.disk = await snapshotLiveDb('daily')   // consistent online copy, not a file copy of the live db
    if (result.disk?.path) result.diskVerify = await verifyBackupFile(result.disk.path)
    // 3, not 7. The 7 was set when a snapshot was ~200MB; at 1.7GB seven dailies plus
    // three pre-boots is 17GB on a 12GB disk, which cannot fit by arithmetic.
    // Rotation runs only AFTER the new backup verified (review M7): a bad new snapshot must
    // never push a good old one out.
    if (result.diskVerify?.ok) result.diskRotate = rotateBackups('daily', 3)
    else result.diskRotate = { skipped: 'new backup not verified; older backups kept' }
    // Compress everything except the newest of each kind. Newest stays raw so an
    // emergency restore is instant. Runs AFTER verify, so a failure here can never
    // leave the freshly-taken backup in a worse state than uncompressed.
    try {
      result.compressDaily = await compressOldBackups('daily', 1)
      // keepRaw 0, not 1. Retention keeps only ONE pre-boot, so a keepRaw of 1 meant the
      // single pre-boot was never compressed and sat at 1.7GB permanently. The newest
      // DAILY is the emergency copy and stays raw; a pre-boot is a roll-back-the-deploy
      // copy and can afford a ~15s decompress.
      result.compressPreboot = await compressOldBackups('pre-boot', 0)
    } catch (e) { result.compressError = e.message }
    try { result.sidecars = pruneStaleSidecars(30) } catch (e) { result.sidecarError = e.message }
  } catch (err) {
    result.diskError = err.message
  }
  try {
    result.email = await backupDbViaEmail()
  } catch (err) {
    result.emailError = err.message
  }
  // Off-site to Google Drive (Matt Smith Team Hub / Render) — only if connected. This is
  // the reliable off-Render copy now that the DB exceeds the 25 MB email attachment cap.
  try {
    const { backupDbToGDrive, gdriveConnected } = await import('./gdrive-backup.js')
    // Upload the VERIFIED consistent snapshot, never the live database (Phase 0, 2026-12-03).
    // The newest daily may have been compressed after verification, so take the raw path if
    // it is still there, else its .gz.
    let src = result.disk?.path && result.diskVerify?.ok ? (existsSync(result.disk.path) ? result.disk.path : (existsSync(result.disk.path + GZ) ? result.disk.path + GZ : null)) : null
    // No new verified snapshot tonight (e.g. not enough space): send the newest previously
    // verified backup instead, so an off-site copy still goes out when it matters most (review M8).
    if (!src) {
      try {
        const { default: dbm } = await import('./database.js')
        const rec = JSON.parse(dbm.getSetting('backup_last_verify', '') || 'null')
        if (rec?.ok) src = [join(BACKUP_DIR, rec.name), join(BACKUP_DIR, rec.name + GZ)].find(f => existsSync(f)) || null
        if (src) result.gdriveSource = 'previous verified backup ' + rec.name
      } catch {}
    }
    if (gdriveConnected()) result.gdrive = src ? await backupDbToGDrive(src) : { skipped: 'no verified backup to upload' }
  } catch (err) {
    result.gdriveError = err.message
    try { const { recordFailure } = await import('./failures.js'); recordFailure('backup', { ref: 'gdrive', summary: 'Google Drive off-site backup failed', error: err.message }) } catch {}
  }
  result.finishedAt = new Date().toISOString()
  console.log('[backup] daily run:', JSON.stringify(result))
  // Alert (via the failure log) if the disk backup didn't produce a usable file.
  try {
    const bad = result.diskError || result.disk?.skipped || (result.diskVerify && !result.diskVerify.ok)
    if (bad) {
      const { recordFailure } = await import('./failures.js')
      recordFailure('backup', { ref: 'daily', summary: 'Daily DB backup did not produce a verified, usable file', error: result.diskError || result.disk?.skipped || result.diskVerify?.reason || result.diskVerify?.integrity || 'verify failed', payload: { disk: result.disk, verify: result.diskVerify } })
    }
  } catch {}
  return result
}

export { DB_PATH, BACKUP_DIR }
