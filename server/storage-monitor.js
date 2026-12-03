// Storage monitoring (Phase 0, 2026-12-03).
//
// Every 15 minutes: light readings only (statfs of the data disk, sizes of the database,
// its rollback journal, the backups folder and any staging files). No database scans: the
// per-table analysis is done on backup copies, never in production. One row per hour is kept in
// storage_samples, which gives daily and weekly growth and the days left until "critical".
//
// Alerts go to Slack (and the admin failures panel for critical), at most one per level per
// 24 hours, plus one when the level changes or growth is abnormal, and one "back to normal".
// Thresholds are app settings: storage_warn_pct (70), storage_crit_pct (85),
// storage_eta_warn_days (14), storage_reserve_floor_mb (1536, see storage-guard.js).
import { existsSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { diskStats, setFloorMb, activeReservations, reservedBytes, floorBytes } from './storage-guard.js'

const MB = 1024 * 1024
const DAY = 86400000
let _latest = null
let _timer = null
let _now = () => Date.now()
let _post = null   // Slack sender, replaceable in tests
export function _setClockForTest(fn) { _now = fn || (() => Date.now()) }
export function _setSlackForTest(fn) { _post = fn }

export function ensureStorageTable(db) {
  db.run(`CREATE TABLE IF NOT EXISTS storage_samples (
    at TEXT PRIMARY KEY, total_bytes INTEGER, free_bytes INTEGER, used_bytes INTEGER,
    db_bytes INTEGER, journal_bytes INTEGER, backups_bytes INTEGER, staging_bytes INTEGER, uploads_bytes INTEGER)`)
}

function sizeOf(p) { try { return statSync(p).size } catch { return 0 } }
// Total size under a folder, depth-limited and entry-capped so a huge tree cannot make a sample slow.
function treeBytes(dir, depth = 3, cap = { n: 20000 }) {
  let total = 0
  let names = []
  try { names = readdirSync(dir) } catch { return 0 }
  for (const f of names) {
    if (--cap.n < 0) break
    const p = join(dir, f)
    try { const st = statSync(p); total += st.isDirectory() ? (depth > 0 ? treeBytes(p, depth - 1, cap) : 0) : st.size } catch {}
  }
  return total
}

// One reading. Cheap: a statfs and a few directory listings.
export function sample(dir = process.env.DB_DIR || '.') {
  const disk = diskStats(dir)
  const dbFile = join(dir, 'realestate-hub.db')
  let backups = 0
  const bdir = join(dir, 'backups')
  if (existsSync(bdir)) for (const f of readdirSync(bdir)) backups += sizeOf(join(bdir, f))
  let staging = 0
  for (const f of (() => { try { return readdirSync(dir) } catch { return [] } })()) {
    if (/staging|\.gztmp$|^verify-|\.replaced-|\.broken-/.test(f)) staging += sizeOf(join(dir, f))
  }
  const s = {
    at: new Date(_now()).toISOString(),
    total_bytes: disk.totalBytes, free_bytes: disk.freeBytes, used_bytes: disk.usedBytes, used_pct: disk.usedPct,
    db_bytes: sizeOf(dbFile), journal_bytes: sizeOf(dbFile + '-journal') + sizeOf(dbFile + '-wal'),
    backups_bytes: backups, staging_bytes: staging,
    uploads_bytes: treeBytes(join(dir, 'uploads')) + treeBytes(join(dir, 'social-uploads')),
  }
  _latest = s
  return s
}

function settings(db) {
  const n = (k, d) => { const v = Number(db.getSetting(k, '')); return Number.isFinite(v) && v > 0 ? v : d }
  const floor = n('storage_reserve_floor_mb', 1536)
  setFloorMb(floor)
  return { warnPct: n('storage_warn_pct', 70), critPct: n('storage_crit_pct', 85), etaWarnDays: n('storage_eta_warn_days', 14), floorMb: floor }
}

// Growth from the hourly history: change in used space and per category over ~1 day and ~7 days.
export function growth(db, s = _latest) {
  if (!s) return null
  const back = (ms) => db.get('SELECT * FROM storage_samples WHERE at <= ? ORDER BY at DESC LIMIT 1', [new Date(_now() - ms).toISOString()])
  const d1 = back(DAY - 30 * 60000), d7 = back(7 * DAY - 60 * 60000)
  const diff = (a, k) => (a ? s[k] - a[k] : null)
  const perDay7 = d7 ? (s.used_bytes - d7.used_bytes) / Math.max(1, (_now() - Date.parse(d7.at)) / DAY) : null
  return {
    day: d1 ? { used: diff(d1, 'used_bytes'), db: diff(d1, 'db_bytes'), backups: diff(d1, 'backups_bytes'), uploads: diff(d1, 'uploads_bytes') } : null,
    week: d7 ? { used: diff(d7, 'used_bytes'), db: diff(d7, 'db_bytes'), backups: diff(d7, 'backups_bytes'), uploads: diff(d7, 'uploads_bytes') } : null,
    usedPerDay7: perDay7,
    dbPerDay7: d7 ? (s.db_bytes - d7.db_bytes) / Math.max(1, (_now() - Date.parse(d7.at)) / DAY) : null,
  }
}

// ok / warning / critical, plus days until the critical line at the 7-day rate.
export function assess(db, s = _latest) {
  const cfg = settings(db)
  const g = growth(db, s)
  const critBytes = s.total_bytes * cfg.critPct / 100
  const etaDays = g && g.usedPerDay7 > 0 ? Math.max(0, (critBytes - s.used_bytes) / g.usedPerDay7) : null
  let level = 'ok'
  const reasons = []
  if (s.used_pct >= cfg.critPct) { level = 'critical'; reasons.push(`disk ${s.used_pct}% used (critical at ${cfg.critPct}%)`) }
  else if (s.used_pct >= cfg.warnPct) { level = 'warning'; reasons.push(`disk ${s.used_pct}% used (warning at ${cfg.warnPct}%)`) }
  if (s.free_bytes < floorBytes() + reservedBytes()) { level = 'critical'; reasons.push(`free space ${Math.round(s.free_bytes / MB)} MB is below the ${cfg.floorMb} MB kept for essential writes`) }
  if (etaDays != null && etaDays <= cfg.etaWarnDays && level === 'ok') { level = 'warning'; reasons.push(`at the 7-day growth rate the disk reaches ${cfg.critPct}% in about ${etaDays.toFixed(1)} days`) }
  // Abnormal: the database grew more in the last day than 3x its 7-day daily average (and > 200 MB).
  const abnormal = !!(g && g.day && g.day.db > 200 * MB && g.dbPerDay7 != null && g.day.db > 3 * Math.max(g.dbPerDay7, 1))
  if (abnormal) reasons.push(`abnormal growth: the database grew ${Math.round(g.day.db / MB)} MB in a day (7-day average ${Math.round((g.dbPerDay7 || 0) / MB)} MB/day)`)
  return { level, reasons, abnormal, etaDays, cfg, growth: g }
}

function topCategory(g) {
  const w = g?.day || g?.week
  if (!w) return null
  const cats = [['database', w.db], ['backups', w.backups], ['uploads', w.uploads]].filter(([, v]) => v != null).sort((a, b) => b[1] - a[1])
  return cats[0] && cats[0][1] > 0 ? `${cats[0][0]} (+${Math.round(cats[0][1] / MB)} MB in ${g.day ? 'the last day' : 'the last week'})` : null
}

function advice(a, s) {
  if (a.level === 'critical') return 'Act now: check what is growing (backups folder, database), and do not start imports, bulk sends or manual backups. Do NOT delete backups or records without approval; ask Claude to analyse a backup copy.'
  if (a.abnormal) return 'Find what wrote so much today (a campaign send, an import, a sync). Nothing is at risk yet.'
  if (a.level === 'warning') return 'Plan capacity: review backup retention and the storage plan (hub-work/storage/STORAGE-ASSESSMENT.md).'
  return ''
}

// Decide whether to alert, with flood protection kept in app_settings.storage_alert_state.
export async function evaluateAndAlert(db, s = _latest) {
  const a = assess(db, s)
  let st = {}
  try { st = JSON.parse(db.getSetting('storage_alert_state', '') || '{}') } catch {}
  const now = _now()
  const rank = { ok: 0, warning: 1, critical: 2 }
  const sinceLast = st.at ? now - Date.parse(st.at) : Infinity
  let send = null
  if (rank[a.level] > rank[st.level || 'ok']) send = a.level
  else if (a.level !== 'ok' && a.level === st.level && sinceLast >= DAY) send = a.level
  else if (a.level === 'ok' && st.level && st.level !== 'ok') send = 'recovered'
  const abnormalDue = a.abnormal && (!st.abnormalAt || now - Date.parse(st.abnormalAt) >= DAY)
  if (!send && abnormalDue) send = 'abnormal'
  if (!send) return { sent: null, ...a }

  const gb = (b) => (b / 1024 / MB).toFixed(2)
  const lines = [
    send === 'recovered' ? ':white_check_mark: *Hub storage back to normal*' : `${send === 'critical' ? ':rotating_light:' : ':warning:'} *Hub storage ${send}*`,
    `Disk: ${gb(s.used_bytes)} GB used of ${gb(s.total_bytes)} GB (${s.used_pct}%), ${gb(s.free_bytes)} GB free`,
    `Database ${gb(s.db_bytes)} GB, backups ${gb(s.backups_bytes)} GB${s.staging_bytes ? `, temporary files ${gb(s.staging_bytes)} GB` : ''}`,
  ]
  if (a.growth?.usedPerDay7 != null) lines.push(`Growth: ${Math.round(a.growth.usedPerDay7 / MB)} MB/day over 7 days${a.etaDays != null ? `; ~${a.etaDays.toFixed(0)} days until ${a.cfg.critPct}%` : ''}`)
  const top = topCategory(a.growth); if (top) lines.push(`Biggest change: ${top}`)
  for (const r of a.reasons) lines.push(`- ${r}`)
  const adv = advice(a, s); if (adv && send !== 'recovered') lines.push(`Recommended: ${adv}`)
  const text = lines.join('\n')
  try {
    const post = _post || (await import('./slack.js')).postSlack
    await post(text)
  } catch (e) { console.error('[storage] Slack alert failed:', e.message) }
  if (send === 'critical') {
    try { const { recordFailure } = await import('./failures.js'); recordFailure('storage', { ref: 'disk', summary: 'Hub disk space is critical', error: a.reasons.join('; ') }) } catch {}
  }
  const nowIso = new Date(now).toISOString()
  // A level alert (or recovery) restarts the 24-hour clock for that level; an abnormal-growth
  // alert only restarts its own clock. Either way, abnormal growth already reported in the
  // same message is not reported again for 24 hours.
  const next = send === 'abnormal' ? { ...st, abnormalAt: nowIso } : { level: a.level, at: nowIso, abnormalAt: abnormalDue ? nowIso : st.abnormalAt }
  db.setSetting('storage_alert_state', JSON.stringify(next))
  console.log(`[storage] alert sent (${send}): ${a.reasons.join('; ') || 'back to normal'}`)
  return { sent: send, text, ...a }
}

// Keep one row per hour.
export function persistHourly(db, s = _latest) {
  const last = db.get('SELECT at FROM storage_samples ORDER BY at DESC LIMIT 1')
  if (last && _now() - Date.parse(last.at) < 55 * 60000) return false
  db.run(`INSERT OR REPLACE INTO storage_samples (at, total_bytes, free_bytes, used_bytes, db_bytes, journal_bytes, backups_bytes, staging_bytes, uploads_bytes)
    VALUES (?,?,?,?,?,?,?,?,?)`, [s.at, s.total_bytes, s.free_bytes, s.used_bytes, s.db_bytes, s.journal_bytes, s.backups_bytes, s.staging_bytes, s.uploads_bytes])
  return true
}

export async function tick(db, dir) {
  const s = sample(dir)
  persistHourly(db, s)
  return evaluateAndAlert(db, s)
}

// For GET /api/admin/storage and the admin panel: the last reading, no new disk work.
export function storageStatus(db) {
  if (!_latest) { try { sample() } catch { return { error: 'no reading yet' } } }
  const a = assess(db, _latest)
  let alert = {}; try { alert = JSON.parse(db.getSetting('storage_alert_state', '') || '{}') } catch {}
  return { reading: _latest, level: a.level, reasons: a.reasons, eta_days: a.etaDays, thresholds: a.cfg, growth: a.growth,
    reservations: activeReservations(), alert_state: alert }
}

export function startStorageMonitor(db, everyMs = 15 * 60000) {
  if (_timer) return
  try { ensureStorageTable(db) } catch (e) { console.error('[storage] table:', e.message); return }
  const run = () => tick(db).catch(e => console.error('[storage] reading failed:', e.message))
  setTimeout(run, 60000).unref?.()           // first reading a minute after start
  _timer = setInterval(run, everyMs)
  _timer.unref?.()
}
