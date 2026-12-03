// Tests must never touch the real client database (2026-12-03).
//
// Before db-dir.js, 112 of 133 test files fell back to the repo root, which on a
// developer machine holds the real client database, and `npm test` wrote fixture
// rows into it. These tests pin the guard in place. They run each scenario in a
// child process because DB_DIR is resolved once, at import.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const url = rel => pathToFileURL(join(ROOT, rel)).href

// Run `body` (ESM source) in a fresh node process with a controlled environment.
// underTest=false simulates production / `npm run dev`; true simulates a test file.
function run(body, { underTest = true, dbDir } = {}) {
  const env = { ...process.env }
  delete env.DB_DIR
  delete env.NODE_TEST_CONTEXT
  if (underTest) env.NODE_TEST_CONTEXT = 'child-v8'
  if (dbDir !== undefined) env.DB_DIR = dbDir
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', body], { env, encoding: 'utf8', timeout: 60000 })
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') }
}
const resolveDir = opts => run(
  `import(${JSON.stringify(url('server/db-dir.js'))}).then(m => console.log('DIR=' + m.DB_DIR), e => { console.log('ERR=' + e.message); process.exit(3) })`,
  opts)
const dirOf = out => (out.match(/DIR=(.*)/) || [])[1]?.trim()
const same = (a, b) => resolve(a).toLowerCase() === resolve(b).toLowerCase()

test('under the test runner, no DB_DIR gives a private temp database, never the repo root', () => {
  const a = resolveDir({ underTest: true })
  const b = resolveDir({ underTest: true })
  assert.equal(a.code, 0, a.out)
  const dirA = dirOf(a.out), dirB = dirOf(b.out)
  assert.ok(dirA && !same(dirA, ROOT), `expected a temp dir, got ${dirA}`)
  assert.ok(same(dirname(dirA), tmpdir()), `expected it under ${tmpdir()}, got ${dirA}`)
  assert.notEqual(dirA, dirB, 'two test files must not share one database file')
})

test('under the test runner, pointing DB_DIR at the repo root is refused', () => {
  const r = resolveDir({ underTest: true, dbDir: ROOT })
  assert.equal(r.code, 3, r.out)
  assert.match(r.out, /Refusing to run a test against the repo root/)
})

test('under the test runner, a database large enough to be real data is refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-bigdb-'))
  try {
    writeFileSync(join(dir, 'realestate-hub.db'), Buffer.alloc(21 * 1024 * 1024))
    const r = resolveDir({ underTest: true, dbDir: dir })
    assert.equal(r.code, 3, r.out)
    assert.match(r.out, /Refusing to run a test against .* \(21 MB\)/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('under the test runner, an explicit small fixture directory is respected', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-fixture-'))
  try {
    const r = resolveDir({ underTest: true, dbDir: dir })
    assert.equal(r.code, 0, r.out)
    assert.ok(same(dirOf(r.out), dir))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('outside the test runner, behaviour is unchanged: DB_DIR if set, else the repo root', () => {
  const prod = resolveDir({ underTest: false, dbDir: '/data' })
  assert.equal(prod.code, 0, prod.out)
  assert.equal(dirOf(prod.out), '/data', 'Render sets DB_DIR=/data; that must pass straight through')
  const local = resolveDir({ underTest: false })
  assert.equal(local.code, 0, local.out)
  assert.ok(same(dirOf(local.out), ROOT), `npm run dev must still use the repo root, got ${dirOf(local.out)}`)
})

test('initDb under the test runner creates its database in the temp dir, not the repo root, without the 40s mount wait', () => {
  const rootDb = join(ROOT, 'realestate-hub.db')
  const before = existsSync(rootDb) ? readFileSync(rootDb).length : null
  const t0 = Date.now()
  const r = run(
    `const m = await import(${JSON.stringify(url('server/database.js'))});
     await m.initDb();
     const d = await import(${JSON.stringify(url('server/db-dir.js'))});
     const fs = await import('node:fs'); const path = await import('node:path');
     console.log('DIR=' + d.DB_DIR);
     console.log('CREATED=' + fs.existsSync(path.join(d.DB_DIR, 'realestate-hub.db')));
     console.log('CLIENTS=' + m.default.get('SELECT COUNT(*) c FROM clients').c);
     process.exit(0)`,
    { underTest: true })
  const ms = Date.now() - t0
  assert.equal(r.code, 0, r.out.slice(-2000))
  assert.match(r.out, /CREATED=true/)
  assert.match(r.out, /CLIENTS=0/, 'a fresh test database must start empty, not carry client records')
  assert.ok(!same(dirOf(r.out), ROOT))
  const after = existsSync(rootDb) ? readFileSync(rootDb).length : null
  assert.equal(after, before, 'the repo-root database must be untouched')
  assert.doesNotMatch(r.out, /waiting for \/data to mount/, 'the Render disk-mount wait must not run under test')
  assert.ok(ms < 30000, `initDb took ${ms}ms under test; the 40s mount wait has crept back in`)
})

test('every module that reads the database file resolves its location from db-dir.js', () => {
  for (const rel of ['server/database.js', 'server/backup.js', 'server/gdrive-backup.js']) {
    const src = readFileSync(join(ROOT, rel), 'utf8')
    assert.match(src, /import \{ DB_DIR[^}]*\} from '\.\/db-dir\.js'/, `${rel} must import DB_DIR from db-dir.js`)
    assert.doesNotMatch(src, /const DB_DIR\s*=/, `${rel} must not compute its own DB_DIR`)
  }
})

test('a test process removes its own temp database directory when it exits', () => {
  const r = resolveDir({ underTest: true })
  assert.equal(r.code, 0, r.out)
  const dir = dirOf(r.out)
  assert.ok(dir && !existsSync(dir), `${dir} was left behind after the process exited`)
})

test('stale temp databases from earlier runs are swept; recent ones (possibly in use) are not', () => {
  const stale = mkdtempSync(join(tmpdir(), 'hub-test-sweepcheck-old-'))
  const fresh = mkdtempSync(join(tmpdir(), 'hub-test-sweepcheck-new-'))
  try {
    writeFileSync(join(stale, 'realestate-hub.db'), 'x')
    writeFileSync(join(fresh, 'realestate-hub.db'), 'x')
    const old = new Date(Date.now() - 7 * 60 * 60 * 1000)
    utimesSync(stale, old, old)
    const r = resolveDir({ underTest: true })      // importing db-dir under test runs the sweep
    assert.equal(r.code, 0, r.out)
    assert.ok(!existsSync(stale), 'a directory idle for 7 hours must be swept')
    assert.ok(existsSync(fresh), 'a directory from the last few hours may belong to a running test and must be kept')
  } finally {
    rmSync(stale, { recursive: true, force: true })
    rmSync(fresh, { recursive: true, force: true })
  }
})

test('the sweep never touches anything outside the hub-test- prefix', () => {
  const other = mkdtempSync(join(tmpdir(), 'not-hub-test-'))
  try {
    const old = new Date(Date.now() - 30 * 60 * 60 * 1000)
    utimesSync(other, old, old)
    const r = resolveDir({ underTest: true })
    assert.equal(r.code, 0, r.out)
    assert.ok(existsSync(other), 'an unrelated old temp directory must never be removed')
  } finally { rmSync(other, { recursive: true, force: true }) }
})
