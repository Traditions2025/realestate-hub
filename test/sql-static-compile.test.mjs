// EVERY STATIC SQL STATEMENT IN server/ MUST COMPILE (2026-12-02)
//
// The Dashboard said "No appointments scheduled today" every day while calendar events
// synced fine. The query was `ORDER BY COALESCE(start_time, "99:99")`. better-sqlite3 is
// built with SQLITE_DQS=0, so a double-quoted string is an IDENTIFIER, SQLite threw
// `no such column`, and the route's safe() wrapper turned the error into an empty list.
// Nothing tested the statement, and no reviewer reads "99:99" as a column name.
//
// This test finds every SQL string literal passed to .all / .get / .run / .prepare /
// .exec anywhere under server/ (parsed with @babel/parser, so comments and strings that are
// not call arguments are never mistaken for SQL), and asks SQLite to PREPARE each one
// against a freshly initialised schema. Preparing compiles the statement (tables, columns,
// functions, syntax, quoting) without running it. That one check catches the whole class.
//
// What it covers, honestly:
//  - string literals and template literals with no ${...};
//  - template literals inside `for (const [col, type] of [['a','TEXT'], ...])` loops,
//    expanded once per literal row (the add-column migrations), because every value
//    substituted is a literal written in the source;
//  - nothing else. Any other ${...} is SKIPPED (its shape depends on runtime values), and
//    the skip count is printed so the coverage figure is never overstated.
// Schema: initDb() first, then every static CREATE TABLE / INDEX / ALTER ... ADD COLUMN
// found in server/ is applied to a fixpoint, because many modules create their own tables
// lazily (ai-never-contact.js, call-intelligence.js, ...). Those DDL statements are
// themselves checked in the main pass.
//
// Statements that are broken in files this stream does not own are listed in
// KNOWN_BROKEN and reported as `todo` (visible in the output, not failing the suite) so
// the owning stream can fix them. Any NEW broken statement fails.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { initDb } from '../server/database.js'
import { DB_DIR } from '../server/db-dir.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(join(ROOT, 'package.json'))
const { parse } = require('@babel/parser')   // present via @vitejs/plugin-react -> @babel/core
const Database = require('better-sqlite3')

await initDb()
const conn = new Database(join(DB_DIR, 'realestate-hub.db'))

// Broken statements in files outside stream 5's ownership, identified by FILE + the
// statement's own text (whitespace-normalised), never by line number, so edits elsewhere
// in those files cannot turn a todo into a failure. Changing the statement itself makes it
// a new entry: fixed, it passes; still broken, it fails and has to be looked at again.
// Each one is wrapped in try/catch (or safe()) at its call site, so today it fails silently.
const KNOWN_BROKEN = [
  // transactions has property_status, not status: the ACTIVE_TRANSACTION exclusion never fires.
  ['server/ai-enrollment.js', "SELECT id FROM transactions WHERE client_id=? AND COALESCE(status,'') NOT IN ('closed','cancelled','canceled','terminated','archived') LIMIT 1", 'no such column: status'],
  ['server/fsbo-followup.js', "SELECT id FROM transactions WHERE client_id=? AND COALESCE(status,'') NOT IN ('closed','cancelled','canceled','terminated','archived') LIMIT 1", 'no such column: status'],
  // team_agents has no email column: team addresses are never added to the internal set.
  ['server/followup-coverage.js', "SELECT email FROM team_agents WHERE email IS NOT NULL AND email != ''", 'no such column: email'],
  // tasks has no notes column (it has description / notes_log): the task is never created.
  ['server/fsbo-offmarket.js', 'INSERT INTO tasks (title, notes, status, priority, client_id, due_date, created_at) VALUES (?,?,?,?,?,?,?)', 'table tasks has no column named notes'],
  // drip_enrollments has entered_at, not enrolled_at: the hand-off enrolment never happens.
  ['server/home-value-sms.js', 'INSERT INTO drip_enrollments (client_id, drip_id, status, current_step, source, enrolled_at, updated_at) VALUES (?,?,?,?,?,?,?)', 'table drip_enrollments has no column named enrolled_at'],
  // ai_scheduled_actions has execute_at, not scheduled_for: the debug view's list is always [].
  ['server/index.js', 'SELECT id, action_type, state, scheduled_for, created_at, reason, error FROM ai_scheduled_actions WHERE client_id=? ORDER BY id', 'no such column: scheduled_for'],
]
const norm = (sql) => sql.replace(/\s+/g, ' ').trim()
const brokenKey = (file, sql) => `${file} :: ${norm(sql)}`
const KNOWN = new Map(KNOWN_BROKEN.map(([file, sql, err]) => [brokenKey(file, sql), err]))
// The extractor found 2,302 statements on 2026-12-03. A floor close to that catches a silent
// drop in coverage (a parser change, a renamed method) while leaving room for other streams
// to delete a few statements. Raise it when the count grows.
const MIN_STATEMENTS = 2250

const SQL_START = /^\s*(?:--[^\n]*\n\s*)*(SELECT|INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|PRAGMA|WITH|REPLACE|BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|ANALYZE|VACUUM|REINDEX|ATTACH|DETACH|EXPLAIN)\b/i
const METHODS = new Set(['all', 'get', 'run', 'prepare', 'exec'])

function serverFiles(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n)
    if (n === 'node_modules') continue
    if (statSync(p).isDirectory()) serverFiles(p, out)
    else if (/\.m?js$/.test(n)) out.push(p)
  }
  return out
}

// `for (const [a, b] of [['x','y'], ...])` or `for (const a of ['x', ...])` with only
// string/number literals: returns one { name: value } binding per row, else null.
function literalLoopRows(loop) {
  if (loop?.type !== 'ForOfStatement' || loop.left.type !== 'VariableDeclaration') return null
  const id = loop.left.declarations[0]?.id
  const names = id?.type === 'Identifier' ? [id.name]
    : id?.type === 'ArrayPattern' && id.elements.every(e => e?.type === 'Identifier') ? id.elements.map(e => e.name) : null
  if (!names || loop.right.type !== 'ArrayExpression') return null
  const lit = (n) => (n?.type === 'StringLiteral' || n?.type === 'NumericLiteral') ? String(n.value) : undefined
  const rows = []
  for (const el of loop.right.elements) {
    const vals = names.length === 1 && el?.type !== 'ArrayExpression' ? [lit(el)]
      : el?.type === 'ArrayExpression' ? el.elements.slice(0, names.length).map(lit) : null
    if (!vals || vals.length < names.length || vals.some(v => v === undefined)) return null
    rows.push(Object.fromEntries(names.map((n, i) => [n, vals[i]])))
  }
  return rows
}

let deadBlocks = 0
function extract() {
  const statements = []   // { at, sql }
  const skipped = []      // { at }
  for (const file of serverFiles(join(ROOT, 'server'))) {
    const rel = relative(ROOT, file).replace(/\\/g, '/')
    const ast = parse(readFileSync(file, 'utf8'), { sourceType: 'module', plugins: ['topLevelAwait'], errorRecovery: true })
    const loops = []
    const visit = (node) => {
      if (!node || typeof node.type !== 'string') return
      // `if (false) ...` is dead code kept for history (database.js, the disabled
      // transactions rebuild). Never runs, so it is not checked.
      if (node.type === 'IfStatement' && node.test.type === 'BooleanLiteral' && node.test.value === false) {
        deadBlocks++
        return visit(node.alternate)
      }
      const isLoop = node.type === 'ForOfStatement'
      if (isLoop) loops.push(node)
      if (node.type === 'CallExpression' && node.callee.type === 'MemberExpression' && !node.callee.computed
          && METHODS.has(node.callee.property.name)) {
        const a = node.arguments[0]
        const at = `${rel}:${a?.loc?.start.line}`
        if (a?.type === 'StringLiteral' && SQL_START.test(a.value)) statements.push({ at, sql: a.value })
        else if (a?.type === 'TemplateLiteral') {
          const parts = a.quasis.map(q => q.value.cooked)
          if (SQL_START.test(parts[0])) {
            if (!a.expressions.length) statements.push({ at, sql: parts[0] })
            else {
              // Expand only when every ${} is a plain identifier bound by an enclosing
              // literal-only for..of loop.
              const loop = [...loops].reverse().find(l => literalLoopRows(l))
              const rows = loop && literalLoopRows(loop)
              const names = a.expressions.map(e => e.type === 'Identifier' ? e.name : null)
              if (rows && names.every(n => n && n in rows[0])) {
                for (const r of rows) statements.push({ at, sql: parts.map((p, i) => p + (i < names.length ? r[names[i]] : '')).join('') })
              } else skipped.push({ at })
            }
          }
        }
      }
      for (const k of Object.keys(node)) {
        if (k === 'loc' || k === 'start' || k === 'end' || k === 'leadingComments' || k === 'trailingComments') continue
        const v = node[k]
        if (Array.isArray(v)) v.forEach(visit)
        else if (v && typeof v === 'object') visit(v)
      }
      if (isLoop) loops.pop()
    }
    visit(ast.program)
  }
  return { statements, skipped }
}

const { statements, skipped } = extract()
const isDdl = (s) => /^\s*(CREATE\s+(TABLE|INDEX|UNIQUE\s+INDEX|VIEW|TRIGGER)|ALTER\s+TABLE)\b/i.test(s)

// Apply every static DDL until nothing new succeeds (an index can depend on a table that
// another module creates; ADD COLUMN on an existing column simply fails and is ignored).
{
  const ddl = statements.filter(x => isDdl(x.sql))
  let failing = Infinity
  for (let pass = 0; pass < 10; pass++) {
    let f = 0
    for (const s of ddl) { try { conn.exec(s.sql) } catch { f++ } }
    if (f >= failing) break
    failing = f
  }
}

function compileError(sql) {
  try { conn.prepare(sql); return null } catch (e) {
    // ADD COLUMN on a column that now exists: the code wraps these in try/catch on purpose.
    if (/^\s*ALTER\s+TABLE\b[\s\S]*\bADD\s+(COLUMN\s+)?/i.test(sql) && /duplicate column name/i.test(e.message)) return null
    if (/more than one statement/i.test(e.message)) {
      // A multi-statement batch (run through exec(), may hold its own BEGIN/COMMIT):
      // execute it on a throwaway in-memory copy of the schema.
      const scratch = new Database(conn.serialize())
      try { scratch.exec(sql); return null } catch (e2) { return e2.message } finally { scratch.close() }
    }
    return e.message
  }
}

const results = statements.map(s => ({ ...s, err: compileError(s.sql) }))
const broken = results.filter(r => r.err)

test(`coverage: ${statements.length} static statements checked, ${skipped.length} interpolated ones skipped`, () => {
  console.log(`[sql-static-compile] checked ${statements.length} statements; skipped ${skipped.length} with runtime \${...} and ${deadBlocks} if (false) block(s); ${broken.length} do not compile`)
  assert.ok(statements.length >= MIN_STATEMENTS, `the extractor found ${statements.length} statements, below the floor of ${MIN_STATEMENTS}`)
})

test('the dashboard "99:99" double-quote bug is the kind of thing this catches', () => {
  assert.match(compileError('SELECT * FROM calendar_events ORDER BY COALESCE(start_time, "99:99")') || '', /no such column/)
  assert.equal(compileError("SELECT * FROM calendar_events ORDER BY COALESCE(start_time, '99:99')"), null)
})

test('every static SQL statement in server/ compiles (except the listed known-broken)', () => {
  const unexpected = broken.filter(r => !KNOWN.has(brokenKey(r.at.replace(/:\d+$/, ''), r.sql)))
  assert.deepEqual(unexpected.map(r => `${r.at}  ${r.err}  ::  ${norm(r.sql).slice(0, 160)}`), [])
})

for (const [file, sql, err] of KNOWN_BROKEN) {
  const r = broken.find(b => brokenKey(b.at.replace(/:\d+$/, ''), b.sql) === brokenKey(file, sql))
  test(`KNOWN BROKEN (owned by another stream) ${r ? r.at : file}: ${err}`, { todo: r ? `still broken: ${r.err}` : false }, () => {
    assert.ok(!r, `${file} still fails to compile: ${r && r.err}`)
  })
}
