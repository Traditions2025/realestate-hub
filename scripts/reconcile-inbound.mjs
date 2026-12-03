#!/usr/bin/env node
// =====================================================================================
// RECONCILE POSSIBLY-LOST INBOUND MESSAGES  (P0-1 follow-up)        *** NEEDS APPROVAL ***
//
// Status: PREPARED, NEVER RUN. Not executed by its author or by any test. Running it
// against production data, or letting it call a provider API, needs the owner's approval.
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
//     history, so there is no provider record to reconcile against. Only recoverable
//     if the same mail also reached a mailbox we can read. Reported as a known gap.
//   - Inbound calls / voicemails ('twiliocall_<sid>'): Twilio's Calls log is
//     authoritative. Not implemented here: confirm the external_id convention used by
//     the inbound call path first (conference.js uses the PARENT call sid).
//
// WHEN. The exposure exists from the day the sync jobs began wrapping their pages in
// beginBulk() (scheduler.js comment: 2026-07-07) until the fix is deployed. Restart
// times come from Render's event log, supplied by the operator as --windows (this
// script never contacts Render). A gap is reported whether or not it falls in a known
// window; the window only annotates it.
//
// HOW (dry-run by default):
//   1. Read provider records for [--from, --to] (READ-ONLY: HTTP GET to Twilio only).
//   2. Look each id up in communications.external_id on a COPY of the database, opened
//      read-only.
//   3. Write a gap report (JSON) to --out. Message content is client data: the report
//      file is sensitive, and stdout carries counts only, never bodies or numbers.
//   4. Only with --apply AND --approved-by=<name>: insert each missing message as an
//      'incoming', 'unread' row with the external_id the live path would have used, so
//      a later live webhook or re-run dedupes against it. Deliberately NO side effects:
//      no AI reply, no campaign stop handlers, no notifications, no opt-out change.
//      Anything a person must act on (a STOP, a reply to an active campaign) is listed in
//      the report under `needs_human` instead.
//
// USAGE (operator, after approval):
//   node scripts/reconcile-inbound.mjs --db <COPY of realestate-hub.db> \
//        --from 2026-07-07 --to 2026-12-03 --hub-number +1XXXXXXXXXX \
//        [--windows restarts.json] --out gaps.json \
//        --call-providers            # without this flag NO network request is made
//        [--apply --approved-by=NAME]  # without these NOTHING is written
//   Twilio credentials come from the environment only (TWILIO_ACCOUNT_SID,
//   TWILIO_AUTH_TOKEN) and are never printed or written.
//   restarts.json: [{ "start": "2026-12-02T14:05:00Z", "end": "2026-12-02T14:09:00Z" }]
// =====================================================================================
import Database from 'better-sqlite3'
import { readFileSync, writeFileSync } from 'node:fs'
import { optKeyword } from '../server/twilio-sig.js'

const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = a.match(/^--([^=]+)(?:=(.*))?$/)
  return m ? [m[1], m[2] ?? true] : [a, true]
}))
// Space-separated values: --db path --from date ...
for (let i = 2; i < process.argv.length - 1; i++) {
  const k = process.argv[i].match(/^--([^=]+)$/)?.[1]
  if (k && !process.argv[i + 1].startsWith('--')) args[k] = process.argv[i + 1]
}

const fail = (msg) => { console.error('reconcile-inbound: ' + msg); process.exit(2) }
if (!args.db || args.db === true) fail('--db <path to a COPY of the database> is required')
if (!args.from || !args.to) fail('--from and --to (YYYY-MM-DD) are required')
if (!args.out || args.out === true) fail('--out <gap report path> is required')
const APPLY = !!args.apply
if (APPLY && (!args['approved-by'] || args['approved-by'] === true)) fail('--apply requires --approved-by=<name of the approver>')
if (APPLY && !args['call-providers']) fail('--apply needs provider records: add --call-providers')

const windows = args.windows ? JSON.parse(readFileSync(args.windows, 'utf8')) : []
const nearWindow = (iso, slackMin = 30) => {
  const t = Date.parse(iso)
  return windows.some(w => t >= Date.parse(w.start) - slackMin * 60000 && t <= Date.parse(w.end) + slackMin * 60000)
}

// ---- provider side (READ-ONLY) -------------------------------------------------------
async function twilioInboundMessages({ hubNumber, from, to }) {
  const sid = process.env.TWILIO_ACCOUNT_SID, token = process.env.TWILIO_AUTH_TOKEN
  if (!sid || !token) fail('TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN not set in the environment')
  const auth = 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64')
  const q = new URLSearchParams({ To: hubNumber, 'DateSent>': from, 'DateSent<': to, PageSize: '1000' })
  let url = `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json?${q}`
  const out = []
  for (let page = 0; url && page < 500; page++) {
    const r = await fetch(url, { method: 'GET', headers: { Authorization: auth }, signal: AbortSignal.timeout(30_000) })
    if (r.status === 429) { await new Promise(res => setTimeout(res, 5000)); page--; continue }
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

// ---- database side (read-only unless --apply) ----------------------------------------
const db = new Database(args.db, { readonly: !APPLY, fileMustExist: true })
const has = db.prepare('SELECT id FROM communications WHERE external_id = ?')
const groupCopy = db.prepare(`SELECT id FROM communications WHERE conversation_sid IS NOT NULL AND direction = 'incoming'
  AND substr(replace(replace(replace(from_addr,'+',''),'-',''),' ',''), -10) = ? AND abs(julianday(occurred_at) - julianday(?)) < 0.01`)
const last10 = (p) => String(p || '').replace(/\D/g, '').slice(-10)

async function main() {
  if (!args['call-providers']) {
    console.log('DRY PLAN ONLY: no --call-providers flag, so no provider was contacted and nothing was written.')
    console.log(`Would list Twilio inbound messages to ${args['hub-number'] || '(--hub-number)'} from ${args.from} to ${args.to}, match each against communications.external_id in ${args.db}, and write gaps to ${args.out}.`)
    return
  }
  if (!args['hub-number'] || args['hub-number'] === true) fail('--hub-number is required with --call-providers')
  const msgs = await twilioInboundMessages({ hubNumber: args['hub-number'], from: args.from, to: args.to })
  const gaps = [], needsHuman = []
  let present = 0, asGroup = 0
  for (const m of msgs) {
    if (has.get('twilio_' + m.sid)) { present++; continue }
    if (groupCopy.get(last10(m.from), m.date_sent)) { asGroup++; continue }   // stored by /conversations-webhook
    const kw = optKeyword(m.body)
    const gap = { external_id: 'twilio_' + m.sid, from: m.from, to: m.to, date_sent: m.date_sent, body: m.body, num_media: m.num_media,
      opt_keyword: kw, near_restart: nearWindow(m.date_sent) }
    gaps.push(gap)
    if (kw) needsHuman.push({ ...gap, action: kw === 'stop' ? 'LOST STOP: apply the text opt-out by hand and check what was sent after it' : 'lost START' })
  }
  const report = { generated_at: new Date().toISOString(), range: [args.from, args.to], provider_inbound: msgs.length, present, stored_as_group: asGroup,
    missing: gaps.length, missing_near_restart: gaps.filter(g => g.near_restart).length, needs_human: needsHuman, gaps, applied: 0,
    known_unrecoverable: 'SendGrid Inbound Parse keeps no history; emails received only that way cannot be reconciled from the provider.' }

  if (APPLY && gaps.length) {
    const findClient = db.prepare(`SELECT id, first_name, last_name FROM clients WHERE merged_into IS NULL
      AND substr(replace(replace(replace(replace(replace(phone,'+',''),'-',''),' ',''),'(',''),')',''), -10) = ?`)
    const ins = db.prepare(`INSERT OR IGNORE INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body,
      external_id, thread_key, status, has_attachment, delivery_status, occurred_at) VALUES ('text','incoming',?,?,?,?,?,?,?,?,'unread',?,'received',?)`)
    const audit = db.prepare(`INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES ('reconciled', 'communication', ?, ?)`)
    db.transaction(() => {
      for (const g of gaps) {
        const matches = findClient.all(last10(g.from))
        const c = matches.length === 1 ? matches[0] : null          // ambiguous -> Unknown queue, as the webhook would
        const name = c ? `${c.first_name || ''} ${c.last_name || ''}`.trim() : g.from
        const r = ins.run(c ? c.id : null, name, g.from, g.to, g.body.replace(/\s+/g, ' ').trim().slice(0, 160), g.body, g.external_id,
          c ? `c${c.id}_text` : `u_${g.from}`, g.num_media ? 1 : 0, g.date_sent)
        if (r.changes) { report.applied++; audit.run(Number(r.lastInsertRowid), `restored lost inbound text ${g.external_id} from the Twilio log (approved by ${args['approved-by']})`) }
      }
    })()
  }
  writeFileSync(args.out, JSON.stringify(report, null, 2))
  // Counts only: the report file holds the client data.
  console.log(`provider inbound=${report.provider_inbound} present=${present} group=${asGroup} missing=${report.missing} (near a restart: ${report.missing_near_restart}) needs_human=${needsHuman.length} applied=${report.applied}`)
}

main().catch(e => { console.error('reconcile-inbound failed:', e.message); process.exit(1) }).finally(() => db.close())
