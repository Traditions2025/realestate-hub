#!/usr/bin/env node
// =====================================================================================
// RECONCILE POSSIBLY-LOST INBOUND MESSAGES  (P0-1 follow-up)        *** NEEDS APPROVAL ***
//
// Status: PREPARED, NEVER RUN. Not executed by its author or by any test (only parsed
// with `node --check`). Running it against production data, or letting it call a
// provider API, needs the owner's approval.
//
// WHY. Until the P0-1 fix, four sync jobs held one SQLite transaction open across many
// awaited API calls. Every write made meanwhile by any other code path - an inbound
// text, an inbound email - joined that transaction, and an instance kill mid-sync rolled
// it back. Production restarted every 15-30 minutes, so some inbound messages may have
// been acknowledged to the provider (HTTP 200) and then silently discarded.
// Reproduced: test/sync-transaction-durability.test.mjs.
//
// WHAT IS AT RISK, BY CHANNEL (from reading the code, 2026-12-03):
//   - 1:1 texts (Twilio webhook /api/inbox/twilio-inbound, external_id 'twilio_<SM sid>'):
//     NO self-healing. Twilio's message log is the authoritative record. MAIN TARGET.
//     A lost "STOP" is a compliance problem: the opt-out write was rolled back with it.
//   - Group texts ('conv_<IM sid>'): resyncRecentGroupThreads() re-reads Twilio every
//     10 minutes, so losses inside its look-back were probably healed. Spot-check only.
//   - Emails polled from Gmail ('gmail_<Message-ID>'): the poll cursor lives in
//     app_settings.inbox_mailboxes and was rolled back WITH the row, so the next poll
//     re-imported the message. Expected self-healed (side effect: a duplicate alert
//     email). Spot-check only.
//   - Emails via SendGrid Inbound Parse ('sg_<Message-ID>'): SendGrid keeps NO inbound
//     history, so there is no provider record to reconcile against. Known gap.
//   - Inbound calls / voicemails ('twiliocall_<sid>'): Twilio's Calls log is
//     authoritative. Not implemented: confirm the inbound call path's external_id
//     convention first (conference.js uses the PARENT call sid).
//
// SCOPE GAP - OUTBOUND (found in review, NOT handled by this script's current mode).
// The same rollback also discarded the RECORD of outbound messages sent during the
// window: the text or email really went out (Twilio/SendGrid accepted it), but the
// communications row, the drip/campaign step advance, the AI action's "done" state and
// any dedup key written with it were rolled back. Consequences: the lead's history is
// missing a message we sent, and a drip step / AI action / scheduled text could have
// been sent AGAIN on the next tick because nothing recorded that it had gone. A second
// mode ("--outbound", NOT implemented) would detect this read-only:
//   1. List Twilio OUTBOUND messages From the Hub number(s) for the range (GET only).
//   2. For each SM sid with no communications row 'twilio_<sid>': report it as an
//      unrecorded send (who, when, body).
//   3. Group unrecorded + recorded sends by (recipient, normalized body) within a few
//      hours: two sends of the same body to the same person, one of them unrecorded,
//      is a probable duplicate caused by the rollback. Report those for a person to
//      review (an apology or nothing); never send anything automatically.
//   4. Email: SendGrid's Email Activity API (read-only, if the plan includes it) lists
//      sends by recipient/subject; compare against email_log the same way.
//   Restoring outbound history rows would follow the same patch-file workflow below.
//
// WHEN. The exposure exists from the day the sync jobs began wrapping their pages in
// beginBulk() (scheduler.js comment: 2026-07-07) until the fix is deployed. Restart
// times come from Render's event log, supplied by the operator as --windows (this
// script never contacts Render). A gap is reported whether or not it falls in a known
// window; the window only annotates it.
//
// HOW (dry-run by default; this script NEVER writes to any database):
//   1. Without --call-providers: print the plan and stop. No network, nothing written.
//   2. With --call-providers: list Twilio inbound messages for [--from, --to] inclusive
//      (HTTP GET only; at most 5 retries on 429, honouring Retry-After).
//   3. Look each one up in a COPY of the database, opened READ-ONLY: present as
//      'twilio_<sid>'; or present as the group copy (same sender, same body, within 2
//      minutes, stored by /conversations-webhook). Anything else is a gap. A gap from a
//      number that is a group participant is still reported (flagged), never hidden.
//   4. Write the gap report (JSON) to --out. Message content is client data: the report
//      is sensitive, stdout carries counts only, and an existing file is never
//      overwritten.
//   5. With --apply --approved-by=<name>: ALSO write --patch, a SQL file of
//      INSERT OR IGNORE statements (one per gap, plus an activity_log audit row each)
//      for a person to review and apply in a maintenance window with the app stopped:
//        sqlite3 /data/realestate-hub.db < reconcile-patch.sql
//      Rows use the external_id, client match and thread key the live webhook would
//      have used, so later webhooks and re-runs dedupe against them. Deliberately NO
//      side effects: no AI reply, no campaign handlers, no notification, no opt-out
//      change. Anything a person must act on (a STOP, a START) is in `needs_human`.
//
// USAGE (operator, after approval):
//   node scripts/reconcile-inbound.mjs --db <COPY of realestate-hub.db> \
//        --from 2026-07-07 --to 2026-12-03 --hub-number +1XXXXXXXXXX \
//        [--windows restarts.json] --out gaps.json \
//        --call-providers                                # without this: no network at all
//        [--apply --approved-by=NAME --patch patch.sql]  # without these: no patch file
//   Twilio credentials come from the environment only (TWILIO_ACCOUNT_SID,
//   TWILIO_AUTH_TOKEN) and are never printed or written.
//   restarts.json: [{ "start": "2026-12-02T14:05:00Z", "end": "2026-12-02T14:09:00Z" }]
// =====================================================================================
import Database from 'better-sqlite3'
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { resolve, dirname, join } from 'node:path'
import { optKeyword } from '../server/twilio-sig.js'

const args = {}
for (let i = 2; i < process.argv.length; i++) {
  const m = process.argv[i].match(/^--([^=]+)(?:=(.*))?$/)
  if (!m) continue
  if (m[2] !== undefined) args[m[1]] = m[2]
  else if (process.argv[i + 1] && !process.argv[i + 1].startsWith('--')) args[m[1]] = process.argv[++i]
  else args[m[1]] = true
}
const fail = (msg) => { console.error('reconcile-inbound: ' + msg); process.exit(2) }
const str = (k) => (typeof args[k] === 'string' && args[k]) ? args[k] : null

if (!str('db')) fail('--db <path to a COPY of the database> is required')
if (!/^\d{4}-\d{2}-\d{2}$/.test(str('from') || '') || !/^\d{4}-\d{2}-\d{2}$/.test(str('to') || '')) fail('--from and --to (YYYY-MM-DD) are required')
if (!str('out')) fail('--out <gap report path> is required')
if (existsSync(args.out)) fail(`--out ${args.out} already exists; refusing to overwrite it`)
const APPLY = !!args.apply
if (APPLY) {
  if (!str('approved-by')) fail('--apply requires --approved-by=<name of the approver>')
  if (!str('patch')) fail('--apply requires --patch <path>: the script writes a SQL patch file, never the database')
  if (existsSync(args.patch)) fail(`--patch ${args.patch} already exists; refusing to overwrite it`)
  if (!args['call-providers']) fail('--apply needs provider records: add --call-providers')
}
// Never the live database: not Render's disk, not a checkout's working copy.
const dbPath = resolve(args.db)
if (/^[\\/]data[\\/]/.test(args.db) || /^[\\/]data[\\/]/.test(dbPath)) fail('--db must be a COPY, not the live /data database')
if (existsSync(join(dirname(dbPath), 'package.json')) && existsSync(join(dirname(dbPath), 'server'))) fail('--db is inside an app checkout; use a copy in its own directory')

const windows = str('windows') ? JSON.parse(readFileSync(args.windows, 'utf8')) : []
const nearWindow = (iso, slackMin = 30) => {
  const t = Date.parse(iso)
  return windows.some(w => t >= Date.parse(w.start) - slackMin * 60000 && t <= Date.parse(w.end) + slackMin * 60000)
}
// --to is inclusive: Twilio's DateSent< is exclusive, so ask for the day after.
const dayAfter = (ymd) => new Date(Date.parse(ymd + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10)

// ---- provider side (READ-ONLY) -------------------------------------------------------
async function twilioInboundMessages({ hubNumber, from, to }) {
  const sid = process.env.TWILIO_ACCOUNT_SID, token = process.env.TWILIO_AUTH_TOKEN
  if (!sid || !token) fail('TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN not set in the environment')
  const auth = 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64')
  const q = new URLSearchParams({ To: hubNumber, 'DateSent>': from, 'DateSent<': dayAfter(to), PageSize: '1000' })
  let url = `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json?${q}`
  const out = []
  let rateLimited = 0
  for (let page = 0; url && page < 500; page++) {
    const r = await fetch(url, { method: 'GET', headers: { Authorization: auth }, signal: AbortSignal.timeout(30_000) })
    if (r.status === 429) {
      if (++rateLimited > 5) fail('Twilio kept answering 429; stopped after 5 retries (nothing written)')
      const ra = String(r.headers.get('retry-after') || '').trim()
      await new Promise(res => setTimeout(res, /^\d+$/.test(ra) ? Math.min(60, Number(ra)) * 1000 : 5000 * rateLimited))
      page--; continue
    }
    if (!r.ok) fail(`Twilio list failed: HTTP ${r.status}`)   // status only; never the body
    const j = await r.json()
    for (const m of j.messages || []) {
      if (m.direction !== 'inbound') continue
      out.push({ sid: m.sid, from: m.from, to: m.to, body: m.body || '', num_media: Number(m.num_media || 0), date_sent: new Date(m.date_sent).toISOString() })
    }
    url = j.next_page_uri ? `https://api.twilio.com${j.next_page_uri}` : null
  }
  return out
}

// ---- database side: ALWAYS read-only --------------------------------------------------
const db = new Database(dbPath, { readonly: true, fileMustExist: true })
// Same keys as server/routes/inbox.js: phoneKey() = last 10 digits (if there are 10),
// unknownKey() = 'u_' + that, falling back to 'u_' + the raw number like the webhook.
const phoneKey = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : null }
const threadKeyFor = (client, from) => client ? `c${client.id}_text` : (phoneKey(from) ? 'u_' + phoneKey(from) : `u_${from}`)
const has = db.prepare('SELECT id FROM communications WHERE external_id = ?')
const groupRows = db.prepare(`SELECT from_addr, body, occurred_at FROM communications WHERE conversation_sid IS NOT NULL AND direction = 'incoming'
  AND occurred_at BETWEEN ? AND ?`)
// The group copy is the SAME message: same sender, same text, stored within 2 minutes.
const storedAsGroup = (m) => {
  const t = Date.parse(m.date_sent)
  const lo = new Date(t - 120000).toISOString(), hi = new Date(t + 120000).toISOString()
  return groupRows.all(lo, hi).some(r => phoneKey(r.from_addr) === phoneKey(m.from) && String(r.body || '').trim() === m.body.trim())
}
const isGroupParticipant = (phone) => {
  const k = phoneKey(phone)
  if (!k) return false
  return db.prepare("SELECT from_addr, to_addr, group_meta FROM communications WHERE conversation_sid IS NOT NULL").all().some(r => {
    if (phoneKey(r.from_addr) === k || phoneKey(r.to_addr) === k) return true
    try { return ((JSON.parse(r.group_meta || '{}').participants) || []).some(p => phoneKey(p.phone) === k) } catch { return false }
  })
}
// matchClient('text', from) from inbox.js: phone or alt_phones, never a merged record,
// several candidates ranked like pickBestClient (active conversation, non-junk, recent, newest).
const candidates = db.prepare("SELECT id, first_name, last_name, phone, alt_phones, status FROM clients WHERE ((phone IS NOT NULL AND phone != '') OR (alt_phones IS NOT NULL AND alt_phones != '')) AND merged_into IS NULL")
const lastOut = db.prepare("SELECT MAX(occurred_at) m FROM communications WHERE client_id=? AND direction='outgoing'")
const lastAny = db.prepare('SELECT MAX(occurred_at) m FROM communications WHERE client_id=?')
function matchClient(from) {
  const k = phoneKey(from)
  if (!k) return null
  const rows = candidates.all().filter(c => phoneKey(c.phone) === k || String(c.alt_phones || '').split(',').some(p => phoneKey(p.trim()) === k))
  if (rows.length < 2) return rows[0] || null
  const junk = new Set(['junk', 'trash', 'spam'])
  return rows.map(c => ({ c, o: lastOut.get(c.id)?.m || '', a: lastAny.get(c.id)?.m || '', j: junk.has(String(c.status || '').toLowerCase()) }))
    .sort((x, y) => (x.o !== y.o ? (x.o < y.o ? 1 : -1) : x.j !== y.j ? (x.j ? 1 : -1) : x.a !== y.a ? (x.a < y.a ? 1 : -1) : y.c.id - x.c.id))[0].c
}
const sqlStr = (v) => v == null ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`

async function main() {
  if (!args['call-providers']) {
    console.log('DRY PLAN ONLY: no --call-providers flag, so no provider was contacted and nothing was written.')
    console.log(`Would list Twilio inbound messages to ${str('hub-number') || '(--hub-number)'} from ${args.from} to ${args.to} (inclusive), match each against communications.external_id in a read-only ${dbPath}, and write gaps to ${args.out}.`)
    return
  }
  if (!str('hub-number')) fail('--hub-number is required with --call-providers')
  const msgs = await twilioInboundMessages({ hubNumber: args['hub-number'], from: args.from, to: args.to })
  const gaps = [], needsHuman = []
  let present = 0, asGroup = 0
  for (const m of msgs) {
    if (has.get('twilio_' + m.sid)) { present++; continue }
    if (storedAsGroup(m)) { asGroup++; continue }
    const client = matchClient(m.from)
    const kw = optKeyword(m.body)
    const gap = { external_id: 'twilio_' + m.sid, from: m.from, to: m.to, date_sent: m.date_sent, body: m.body, num_media: m.num_media,
      client_id: client ? client.id : null, thread_key: threadKeyFor(client, m.from),
      sender_is_group_participant: isGroupParticipant(m.from), opt_keyword: kw, near_restart: nearWindow(m.date_sent) }
    gaps.push(gap)
    if (kw) needsHuman.push({ external_id: gap.external_id, client_id: gap.client_id, action: kw === 'stop' ? 'LOST STOP: apply the text opt-out by hand and check what was sent after it' : 'lost START: confirm with the person before re-enabling texts' })
    if (gap.sender_is_group_participant) needsHuman.push({ external_id: gap.external_id, client_id: gap.client_id, action: 'sender is in a group thread but no group copy matched: check whether the live path would have stored it' })
  }
  const report = { generated_at: new Date().toISOString(), range: [args.from, args.to], provider_inbound: msgs.length, present, stored_as_group: asGroup,
    missing: gaps.length, missing_near_restart: gaps.filter(g => g.near_restart).length, needs_human: needsHuman, gaps, patch: null,
    known_unrecoverable: 'SendGrid Inbound Parse keeps no history; emails received only that way cannot be reconciled from the provider.',
    not_covered: 'Outbound sends whose record was rolled back (possible duplicate drip/AI sends) - see the script header.' }

  if (APPLY && gaps.length) {
    const lines = [
      `-- reconcile-inbound patch, generated ${report.generated_at}, approved by ${String(args['approved-by']).replace(/[\r\n]/g, ' ')}`,
      '-- REVIEW BEFORE APPLYING. Apply in a maintenance window with the app stopped. Idempotent (INSERT OR IGNORE on external_id).',
      'BEGIN;',
    ]
    for (const g of gaps) {
      const c = g.client_id ? db.prepare('SELECT first_name, last_name FROM clients WHERE id = ?').get(g.client_id) : null
      const name = c ? `${c.first_name || ''} ${c.last_name || ''}`.trim() : g.from
      lines.push(`INSERT OR IGNORE INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, has_attachment, delivery_status, occurred_at) VALUES ('text', 'incoming', ${g.client_id ?? 'NULL'}, ${sqlStr(name)}, ${sqlStr(g.from)}, ${sqlStr(g.to)}, ${sqlStr(g.body.replace(/\s+/g, ' ').trim().slice(0, 160))}, ${sqlStr(g.body)}, ${sqlStr(g.external_id)}, ${sqlStr(g.thread_key)}, 'unread', ${g.num_media ? 1 : 0}, 'received', ${sqlStr(g.date_sent)});`)
      lines.push(`INSERT INTO activity_log (action, entity_type, entity_id, details) SELECT 'reconciled', 'communication', id, ${sqlStr(`restored lost inbound text ${g.external_id} from the Twilio log`)} FROM communications WHERE external_id = ${sqlStr(g.external_id)} AND changes() > 0;`)
    }
    lines.push('COMMIT;', '')
    writeFileSync(args.patch, lines.join('\n'), { flag: 'wx' })
    report.patch = { path: args.patch, statements: gaps.length }
  }
  writeFileSync(args.out, JSON.stringify(report, null, 2), { flag: 'wx' })
  // Counts only: the report file holds the client data.
  console.log(`provider inbound=${report.provider_inbound} present=${present} group=${asGroup} missing=${report.missing} (near a restart: ${report.missing_near_restart}) needs_human=${needsHuman.length}${report.patch ? ` patch=${report.patch.statements} statements in ${args.patch}` : ''}`)
}

main().catch(e => { console.error('reconcile-inbound failed:', e.message); process.exit(1) }).finally(() => db.close())
