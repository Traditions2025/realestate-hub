// Runs PRAGMA integrity_check on a backup file in a SEPARATE PROCESS (Phase 0, 2026-12-03;
// a process rather than a worker thread after review S5: a timeout must really stop the check,
// and a crash in it must not take the Hub down). integrity_check reads the whole ~1.9 GB file;
// on the Hub's main thread it froze everything for the whole check. Started by backup.js with
// child_process.fork(thisFile, [path]); answers once over IPC and exits.
import Database from 'better-sqlite3'

const path = process.argv[2]
let out
try {
  const bdb = new Database(path, { readonly: true, fileMustExist: true })
  try {
    const integ = bdb.prepare('PRAGMA integrity_check').get()
    const integrity = integ ? Object.values(integ)[0] : null
    let clients = null
    try { clients = bdb.prepare('SELECT COUNT(*) n FROM clients').get()?.n ?? null } catch {}
    out = { integrity, clients }
  } finally { bdb.close() }
} catch (e) { out = { error: e.message } }
if (process.send) process.send(out, () => process.exit(0))
else { console.log(JSON.stringify(out)); process.exit(0) }
