// Single source of truth for where the database lives (2026-12-03).
//
// Three modules used to compute this independently (database.js, backup.js,
// gdrive-backup.js), each as `process.env.DB_DIR || <repo root>`. In production
// that is fine: Render sets DB_DIR=/data and they all agree.
//
// Under `node --test` it was dangerous. 112 of 133 test files never set DB_DIR,
// so they fell back to the repo root, which on a developer machine holds the
// real client database. A plain `npm test` wrote fixture rows into 48,366 real
// client records and left them there (measured: calendar_events 663 -> 669 from
// two test files). Every file also shared that one SQLite file, which in
// journal_mode=DELETE is why the suite was flaky (SQLITE_BUSY, a different
// failure set on every run).
//
// Under the test runner (which sets NODE_TEST_CONTEXT in each test file's own
// process) this now:
//   - gives every test file a fresh private database in a temp dir, unless the
//     test chose its own DB_DIR, and publishes it via process.env.DB_DIR so the
//     modules that read the env var directly (uploads, social uploads) agree;
//   - refuses outright to use the repo root, or any existing database large
//     enough to be real data, so a test can never be pointed at client records.
//
// Outside the test runner the result is byte-for-byte the old expression.
import { mkdtempSync, existsSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { fileURLToPath } from 'url'
import { dirname, join, resolve } from 'path'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const UNDER_TEST = !!process.env.NODE_TEST_CONTEXT

// A real Hub database is tens to thousands of MB. Test fixtures are KB.
const MAX_TEST_DB_BYTES = 20 * 1024 * 1024

const samePath = (a, b) => {
  const norm = p => resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32'
    ? norm(a).toLowerCase() === norm(b).toLowerCase()
    : norm(a) === norm(b)
}

function resolveDbDir() {
  if (!UNDER_TEST) return process.env.DB_DIR || REPO_ROOT

  let dir = process.env.DB_DIR
  if (!dir) {
    dir = mkdtempSync(join(tmpdir(), 'hub-test-'))
    process.env.DB_DIR = dir
  }
  if (samePath(dir, REPO_ROOT)) {
    throw new Error(`[db-dir] Refusing to run a test against the repo root (${REPO_ROOT}). ` +
      'That directory can hold the real client database. Leave DB_DIR unset to get a private temp database.')
  }
  const file = join(dir, 'realestate-hub.db')
  if (existsSync(file) && statSync(file).size > MAX_TEST_DB_BYTES) {
    throw new Error(`[db-dir] Refusing to run a test against ${file} ` +
      `(${Math.round(statSync(file).size / 1048576)} MB). A database that size is real data, ` +
      'and tests must never read or write client records. Use a fixture or leave DB_DIR unset.')
  }
  return dir
}

export const DB_DIR = resolveDbDir()
