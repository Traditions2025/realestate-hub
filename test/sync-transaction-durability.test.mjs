// BACKGROUND SYNC CANNOT ROLL BACK UNRELATED INBOUND MESSAGES (owner checklist, P0-1)
//
// The defect: beginBulk() opened ONE transaction on the single shared SQLite connection,
// and four sync jobs then awaited page after page of Sierra / FUB API calls before
// endBulk() committed it. Every write made by ANY other code path during those awaits -
// an inbound text, an inbound email, an agent's edit - ran inside that open transaction.
// When the process died mid-sync (production restarts every 15-30 minutes), SQLite rolled
// the whole thing back on the next open and those unrelated writes vanished silently.
//
// This test reproduces exactly that, end to end, in a child process:
//   1. start the real sync job, with the network faked so page 2 never answers;
//   2. while the job is suspended at that await, deliver an inbound text through the real
//      POST /api/inbox/twilio-inbound route;
//   3. kill the child abruptly (no COMMIT, no exit handlers - same as an instance kill);
//   4. reopen the database file in this process and look for the text.
// Then it resumes the same sync in a fresh process and checks the recovery: no duplicate
// rows, and no network call to anything but the faked Sierra/FUB endpoints.
//
// Nothing here can reach a real API: the child replaces fetch and refuses every host it
// does not fake. The database is a fresh file in a temp dir created by this test.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

const CHILD = fileURLToPath(new URL('./helpers/sync-crash-child.mjs', import.meta.url))
const INBOUND_ID = 'twilio_SMdurability0001'

// The child gets this process's environment minus anything that looks like a credential,
// so even a code path that ignored the fake fetch could not authenticate anywhere.
function childEnv(dbDir) {
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|PASS|SID|AUTH|DATABASE_URL/i.test(k)) continue
    env[k] = v
  }
  env.DB_DIR = dbDir
  env.FUB_API_KEY = 'fake-key-for-tests'   // fubConfigured() must be true; fetch is faked
  env.SIERRA_API_KEY = 'fake-key-for-tests' // Release 2 removed the built-in fallback key
  return env
}

function runChild(dbDir, job, mode, { killOnReady = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD, job, mode], { env: childEnv(dbDir), stdio: ['ignore', 'pipe', 'pipe'] })
    let out = '', err = '', ready = null, result = null
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`child timed out (${job} ${mode})\n${out}\n${err}`)) }, 60_000)
    child.stdout.on('data', (d) => {
      out += d
      for (const line of out.split(/\r?\n/)) {
        if (!ready && line.startsWith('READY ')) {
          ready = line
          // Abrupt death mid-sync: TerminateProcess on Windows, SIGKILL elsewhere.
          if (killOnReady) child.kill('SIGKILL')
        }
        if (!result && line.startsWith('RESULT ')) result = JSON.parse(line.slice(7))
      }
    })
    child.stderr.on('data', (d) => { err += d })
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, ready, result, out, err }) })
  })
}

for (const job of ['sierra-incremental', 'watch-sweep', 'sierra-sync-since', 'fub-activity']) {
  test(`${job}: an inbound text that arrives mid-sync survives a crash, and the resumed sync is clean`, { timeout: 120_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hub-durability-'))
    const dbFile = join(dir, 'realestate-hub.db')

    const crash = await runChild(dir, job, 'crash', { killOnReady: true })
    assert.ok(crash.ready, `child reached the mid-sync point\n${crash.out}\n${crash.err}`)
    // The webhook did store it, from the child's point of view.
    assert.match(crash.ready, /inboundVisibleInChild=1/, crash.ready)

    // Reopen the file exactly as the next boot would (this is what rolls back a hot journal).
    const hotJournal = existsSync(dbFile + '-journal')
    const raw = new Database(dbFile)
    const inbound = raw.prepare('SELECT COUNT(*) n FROM communications WHERE external_id = ?').get(INBOUND_ID).n
    const page1 = job === 'fub-activity'
      ? raw.prepare("SELECT COUNT(*) n FROM fub_activity WHERE fub_event_id IN (210,209,208,207,206)").get().n
      : raw.prepare("SELECT COUNT(*) n FROM clients WHERE sierra_lead_id IN ('910001','910002')").get().n
    raw.close()
    console.log(`[${job}] child at mid-sync: ${crash.ready} | after kill: hotJournal=${hotJournal} inboundRows=${inbound} page1Rows=${page1}`)
    assert.equal(inbound, 1, `the inbound text was rolled back by the sync transaction - it is gone (${crash.ready}, hotJournal=${hotJournal})`)
    assert.equal(hotJournal, false, 'the killed process left an uncommitted transaction behind (hot journal)')
    // No transaction may be open while the job waits on the network.
    assert.match(crash.ready, /inTransaction=false/, `a transaction was held open across the network await: ${crash.ready}`)
    assert.equal(page1, job === 'fub-activity' ? 5 : 2, 'page 1 of the sync was committed before page 2 was requested')
    // The beginBulk() shim's leak guard would ALSO keep the inbound text (it commits an
    // open batch at the end of the turn), which would let a job that still wraps its
    // pages in beginBulk pass the checks above. The job must not rely on it: the guard's
    // warning may never appear.
    const LEAK = /beginBulk\(\) batch still open/
    assert.doesNotMatch(crash.err, LEAK, `${job} still holds a beginBulk() batch across an await (leak guard fired)`)

    // Resume in a fresh process: every page answers this time.
    const resume = await runChild(dir, job, 'resume')
    assert.equal(resume.code, 0, `resumed sync exited cleanly\n${resume.out}\n${resume.err}`)
    assert.ok(resume.result, resume.out)
    assert.equal(resume.result.inTransaction, false, 'no transaction is left open after the sync')
    assert.doesNotMatch(resume.err, LEAK, `${job} still holds a beginBulk() batch across an await (leak guard fired)`)
    // Nothing was sent: every request was a read, and none went to a messaging provider.
    // (The incremental run also reads the FSBO master Google Sheet - a GET, refused by the
    // fake network like everything else that is not Sierra/FUB.)
    for (const call of resume.result.outbound) {
      assert.match(call, /^GET /, `a resumed sync made a non-GET request: ${call}`)
      assert.doesNotMatch(call, /twilio|sendgrid|slack|anthropic|openai|gmail|mailgun/i, `a resumed sync contacted a messaging provider: ${call}`)
    }

    const db2 = new Database(dbFile)
    try {
      assert.equal(db2.prepare('SELECT COUNT(*) n FROM communications WHERE external_id = ?').get(INBOUND_ID).n, 1, 'inbound text still there exactly once')
      assert.equal(db2.prepare("SELECT COUNT(*) n FROM communications WHERE direction = 'outgoing'").get().n, 0, 'the resumed sync sent nothing')
      // The fresh-lead AI hook fired at most once per lead across the crash AND the resume:
      // a lead committed before the crash is an UPDATE on resume, not a second "new lead".
      const hooks = db2.prepare("SELECT client_id, SUM(times_seen) n FROM ai_enrollment_log WHERE actor = 'fresh_event' GROUP BY client_id HAVING n > 1").all()
      assert.deepEqual(hooks, [], 'the new-lead AI hook fired twice for the same lead')
      if (job !== 'fub-activity') {
        const fired = db2.prepare("SELECT COUNT(DISTINCT client_id) n FROM ai_enrollment_log WHERE actor = 'fresh_event'").get().n
        assert.equal(fired, 3, 'the hook was really exercised: once for each of the 3 new leads')
      }
      if (job === 'fub-activity') {
        const dups = db2.prepare('SELECT fub_event_id, COUNT(*) n FROM fub_activity GROUP BY fub_event_id HAVING n > 1').all()
        assert.deepEqual(dups, [], 'no duplicate activity rows after resume')
        const ids = db2.prepare('SELECT fub_event_id FROM fub_activity ORDER BY fub_event_id').all().map(r => Number(r.fub_event_id))
        assert.deepEqual(ids, [201, 202, 203, 204, 205, 206, 207, 208, 209, 210], 'every event above the old cursor is stored once, none at/below it')
        const cursor = db2.prepare("SELECT value FROM app_settings WHERE key = 'fub_last_event_id'").get()?.value
        assert.equal(Number(cursor), 210, 'cursor advanced to the newest event only once everything below it was committed')
      } else {
        const dups = db2.prepare('SELECT sierra_lead_id, COUNT(*) n FROM clients WHERE sierra_lead_id IS NOT NULL GROUP BY sierra_lead_id HAVING n > 1').all()
        assert.deepEqual(dups, [], 'no duplicate clients after resume')
        const got = db2.prepare("SELECT sierra_lead_id FROM clients WHERE sierra_lead_id IN ('910001','910002','910003') ORDER BY sierra_lead_id").all().map(r => r.sierra_lead_id)
        assert.deepEqual(got, ['910001', '910002', '910003'], 'every lead from both pages is present once')
      }
    } finally { db2.close() }
  })
}
