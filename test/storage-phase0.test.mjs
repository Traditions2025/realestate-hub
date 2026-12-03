// Phase 0 storage safety (2026-12-03, strengthened after the independent review): space
// reservations, monitoring + alerts without floods, a consistent online snapshot, a crash-safe
// startup snapshot, verification in a separate process, a health panel that unpacks nothing and
// stays green after nightly compression, a Drive upload that refuses the live file, and heavy
// jobs that skip instead of filling the disk. Private temp database (server/db-dir.js); fake disk
// sizes; no network. Each test names the defect it would catch if the fix were reverted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, existsSync, writeFileSync, statSync, mkdirSync, unlinkSync, utimesSync } from 'fs'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { createRequire } from 'module'

const db = (await import('../server/database.js')).default
const { initDb } = await import('../server/database.js')
await initDb()
const DIR = process.env.DB_DIR
mkdirSync(join(DIR, 'backups'), { recursive: true })
const guard = await import('../server/storage-guard.js')
const mon = await import('../server/storage-monitor.js')
const backup = await import('../server/backup.js')
const Database = createRequire(import.meta.url)('better-sqlite3')

const GB = 1024 ** 3, MB = 1024 ** 2
const fakeDisk = (totalGb, freeGb) => () => ({ blocks: totalGb * GB / 4096, bsize: 4096, bavail: Math.floor(freeGb * GB / 4096) })
const realDisk = () => guard._setStatfsForTest(null)
const backupsNow = () => readdirSync(join(DIR, 'backups'))

// ---------------------------------------------------------------- reservations
test('reservations: other jobs and the headroom are counted; release frees the room', () => {
  guard._setStatfsForTest(fakeDisk(20, 5)); guard.setFloorMb(1536)
  const a = guard.reserve('nightly snapshot', 3 * GB)
  assert.equal(a.ok, true)
  const b = guard.reserve('compress backup', 1 * GB)
  assert.equal(b.ok, false, '5 GB free - 3 GB reserved - 1.5 GB headroom leaves 0.5 GB')
  assert.match(b.reason, /reserved by other jobs/)
  assert.equal(guard.freeForJobsBytes(), 2 * GB, 'importers see free space minus reservations (review S3)')
  guard.release(a.token)
  const c = guard.reserve('compress backup', 1 * GB); assert.equal(c.ok, true); guard.release(c.token)
  assert.deepEqual(guard.activeReservations(), [])
  realDisk()
})

test('withReservation throws a SpaceError and never runs the job when there is no room', async () => {
  guard._setStatfsForTest(fakeDisk(20, 1))
  let ran = false
  await assert.rejects(guard.withReservation('restore', 2 * GB, async () => { ran = true }), e => e.code === 'INSUFFICIENT_SPACE')
  assert.equal(ran, false)
  realDisk()
})

test('a refused heavy job is put on the failures list (review S8)', async () => {
  const f = join(DIR, 'backups', 'realestate-hub.db.test-compress')
  writeFileSync(f, Buffer.alloc(64 * 1024, 7))
  guard._setStatfsForTest(fakeDisk(20, 1))
  await assert.rejects(backup.compressFile(f), e => e.code === 'INSUFFICIENT_SPACE')
  realDisk()
  assert.ok(existsSync(f), 'the original is untouched')
  assert.ok(!existsSync(f + '.gztmp') && !existsSync(f + '.gz'))
  await new Promise(r => setTimeout(r, 50))
  assert.ok(db.get("SELECT COUNT(*) n FROM failed_jobs WHERE kind = 'storage' AND ref = 'compress backup'").n >= 1)
  unlinkSync(f)
})

// ---------------------------------------------------------------- snapshots
test('the online snapshot is a consistent point in time while the Hub writes during the copy', async () => {
  db.run('BEGIN')
  for (let i = 0; i < 6000; i++) db.run("INSERT INTO clients (first_name, last_name, type, notes) VALUES ('Test', 'Account', 'buyer', ?)", ['x'.repeat(600)])
  db.run('COMMIT')
  const before = db.get('SELECT COUNT(*) n FROM clients').n
  let writesDuring = 0, stop = false
  const snapP = backup.snapshotLiveDb('test-online')
  const writer = (async () => { await new Promise(r => setImmediate(r)); while (!stop) { db.run("INSERT INTO clients (first_name, last_name, type) VALUES ('Test', 'Account', 'buyer')"); writesDuring++; await new Promise(r => setImmediate(r)) } })()
  const snap = await snapP
  stop = true; await writer
  const after = db.get('SELECT COUNT(*) n FROM clients').n
  assert.equal(snap.method, 'online-backup')
  assert.ok(writesDuring > 0, 'the writer really ran while the snapshot was in progress')
  assert.ok(!backupsNow().some(f => f.endsWith('.partial')), 'no unfinished copy is left behind')
  const s = new Database(snap.path, { readonly: true })
  const n = s.prepare('SELECT COUNT(*) n FROM clients').get().n
  const ic = s.prepare('PRAGMA integrity_check').get()
  s.close()
  assert.equal(Object.values(ic)[0], 'ok')
  assert.ok(n >= before && n <= after, `snapshot holds a consistent point in time (${before} <= ${n} <= ${after})`)
})

test('a startup snapshot after a crash mid-write is self-contained, and rotation keeps it (review B1)', () => {
  // Make a REAL hot journal: a separate process writes committed rows, then starts a big
  // transaction that spills into the file, and dies without committing.
  const src = join(DIR, 'crash-src.db')
  const script = `
    const D = require(${JSON.stringify(createRequire(import.meta.url).resolve('better-sqlite3'))})
    const d = new D(${JSON.stringify(src)})
    d.pragma('journal_mode = DELETE'); d.pragma('cache_size = 20')
    d.exec('CREATE TABLE IF NOT EXISTS t (x TEXT)')
    const ins = d.prepare('INSERT INTO t VALUES (?)')
    d.transaction(() => { for (let i = 0; i < 1000; i++) ins.run('committed') })()
    d.exec('BEGIN'); for (let i = 0; i < 20000; i++) ins.run('torn'.repeat(50))
    process.exit(0)   // no COMMIT: the journal stays behind, the file holds half a transaction`
  const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  assert.ok(existsSync(src + '-journal'), 'a hot journal exists, as after a crash')
  // Make any journal copy look newest, as on Linux (the review's E1).
  const snap1 = backup.backupDbToDisk('test-hot', src)
  assert.ok(snap1.path, JSON.stringify(snap1))
  assert.equal(snap1.rolledBackHotJournal, true)
  const files = backupsNow().filter(f => f.includes('test-hot'))
  assert.deepEqual(files, [snap1.filename], 'only the snapshot, no journal and no unfinished copy, is in backups/')
  const s = new Database(snap1.path, { readonly: true })
  assert.equal(s.prepare('SELECT COUNT(*) n FROM t').get().n, 1000, 'the interrupted write was rolled back: committed rows only')
  assert.equal(Object.values(s.prepare('PRAGMA integrity_check').get())[0], 'ok')
  s.close()
  const later = Date.now() / 1000 + 60
  utimesSync(snap1.path, later, later)
  const rot = backup.rotateBackups('test-hot', 1)
  assert.equal(rot.kept, 1)
  assert.ok(existsSync(snap1.path), 'rotation kept the snapshot')
  assert.ok(existsSync(src + '-journal'), 'the live journal itself was never touched')
})

test('a snapshot is skipped, not forced, when the disk cannot hold it', async () => {
  guard._setStatfsForTest(fakeDisk(20, 1))
  const s = await backup.snapshotLiveDb('test-full')
  realDisk()
  assert.equal(s.skipped, 'insufficient-space')
  assert.ok(!backupsNow().some(f => f.includes('test-full')))
})

// ---------------------------------------------------------------- verification
test('verification runs in a separate process: the Hub keeps answering (longest timer gap)', async () => {
  const snap = await backup.snapshotLiveDb('test-verify')
  let last = Date.now(), worst = 0
  const t = setInterval(() => { const n = Date.now(); worst = Math.max(worst, n - last - 5); last = n }, 5)
  const v = await backup.verifyBackupFile(snap.path)
  clearInterval(t)
  assert.equal(v.ok, true, JSON.stringify(v))
  assert.ok(worst < 250, `longest pause during the check ${worst} ms`)
  const rec = JSON.parse(db.getSetting('backup_last_verify'))
  assert.equal(rec.name, snap.filename, 'the result is recorded before verifyBackupFile returns')
})

test('a verification timeout really stops the checker before the file is released (review S5)', async () => {
  const snap = await backup.snapshotLiveDb('test-timeout')
  const v = await backup.verifyBackupFile(snap.path, { timeoutMs: 1, record: false })
  assert.equal(v.ok, false)
  assert.match(v.reason, /timed out|exited/)
  unlinkSync(snap.path)   // EBUSY on Windows if the checker still held the file
  assert.ok(!existsSync(snap.path))
})

// ---------------------------------------------------------------- admin health panel
test('the health panel reads the recorded result only: an unreadable newest .gz is not opened', async () => {
  // A newer backup exists that the OLD panel code would unpack and check (and fail on).
  const fake = join(DIR, 'backups', 'realestate-hub.db.daily-2099-01-01T00-00-00-000Z.gz')
  writeFileSync(fake, Buffer.from('not a gzip at all'))
  const future = Date.now() / 1000 + 86400
  utimesSync(fake, future, future)                     // it is the newest file in backups/
  const filesBefore = readdirSync(DIR).sort().join('|')
  const t0 = Date.now()
  const h = await backup.getBackupHealth()
  assert.ok(Date.now() - t0 < 200, 'answers immediately')
  assert.equal(readdirSync(DIR).sort().join('|'), filesBefore, 'nothing was written to the data folder')
  assert.equal(h.verified, true, JSON.stringify(h.verify))
  assert.equal(h.newest.name, 'realestate-hub.db.daily-2099-01-01T00-00-00-000Z.gz')
  unlinkSync(fake)
})

test('the panel stays green after nightly compression on the second night (review B2)', async () => {
  for (const f of backupsNow()) if (/daily|test-/.test(f)) unlinkSync(join(DIR, 'backups', f))
  const n1 = await backup.runDailyBackup()
  assert.equal(n1.diskVerify.ok, true)
  await new Promise(r => setTimeout(r, 20))
  const n2 = await backup.runDailyBackup()
  assert.equal(n2.diskVerify.ok, true)
  assert.ok(n2.compressDaily.compressed >= 1, 'night 2 compressed night 1')
  const h = await backup.getBackupHealth()
  assert.equal(h.verified, true, JSON.stringify(h))
  assert.equal(h.ok, true)
  assert.equal(h.newest.name, n2.disk.filename, 'the compressed older backup kept its own date')
})

test('only one nightly run at a time (review M7)', async () => {
  const [a, b] = await Promise.all([backup.runDailyBackup(), backup.runDailyBackup()])
  assert.ok([a, b].some(r => r.skipped && /already in progress/.test(r.skipped)))
})

test('the Google Drive upload refuses the live database, connected or not', async () => {
  const g = await import('../server/gdrive-backup.js')
  await assert.rejects(g.backupDbToGDrive(), /live database is never streamed/)
  await assert.rejects(g.backupDbToGDrive(join(DIR, 'realestate-hub.db')), /refusing to upload the live database/)
})

// ---------------------------------------------------------------- monitoring and alerts
function freshMonitor() {
  mon.ensureStorageTable(db)
  db.run('DELETE FROM storage_samples'); db.setSetting('storage_alert_state', '')
  const sent = []
  let ok = true
  mon._setSlackForTest(async (t) => { sent.push(t); return ok })
  let now = Date.parse('2026-12-10T12:00:00Z')
  mon._setClockForTest(() => now)
  return { sent, at: (h) => { now += h * 3600000 }, slack: (v) => { ok = v }, now: () => now }
}
function endMonitor() { mon._setSlackForTest(null); mon._setClockForTest(null); realDisk() }

test('monitor: warning, critical, a 24 h reminder, and back to normal', async () => {
  const m = freshMonitor()
  guard._setStatfsForTest(fakeDisk(20, 8))           // 60%: ok
  assert.equal((await mon.tick(db)).sent, null)
  m.at(1); guard._setStatfsForTest(fakeDisk(20, 5.5)) // 72.5%: warning
  const w = await mon.tick(db)
  assert.equal(w.sent, 'warning'); assert.match(w.text, /72\.5%/)
  m.at(1); assert.equal((await mon.tick(db)).sent, null, 'same level within 24 h: quiet')
  m.at(25); assert.equal((await mon.tick(db)).sent, 'warning', 'reminded after 24 h')
  m.at(1); guard._setStatfsForTest(fakeDisk(20, 2.5)) // 87.5%: critical
  assert.equal((await mon.tick(db)).sent, 'critical')
  m.at(1); guard._setStatfsForTest(fakeDisk(20, 12))  // 40%
  assert.equal((await mon.tick(db)).sent, 'recovered')
  assert.equal(m.sent.length, 4)
  endMonitor()
})

test('monitor: usage hovering at the warning line sends at most one message a day (review S2)', async () => {
  const m = freshMonitor()
  for (let i = 0; i < 96; i++) {                       // 24 h of 15-minute readings
    guard._setStatfsForTest(fakeDisk(20, i % 2 ? 6.02 : 5.98))   // 69.9% / 70.1%
    await mon.tick(db); m.at(0.25)
  }
  assert.ok(m.sent.length <= 1, `${m.sent.length} messages`)
  endMonitor()
})

test('monitor: an alert Slack did not accept is retried, not counted as sent (review S1)', async () => {
  const m = freshMonitor()
  m.slack(false)
  guard._setStatfsForTest(fakeDisk(20, 5.5))
  const a = await mon.tick(db)
  assert.equal(a.attempted, 'warning'); assert.equal(a.delivered, false); assert.equal(a.sent, null)
  assert.ok(db.get("SELECT COUNT(*) n FROM failed_jobs WHERE kind = 'storage' AND ref = 'alert-undelivered'").n >= 1)
  m.slack(true); m.at(0.25)
  assert.equal((await mon.tick(db)).sent, 'warning', 'retried at the next reading')
  endMonitor()
})

test('monitor: abnormal growth is reported once a day', async () => {
  const m = freshMonitor()
  guard._setStatfsForTest(fakeDisk(20, 12))
  const dbSize = statSync(join(DIR, 'realestate-hub.db')).size
  for (let d = 8; d >= 1; d--) db.run('INSERT INTO storage_samples (at, total_bytes, free_bytes, used_bytes, db_bytes, journal_bytes, backups_bytes, staging_bytes, uploads_bytes) VALUES (?,?,?,?,?,0,0,0,0)',
    [new Date(m.now() - d * 86400000).toISOString(), 20 * GB, 12 * GB, 8 * GB, dbSize - 500 * MB - (d - 1) * MB])
  const a = await mon.tick(db)
  assert.equal(a.sent, 'abnormal', a.reasons.join('; '))
  m.at(1); assert.equal((await mon.tick(db)).sent, null)
  endMonitor()
})

test('monitor: a running job does not by itself make the level critical (review M3)', async () => {
  freshMonitor()
  guard._setStatfsForTest(fakeDisk(20, 7))            // 65% used, 7 GB free
  const r = guard.reserve('restore', 4 * GB)
  assert.equal(r.ok, true)
  const a = await mon.tick(db)
  assert.equal(a.level, 'ok', a.reasons.join('; '))
  guard.release(r.token)
  endMonitor()
})

test('monitor: the status data needs no disk scan and lists running reservations', () => {
  guard._setStatfsForTest(fakeDisk(20, 12))
  const r = guard.reserve('nightly snapshot', 1 * GB)
  const s = mon.storageStatus(db)
  assert.ok(s.reading && s.thresholds.warnPct === 70 && s.thresholds.critPct === 85)
  assert.deepEqual(s.reservations.map(x => x.op), ['nightly snapshot'])
  guard.release(r.token); realDisk()
})

test('a checker process that cannot even start ends the verification with an error (re-review N1)', async () => {
  const snap = await backup.snapshotLiveDb('test-nostart')
  const t0 = Date.now()
  const v = await Promise.race([
    backup.verifyBackupFile(snap.path, { record: false, _execPathForTest: join(DIR, 'no-such-node-binary') }),
    new Promise(r => setTimeout(() => r({ hung: true }), 10000)),
  ])
  assert.ok(!v.hung, 'verification returned instead of waiting forever')
  assert.equal(v.ok, false)
  assert.match(v.reason, /could not (start|run)|closed|exited/)
  assert.ok(Date.now() - t0 < 10000)
  unlinkSync(snap.path)
})
