// Runs PRAGMA integrity_check on a backup file in a WORKER THREAD (Phase 0, 2026-12-03).
// integrity_check reads the whole ~1.9 GB file; on the main thread it froze the Hub for the
// whole check (about 2.5 minutes on Render at boot). Here the main thread stays free; the
// disk is still read, so this runs only from the nightly job, never from a page request.
import { parentPort, workerData } from 'worker_threads'
import Database from 'better-sqlite3'

let out
try {
  const bdb = new Database(workerData.path, { readonly: true, fileMustExist: true })
  try {
    const integ = bdb.prepare('PRAGMA integrity_check').get()
    const integrity = integ ? Object.values(integ)[0] : null
    let clients = null
    try { clients = bdb.prepare('SELECT COUNT(*) n FROM clients').get()?.n ?? null } catch {}
    out = { integrity, clients }
  } finally { bdb.close() }
} catch (e) { out = { error: e.message } }
parentPort.postMessage(out)
