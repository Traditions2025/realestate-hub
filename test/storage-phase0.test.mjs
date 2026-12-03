// Phase 0 storage safety (2026-12-03): space reservations, monitoring + alerts without floods,
// a consistent online snapshot, off-main-thread verification, a health panel that unpacks
// nothing, a Drive upload that refuses the live file, and heavy jobs that skip instead of
// filling the disk. Private temp database (server/db-dir.js); fake disk sizes; no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, existsSync, writeFileSync, statSync, mkdirSync } from 'fs'
import { join } from 'path'

const db = (await import('../server/database.js')).default
const { initDb } = await import('../server/database.js')
await initDb()
const DIR = process.env.DB_DIR
const guard = await import('../server/storage-guard.js')
const mon = await import('../server/storage-monitor.js')
const backup = await import('../server/backup.js')

const GB = 1024 ** 3, MB = 1024 ** 2
const fakeDisk = (totalGb, freeGb) => () => ({ blocks: totalGb * GB / 4096, bsize: 4096, bavail: Math.floor(freeGb * GB / 4096) })
const realDisk = () => guard._setStatfsForTest(null)

test('reservations: other jobs and the essential-writes floor are counted; release frees the room', () => {
  guard._setStatfsForTest(fakeDisk(20, 5)); guard.setFloorMb(1536)
  const a = guard.reserve('nightly snapshot', 3 * GB)
  assert.equal(a.ok, true)
  const b = guard.reserve('compress backup', 1 * GB)
  assert.equal(b.ok, false, '5 GB free - 3 GB reserved - 1.5 GB floor leaves 0.5 GB')
  assert.match(b.reason, /reserved by other jobs/)
  guard.release(a.token)
  const c = guard.reserve('compress backup', 1 * GB)
  assert.equal(c.ok, true)
  guard.release(c.token)
  realDisk()
})

test('withReservation throws a SpaceError and never runs the job when there is no room', async () => {
  guard._setStatfsForTest(fakeDisk(20, 1))
  let ran = false
  await assert.rejects(guard.withReservation('restore', 2 * GB, async () => { ran = true }), e => e.code === 'INSUFFICIENT_SPACE')
  assert.equal(ran, false)
  realDisk()
})

test('a backup compression is skipped (not forced) on a full disk, and leaves no partial file', async () => {
  mkdirSync(join(DIR, 'backups'), { recursive: true })
  const f = join(DIR, 'backups', 'realestate-hub.db.test-compress')
  writeFileSync(f, Buffer.alloc(64 * 1024, 7))
  guard._setStatfsForTest(fakeDisk(20, 1))
  await assert.rejects(backup.compressFile(f), e => e.code === 'INSUFFICIENT_SPACE')
  assert.ok(existsSync(f), 'the original is untouched')
  assert.ok(!existsSync(f + '.gztmp') && !existsSync(f + '.gz'))
  realDisk()
})

test('the live-database snapshot is consistent while the Hub keeps writing during the copy', async () => {
  db.run('BEGIN')
  for (let i = 0; i < 4000; i++) db.run("INSERT INTO clients (first_name, last_name, type, notes) VALUES ('Test', 'Account', 'buyer', ?)", ['x'.repeat(400)])
  db.run('COMMIT')
  const before = db.get('SELECT COUNT(*) n FROM clients').n
  let writes = 0, stop = false
  const writer = (async () => { while (!stop) { db.run("INSERT INTO clients (first_name, last_name, type) VALUES ('Test', 'Account', 'buyer')"); writes++; await new Promise(r => setImmediate(r)) } })()
  const snap = await backup.snapshotLiveDb('test-online')
  stop = true; await writer
  assert.equal(snap.method, 'online-backup')
  assert.ok(writes > 0, 'writes really happened during the snapshot')
  const v = await backup.verifyBackupFile(snap.path)
  assert.equal(v.integrity, 'ok', JSON.stringify(v))
  assert.ok(v.clients >= before, 'every row committed before the snapshot is in it')
})

test('verification runs off the main thread: the event loop keeps ticking during it', async () => {
  const snap = await backup.snapshotLiveDb('test-verify')
  let ticks = 0
  const t = setInterval(() => { ticks++ }, 1)
  const v = await backup.verifyBackupFile(snap.path)
  clearInterval(t)
  assert.equal(v.ok, true)
  assert.ok(ticks > 0, 'timers ran while the check was going on')
  const rec = JSON.parse(db.getSetting('backup_last_verify'))
  assert.equal(rec.name, snap.filename, 'the result is recorded for the health panel')
  assert.equal(rec.ok, true)
})

test('the admin health panel reads the recorded result: no unpacking, no new files, no integrity check', async () => {
  const filesBefore = readdirSync(DIR).sort().join('|')
  const t0 = Date.now()
  const h = await backup.getBackupHealth()
  assert.ok(Date.now() - t0 < 200, 'answers immediately')
  assert.equal(readdirSync(DIR).sort().join('|'), filesBefore, 'nothing was written to the data folder')
  assert.equal(h.verified, true, JSON.stringify(h.verify))
})

test('the Google Drive upload refuses to stream the live database', async () => {
  const g = await import('../server/gdrive-backup.js')
  await assert.rejects(g.backupDbToGDrive(), /live database is never streamed/)
  await assert.rejects(g.backupDbToGDrive(join(DIR, 'realestate-hub.db')), /refusing to upload the live database/)
})

test('the nightly job uses the online snapshot, verifies it and records the result', async () => {
  const r = await backup.runDailyBackup()
  assert.equal(r.disk.method, 'online-backup', JSON.stringify(r.disk))
  assert.equal(r.diskVerify.ok, true)
  assert.equal(JSON.parse(db.getSetting('backup_last_verify')).ok, true)
})

test('a snapshot is skipped, not forced, when the disk cannot hold it', async () => {
  guard._setStatfsForTest(fakeDisk(20, 1))
  const s = await backup.snapshotLiveDb('test-full')
  assert.equal(s.skipped, 'insufficient-space')
  assert.ok(!readdirSync(join(DIR, 'backups')).some(f => f.includes('test-full')))
  realDisk()
})

// ---- monitoring and alerts ----
test('monitor: warning and critical alerts, no repeats within 24 h, a recovery message, abnormal growth once', async () => {
  mon.ensureStorageTable(db)
  db.run('DELETE FROM storage_samples'); db.setSetting('storage_alert_state', '')
  const sent = []
  mon._setSlackForTest(async (t) => { sent.push(t); return true })
  let now = Date.parse('2026-12-10T12:00:00Z')
  mon._setClockForTest(() => now)
  const at = (h) => { now += h * 3600000 }

  guard._setStatfsForTest(fakeDisk(20, 8))          // 60% used: ok
  assert.equal((await mon.tick(db)).sent, null)
  at(1); guard._setStatfsForTest(fakeDisk(20, 5.5))   // 72.5%: warning
  const w = await mon.tick(db)
  assert.equal(w.sent, 'warning'); assert.match(w.text, /72\.5%/)
  at(1); assert.equal((await mon.tick(db)).sent, null, 'same level within 24 h: quiet')
  at(25); assert.equal((await mon.tick(db)).sent, 'warning', 'reminded after 24 h')
  at(1); guard._setStatfsForTest(fakeDisk(20, 2.5))   // 87.5%: critical
  assert.equal((await mon.tick(db)).sent, 'critical')
  at(1); guard._setStatfsForTest(fakeDisk(20, 12))    // back to 40%
  assert.equal((await mon.tick(db)).sent, 'recovered')
  assert.equal(sent.length, 4)
  assert.ok(db.get('SELECT COUNT(*) n FROM storage_samples').n >= 5, 'one row per hour is kept')

  // abnormal growth: a week of history at a steady database size, then +500 MB in a day
  db.run('DELETE FROM storage_samples'); db.setSetting('storage_alert_state', '')
  const dbSize = statSync(join(DIR, 'realestate-hub.db')).size
  for (let d = 8; d >= 1; d--) db.run('INSERT INTO storage_samples (at, total_bytes, free_bytes, used_bytes, db_bytes, journal_bytes, backups_bytes, staging_bytes, uploads_bytes) VALUES (?,?,?,?,?,0,0,0,0)',
    [new Date(now - d * 86400000).toISOString(), 20 * GB, 12 * GB, 8 * GB, dbSize - 500 * MB - (d - 1) * MB])
  const a = await mon.tick(db)
  assert.equal(a.sent, 'abnormal', a.reasons.join('; '))
  at(1); assert.equal((await mon.tick(db)).sent, null, 'abnormal growth is not repeated within 24 h')
  mon._setSlackForTest(null); mon._setClockForTest(null); realDisk()
})

test('monitor: the status endpoint data needs no disk scan and lists running reservations', () => {
  guard._setStatfsForTest(fakeDisk(20, 12))
  const r = guard.reserve('nightly snapshot', 1 * GB)
  const s = mon.storageStatus(db)
  assert.ok(s.reading && s.thresholds.warnPct === 70 && s.thresholds.critPct === 85)
  assert.deepEqual(s.reservations.map(x => x.op), ['nightly snapshot'])
  guard.release(r.token); realDisk()
})
