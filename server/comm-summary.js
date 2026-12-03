// Per-lead message summary (Release 1.3, 2026-12-03).
//
// WHY: eight smart lists (and two Dashboard counts) ask questions like "has this lead ever
// replied by text?" or "when did we last email them?". Answering that from the messages table
// means reading each lead's messages out of a ~1 GB table: about 13 s on Render for one list,
// during which the whole Hub waits. This table keeps the answers ready: ONE small row per lead
// with the counts and latest dates those lists need, so a list reads a few MB instead.
//
// HOW IT STAYS CORRECT
//   - New message: a trigger folds it into the lead's row (all 23 places that save messages
//     are covered, because the trigger lives in the database, not in the code paths).
//   - Message moved to another lead, re-dated, re-channelled or deleted: a trigger marks the
//     lead(s) stale; the background job recomputes stale leads from their own messages.
//   - First fill: every message that existed when the triggers were created (id <= target) is
//     folded in by the background job, in small id-range chunks with pauses, so the Hub never
//     stalls. Messages after that are counted by the trigger, so nothing is counted twice.
//     Each chunk and its progress marker are saved together (one savepoint).
//   - Until the fill is complete, commSummaryReady() is false and the smart lists keep using
//     the messages table exactly as before.
//
// UNDO: DROP TRIGGER trg_comm_summary_ins; DROP TRIGGER trg_comm_summary_upd;
//       DROP TRIGGER trg_comm_summary_del; DROP TABLE comm_summary; and delete the three
//       comm_summary_* rows from app_settings. Nothing else reads or writes this table.
//       Totals (1.4): DROP TRIGGER trg_comm_totals_ins / _upd / _del; DROP TABLE comm_totals;
//       delete the comm_totals_* rows from app_settings.

const COLS = `text_in_n, text_out_n, email_in_n, email_out_n,
  last_text_in, last_text_out, last_email_in, last_email_out, last_in_any`

// The aggregate for a set of message rows (used by the first fill and the stale recompute).
const AGG = `
    SUM(channel='text' AND direction='incoming'), SUM(channel='text' AND direction='outgoing'),
    SUM(channel='email' AND direction='incoming'), SUM(channel='email' AND direction='outgoing'),
    MAX(CASE WHEN channel='text' AND direction='incoming' THEN occurred_at END),
    MAX(CASE WHEN channel='text' AND direction='outgoing' THEN occurred_at END),
    MAX(CASE WHEN channel='email' AND direction='incoming' THEN occurred_at END),
    MAX(CASE WHEN channel='email' AND direction='outgoing' THEN occurred_at END),
    MAX(CASE WHEN direction='incoming' THEN occurred_at END)`

// Merge a new partial row into an existing one: counts add up, dates keep the latest.
const MERGE = `
    text_in_n = text_in_n + excluded.text_in_n, text_out_n = text_out_n + excluded.text_out_n,
    email_in_n = email_in_n + excluded.email_in_n, email_out_n = email_out_n + excluded.email_out_n,
    last_text_in = CASE WHEN excluded.last_text_in > COALESCE(last_text_in,'') THEN excluded.last_text_in ELSE last_text_in END,
    last_text_out = CASE WHEN excluded.last_text_out > COALESCE(last_text_out,'') THEN excluded.last_text_out ELSE last_text_out END,
    last_email_in = CASE WHEN excluded.last_email_in > COALESCE(last_email_in,'') THEN excluded.last_email_in ELSE last_email_in END,
    last_email_out = CASE WHEN excluded.last_email_out > COALESCE(last_email_out,'') THEN excluded.last_email_out ELSE last_email_out END,
    last_in_any = CASE WHEN excluded.last_in_any > COALESCE(last_in_any,'') THEN excluded.last_in_any ELSE last_in_any END`

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS comm_summary (
    client_id INTEGER PRIMARY KEY,
    text_in_n INTEGER NOT NULL DEFAULT 0, text_out_n INTEGER NOT NULL DEFAULT 0,
    email_in_n INTEGER NOT NULL DEFAULT 0, email_out_n INTEGER NOT NULL DEFAULT 0,
    last_text_in TEXT, last_text_out TEXT, last_email_in TEXT, last_email_out TEXT, last_in_any TEXT,
    stale INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS idx_comm_summary_stale ON comm_summary(client_id) WHERE stale = 1`,
  `CREATE TRIGGER IF NOT EXISTS trg_comm_summary_ins AFTER INSERT ON communications
   WHEN NEW.client_id IS NOT NULL
   BEGIN
     INSERT INTO comm_summary (client_id, ${COLS})
     VALUES (NEW.client_id,
       NEW.channel='text' AND NEW.direction='incoming', NEW.channel='text' AND NEW.direction='outgoing',
       NEW.channel='email' AND NEW.direction='incoming', NEW.channel='email' AND NEW.direction='outgoing',
       CASE WHEN NEW.channel='text' AND NEW.direction='incoming' THEN NEW.occurred_at END,
       CASE WHEN NEW.channel='text' AND NEW.direction='outgoing' THEN NEW.occurred_at END,
       CASE WHEN NEW.channel='email' AND NEW.direction='incoming' THEN NEW.occurred_at END,
       CASE WHEN NEW.channel='email' AND NEW.direction='outgoing' THEN NEW.occurred_at END,
       CASE WHEN NEW.direction='incoming' THEN NEW.occurred_at END)
     ON CONFLICT(client_id) DO UPDATE SET ${MERGE};
   END`,
  // Any change to who/what/when of a message: recompute both leads from scratch later.
  `CREATE TRIGGER IF NOT EXISTS trg_comm_summary_upd AFTER UPDATE OF client_id, channel, direction, occurred_at ON communications
   BEGIN
     UPDATE comm_summary SET stale = 1 WHERE client_id IN (OLD.client_id, NEW.client_id);
     INSERT OR IGNORE INTO comm_summary (client_id, stale) SELECT NEW.client_id, 1 WHERE NEW.client_id IS NOT NULL;
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_comm_summary_del AFTER DELETE ON communications
   WHEN OLD.client_id IS NOT NULL
   BEGIN
     UPDATE comm_summary SET stale = 1 WHERE client_id = OLD.client_id;
   END`,
]

// ---- Message totals by channel and direction (Release 1.4) ----
// The Dashboard shows lifetime counts ("emails sent", "texts received", "calls made"). Counting
// them meant reading every message (~120-220 ms per count on the backup copy, ~10x on Render).
// comm_totals keeps one row per (channel, direction) with the running count. Triggers add and
// subtract as messages are saved, re-typed or deleted. A paced first fill counts the messages
// that existed when the triggers were created (id <= comm_totals_target); a delete or re-type of
// a message the fill has not reached yet is left to the fill (the WHEN clauses), so nothing is
// counted twice or subtracted without having been added.
// Deliberately NOT an index on (channel, direction, occurred_at): SQLite can use such an index to
// find "this lead's latest text" by walking back through ALL texts, once per lead, which is the
// pattern that froze the Hub on 2-3 Dec. A counter table cannot change any query plan.
const COUNTED = (row) => `(${row}.id > (SELECT CAST(value AS INTEGER) FROM app_settings WHERE key = 'comm_totals_target')
       OR ${row}.id <= (SELECT CAST(value AS INTEGER) FROM app_settings WHERE key = 'comm_totals_hwm'))`
const SCHEMA_TOTALS = [
  `CREATE TABLE IF NOT EXISTS comm_totals (
    channel TEXT NOT NULL, direction TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (channel, direction)) WITHOUT ROWID`,
  `CREATE TRIGGER IF NOT EXISTS trg_comm_totals_ins AFTER INSERT ON communications
   BEGIN
     INSERT INTO comm_totals (channel, direction, n) VALUES (COALESCE(NEW.channel,''), COALESCE(NEW.direction,''), 1)
     ON CONFLICT(channel, direction) DO UPDATE SET n = n + 1;
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_comm_totals_del AFTER DELETE ON communications
   WHEN ${COUNTED('OLD')}
   BEGIN
     UPDATE comm_totals SET n = n - 1 WHERE channel = COALESCE(OLD.channel,'') AND direction = COALESCE(OLD.direction,'');
   END`,
  `CREATE TRIGGER IF NOT EXISTS trg_comm_totals_upd AFTER UPDATE OF channel, direction ON communications
   WHEN (COALESCE(OLD.channel,'') <> COALESCE(NEW.channel,'') OR COALESCE(OLD.direction,'') <> COALESCE(NEW.direction,''))
     AND ${COUNTED('OLD')}
   BEGIN
     UPDATE comm_totals SET n = n - 1 WHERE channel = COALESCE(OLD.channel,'') AND direction = COALESCE(OLD.direction,'');
     INSERT INTO comm_totals (channel, direction, n) VALUES (COALESCE(NEW.channel,''), COALESCE(NEW.direction,''), 1)
     ON CONFLICT(channel, direction) DO UPDATE SET n = n + 1;
   END`,
]
let _totalsReady = false
export const commTotalsReady = () => _totalsReady
export const _setCommTotalsReadyForTest = (v) => { _totalsReady = !!v }
// Lifetime count of messages with this channel and direction, or null until the first fill is done.
export function commTotal(api, channel, direction) {
  if (!_totalsReady) return null
  const r = api.get('SELECT n FROM comm_totals WHERE channel = ? AND direction = ?', [channel, direction])
  return r ? r.n : 0
}

let _ready = false
export const commSummaryReady = () => _ready
// Tests only: exercise both the message-table and the summary versions of the smart lists.
export const _setCommSummaryReadyForTest = (v) => { _ready = !!v }

// Called from initDb (synchronous, before the server accepts any request, so no message can be
// saved between creating the triggers and recording the fill target).
// api = { run, get, getSetting, setSetting } from database.js.
export function setupCommSummary(api) {
  const existed = !!api.get("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='comm_summary'")
  for (const sql of SCHEMA) api.run(sql)
  if (!existed || api.getSetting('comm_summary_target') == null) {
    const maxId = api.get('SELECT COALESCE(MAX(id), 0) m FROM communications').m
    api.run('DELETE FROM comm_summary')
    api.setSetting('comm_summary_target', String(maxId))
    api.setSetting('comm_summary_hwm', '0')
    api.setSetting('comm_summary_ready', maxId ? '0' : '1')
    console.log(`[comm-summary] created; first fill will cover messages up to id ${maxId}`)
  }
  _ready = api.getSetting('comm_summary_ready') === '1'

  const totalsExisted = !!api.get("SELECT 1 x FROM sqlite_master WHERE type='table' AND name='comm_totals'")
  for (const sql of SCHEMA_TOTALS) api.run(sql)
  if (!totalsExisted || api.getSetting('comm_totals_target') == null) {
    const maxId = api.get('SELECT COALESCE(MAX(id), 0) m FROM communications').m
    api.run('DELETE FROM comm_totals')
    api.setSetting('comm_totals_target', String(maxId))
    api.setSetting('comm_totals_hwm', '0')
    api.setSetting('comm_totals_ready', maxId ? '0' : '1')
    console.log(`[comm-summary] totals created; first fill will cover messages up to id ${maxId}`)
  }
  _totalsReady = api.getSetting('comm_totals_ready') === '1'
  return { ready: _ready, totalsReady: _totalsReady }
}

// One step of the totals' first fill (channel and direction are the 2nd and 3rd columns of a
// message, before its body, so this reads little). Returns { done, hwm, target }.
export function fillTotalsStep(api, chunk = 5000) {
  const target = Number(api.getSetting('comm_totals_target', '0'))
  const hwm = Number(api.getSetting('comm_totals_hwm', '0'))
  if (hwm >= target) {
    if (!_totalsReady) { api.setSetting('comm_totals_ready', '1'); _totalsReady = true; console.log('[comm-summary] totals first fill complete; Dashboard totals now read them') }
    return { done: true, hwm, target }
  }
  const to = Math.min(hwm + chunk, target)
  api.run('SAVEPOINT comm_totals_fill')
  try {
    api.run(`INSERT INTO comm_totals (channel, direction, n)
      SELECT COALESCE(channel,''), COALESCE(direction,''), COUNT(*) FROM communications WHERE id > ? AND id <= ? GROUP BY 1, 2
      ON CONFLICT(channel, direction) DO UPDATE SET n = n + excluded.n`, [hwm, to])
    api.setSetting('comm_totals_hwm', String(to))
    api.run('RELEASE comm_totals_fill')
  } catch (e) {
    try { api.run('ROLLBACK TO comm_totals_fill'); api.run('RELEASE comm_totals_fill') } catch {}
    throw e
  }
  return { done: false, hwm: to, target }
}

const FILL_CHUNK = 1000       // message ids per step (~7 MB of message rows on average)
const RECOMPUTE_BATCH = 25    // stale leads per step

// One step of the first fill. Returns { done, hwm, target }.
export function fillStep(api, chunk = FILL_CHUNK) {
  const target = Number(api.getSetting('comm_summary_target', '0'))
  const hwm = Number(api.getSetting('comm_summary_hwm', '0'))
  if (hwm >= target) {
    if (!_ready) { api.setSetting('comm_summary_ready', '1'); _ready = true; console.log('[comm-summary] first fill complete; smart lists now read the summary') }
    return { done: true, hwm, target }
  }
  const to = Math.min(hwm + chunk, target)
  api.run('SAVEPOINT comm_summary_fill')
  try {
    api.run(`INSERT INTO comm_summary (client_id, ${COLS})
      SELECT client_id, ${AGG}
      FROM communications WHERE id > ? AND id <= ? AND client_id IS NOT NULL GROUP BY client_id
      ON CONFLICT(client_id) DO UPDATE SET ${MERGE}`, [hwm, to])
    api.setSetting('comm_summary_hwm', String(to))
    api.run('RELEASE comm_summary_fill')
  } catch (e) {
    try { api.run('ROLLBACK TO comm_summary_fill'); api.run('RELEASE comm_summary_fill') } catch {}
    throw e
  }
  return { done: false, hwm: to, target }
}

// Recompute up to `batch` stale leads from their own messages. Only after the first fill:
// before it, a full recompute would also count messages the fill has not reached yet, and
// the fill would then add them a second time.
export function recomputeStale(api, batch = RECOMPUTE_BATCH) {
  if (!_ready) return 0
  const ids = api.all('SELECT client_id FROM comm_summary WHERE stale = 1 LIMIT ?', [batch]).map(r => r.client_id)
  for (const id of ids) {
    api.run('SAVEPOINT comm_summary_fix')
    try {
      api.run('DELETE FROM comm_summary WHERE client_id = ?', [id])
      api.run(`INSERT INTO comm_summary (client_id, ${COLS})
        SELECT client_id, ${AGG} FROM communications WHERE client_id = ? GROUP BY client_id`, [id])
      api.run('RELEASE comm_summary_fix')
    } catch (e) {
      try { api.run('ROLLBACK TO comm_summary_fix'); api.run('RELEASE comm_summary_fix') } catch {}
      console.error(`[comm-summary] recompute of lead ${id} failed: ${e.message}`)
    }
  }
  return ids.length
}

// Background job, started once the server is up. One small step every few seconds; the
// timer is unref'd so it never keeps the process alive.
let _timer = null
export function startCommSummaryJob(api, everyMs = 3000) {
  if (_timer) return
  let steps = 0
  _timer = setInterval(() => {
    try {
      if (!_totalsReady) fillTotalsStep(api)
      if (!_ready) {
        const r = fillStep(api)
        if (!r.done && ++steps % 25 === 0) console.log(`[comm-summary] first fill: ${r.hwm} of ${r.target} message ids`)
      } else {
        recomputeStale(api)
      }
    } catch (e) { console.error(`[comm-summary] step failed (will retry): ${e.message}`) }
  }, everyMs)
  _timer.unref?.()
}
