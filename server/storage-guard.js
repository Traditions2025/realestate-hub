// Disk-space guard for storage-intensive jobs (Phase 0, 2026-12-03).
//
// WHY: on 21 Sep 2026 the /data disk filled and every write failed (saves 500'd, logins
// bounced). Several jobs write a full copy of the ~1.9 GB database (startup snapshot, nightly
// backup, compression, Drive staging, restores, the old health-panel unzip) and none of them
// checked space first, or knew about each other.
//
// WHAT IT DOES: before a heavy job writes, it asks reserve(op, bytes). The answer is yes only
// if free space, minus what other running jobs have already reserved, minus a HEADROOM that
// heavy jobs may not use, still covers the job. Essential writes (new leads, inbound texts and
// emails, appointments, transactions, CRM saves) never ask, so the headroom is space they can
// still use when backups or imports would otherwise have taken it. A job that gets "no" is
// skipped, logged and alerted; it never deletes anything to make room. The two bulk importers
// (Gmail history, FUB conversations) check freeForJobsBytes() so they count reserved space too.
//
// WHAT IT DOES NOT DO: it does NOT guarantee that essential writes succeed. Free space is read
// from the operating system at the moment of the check; writes that do not ask (sends, syncs,
// normal growth), files outside this process, a job that writes more than it estimated, or a
// disk already inside the headroom can still fill it. It makes running out much less likely
// and makes the reason visible.
import { statfsSync } from 'fs'
import { DB_DIR } from './db-dir.js'

const MB = 1024 * 1024
const DEFAULT_FLOOR_MB = 1536   // 1.5 GB headroom heavy jobs may not use (setting storage_reserve_floor_mb)
let _floorMb = DEFAULT_FLOOR_MB
const _active = new Map()       // token -> { op, bytes, at }
let _seq = 0
let _statfs = statfsSync         // replaceable in tests

export function _setStatfsForTest(fn) { _statfs = fn || statfsSync }
export function setFloorMb(mb) { if (Number(mb) > 0) _floorMb = Number(mb) }
export function floorBytes() { return _floorMb * MB }

// Capacity and free space of the disk holding `dir` (defaults to the database folder).
export function diskStats(dir = DB_DIR) {
  const st = _statfs(dir)
  const total = Number(st.blocks) * Number(st.bsize)
  const free = Number(st.bavail) * Number(st.bsize)   // what this (non-root) process may use
  return { totalBytes: total, freeBytes: free, usedBytes: total - free, usedPct: total ? Math.round(((total - free) / total) * 1000) / 10 : null }
}

export function reservedBytes() {
  let n = 0
  for (const r of _active.values()) n += r.bytes
  return n
}
// Free space a bulk writer may use: free minus what running jobs have reserved (their bytes
// may not be written yet). The headroom is NOT subtracted here; the importers keep their own
// 2 GB floor on top of this figure.
export function freeForJobsBytes(dir) {
  return Math.max(0, diskStats(dir).freeBytes - reservedBytes())
}

export function activeReservations() {
  return [..._active.values()].map(r => ({ op: r.op, mb: Math.round(r.bytes / MB), since: r.at }))
}

// Ask for room for a job. Returns { ok:true, token } or { ok:false, reason, needMb, availableMb }.
export function reserve(op, bytes, dir) {
  const need = Math.max(0, Math.ceil(Number(bytes) || 0))
  let free
  try { free = diskStats(dir).freeBytes } catch (e) { return { ok: false, reason: `cannot read free space: ${e.message}` } }
  const available = free - reservedBytes() - floorBytes()
  if (need > available) {
    return { ok: false, needMb: Math.round(need / MB), availableMb: Math.round(Math.max(0, available) / MB),
      reason: `${op} needs ${Math.round(need / MB)} MB but only ${Math.round(Math.max(0, available) / MB)} MB is available after ${Math.round(reservedBytes() / MB)} MB reserved by other jobs and the ${_floorMb} MB headroom heavy jobs may not use` }
  }
  const token = `${op}#${++_seq}`
  _active.set(token, { op, bytes: need, at: new Date().toISOString() })
  return { ok: true, token }
}

export function release(token) { if (token) _active.delete(token) }

// Run fn only if room can be reserved; always releases. Throws a SpaceError when refused.
export class SpaceError extends Error {
  constructor(r) { super(r.reason); this.name = 'SpaceError'; this.code = 'INSUFFICIENT_SPACE'; this.detail = r }
}
export async function withReservation(op, bytes, fn, dir) {
  const r = reserve(op, bytes, dir)
  if (!r.ok) throw new SpaceError(r)
  try { return await fn() } finally { release(r.token) }
}
export function withReservationSync(op, bytes, fn, dir) {
  const r = reserve(op, bytes, dir)
  if (!r.ok) throw new SpaceError(r)
  try { return fn() } finally { release(r.token) }
}
