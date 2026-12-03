// RELEASE GATE (ops, 2026-12-03). Run before every production release:
//
//   node scripts/release-gate.mjs --backup <path to a backup .db or .db.gz>
//
// 1. the full test suite (npm test) must pass with NO failures;
// 2. the production build must succeed;
// 3. the main pages are timed, and per-lead query plans checked, against a DISPOSABLE COPY of
//    the given backup (unpacked into a temp folder, deleted afterwards). The original backup file
//    is never opened for writing. See scripts/gate/backup-copy-check.mjs.
// Any failure: exit 1 and do not release. Without --backup, step 3 is reported as NOT RUN and the
// gate fails (pass --skip-backup only for a change that cannot affect queries, and say so).
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, createReadStream, createWriteStream, copyFileSync, existsSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const backup = args.includes('--backup') ? args[args.indexOf('--backup') + 1] : null
const skipBackup = args.includes('--skip-backup')
const results = []
const step = (name, fn) => { const t = Date.now(); const ok = fn(); results.push([name, ok, ((Date.now() - t) / 1000).toFixed(0) + ' s']); return ok }
const run = (cmd, cmdArgs, env = {}) => spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...env } }).status === 0

step('test suite (npm test)', () => run('npm', ['test']))
step('production build (vite build)', () => run('npx', ['vite', 'build']))

if (backup) {
  if (!existsSync(backup)) { console.error(`backup not found: ${backup}`); process.exit(2) }
  const dir = mkdtempSync(join(tmpdir(), 'hub-gate-'))
  const dest = join(dir, 'realestate-hub.db')
  try {
    console.log(`copying ${(statSync(backup).size / 1e9).toFixed(2)} GB backup into ${dir} ...`)
    if (backup.endsWith('.gz')) await pipeline(createReadStream(backup), createGunzip(), createWriteStream(dest))
    else copyFileSync(backup, dest)
    step('pages + query plans on a backup copy', () => run('node', ['scripts/gate/backup-copy-check.mjs'], { DB_DIR: dir }))
  } finally { rmSync(dir, { recursive: true, force: true }) }
} else {
  results.push(['pages + query plans on a backup copy', skipBackup ? 'SKIPPED (--skip-backup)' : false, 'NOT RUN: pass --backup <file>'])
}

console.log('\n=== RELEASE GATE ===')
for (const [name, ok, note] of results) console.log(`${ok === true ? 'PASS' : ok === false ? 'FAIL' : ok}  ${name}  (${note})`)
const pass = results.every(([, ok]) => ok === true || ok === 'SKIPPED (--skip-backup)')
console.log(pass ? 'GATE PASSED: OK to release' : 'GATE FAILED: do not release')
process.exit(pass ? 0 : 1)
