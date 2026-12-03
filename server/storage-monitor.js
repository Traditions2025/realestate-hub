// Storage monitoring (Phase 0, 2026-12-03; reworked after the independent review).
//
// Every 15 minutes: light readings only (statfs of the data disk, sizes of the database, its
// rollback journal, the backups folder and any staging files; the uploads folders at most once
// an hour). No database scans: the per-table analysis is done on backup copies, never in
// production. One row per hour is kept in storage_samples, which gives daily and weekly growth
// and the days left until "critical".
//
// Alerts go to Slack (critical and undelivered alerts also to the admin failures panel):
//   - a level is sent when it is first reached, and repeated at most once per 24 hours;
//   - hysteresis: a level clears only 3 points below its threshold, so usage hovering at the
//     line (the nightly backup alone moves it by one database copy) cannot flood the channel;
//   - "back to normal" once, and abnormal growth at most once per 24 hours;
//   - an alert Slack did not accept is NOT counted as sent: it is retried at the next reading.
// Thresholds are app settings: storage_warn_pct (70), storage_crit_pct (85),
// storage_eta_warn_days (14), storage_reserve_floor_mb (1536, see storage-guard.js).
// Percentages use statfs "available" space, as `df` does for non-root users; the ext4 root
// reserve counts as used, so this reads a few points higher than `df`'s Use% (review M10).
import { existsSync, readdirSync, statSync } from 'fs'
import { join } from 'path'
import { DB_DIR } from './db-dir.js'
import { diskStats, setFloorMb, activeReservations, floorBytes } from './storage-guard.js'

const MB = 1024 * 1024
const DAY = 86400000
const HYSTERESIS_PTS = 3
let _latest = null
let _timer = null
let _uploads = { at: 0, bytes: 0 }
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
// Total size under a folder, depth-limited and entry-capped so a huge tree cannot make a reading slow.
function treeBytes(dir, depth = 3, cap = { n: 5000 }) {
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
export function sample(dir = DB_DIR) {
  const disk = diskStats(dir)
  const dbFile = join(dir, 'realestate-hub.db')
  let backups = 0
  const bdir = join(dir, 'backups')
  if (existsSync(bdir)) for (const f of readdirSync(bdir)) backups += sizeOf(join(bdir, f))
  let staging = 0
  for (const f of (() => { try { return readdirSync(dir) } catch { return [] } })()) {
    if (/staging|\.gztmp$|\.partial$|^verify-|\.replaced-|\.broken-|\.corrupt-/.test(f)) staging += sizeOf(join(dir, f))
  }
  if (_now() - _uploads.at >= 60 * 60000) _uploads = { at: _now(), bytes: treeBytes(join(dir, 'uploads')) + treeBytes(join(dir, 'social-uploads')) }
  const s = {
    at: new Date(_now()).toISOString(),
    total_bytes: disk.totalBytes, free_bytes: disk.freeBytes, used_bytes: disk.usedBytes, used_pct: disk.usedPct,
    db_bytes: sizeOf(dbFile), journal_bytes: sizeOf(dbFile + '-journal') + sizeOf(dbFile + '-wal'),
    backups_bytes: backups, staging_bytes: staging, uploads_bytes: _uploads.bytes,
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

function readState(db) { try { return JSON.parse(db.getSetting('storage_alert_state', '') || '{}') } catch { return {} } }

// Growth from the hourly history: change in used space and per category over ~1 day and ~7 days.
export function growth(db, s = _latest) {
  if (!s) return null
  const back = (ms) => db.get('SELECT * FROM storage_samples WHERE at <= ? ORDER BY at DESC LIMIT 1', [new Date(_now() - ms).toISOString()])
  const d1 = back(DAY - 30 * 60000), d7 = back(7 * DAY - 60 * 60000)
  const diff = (a, k) => (a ? s[k] - a[k] : null)
  const days7 = d7 ? Math.max(1, (_now() - Date.parse(d7.at)) / DAY) : null
  return {
    day: d1 ? { used: diff(d1, 'used_bytes'), db: diff(d1, 'db_bytes'), backups: diff(d1, 'backups_bytes'), uploads: diff(d1, 'uploads_bytes') } : null,
    week: d7 ? { used: diff(d7, 'used_bytes'), db: diff(d7, 'db_bytes'), backups: diff(d7, 'backups_bytes'), uploads: diff(d7, 'uploads_bytes') } : null,
    usedPerDay7: d7 ? (s.used_bytes - d7.used_bytes) / days7 : null,
    dbPerDay7: d7 ? (s.db_bytes - d7.db_bytes) / days7 : null,
  }
}

// ok / warning / critical (with hysteresis from the previous level), plus days until the
// critical line at the 7-day rate.
export function assess(db, s = _latest, prevLevel = readState(db).level || 'ok') {
  const cfg = settings(db)
  const g = growth(db, s)
  const critBytes = s.total_bytes * cfg.critPct / 100
  const etaDays = g && g.usedPerDay7 > 0 ? Math.max(0, (critBytes - s.used_bytes) / g.usedPerDay7) : null
  const reasons = []
  let level = 'ok'
  const critLine = prevLevel === 'critical' ? cfg.critPct - HYSTERESIS_PTS : cfg.critPct
  const warnLine = prevLevel === 'warning' || prevLevel === 'critical' ? cfg.warnPct - HYSTERESIS_PTS : cfg.warnPct
  if (s.used_pct >= critLine) { level = 'critical'; reasons.push(`disk ${s.used_pct}% used (critical at ${cfg.critPct}%)`) }
  else if (s.used_pct >= warnLine) { level = 'warning'; reasons.push(`disk ${s.used_pct}% used (warning at ${cfg.warnPct}%)`) }
  // Free space below the headroom kept from heavy jobs (not "+ reserved": a running job's
  // bytes are already out of free space; counting its reservation again was review M3).
  if (s.free_bytes < floorBytes()) { level = 'critical'; reasons.push(`free space ${Math.round(s.free_bytes / MB)} MB is below the ${cfg.floorMb} MB headroom kept free of heavy jobs`) }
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

function advice(a) {
  if (a.level === 'critical') return 'Act now: check what is growing (backups folder, database), and do not start imports, bulk sends or manual backups. Do NOT delete backups or records without approval; ask Claude to analyse a backup copy.'
  if (a.abnormal) return 'Find what wrote so much today (a campaign send, an import, a sync). Nothing is at risk yet.'
  if (a.level === 'warning') return 'Plan capacity: review backup retention and the storage plan (hub-work/storage/STORAGE-ASSESSMENT.md).'
  return ''
}

// Decide whether to alert. State in app_settings.storage_alert_state:
//   { level, sent: { warning, critical, recovered, abnormal } }  (sent = when Slack accepted it)
export async function evaluateAndAlert(db, s = _latest) {
  const st = readState(db)
  const prev = st.level || 'ok'
  const a = assess(db, s, prev)
  const sent = st.sent || {}
  const now = _now()
  const rank = { ok: 0, warning: 1, critical: 2 }
  const fresh = (k) => sent[k] && now - Date.parse(sent[k]) < DAY
  let send = null
  if (a.level !== 'ok' && !fresh(a.level) && (rank[a.level] > rank[prev] || a.level === prev)) send = a.level
  else if (a.level === 'ok' && prev !== 'ok' && (sent.warning || sent.critical) && !fresh('recovered')) send = 'recovered'
  if (!send && a.abnormal && !fresh('abnormal')) send = 'abnormal'

  // The level is remembered whether or not a message goes out (critical -> warning included, review M4).
  const next = { level: a.level, sent: { ...sent } }
  let text = null, delivered = null
  if (send) {
    const gb = (b) => (b / 1024 / MB).toFixed(2)
    const lines = [
      send === 'recovered' ? ':white_check_mark: *Hub storage back to normal*' : `${send === 'critical' ? ':rotating_light:' : ':warning:'} *Hub storage ${send === 'abnormal' ? 'growing abnormally' : send}*`,
      `Disk: ${gb(s.used_bytes)} GB used of ${gb(s.total_bytes)} GB (${s.used_pct}%), ${gb(s.free_bytes)} GB free`,
      `Database ${gb(s.db_bytes)} GB, backups ${gb(s.backups_bytes)} GB${s.staging_bytes ? `, temporary files ${gb(s.staging_bytes)} GB` : ''}`,
    ]
    if (a.growth?.usedPerDay7 != null) lines.push(`Growth: ${Math.round(a.growth.usedPerDay7 / MB)} MB/day over 7 days${a.etaDays != null ? `; ~${a.etaDays.toFixed(0)} days until ${a.cfg.critPct}%` : ''}`)
    const top = topCategory(a.growth); if (top) lines.push(`Biggest change: ${top}`)
    for (const r of a.reasons) lines.push(`- ${r}`)
    const adv = advice(a); if (adv && send !== 'recovered') lines.push(`Recommended: ${adv}`)
    text = lines.join('\n')
    try {
      const post = _post || (await import('./slack.js')).postSlack
      delivered = (await post(text)) === true
    } catch (e) { delivered = false; console.error('[storage] Slack alert failed:', e.message) }
    if (delivered) {
      next.sent[send] = new Date(now).toISOString()
      if (a.abnormal) next.sent.abnormal = next.sent[send]
      console.log(`[storage] alert sent (${send}): ${a.reasons.join('; ') || 'back to normal'}`)
    } else {
      // Not counted as sent: retried at the next reading. Visible on the admin failures list.
      console.error(`[storage] alert (${send}) NOT delivered to Slack; will retry`)
      try { const { recordFailure } = await import('./failures.js'); recordFailure('storage', { ref: 'alert-undelivered', summary: `Storage ${send} alert could not be posted to Slack`, error: a.reasons.join('; ') || send }) } catch {}
    }
  }
  if (a.level === 'critical' && prev !== 'critical') {
    try { const { recordFailure } = await import('./failures.js'); recordFailure('storage', { ref: 'disk', summary: 'Hub disk space is critical', error: a.reasons.join('; ') }) } catch {}
  }
  db.setSetting('storage_alert_state', JSON.stringify(next))
  return { sent: delivered ? send : null, attempted: send, delivered, text, ...a }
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
  return { reading: _latest, level: a.level, reasons: a.reasons, eta_days: a.etaDays, thresholds: a.cfg, growth: a.growth,
    reservations: activeReservations(), alert_state: readState(db) }
}

export function startStorageMonitor(db, everyMs = 15 * 60000) {
  if (_timer) return
  try { ensureStorageTable(db) } catch (e) { console.error('[storage] table:', e.message); return }
  const run = () => tick(db).catch(e => console.error('[storage] reading failed:', e.message))
  setTimeout(run, 60000).unref?.()           // first reading a minute after start
  _timer = setInterval(run, everyMs)
  _timer.unref?.()
}
