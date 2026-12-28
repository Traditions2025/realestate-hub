import { Router } from 'express'
import { AUTO_PROFILE_SOURCE, isTeamOrHubNumber } from '../auto-profile.js'
import Busboy from 'busboy'
import { createWriteStream, mkdirSync, unlinkSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { randomUUID, createHash } from 'crypto'
import db from '../database.js'
import { cleanEmailAttachments } from '../email-attachments.js'
import { searchMessages, backfillSearchText, searchIndexStatus } from '../comm-search.js'
import { sendViaSendGrid, emailHardBlock, fillTemplate } from './email.js'
import { getAiClient, gatherFub, gatherSierraNotes, buildDossier, noDash, AI_MODEL } from './followup.js'
import { notifyNewInbound } from '../gmail-inbox.js'
import { twilioWebhookGuard } from '../twilio-webhook.js'
import { isStopStatus, stopSequencesForClient } from '../lead-sequences.js'
import { isUsHoliday, isEmailBlackoutDay } from '../holidays.js'
import { automatedTextsOff, automatedEmailsOff } from '../send-switch.js'
import { detectColdSeller, COLD_SELLER_PHILOSOPHY, FOLLOWUP_DOCTRINE, FOLLOWUP_ANGLES } from '../ai-followup/prompts.js'

// MMS uploads live next to the DB (the persistent /data disk on Render) and are
// served publicly at /uploads so Twilio can fetch them when sending an MMS.
const DB_DIR = process.env.DB_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const UPLOAD_DIR = join(DB_DIR, 'uploads')
try { mkdirSync(UPLOAD_DIR, { recursive: true }) } catch {}
const HUB_BASE = () => process.env.HUB_BASE_URL || 'https://realestate-hub-1rzu.onrender.com'

// Friendly, agent-readable text for the common Twilio messaging error codes.
function twilioErrorText(code) {
  const m = {
    30003: 'Phone unreachable (off or out of coverage)', 30004: 'Message blocked by the carrier',
    30005: 'Unknown or non-existent number', 30006: 'Landline or unreachable carrier (can’t receive texts)',
    30007: 'Carrier filtered as spam', 30008: 'Unknown delivery error', 21610: 'Recipient has opted out (STOP)',
    21614: 'Not a valid mobile number', 30034: 'Number not registered for A2P 10DLC',
  }
  return m[Number(code)] || (code ? `Carrier error ${code}` : null)
}

const router = Router()

// Diagnostic: re-send the inbox-email alert for a client's most recent inbound
// email (used to verify the alert format/recipients). Runs the real notify path.
router.post('/test-notify/:clientId', async (req, res) => {
  const cid = Number(req.params.clientId)
  const client = db.get('SELECT id, first_name, last_name FROM clients WHERE id = ?', [cid])
  if (!client) return res.status(404).json({ error: 'client not found' })
  const msg = db.get("SELECT subject, preview, from_addr FROM communications WHERE client_id = ? AND direction = 'incoming' AND channel = 'email' ORDER BY occurred_at DESC LIMIT 1", [cid])
  if (!msg) return res.status(404).json({ error: 'no inbound email for this client' })
  try {
    await notifyNewInbound(client, msg.subject, msg.preview, msg.from_addr)
    res.json({ sent: true, client: `${client.first_name || ''} ${client.last_name || ''}`.trim(), subject: msg.subject, from: msg.from_addr })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
const nowIso = () => new Date().toISOString()
const stripHtml = (s) => String(s == null ? '' : s).replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ').trim()
const clip = (s, n) => { const t = String(s == null ? '' : s); return t.length > n ? t.slice(0, n) + '…' : t }

// last-10-digit phone key (same rule the Sierra matcher uses)
function phoneKey(p) {
  if (!p) return null
  const digits = String(p).replace(/\D/g, '')
  return digits.length >= 10 ? digits.slice(-10) : null
}

// ---- Thread reads: the NEWEST messages, in true time order (2026-12-02) ----
// The thread endpoints were `ORDER BY occurred_at ASC LIMIT 500`, which for any longer
// conversation returned the START of it and dropped everything recent.
// occurred_at is also stored in two formats, both UTC: toISOString() from nearly every
// writer ('2026-12-01T15:00:00.000Z'), and SQLite datetime('now') ('2026-12-01 15:00:00')
// on rows /api/email/backfill-thread-log copies from email_log.sent_at. As strings 'T'
// sorts after ' ', so within one day string order is wrong; across days it is right.
// So: take the newest `limit` by string order (one index walk; a shorter thread is then
// complete). Any row the string order wrongly put below the cut is within a day of the
// cut row, so also read the rows from two days before the cut row's day up to it (the
// margin also covers any UTC offset a caller of /incoming might send), sort by real time
// and keep the newest `limit`. Nothing outside that window can be newer than what is
// inside it, and every read is an index range.
// A value with no zone ('2026-12-01 15:00:00' or '2026-12-01T15:00:00') is UTC, like
// every other value in the table. Date.parse alone would read the 'T' form as server-local.
const occMs = (v) => {
  if (v == null || v === '') return -Infinity
  const s = String(v)
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(s) ? s.replace(' ', 'T') + 'Z' : s)
  return Number.isNaN(t) ? -Infinity : t
}
const byOccurred = (a, b) => (occMs(a.occurred_at) - occMs(b.occurred_at)) || ((a.id || 0) - (b.id || 0))
const THREAD_LIMIT = 500
function newestThreadRows(where, params, limit = THREAD_LIMIT) {
  // `id DESC` breaks timestamp ties the same way byOccurred does (newest-inserted wins), and
  // the window below is inclusive of the cut value, so equal timestamps are never split.
  const top = db.all(`SELECT * FROM communications WHERE ${where} ORDER BY occurred_at DESC, id DESC LIMIT ?`, [...params, limit])
  if (top.length < limit) return top.sort(byOccurred)
  const edge = String(top[top.length - 1].occurred_at || '')
  // A date-shaped but impossible value ('0000-00-00 ...', '2026-00-10 ...') parses to NaN:
  // no window can be built from it, so read the whole thread rather than throw.
  const edgeDay = /^\d{4}-\d{2}-\d{2}/.test(edge) ? Date.parse(edge.slice(0, 10) + 'T00:00:00Z') : NaN
  const more = Number.isFinite(edgeDay)
    ? db.all(`SELECT * FROM communications WHERE ${where} AND occurred_at >= ? AND occurred_at <= ?`,
      [...params, new Date(edgeDay - 2 * 86400000).toISOString().slice(0, 10), edge])
    : db.all(`SELECT * FROM communications WHERE ${where}`, params)   // no usable date at the cut: read it all
  const seen = new Set(top.map(r => r.id))
  return top.concat(more.filter(r => !seen.has(r.id))).sort(byOccurred).slice(-limit)
}
// Match an incoming sender to a hub client: email exact (case-insensitive) or phone.
// When several duplicate leads share the same phone/email, an inbound reply must
// land on the SAME record that holds the outgoing side of the conversation — not
// on whichever duplicate happens to have the lowest id (often an old junk record).
// Rank candidates: active conversation (most recent OUTGOING) > non-junk > most
// recent activity of any kind > newest record.
const JUNK_STATUSES = new Set(['junk', 'trash', 'spam'])
function pickBestClient(cands) {
  if (!cands || !cands.length) return null
  if (cands.length === 1) return cands[0]
  const scored = cands.map((c) => {
    let lastOut = '', lastAny = ''
    try { const r = db.get("SELECT MAX(occurred_at) m FROM communications WHERE client_id=? AND direction='outgoing'", [c.id]); lastOut = (r && r.m) || '' } catch {}
    try { const r = db.get('SELECT MAX(occurred_at) m FROM communications WHERE client_id=?', [c.id]); lastAny = (r && r.m) || '' } catch {}
    return { c, lastOut, lastAny, junk: JUNK_STATUSES.has(String(c.status || '').toLowerCase()) }
  })
  scored.sort((a, b) => {
    if (a.lastOut !== b.lastOut) return a.lastOut < b.lastOut ? 1 : -1   // active conversation wins
    if (a.junk !== b.junk) return a.junk ? 1 : -1                        // non-junk over junk
    if (a.lastAny !== b.lastAny) return a.lastAny < b.lastAny ? 1 : -1   // most recent activity
    return b.c.id - a.c.id                                               // newest record
  })
  return scored[0].c
}

function matchClient(channel, fromAddr) {
  if (!fromAddr) return null
  if (channel === 'email') {
    const rows = db.all('SELECT id, first_name, last_name, status FROM clients WHERE lower(email) = lower(?) AND merged_into IS NULL', [String(fromAddr).trim()])
    return pickBestClient(rows)
  }
  const k = phoneKey(fromAddr)
  if (!k) return null
  // match on the last 10 digits of the stored phone — never a merged/archived duplicate.
  // alt_phones (comma-separated extra numbers on the lead) match too, so a reply
  // from a second line lands on the right person instead of an unknown thread.
  const rows = db.all("SELECT id, first_name, last_name, phone, alt_phones, status FROM clients WHERE ((phone IS NOT NULL AND phone != '') OR (alt_phones IS NOT NULL AND alt_phones != '')) AND merged_into IS NULL")
    .filter((c) => phoneKey(c.phone) === k || String(c.alt_phones || '').split(',').some(p => phoneKey(p.trim()) === k))
  return pickBestClient(rows)
}

// Is this phone a participant in a Twilio Conversations (group) thread we already know about?
// Those replies arrive via /conversations-webhook (the canonical group copy). Some Twilio
// number configs ALSO fire the plain messaging webhook for the same SMS — with a different
// MessageSid, so external_id dedup misses — which used to create a duplicate 1:1 copy on the
// person's profile and a stray standalone conversation. If the sender is a group participant,
// the group path owns the message and the messaging webhook must not store it again.
function isGroupParticipant(phone) {
  const k = phoneKey(phone)
  if (!k) return false
  try {
    const rows = db.all("SELECT from_addr, to_addr, group_meta FROM communications WHERE conversation_sid IS NOT NULL")
    for (const r of rows) {
      if (phoneKey(r.from_addr) === k || phoneKey(r.to_addr) === k) return true
      if (r.group_meta) { try { if (((JSON.parse(r.group_meta).participants) || []).some(p => phoneKey(p.phone) === k)) return true } catch {} }
    }
  } catch {}
  return false
}

const escHtml = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const fmtPhone = (p) => { const d = String(p || '').replace(/\D/g, '').slice(-10); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : (p || '') }
const unknownKey = (phone) => { const k = phoneKey(phone); return k ? 'u_' + k : null }

// Re-point every unknown (client_id NULL) communication in a thread onto a real
// client, so the conversation becomes a normal lead thread going forward.
export function relinkUnknownThread(key, clientId, name) {
  if (!key) return 0
  const rows = db.all('SELECT id, channel FROM communications WHERE thread_key = ? AND client_id IS NULL', [key])
  for (const row of rows) db.run('UPDATE communications SET client_id=?, contact_name=?, thread_key=? WHERE id=?', [clientId, name, `c${clientId}_${row.channel}`, row.id])
  return rows.length
}

// TEXTING A NUMBER WITH NO PROFILE CREATES ONE, IN JUNK (John, 2026-12-07).
// Inspectors, lenders, the other agent: the team texts them by number from the Inbox, and the
// conversation used to sit under "UNKNOWN" with nowhere to put a name or an email. Now the
// first text sent to such a number creates a profile with status 'junk' (so it stays out of
// AI follow-up, campaigns, smart lists and the dashboard queues, which all exclude junk), files
// the text on it, and pulls in any earlier unattached messages with that number. "View profile"
// then works, and a name or email can be added. Only a SENT text creates a profile: an
// unknown number that merely texts us stays under UNKNOWN (spam would otherwise fill the CRM).
//
// After the independent review (2026-12-07):
//   - only when WE started the conversation: if the stranger texted or called first, they may
//     be a real lead, so the thread stays under UNKNOWN with "+ Create lead" (returns null);
//   - never for a teammate or one of the Hub's own numbers (server/auto-profile.js);
//   - automations never enroll Junk / Do Not Contact people (routes/automations.js), so the
//     new profile gets no automated texts, emails, tasks or assignments; a later lead form for
//     the same person promotes it to 'new' (lead-intake.js, home-value-intake.js);
//   - the number match uses '%last4%' so a stored phone with trailing text is still found.
// The number is checked again here, right before inserting, so two quick sends cannot make two
// profiles.
export function createProfileForTextedNumber(phone, name) {
  const p10 = phoneKey(phone)
  if (!p10) return null
  const existing = db.all("SELECT id, first_name, last_name, phone, alt_phones FROM clients WHERE merged_into IS NULL AND (phone LIKE ? OR alt_phones LIKE ?)", ['%' + p10.slice(-4) + '%', '%' + p10.slice(-4) + '%'])
    .find(c => phoneKey(c.phone) === p10 || String(c.alt_phones || '').split(',').some(x => phoneKey(x.trim()) === p10))
  if (existing) return { ...existing, created: false }
  if (isTeamOrHubNumber(p10)) return null
  const firstMsg = db.get('SELECT direction FROM communications WHERE thread_key = ? AND client_id IS NULL ORDER BY occurred_at ASC, id ASC LIMIT 1', ['u_' + p10])
  if (firstMsg && firstMsg.direction === 'incoming') return null
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean)
  const looksLikePhone = parts.length > 0 && phoneKey(parts.join('')) === p10
  const first = (!looksLikePhone && parts[0]) || 'Unknown'
  const last = (!looksLikePhone && parts.slice(1).join(' ')) || fmtPhone(p10)
  const now = new Date().toISOString()
  const id = db.run("INSERT INTO clients (first_name, last_name, phone, type, status, source, notes, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)",
    [first, last, phone, 'buyer', 'junk', AUTO_PROFILE_SOURCE, `Profile created automatically when the team texted ${fmtPhone(p10)} from the Hub Inbox. Status Junk: not a lead. Add a name or email, or change the status if this is a real lead.`, now, now]).lastInsertRowid
  relinkUnknownThread('u_' + p10, id, `${first} ${last}`.trim())
  return { id, first_name: first, last_name: last, phone, created: true }
}

// Email John when an UNKNOWN number (not yet a client) texts the Hub, so an
// inbound lead is never missed. Uses the same notify inbox as matched texts.
async function notifyUnknownInbound(fromPhone, body) {
  try {
    const to = db.getSetting('inbox_notify_email', 'johnwithmattsmithteam@gmail.com') || ''
    if (!to) return
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#0f172a;line-height:1.5;">
      <p style="margin:0 0 10px;">A <strong>new number</strong> just texted the Hub (not in the CRM yet).</p>
      <p style="margin:0 0 4px;"><strong>From:</strong> ${escHtml(fmtPhone(fromPhone))}</p>
      <p style="margin:8px 0;background:#f1f5f9;padding:10px 12px;border-radius:8px;">${escHtml(body).slice(0, 600)}</p>
      <p style="margin:6px 0 0;color:#64748b;font-size:12px;">Open the Hub Inbox to reply and add them as a lead.</p></div>`
    await sendViaSendGrid(to, 'Matt Smith Team', 'New text from an unknown number', html, null, [], [], [], 'inbox_notify')
  } catch {}
}

// Email the team when a client texts the Hub.
//
// Matt used to be added only off-hours (weekday after 6 PM Central, weekends, US holidays).
// John, 2026-10-13: "turn on text notifications for Matt, no time specific" — he wants to
// know who replied to his texts whenever it happens, so he is now on every alert. The
// time-of-day test is gone rather than left as dead code pretending to still matter.
//
// Both addresses come from settings so this never needs another deploy to change:
//   inbox_notify_email        — the main recipient(s), comma separated
//   inbox_notify_always_cc    — always copied, in addition
async function notifyInboundText(client, body, fromPhone) {
  try {
    let to = db.getSetting('inbox_notify_email', 'johnwithmattsmithteam@gmail.com') || ''
    const always = db.getSetting('inbox_notify_always_cc', 'mattsmithremax@gmail.com') || ''
    const recips = new Set(to.split(/[,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean))
    for (const a of always.split(/[,;]+/).map(s => s.trim().toLowerCase()).filter(Boolean)) recips.add(a)
    to = [...recips].join(',')
    if (!to) return
    const name = `${client.first_name || ''} ${client.last_name || ''}`.trim() || fromPhone
    const hub = process.env.HUB_BASE_URL || 'https://realestate-hub-1rzu.onrender.com'
    const btn = (href, label, primary) => `<a href="${href}" style="display:inline-block;padding:9px 16px;border-radius:8px;font-weight:600;font-size:13px;text-decoration:none;${primary ? 'background:#2563eb;color:#fff;' : 'background:#fff;color:#2563eb;border:1px solid #2563eb;'}">${label}</a>`
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#0f172a;line-height:1.5;">
      <p style="margin:0 0 10px;"><strong>${escHtml(name)}</strong> just texted the Hub.</p>
      <p style="margin:0 0 4px;"><strong>From:</strong> ${escHtml(fromPhone)}</p>
      <p style="margin:8px 0;background:#f1f5f9;padding:10px 12px;border-radius:8px;">${escHtml(body).slice(0, 600)}</p>
      <p style="margin:16px 0 0;">
        ${btn(`${hub}/inbox?client=${client.id}`, 'View in Inbox', true)}
        &nbsp;
        ${btn(`${hub}/clients/${client.id}`, 'View Lead Profile', false)}
      </p></div>`
    await sendViaSendGrid(to, 'Matt Smith Team', `New text from ${name}`, html, null, [], [], [], 'inbox_notify')
  } catch {}
}

const CHANNELS = ['email', 'text', 'call', 'voicemail']

// ---- list: grouped into conversations by contact (like the FUB inbox) ----
// ---------------------------------------------------------------------------
// WHAT THE INBOX LIST SENDS (John, 2026-11-11 - the Render bandwidth bill)
// ---------------------------------------------------------------------------
// This route used to `SELECT *`, which meant every conversation row carried the FULL
// body of its last message. For a text that is 100 bytes. For an email imported from
// Gmail it is the entire HTML document including inline base64 images - one open-house
// email in the list was 3.0 MB on its own.
//
// Measured 2026-11-11: the response was 4.25 MB, and 98.6% of it was message bodies.
// The list renders `subject || preview` and NEVER the body. The Inbox page re-polls this
// every 45 seconds while it is open, so an open tab was spending about 230 MB an hour to
// re-send email bodies nobody looks at - roughly the whole 5 GB monthly Render allowance
// in a day of having the tab open.
//
// So the list query asks for every column EXCEPT the big free-text ones. Doing it by
// subtraction from the live schema (rather than a hand-written column list) means a new
// column still appears in the list automatically, which is how the rest of this codebase
// treats the communications table. The full body is still one click away: the thread
// endpoints below return it for the conversation actually being read.
const INBOX_LIST_SKIP = new Set(['body', 'transcript', 'call_summary', 'notes'])
let _listCols = null
function listColumns() {
  if (_listCols) return _listCols
  try {
    const cols = db.all('PRAGMA table_info(communications)')
      .map(c => String(c.name))
      // Only ever interpolate plain identifiers - never a quoted or user-supplied string.
      .filter(c => /^[A-Za-z_][A-Za-z0-9_]*$/.test(c) && !INBOX_LIST_SKIP.has(c))
    _listCols = cols.length ? cols.join(', ') : '*'
  } catch { _listCols = '*' }
  return _listCols
}

router.get('/', (req, res) => {
  const folder = req.query.folder || 'inbox'         // inbox | sent | closed
  const unreadOnly = req.query.unread === '1'
  const channels = String(req.query.channels || '').split(',').filter(c => CHANNELS.includes(c))
  const q = (req.query.q || '').trim().toLowerCase()

  const where = []
  const params = []
  // Unread filter: `+direction` stops the planner using idx_comm_dir_time, which it
  // otherwise prefers (no sqlite_stat1) and then walks every incoming/outgoing row in
  // time order looking for the few unread ones (measured 59 ms inbox, 155 ms sent, on a
  // 165k-row copy). idx_comm_status (status, occurred_at) answers it in about 1 ms.
  const dir = unreadOnly ? '+direction' : 'direction'
  if (folder === 'sent') where.push(`${dir} = 'outgoing'`)
  else if (folder === 'closed') where.push("status = 'closed'")
  else where.push(`${dir} = 'incoming' AND status != 'closed'`)   // inbox
  if (unreadOnly) where.push("status = 'unread'")
  if (channels.length) { where.push(`channel IN (${channels.map(() => '?').join(',')})`); params.push(...channels) }
  const sql = `SELECT ${listColumns()} FROM communications WHERE ${where.join(' AND ')} ORDER BY occurred_at DESC LIMIT 1000`
  let rows = db.all(sql, params)
  if (q) {
    // Search matches property context too (John, 2026-09-22): one cheap batched
    // lookup of clients whose address or MLS # matches, then the row filter keeps
    // a message when its text OR its client's property matches.
    let propIds = new Set()
    try {
      propIds = new Set(db.all(
        'SELECT id FROM clients WHERE merged_into IS NULL AND (address LIKE ? OR mls_number LIKE ?) LIMIT 500',
        [`%${q}%`, `%${q}%`]).map(r => r.id))
    } catch {}
    rows = rows.filter(r => `${r.contact_name} ${r.subject} ${r.preview}`.toLowerCase().includes(q) || (r.client_id && propIds.has(r.client_id)))
  }

  // group into conversation threads. A Twilio-Conversations group (group MMS) is keyed
  // by its conversation_sid so the group + every reply render as ONE thread.
  const threads = new Map()
  for (const r of rows) {
    const key = r.conversation_sid ? ('grp_' + r.conversation_sid) : (r.client_id || r.thread_key || `x_${r.from_addr}`)
    if (!threads.has(key)) {
      threads.set(key, {
        client_id: r.conversation_sid ? null : r.client_id, contact_name: r.contact_name || 'Unknown',
        last: r, msg_count: 0, unread_count: 0, channels: new Set(),
        unknown: !r.conversation_sid && !r.client_id, thread_key: r.thread_key || null,
        conversation_sid: r.conversation_sid || null, is_group: !!r.conversation_sid, group_meta: null,
        // The number of the PERSON, which is the other end of the message: to_addr on
        // something we sent, from_addr on something we received. Reading from_addr
        // regardless handed back our own Twilio line for any thread whose newest message
        // is outgoing — every unknown thread in the Sent folder. "Create lead" then saved
        // the Hub's own number as the contact's, and two strangers' texts collected on one
        // record (Laura Steffeck / Stephanie Backen, John 2026-11-03).
        phone: r.client_id ? null : ((r.direction === 'outgoing' ? r.to_addr : r.from_addr) || r.from_addr || r.to_addr || ''),
      })
    }
    const t = threads.get(key)
    t.msg_count++
    if (r.status === 'unread') t.unread_count++
    t.channels.add(r.channel)
    if (r.group_meta && !t.group_meta) t.group_meta = r.group_meta
    // rows are newest-first, so the first seen is the latest
  }
  // Group threads get a stable "Group: name, name" label from the send's participants. A
  // conversation with only ONE participant is NOT a group (a 1:1 text that happened to go
  // through Twilio Conversations) — show the person's name and link it to their profile.
  for (const t of threads.values()) {
    if (!t.is_group) continue
    // group_meta lives on the OUTGOING send row, which the inbox (incoming-only) query does
    // not return — so look it up by conversation_sid. Without this the list never sees the
    // participants and falls back to the generic "Group text" label.
    if (!t.group_meta && t.conversation_sid) {
      try { const g = db.get("SELECT group_meta FROM communications WHERE conversation_sid=? AND group_meta IS NOT NULL ORDER BY id ASC LIMIT 1", [t.conversation_sid]); if (g && g.group_meta) t.group_meta = g.group_meta } catch {}
    }
    let parts = []
    try { parts = t.group_meta ? (JSON.parse(t.group_meta).participants || []) : [] } catch {}
    const names = parts.map(p => p.name || fmtPhone(p.phone)).filter(Boolean)
    if (parts.length >= 2) {
      if (names.length) t.contact_name = names.join(', ')   // actual recipient names, not "Group text"
    } else if (parts.length === 1) {
      // A "group" with a single external participant is really a 1:1 — show their name and
      // link it to their profile.
      t.is_group = false
      const p = parts[0]
      t.contact_name = p.name || fmtPhone(p.phone) || t.contact_name
      if (p.client_id) { t.client_id = Number(p.client_id); t.unknown = false; t.phone = null }
    } else if (!/^Group:/.test(t.contact_name || '')) {
      t.contact_name = 'Group text'
    }
  }
  // lightweight AI intent hint per conversation (from the last analysis)
  const intents = {}
  try { for (const r of db.all('SELECT client_id, intent FROM inbox_ai WHERE intent IS NOT NULL')) intents[r.client_id] = r.intent } catch {}
  // conversation owner = the assigned agent on the client record
  const owners = {}
  try { for (const r of db.all("SELECT id, agent_assigned FROM clients WHERE agent_assigned IS NOT NULL AND agent_assigned != ''")) owners[r.id] = r.agent_assigned } catch {}
  let list = [...threads.values()].map(t => ({ ...t, channels: [...t.channels], ai_intent: t.client_id ? (intents[t.client_id] || null) : null, assigned_to: t.client_id ? (owners[t.client_id] || null) : null }))
  // assignment filter: a specific agent name, or 'unassigned'
  const assigned = (req.query.assigned || '').trim()
  if (assigned === 'unassigned') list = list.filter(c => !c.assigned_to)
  else if (assigned) list = list.filter(c => c.assigned_to === assigned)
  // ---- PROSPECTING CONTEXT (John, 2026-09-22): Cancelled/Expired + FSBO ----
  // Resolved in ONE batched query over the threads' clients — never per-thread.
  // Authoritative fields only (mls tags/status, fsbo_status); never message text.
  const ctxIds = [...new Set(list.map(c => c.client_id).filter(Boolean))]
  const pctx = {}
  if (ctxIds.length) {
    try {
      const ph = ctxIds.map(() => '?').join(',')
      for (const r of db.all(`SELECT id, fsbo_status, fsbo_dom, fsbo_price, mls_status, mls_number, mls_list_price, off_market_date, address, city, tags FROM clients WHERE id IN (${ph})`, ctxIds)) {
        const mls = String(r.mls_status || '').toLowerCase()
        const isCx = /"MLS: (Cancelled|Expired)"/.test(r.tags || '') || ['cancelled', 'canceled', 'expired', 'withdrawn'].includes(mls)
        const isFsbo = !!String(r.fsbo_status || '').trim()
        if (!isCx && !isFsbo) continue
        const kinds = [...(isCx ? ['cx'] : []), ...(isFsbo ? ['fsbo'] : [])]
        // A lead who is BOTH shows their CURRENT FSBO listing first (most relevant now)
        // but still appears under either filter.
        const primary = isFsbo ? 'fsbo' : 'cx'
        pctx[r.id] = {
          kinds, kind: primary,
          label: primary === 'fsbo' ? String(r.fsbo_status).toUpperCase()
            : ['cancelled', 'canceled', 'expired', 'withdrawn'].includes(mls) ? String(r.mls_status).toUpperCase()
            : /"MLS: Expired"/.test(r.tags || '') ? 'EXPIRED' : 'CANCELLED',
          address: r.address || null, city: r.city || null,
          mls_number: isCx ? (r.mls_number || null) : null,
          off_market_date: isCx ? (r.off_market_date || null) : null,
          fsbo_dom: isFsbo && r.fsbo_dom != null && r.fsbo_dom !== '' ? Number(r.fsbo_dom) : null,
          // Last market price: the FSBO list price for a live FSBO, otherwise the
          // last MLS list price parsed from the master file. Null = simply omitted.
          price: Number(primary === 'fsbo' ? r.fsbo_price : r.mls_list_price) || null,
        }
      }
    } catch {}
  }
  list = list.map(c => ({ ...c, prospect: c.client_id ? (pctx[c.client_id] || null) : null }))
  // Counts reflect the current folder/unread/channel/search scope BEFORE the
  // prospecting filter narrows it (cheap — computed from rows already in hand).
  const prospectCounts = {
    cx: list.filter(c => c.prospect?.kinds?.includes('cx')).length,
    fsbo: list.filter(c => c.prospect?.kinds?.includes('fsbo')).length,
  }
  const prospect = (req.query.prospect || '').trim()
  if (prospect === 'cx' || prospect === 'fsbo') list = list.filter(c => c.prospect?.kinds?.includes(prospect))
  // Explicitly newest-first by each thread's latest message. Insertion order already
  // tracks the SQL sort, but never rely on that implicitly — any oddly-formatted
  // occurred_at or future change to the grouping must not scramble the inbox.
  list.sort((a, b) => new Date(b.last?.occurred_at || 0) - new Date(a.last?.occurred_at || 0))
  const totalUnread = db.get("SELECT COUNT(*) c FROM communications WHERE direction='incoming' AND status='unread'").c
  res.json({ conversations: list, total_unread: totalUnread, prospect_counts: prospectCounts })
})

// ---- REAL-TIME stream (Server-Sent Events). Pushes a 'changed' event whenever a
// new communication row appears, so the inbox updates near-instantly instead of
// waiting on the poll. EventSource can't set headers → token comes via ?token=. ----
// ---- keyword search across every message -------------------------------------------
// The list route above filters the latest 1000 rows of one folder on contact_name, subject
// and preview. This searches the whole table, both directions, every channel, on the full
// text of each message. See server/comm-search.js for why it reads a derived column
// instead of `body`.
router.get('/search', (req, res) => {
  // Keep the index current without a scheduler. Once the backfill has run this finds
  // nothing and costs a single indexed lookup; before then, searching also makes progress.
  let topUp = null
  try { topUp = backfillSearchText(300) } catch (e) { topUp = { error: e.message } }
  try {
    const out = searchMessages(req.query.q, {
      limit: Number(req.query.limit) || 200,
      channel: String(req.query.channel || '').trim(),
      clientId: req.query.client_id || null,
    })
    // Tell the caller when results are incomplete, rather than quietly showing a short list
    // and letting someone conclude the message does not exist.
    const st = searchIndexStatus()
    res.json({ ...out, index: { ready: st.ready, pending: st.pending, total: st.total }, topped_up: topUp?.indexed || 0 })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ---- did the file really go? ---------------------------------------------------------
// Reads the delivered copy out of the BCC mailbox and reports its actual MIME parts. The
// has_attachment flag alone only says what the Hub tried to attach; this says what landed.
// Slow on purpose (an IMAP round trip), so it is an explicit action, not part of a list.
router.post('/:id/verify-attachment', async (req, res) => {
  try {
    const { verifySentAttachment } = await import('../verify-sent-attachment.js')
    res.json(await verifySentAttachment(Number(req.params.id)))
  } catch (e) { res.status(500).json({ ok: false, verdict: 'error', detail: e.message }) }
})

router.get('/search/status', (_req, res) => {
  try { res.json(searchIndexStatus()) } catch (e) { res.status(500).json({ error: e.message }) }
})

// Build the index in batches. Safe to call repeatedly: it only touches rows that have no
// search_text yet, so it resumes rather than restarting.
router.post('/search/reindex', (req, res) => {
  const batch = Math.min(Math.max(Number(req.body?.batch) || 2000, 100), 10000)
  try {
    const t0 = Date.now()
    const r = backfillSearchText(batch)
    res.json({ ...r, ms: Date.now() - t0 })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

router.get('/stream', (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
  if (res.flushHeaders) res.flushHeaders()
  res.write(': connected\n\n')
  let last = db.get('SELECT MAX(id) m FROM communications')?.m || 0
  const tick = setInterval(() => {
    try {
      const m = db.get('SELECT MAX(id) m FROM communications')?.m || 0
      if (m !== last) { last = m; res.write(`event: changed\ndata: ${JSON.stringify({ max_id: m })}\n\n`) }
      else res.write(': ping\n\n')   // heartbeat keeps the connection open through proxies
    } catch {}
  }, 3000)
  req.on('close', () => clearInterval(tick))
})

// ---- pull a contact's FULL email history straight from the mailboxes (All Mail,
// both directions) using the stored app passwords. For reconstructing complete
// threads that predate the inbox poller. Read-only. ----
router.get('/contact-emails', async (req, res) => {
  const email = String(req.query.email || '').trim()
  if (!email) return res.status(400).json({ error: 'email is required' })
  try {
    const { searchMailboxesForContact } = await import('../gmail-inbox.js')
    const out = await searchMailboxesForContact(email, { max: Number(req.query.max) || 600, keepHeaders: req.query.headers === '1' })
    res.json(out)
  }
  catch (e) { res.status(500).json({ error: e.message }) }
})
// Search the team mailboxes by subject. Read-only, nothing imported.
// For mail the poller never stores because it belongs to no client — a Sierra
// "Contact Request", a portal notification, anything sent by a system rather than a person.
router.get('/mailbox-subject-search', async (req, res) => {
  const subject = String(req.query.subject || '').trim()
  if (!subject) return res.status(400).json({ error: 'subject is required' })
  try {
    const { searchMailboxesBySubject } = await import('../gmail-inbox.js')
    res.json(await searchMailboxesBySubject(subject, {
      max: Math.min(Number(req.query.max) || 40, 200),
      since: req.query.since || null,
    }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Backfill directly-sent Gmail mail from a mailbox's Sent folder onto lead profiles.
router.post('/sent-backfill', async (req, res) => {
  try { const { backfillSentFolder } = await import('../gmail-inbox.js'); res.json(await backfillSentFolder({ mailboxUser: req.body?.mailbox, days: Number(req.body?.days) || 30 })) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
// Import a contact's full Gmail history into their profile feed (deduped; explicit).
router.post('/contact-emails/import', async (req, res) => {
  try { const { importContactHistory } = await import('../gmail-inbox.js'); res.json(await importContactHistory(Number(req.body?.client_id), { includeAutomated: req.body?.include_automated === true })) }
  catch (e) { res.status(500).json({ error: e.message }) }
})

// Bulk Gmail email history. Resumable by afterId; dry by default so a first look costs
// nothing but time. See importEmailHistoryBulk for why it is a sweep and not one request.
router.post('/email-history/bulk', async (req, res) => {
  try {
    const { importEmailHistoryBulk } = await import('../gmail-inbox.js')
    res.json(await importEmailHistoryBulk({
      limit: Number(req.body?.limit) || 25,
      afterId: Number(req.body?.after_id) || 0,
      dryRun: req.body?.dry !== false,
      includeAutomated: req.body?.include_automated === true,
      statuses: Array.isArray(req.body?.statuses) ? req.body.statuses : null,
    }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ---- one contact's full thread ----
// Call intelligence: manually queue (or retry) transcription for one call row,
// e.g. to backfill an old recorded call. The 2-min poller completes it.
router.post('/comm/:id/transcribe', async (req, res) => {
  try {
    const m = await import('../call-intelligence.js')
    res.json(await m.queueTranscription(Number(req.params.id), { force: req.query.force === '1' }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

router.get('/thread/:clientId', (req, res) => {
  const cid = Number(req.params.clientId)
  // Newest 500, oldest first: all three callers expect ascending (Inbox renders it as-is;
  // the profile and the Clients drawer reverse it themselves). See newestThreadRows.
  const rows = newestThreadRows('client_id = ?', [cid])
  // Group texts are stored ONCE with client_id NULL + a conversation_sid (they belong to
  // no single profile). Surface every group conversation this lead is part of on their
  // profile: match by the group's participant list (group_meta) or by phone on any row.
  try {
    const client = db.get('SELECT phone FROM clients WHERE id = ?', [cid])
    const k = client && client.phone ? phoneKey(client.phone) : null
    // Detection used to read the OLDEST 1000 group rows (SELECT *), so a newer group never
    // appeared on its members' profiles; reading every group row instead cost ~2 ms per
    // 1,000 rows on every thread open. It now reads (2026-12-03):
    //  1. groups where one of this lead's own rows sits (a group reply matched to them):
    //     idx_comm_client, this lead's rows only;
    //  2. each group once, with its participant list (group_meta, only on the Hub's send
    //     row): the distinct ids from a covering scan of idx_comm_conversation (index
    //     only), then one seek per group. No new index: building one on boot added an
    //     estimated 10-45 s to a production-sized start;
    //  3. groups with NO participant list (created outside the Hub; their rows come from
    //     the conversations webhook / healGroupThread, client_id = matchClient's one pick or
    //     NULL): match this lead's phone against the senders, as before 2026-12-03, so a
    //     duplicate lead with the same phone, or a lead created after their reply arrived,
    //     still sees the group. Reads only those groups' rows, by idx_comm_conversation.
    // `conversation_sid > ''`, not IS NOT NULL: without sqlite_stat1 the planner full-scans
    // for IS NOT NULL.
    const mySids = new Set()
    for (const r of db.all("SELECT DISTINCT conversation_sid FROM communications WHERE client_id = ? AND conversation_sid > ''", [cid])) mySids.add(r.conversation_sid)
    const noMeta = []
    for (const g of db.all(`SELECT s.conversation_sid,
        (SELECT m.group_meta FROM communications m WHERE m.conversation_sid = s.conversation_sid AND m.group_meta IS NOT NULL LIMIT 1) AS group_meta
      FROM (SELECT DISTINCT conversation_sid FROM communications WHERE conversation_sid > '') s`)) {
      if (mySids.has(g.conversation_sid)) continue
      if (!g.group_meta) { noMeta.push(g.conversation_sid); continue }
      try {
        const parts = (JSON.parse(g.group_meta).participants) || []
        if (parts.some(p => (k && phoneKey(p.phone) === k) || Number(p.client_id) === cid)) mySids.add(g.conversation_sid)
      } catch {}
    }
    for (let i = 0; k && i < noMeta.length; i += 500) {
      const chunk = noMeta.slice(i, i + 500)
      for (const r of db.all(`SELECT DISTINCT conversation_sid, from_addr FROM communications WHERE conversation_sid IN (${chunk.map(() => '?').join(',')}) AND from_addr > ''`, chunk)) {
        if (phoneKey(r.from_addr) === k) mySids.add(r.conversation_sid)
      }
    }
    if (mySids.size) {
      // Full rows for this lead's own groups only, the newest 500 of them.
      const seen = new Set(rows.map(r => r.id))
      const sids = [...mySids]
      for (const g of newestThreadRows(`conversation_sid IN (${sids.map(() => '?').join(',')})`, sids)) {
        if (!seen.has(g.id)) { rows.push(g); seen.add(g.id) }
      }
      rows.sort(byOccurred)
    }
  } catch (e) { console.error('[thread] group-merge:', e.message) }
  // Decorate OUTGOING emails with tracked engagement (SendGrid Event Webhook summaries on
  // email_log). Matched by subject + send-time proximity (±30 min); rows without a match are
  // simply undecorated ("no tracking data"), never claimed unopened. Feeds the Inbox chips
  // AND the profile Communications cards from this single place.
  try {
    const engRows = db.all('SELECT id, subject, sent_at, delivered_at, delivery_status, open_count, last_opened_at, click_count, last_clicked_at, last_clicked_url FROM email_log WHERE client_id=? ORDER BY sent_at DESC LIMIT 300', [cid])
    if (engRows.length) {
      const norm = (s) => String(s || '').trim().toLowerCase()
      for (const r of rows) {
        if (r.channel !== 'email' || r.direction !== 'outgoing') continue
        const rT = new Date(r.occurred_at || 0).getTime()
        const m = engRows.find(e => norm(e.subject) === norm(r.subject) && Math.abs(new Date((e.sent_at || '').replace(' ', 'T') + (String(e.sent_at || '').includes('T') ? '' : 'Z')).getTime() - rT) < 30 * 60000)
          || engRows.find(e => norm(e.subject) === norm(r.subject))
        if (m) r.eng = { email_id: m.id, status: m.delivery_status, delivered_at: m.delivered_at, opens: m.open_count || 0, last_opened_at: m.last_opened_at, clicks: m.click_count || 0, last_clicked_at: m.last_clicked_at, last_clicked_url: m.last_clicked_url }
      }
    }
  } catch (e) { console.error('[thread] engagement:', e.message) }
  res.json(rows)
})

// ---- team agents (for assignment); configurable via the inbox_agents setting ----
router.get('/agents', (_req, res) => {
  let names = []
  try { names = db.all('SELECT name FROM team_agents ORDER BY name').map(a => String(a.name).split(' ')[0]) } catch {}
  if (!names.length) names = (db.getSetting('inbox_agents', 'Matt,John,Hunter') || '').split(',').map(s => s.trim()).filter(Boolean)
  res.json([...new Set(names)])
})
// ---- assign / reassign a conversation to an agent (owner = clients.agent_assigned) ----
router.post('/thread/:clientId/assign', (req, res) => {
  const cid = Number(req.params.clientId)
  const agent = (req.body?.agent || '').trim() || null
  const c = db.get('SELECT id, agent_assigned FROM clients WHERE id=?', [cid])
  if (!c) return res.status(404).json({ error: 'client not found' })
  db.run('UPDATE clients SET agent_assigned=?, updated_at=? WHERE id=?', [agent, new Date().toISOString(), cid])
  if (agent) import('./automations.js').then(m => m.emitAutomationEvent('contact_assigned', cid, { agent })).catch(() => {})
  res.json({ success: true, assigned_to: agent })
})

// ---- UNKNOWN queue: an inbound text/call from a number not in the CRM. The
// conversation lives under a thread_key (u_<phone10>) with client_id NULL until
// an agent creates or links a lead, at which point it becomes a normal thread. ----
router.get('/unknown-thread', (req, res) => {
  const key = String(req.query.key || '')
  if (!key) return res.json([])
  res.json(newestThreadRows('thread_key = ? AND client_id IS NULL', [key]))   // newest 500, oldest first
})
router.post('/unknown-thread/read', (req, res) => {
  const key = String(req.body?.key || '')
  if (key) db.run("UPDATE communications SET status='read' WHERE thread_key=? AND client_id IS NULL AND status='unread'", [key])
  res.json({ success: true })
})
// Create a brand-new lead from an unknown conversation and re-point the thread onto it.
router.post('/unknown/create-lead', (req, res) => {
  const { key, phone, first_name, last_name } = req.body || {}
  const k = String(key || '')
  const last10 = phoneKey(phone) || k.replace(/^u_/, '')
  if (!/^\d{10}$/.test(last10)) return res.status(400).json({ error: 'no valid phone' })
  const already = db.all("SELECT id, first_name, last_name, phone FROM clients WHERE phone IS NOT NULL AND phone != ''").find(c => phoneKey(c.phone) === last10)
  const fn = String(first_name || '').trim() || 'Inbound'
  const ln = String(last_name || '').trim() || 'Lead'
  let cid
  if (already) { cid = already.id }
  else {
    const r = db.run("INSERT INTO clients (first_name, last_name, phone, type, status, source, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?)",
      [fn, ln, phone || last10, 'buyer', 'active', 'Inbound Text (Hub)', nowIso(), nowIso()])
    cid = r.lastInsertRowid
  }
  const name = already ? `${already.first_name || ''} ${already.last_name || ''}`.trim() : `${fn} ${ln}`.trim()
  const n = relinkUnknownThread(k, cid, name || fmtPhone(last10))
  res.json({ success: true, client_id: cid, linked_messages: n, existing: !!already })
})
// AUTO-LINK: claim every unknown (client_id NULL) call/text/voicemail thread whose
// number now belongs to this client (main phone OR any alt number). Called whenever
// a profile's numbers change, so "I talked to this number, then added it to the
// profile" pulls the earlier call history onto the profile automatically.
export function claimUnknownCommsForClient(clientId) {
  const c = db.get('SELECT id, first_name, last_name, phone, alt_phones FROM clients WHERE id=?', [Number(clientId)])
  if (!c) return 0
  const name = `${c.first_name || ''} ${c.last_name || ''}`.trim()
  let n = 0
  const nums = [c.phone, ...String(c.alt_phones || '').split(',')].map(p => phoneKey(p)).filter(Boolean)
  for (const k of new Set(nums)) n += relinkUnknownThread('u_' + k, c.id, name || fmtPhone(k))
  if (n) { try { import('../followup-coverage.js').then(m => m.recalcCoverage(c.id, { actorType: 'system' })).catch(() => {}) } catch {} }
  return n
}
// Backlog sweep: link EVERY unknown thread whose number matches an existing client.
router.post('/unknown/relink-all', (_req, res) => {
  const keys = db.all("SELECT DISTINCT thread_key FROM communications WHERE client_id IS NULL AND thread_key LIKE 'u_%'").map(r => r.thread_key)
  const out = []
  for (const key of keys) {
    const k = key.slice(2)
    const match = db.all("SELECT id, first_name, last_name, phone, alt_phones FROM clients WHERE merged_into IS NULL AND (phone LIKE ? OR alt_phones LIKE ?)", ['%' + k.slice(-4), '%' + k.slice(-4) + '%'])
      .find(c => phoneKey(c.phone) === k || String(c.alt_phones || '').split(',').some(p => phoneKey(p.trim()) === k))
    if (!match) continue
    const name = `${match.first_name || ''} ${match.last_name || ''}`.trim()
    const n = relinkUnknownThread(key, match.id, name || fmtPhone(k))
    if (n) out.push({ client_id: match.id, name, phone_last10: k, linked: n })
  }
  res.json({ scanned_unknown_threads: keys.length, linked_threads: out.length, details: out })
})

// Move ONE message onto the lead it actually belongs to. relinkUnknownThread only
// touches messages that are still unattached, so a text already filed against the wrong
// person had no way back — and two people's texts sat on one record with no way to
// separate them (John 2026-11-03). Takes the single message, not the thread, because
// that is exactly the mess being undone: a thread holding more than one person.
router.post('/comm/:id/reassign', (req, res) => {
  const id = Number(req.params.id)
  const m = db.get('SELECT id, channel, client_id FROM communications WHERE id=?', [id])
  if (!m) return res.status(404).json({ error: 'message not found' })
  const c = db.get('SELECT id, first_name, last_name FROM clients WHERE id=? AND merged_into IS NULL', [Number(req.body?.client_id)])
  if (!c) return res.status(404).json({ error: 'client not found' })
  const name = `${c.first_name || ''} ${c.last_name || ''}`.trim()
  db.run('UPDATE communications SET client_id=?, contact_name=?, thread_key=? WHERE id=?',
    [c.id, name, `c${c.id}_${m.channel}`, id])
  for (const cid of new Set([m.client_id, c.id].filter(Boolean))) {
    try { import('../followup-coverage.js').then(x => x.recalcCoverage(Number(cid), { actorType: 'system' })).catch(() => {}) } catch {}
  }
  res.json({ success: true, message_id: id, from_client_id: m.client_id || null, to_client_id: c.id, contact_name: name })
})

// Link an unknown conversation to an existing client.
router.post('/unknown/link', (req, res) => {
  const { key, client_id } = req.body || {}
  const c = db.get('SELECT id, first_name, last_name FROM clients WHERE id=?', [Number(client_id)])
  if (!c) return res.status(404).json({ error: 'client not found' })
  const n = relinkUnknownThread(String(key || ''), c.id, `${c.first_name || ''} ${c.last_name || ''}`.trim())
  res.json({ success: true, client_id: c.id, linked_messages: n })
})

// ---- secure recording/voicemail media proxy (streams Twilio media w/ account auth) ----
router.get('/recording/:id', async (req, res) => {
  const row = db.get('SELECT recording_url FROM communications WHERE id = ?', [Number(req.params.id)])
  if (!row?.recording_url) return res.status(404).send('No recording')
  const { twilioConfig } = await import('../twilio.js')
  const c = twilioConfig()
  const url = /\.(mp3|wav)$/i.test(row.recording_url) ? row.recording_url : row.recording_url + '.mp3'
  try {
    const tr = await fetch(url, { headers: { Authorization: 'Basic ' + Buffer.from(`${c.sid}:${c.token}`).toString('base64') } })
    if (!tr.ok) return res.status(502).send('Recording unavailable')
    res.set('Content-Type', tr.headers.get('content-type') || 'audio/mpeg')
    res.set('Cache-Control', 'private, max-age=3600')
    res.send(Buffer.from(await tr.arrayBuffer()))
  } catch { res.status(502).send('Recording error') }
})

// ---- MMS media proxy: streams an image attached to a message. Handles Twilio
// media (needs account auth) and our own /uploads URLs uniformly. Renders inline
// in the thread. Whitelisted for query-token auth like the recording proxy. ----
router.get('/media/:id/:idx', async (req, res) => {
  const row = db.get('SELECT media_url FROM communications WHERE id = ?', [Number(req.params.id)])
  let list = []; try { list = JSON.parse(row?.media_url || '[]') } catch {}
  const item = list[Number(req.params.idx)]
  if (!item?.url) return res.status(404).send('no media')
  try {
    const headers = {}
    if (/api\.twilio\.com/.test(item.url)) {
      const { twilioConfig } = await import('../twilio.js'); const c = twilioConfig()
      headers.Authorization = 'Basic ' + Buffer.from(`${c.sid}:${c.token}`).toString('base64')
    }
    const tr = await fetch(item.url, { headers })
    if (!tr.ok) return res.status(502).send('media unavailable')
    const ctype = tr.headers.get('content-type') || item.type || 'image/jpeg'
    res.set('Content-Type', ctype)
    res.set('Cache-Control', 'private, max-age=86400')
    // ?download=1 saves the file instead of playing it inline. A video the browser can
    // only stream is not much use when the thing to do with it is keep it or send it on.
    if (req.query.download) {
      const ext = (ctype.split(';')[0].split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'bin'
      res.set('Content-Disposition', `attachment; filename="attachment-${Number(req.params.id)}-${Number(req.params.idx)}.${ext}"`)
    }
    res.send(Buffer.from(await tr.arrayBuffer()))
  } catch { res.status(502).send('media error') }
})

// ---- upload photos and video for an outgoing MMS. Stores them under /uploads (public)
// and returns the absolute URLs so Twilio can fetch them at send time. ----
//
// Several files per request, because people send what they are looking at — four photos
// of a water heater, not one — and video, which this refused outright before.
//
// The two real ceilings are Twilio's, so they are enforced here rather than discovered
// from a failed send: at most 10 media on a message, and a message whose media totals
// more than 5MB is rejected. Each file is also capped at 5MB on its own, since one file
// over the total can never be sendable anyway.
export const MMS_MAX_FILES = 10
export const MMS_MAX_BYTES = 5 * 1024 * 1024
// What carriers actually deliver. quicktime (.mov — what an iPhone records) is allowed
// because refusing it would reject most phone video outright, but it is the format that
// most often fails to arrive, so the caller is told rather than left guessing.
const MMS_OK = /^image\/(jpeg|jpg|png|gif|webp|heic|heif)$|^video\/(mp4|3gpp|quicktime)$/i
export const isFragileMms = (t) => /^video\/quicktime$/i.test(String(t || ''))
// Spelled out rather than derived from the mime, because the obvious derivation is wrong
// where it matters: video/quicktime would become ".quick", and the saved file's extension
// is what decides the Content-Type Twilio sees when it fetches the URL.
const MMS_EXT = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp', 'video/quicktime': 'mov',
}

router.post('/upload-media', (req, res) => {
  if (!/multipart\/form-data/i.test(req.headers['content-type'] || '')) return res.status(400).json({ error: 'expected an uploaded file' })
  const bb = Busboy({ headers: req.headers, limits: { files: MMS_MAX_FILES, fileSize: MMS_MAX_BYTES } })
  const files = [], rejected = []
  let pending = 0, closed = false, replied = false

  const done = () => {
    if (replied || !closed || pending) return
    replied = true
    if (!files.length) return res.status(400).json({ error: rejected[0] || 'No image or video received.' })
    const total = files.reduce((n, f) => n + f.bytes, 0)
    res.json({
      files, rejected, total_bytes: total,
      over_limit: total > MMS_MAX_BYTES,
      // the first file repeated flat, so callers written against the old single-file
      // shape keep working unchanged
      url: files[0].url, type: files[0].type,
    })
  }

  bb.on('file', (_n, stream, info) => {
    const mime = String(info?.mimeType || '')
    const orig = String(info?.filename || 'file')
    if (!MMS_OK.test(mime)) { rejected.push(`${orig}: ${mime || 'unknown type'} cannot be sent as a text attachment`); stream.resume(); return }
    const ext = MMS_EXT[mime.toLowerCase()] || 'jpg'
    const fname = `${randomUUID().replace(/-/g, '')}.${ext}`
    const full = join(UPLOAD_DIR, fname)
    const ws = createWriteStream(full)
    let bytes = 0, settled = false
    pending++
    // one settle per file, whichever of finish / limit / error arrives first
    const settle = (ok, why) => {
      if (settled) return
      settled = true
      if (ok) files.push({ url: `${HUB_BASE()}/uploads/${fname}`, type: mime, name: orig, bytes })
      else { rejected.push(`${orig}: ${why}`); try { unlinkSync(full) } catch {} }
      pending--
      done()
    }
    stream.on('data', (c) => { bytes += c.length })
    stream.on('limit', () => { ws.destroy(); settle(false, 'is over 5 MB') })
    ws.on('finish', () => settle(true))
    ws.on('error', () => settle(false, 'could not be saved'))
    stream.pipe(ws)
  })
  bb.on('close', () => { closed = true; done() })
  bb.on('error', () => { if (!replied) { replied = true; res.status(500).json({ error: 'upload failed' }) } })
  req.pipe(bb)
})

// ---- Voicemail greeting: upload your own audio (mp3/wav) to play instead of the
// robot voice when a caller reaches voicemail. Stored on /uploads, URL in a setting. ----
router.get('/voicemail-greeting', (_req, res) => res.json({ url: db.getSetting('voicemail_greeting_url', '') || '' }))
router.delete('/voicemail-greeting', (_req, res) => { db.setSetting('voicemail_greeting_url', ''); res.json({ success: true }) })
router.post('/voicemail-greeting', (req, res) => {
  if (!/multipart\/form-data/i.test(req.headers['content-type'] || '')) return res.status(400).json({ error: 'expected an uploaded file' })
  const bb = Busboy({ headers: req.headers, limits: { files: 1, fileSize: 8 * 1024 * 1024 } })
  let saved = null, tooBig = false, badType = false
  bb.on('file', (_n, stream, info) => {
    const mime = info?.mimeType || ''
    // Twilio <Play> supports mp3 + wav reliably.
    const ext = /mpeg|mp3/i.test(mime) ? 'mp3' : /wav/i.test(mime) ? 'wav' : null
    if (!ext) { badType = true; stream.resume(); return }
    const fname = `vm_${randomUUID().replace(/-/g, '')}.${ext}`
    const full = join(UPLOAD_DIR, fname)
    const ws = createWriteStream(full)
    stream.on('limit', () => { tooBig = true; ws.destroy(); try { unlinkSync(full) } catch {} })
    ws.on('finish', () => { if (!tooBig) saved = fname })
    stream.pipe(ws)
  })
  bb.on('close', () => {
    if (tooBig) return res.status(413).json({ error: 'Audio too large (max 8 MB).' })
    if (badType) return res.status(400).json({ error: 'Please upload an MP3 or WAV file.' })
    if (!saved) return res.status(400).json({ error: 'No audio received.' })
    const url = `${HUB_BASE()}/uploads/${saved}`
    db.setSetting('voicemail_greeting_url', url)
    res.json({ success: true, url })
  })
  bb.on('error', () => res.status(500).json({ error: 'upload failed' }))
  req.pipe(bb)
})

// ---- link preview: fetch OpenGraph metadata for a URL found in a message so the
// inbox can show a rich card. In-memory cached 6h; SSRF-guarded (no private hosts). ----
const linkCache = new Map()
router.get('/link-preview', async (req, res) => {
  const url = String(req.query.url || '').trim()
  let u; try { u = new URL(url) } catch { return res.status(400).json({ error: 'bad url' }) }
  if (!/^https?:$/.test(u.protocol)) return res.status(400).json({ error: 'bad url' })
  const host = u.hostname
  if (host === 'localhost' || host === '::1' || /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)) return res.status(400).json({ error: 'blocked host' })
  const hit = linkCache.get(url)
  if (hit && Date.now() - hit.t < 6 * 3600 * 1000) return res.json(hit.v)
  const fallback = { url, title: u.hostname.replace(/^www\./, ''), site: u.hostname.replace(/^www\./, ''), image: null, description: '' }
  try {
    const ctrl = new AbortController(); const to = setTimeout(() => ctrl.abort(), 6000)
    const r = await fetch(url, { redirect: 'follow', signal: ctrl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; HubBot/1.0; +link-preview)' } })
    clearTimeout(to)
    if (!/text\/html/i.test(r.headers.get('content-type') || '')) { linkCache.set(url, { t: Date.now(), v: fallback }); return res.json(fallback) }
    const html = (await r.text()).slice(0, 200000)
    const meta = (prop) => {
      const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)["']`, 'i'))
        || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, 'i'))
      return m ? m[1] : ''
    }
    const decode = (s) => String(s || '').replace(/&amp;/g, '&').replace(/&#0?39;/g, "'").replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim()
    const titleTag = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || ''
    let image = meta('og:image') || meta('og:image:url') || meta('twitter:image')
    if (image && image.startsWith('//')) image = u.protocol + image
    else if (image && image.startsWith('/')) image = u.origin + image
    const v = {
      url, title: decode(meta('og:title') || titleTag) || fallback.title,
      description: decode(meta('og:description') || meta('description')).slice(0, 200),
      image: image || null, site: decode(meta('og:site_name')) || fallback.site,
    }
    linkCache.set(url, { t: Date.now(), v })
    res.json(v)
  } catch { res.json(fallback) }
})

// ---- counts for the sidebar badges ----
router.get('/counts', (_req, res) => {
  const byChannel = {}
  for (const c of CHANNELS) byChannel[c] = db.get("SELECT COUNT(*) n FROM communications WHERE direction='incoming' AND status='unread' AND channel=?", [c]).n
  res.json({
    inbox_unread: db.get("SELECT COUNT(*) c FROM communications WHERE direction='incoming' AND status='unread'").c,
    inbox_total: db.get("SELECT COUNT(*) c FROM communications WHERE direction='incoming' AND status!='closed'").c,
    by_channel: byChannel,
  })
})

// ---- incoming webhook receiver (Twilio/FUB/email will POST here going forward) ----
// Only stores the item if the sender matches a hub client. Deduped by external_id.
router.post('/incoming', (req, res) => {
  const b = req.body || {}
  const channel = CHANNELS.includes(b.channel) ? b.channel : 'text'
  const direction = b.direction === 'outgoing' ? 'outgoing' : 'incoming'
  const from = b.from || b.from_addr || ''
  const to = b.to || b.to_addr || ''
  const externalId = b.external_id || `${channel}_${from}_${b.occurred_at || Date.now()}`
  // Store occurred_at as ISO UTC like every other writer. A caller's string was stored
  // verbatim, and one that does not start with a date sorts above every real message.
  // A zone-less date-time ('2026-12-01 15:00:00' or '2026-12-01T15:00:00') is read as UTC,
  // see occMs. A number (or a string of digits) is a Unix epoch: seconds below 1e11,
  // milliseconds above. A value that cannot be read never drops the message: it is
  // stored at the current time, with a warning that names the field only.
  let occurredAt = nowIso()
  if (b.occurred_at != null && b.occurred_at !== '') {
    const v = b.occurred_at
    let ms = occMs(v)
    if (typeof v === 'number' || /^\s*\d+(\.\d+)?\s*$/.test(String(v))) { const n = Number(v); ms = n < 1e11 ? n * 1000 : n }
    const d = new Date(ms)
    // A date outside 2000-01-01 .. now + 2 days is a misread (a compact 20261201150000 read as
    // an epoch lands in 2612 and would sit at the top of the Inbox for ever): store it at the
    // current time instead (review finding, 2026-12-03).
    const t = d.getTime()
    if (Number.isFinite(t) && t >= Date.UTC(2000, 0, 1) && t <= Date.now() + 2 * 86400000) occurredAt = d.toISOString()
    else console.warn('[inbox/incoming] occurred_at is not a readable date in range; stored with the current time')
  }

  if (b.external_id) {
    const dup = db.get('SELECT id FROM communications WHERE external_id = ?', [externalId])
    if (dup) return res.json({ matched: true, id: dup.id, duplicate: true })
  }
  // match against a client (for outgoing, match the recipient)
  const matchAddr = direction === 'outgoing' ? to : from
  const client = matchClient(channel, matchAddr)
  if (!client) return res.json({ matched: false, reason: 'sender not a hub client — skipped' })

  const preview = (b.preview || b.body || '').toString().replace(/\s+/g, ' ').trim().slice(0, 160)
  const r = db.run(
    `INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, has_attachment, occurred_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [channel, direction, client.id, `${client.first_name || ''} ${client.last_name || ''}`.trim(),
      from, to, b.subject || null, preview, b.body || null, externalId, `c${client.id}_${channel}`,
      direction === 'outgoing' ? 'read' : 'unread', b.has_attachment ? 1 : 0, occurredAt])
  res.status(201).json({ matched: true, id: r.lastInsertRowid, client_id: client.id })
})

// ---- Twilio inbound texts (PUBLIC — whitelisted in requireAuth; Twilio posts here) ----
// Twilio sends application/x-www-form-urlencoded: From, To, Body, MessageSid, ...
router.post('/twilio-inbound', twilioWebhookGuard, async (req, res) => {
  try {
    const b = req.body || {}
    const from = b.From || b.from || ''
    const to = b.To || b.to || ''
    const body = b.Body || b.body || ''
    const sid = b.MessageSid || b.SmsSid || ''
    // MMS media (Twilio sends NumMedia + MediaUrl0.. / MediaContentType0..)
    const numMedia = Number(b.NumMedia || 0)
    const media = []
    for (let i = 0; i < numMedia; i++) { const u = b['MediaUrl' + i]; if (u) media.push({ url: u, type: b['MediaContentType' + i] || '' }) }
    const client = matchClient('text', from)
    // An inbound text proves the number can receive SMS → clear any stale "undeliverable" flag.
    if (client) { try { db.run('UPDATE clients SET sms_undeliverable=0, sms_undeliverable_reason=NULL WHERE id=? AND sms_undeliverable=1', [client.id]) } catch {} }
    // STOP / START compliance for OUR Hub number. This sets hub_text_opt_out (the only
    // thing that blocks outbound texting) — NOT the informational, Sierra-synced
    // text_opt_out. Calling is never blocked. START clears it.
    const { optKeyword } = await import('../twilio.js')
    const kw = optKeyword(body)
    // STOP/START flows through the centralized policy so hub_text_opt_out AND the
    // normalized communication_preferences stay in sync (do_not_call untouched).
    if (kw && client) { try { const { applyOptOut } = await import('../ai-followup/policy.js'); applyOptOut(client.id, kw, 'sms_reply') } catch { db.run('UPDATE clients SET hub_text_opt_out = ?, updated_at = ? WHERE id = ?', [kw === 'stop' ? 1 : 0, new Date().toISOString(), client.id]) } }
    // Natural-language opt-out ("stop texting me", "take me off your list") — only when
    // it's NOT already a literal keyword. Blocks TEXT only (calling stays independent).
    else if (!kw && client) { try { const { isNaturalOptOut, applyOptOut } = await import('../ai-followup/policy.js'); if (isNaturalOptOut(body)) applyOptOut(client.id, 'stop', 'sms_reply_nl') } catch {} }
    // A reply is an ownership event. Recomputing resolves to HUMAN_OWNED while the
    // conversation is live, which stops every scheduled campaign talking over it, and
    // lapses on its own once nobody has acted for a while so the nurture can resume.
    if (client) {
      try { const lc = await import('../buyer-lifecycle.js'); lc.syncOwner(client.id, { reason: 'lead replied by text' }) } catch {}
      // Anything they told us about area, budget, beds or a home to sell is stored now,
      // so a later message can read it instead of asking again.
      try { const bp = await import('../buyer-reply-parse.js'); bp.captureBuyerReply(client.id, body, { source: 'sms_reply' }) } catch {}
    }
    // Store the message whether or not the sender is a known client. Unknown
    // senders land in the Unknown queue (client_id NULL) so no inbound lead is lost.
    const externalId = 'twilio_' + (sid || `${from}_${Date.now()}`)
    const dup = db.get('SELECT id FROM communications WHERE external_id = ?', [externalId])
    // A group participant's reply is stored by /conversations-webhook; don't duplicate it here.
    const groupMirror = isGroupParticipant(from)
    if (!dup && !groupMirror) {
      const preview = (String(body).replace(/\s+/g, ' ').trim() || (media.length ? `[${media.length} attachment${media.length === 1 ? '' : 's'}]` : '')).slice(0, 160)
      const name = client ? `${client.first_name || ''} ${client.last_name || ''}`.trim() : fmtPhone(from)
      const cid = client ? client.id : null
      const tkey = client ? `c${client.id}_text` : (unknownKey(from) || `u_${from}`)
      db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, has_attachment, media_url, delivery_status, occurred_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ['text', 'incoming', cid, name, from, to, null, preview, body, externalId, tkey, 'unread', media.length ? 1 : 0, media.length ? JSON.stringify(media) : null, 'received', nowIso()])
      if (client) {
        notifyInboundText(client, body || (media.length ? '[media]' : ''), from).catch(() => {})
        // P1-3: weighted behavioral event for the inbound text (feeds intent).
        try { import('../ai-followup/behavioral.js').then(m => m.recordBehavioralEvent(client.id, 'inbound_text', { source: 'sms', ref: externalId })).catch(() => {}) } catch {}
        // P2-4: notification for the inbound text.
        try { import('../notifications.js').then(m => m.notify({ type: 'inbound_text', title: `New text from ${name}`, body: (body || '[media]').slice(0, 160), link: `/clients?open=${client.id}`, client_id: client.id, dedupKey: 'inbound_' + externalId })).catch(() => {}) } catch {}
        // NOTE: the email alert for an inbound text is notifyInboundText() further down
        // this file — it has existed all along. A second one added here on 2026-10-21 was
        // removed the same day once John's screenshot showed Matt receiving BOTH: I had
        // searched for the sender and missed the existing one. One alert, one place.
        // Cancelled/Expired Connection Campaign: STOP FIRST, CLASSIFY SECOND.
        // Any inbound from an enrolled lead halts the campaign immediately and
        // flags human follow-up — and the AI must NEVER reply to these leads,
        // so a truthy result here also blocks the HUB AI hand-off below.
        let cxLead = false
        try { const cx = await import('../cx-connect.js'); const lastComm = db.get('SELECT id FROM communications WHERE external_id=?', [externalId]); cxLead = cx.handleCxInbound(client.id, body, lastComm?.id || null) } catch (e) { console.error('[cx-connect]', e.message) }
        // FSBO smart follow-up: if this lead is in the FSBO sequence, run the scripted reply.
        //
        // AWAITED, and its answer gates the AI below. It used to be fired and forgotten,
        // so an FSBO seller's reply reached the AI hand-off with nothing stopping it: on
        // 2026-10-05 Joseph Green answered "Yes, it is available." about 7526 Cattail Ct NE
        // and the AI replied "How's it going so far with the sale?" - exactly what the
        // campaign forbids. Same rule as Cancelled/Expired: a human always answers.
        let fsboLead = false
        try { const f = await import('../fsbo-followup.js'); fsboLead = await f.handleFsboReply(client.id, body) } catch (e) { console.error('[fsbo-followup]', e.message) }
        // FSBO Connect - Off Market: same rule as the two above. Any inbound stops the
        // campaign, classifies it, raises a task, and GATES THE AI. A FSBO owner is never
        // answered by automation - that is the breach this pattern exists to prevent.
        let fsboOmLead = false
        try {
          const om = await import('../fsbo-offmarket.js')
          const lastComm = db.get('SELECT id FROM communications WHERE external_id=?', [externalId])
          fsboOmLead = om.handleInbound(client.id, body, lastComm?.id || null)
        } catch (e) { console.error('[fsbo-offmarket]', e.message) }
        // Home Value 45-day follow-up: ANY reply ends the sequence, cancels everything
        // queued, hands the lead to a person and keeps the AI out. Same rule as the two
        // above, and awaited for the same reason: a fire-and-forget call here would let
        // the AI answer before the campaign had stopped.
        let hvLead = false
        try { const h = await import('../home-value-sms.js'); hvLead = h.handleHvSmsInbound(client.id, body) } catch (e) { console.error('[home-value-sms]', e.message) }
        // Automation triggers: incoming text (always) + text reply (if we've texted them before)
        import('./automations.js').then(m => {
          m.emitAutomationEvent('new_message_received', client.id, { body }, 'msg_' + externalId)
          const priorOut = db.get("SELECT id FROM communications WHERE client_id=? AND channel='text' AND direction='outgoing' LIMIT 1", [client.id])
          if (priorOut) m.emitAutomationEvent('text_replied', client.id, { body }, 'reply_' + externalId)
        }).catch(() => {})
        // HUB AI responsive follow-up — fully gated + fail-safe; never blocks the webhook.
        // Skipped entirely for Cancelled/Expired (cxLead), FSBO (fsboLead) and the Home
        // Value follow-up (hvLead) campaign
        // leads: the AI never replies to either, a person does.
        if (body && !kw && !cxLead && !fsboLead && !fsboOmLead && !hvLead) import('../ai-followup/orchestrator.js').then(m => m.handleInboundText(client.id, body)).catch(e => console.error('[hubai]', e.message))
      } else notifyUnknownInbound(from, body || (media.length ? '[media]' : '')).catch(() => {})
    }
  } catch (e) { console.error('[twilio-inbound] error:', e.message) }
  // Always 200 with empty TwiML so Twilio doesn't retry or auto-reply.
  res.set('Content-Type', 'text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>')
})

// ---- Twilio delivery status (PUBLIC). Reconciles the outgoing text's delivery_status. ----
router.post('/twilio-status', twilioWebhookGuard, (req, res) => {
  try {
    const sid = req.body?.MessageSid || req.body?.SmsSid
    const status = req.body?.MessageStatus || req.body?.SmsStatus
    const errCode = req.body?.ErrorCode
    if (sid && status) {
      const err = (status === 'failed' || status === 'undelivered') ? twilioErrorText(errCode) : null
      db.run("UPDATE communications SET delivery_status=?, error_message=? WHERE external_id=? AND direction='outgoing'", [status, err, 'twilio_' + sid])
      // Number-side delivery failures → mark the contact so automated texts stop hitting a
      // number that doesn't take our texts anyway. If the FIRST send bounces this way, we
      // don't keep trying: 30003 unreachable (phone off/dead), 30005 unknown/dead number,
      // 30006 landline/unreachable carrier, 21614 not a valid mobile number.
      // NOTE: deliberately NOT our-side/transient codes (30001 queue, 30002 suspended,
      // 30008 unknown, 30034 A2P, 30410 timeout, 30007 spam-filter) — those "fail" good
      // numbers for reasons that have nothing to do with the number being bad.
      if ((status === 'failed' || status === 'undelivered') && ['30003', '30005', '30006', '21614'].includes(String(errCode))) {
        const row = db.get("SELECT client_id FROM communications WHERE external_id=? AND direction='outgoing'", ['twilio_' + sid])
        if (row?.client_id && !db.get('SELECT sms_undeliverable FROM clients WHERE id=?', [row.client_id])?.sms_undeliverable) {
          db.run("UPDATE clients SET sms_undeliverable=1, sms_undeliverable_reason=?, sms_undeliverable_at=? WHERE id=?", [err || ('Twilio ' + errCode), new Date().toISOString(), row.client_id])
        }
      }
    }
  } catch {}
  res.sendStatus(204)
})

// One-shot backfill: apply the "first fail = stop texting" rule to PAST failed sends.
// Marks any contact whose outgoing text bounced with a number-side error (unreachable /
// unknown / landline / not-a-mobile) as sms_undeliverable, so drips stop retrying them.
router.post('/backfill-undeliverable', (_req, res) => {
  try {
    const reasons = [
      'Phone unreachable (off or out of coverage)',
      'Unknown or non-existent number',
      'Landline or unreachable carrier (can’t receive texts)',
      'Not a valid mobile number',
    ]
    const ph = reasons.map(() => '?').join(',')
    const rows = db.all(
      `SELECT DISTINCT c.client_id, cl.first_name, cl.last_name, c.error_message
         FROM communications c JOIN clients cl ON cl.id = c.client_id
        WHERE c.direction='outgoing' AND c.delivery_status IN ('failed','undelivered')
          AND c.error_message IN (${ph})
          AND (cl.sms_undeliverable IS NULL OR cl.sms_undeliverable = 0)`, reasons)
    let marked = 0
    for (const r of rows) {
      db.run("UPDATE clients SET sms_undeliverable=1, sms_undeliverable_reason=?, sms_undeliverable_at=? WHERE id=?",
        [r.error_message, new Date().toISOString(), r.client_id])
      marked++
    }
    res.json({ ok: true, marked, sample: rows.slice(0, 20).map(r => ({ id: r.client_id, name: `${r.first_name || ''} ${r.last_name || ''}`.trim(), reason: r.error_message })) })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ---- status changes ----
// Call notes + disposition on a communication row. "Do Not Call" flips the
// contact's opt-out so nothing (manual, automation, bulk) texts them again.
router.post('/:id/annotate', (req, res) => {
  const { notes, disposition } = req.body || {}
  const sets = [], vals = []
  if (notes !== undefined) { sets.push('notes=?'); vals.push(notes) }
  if (disposition !== undefined) { sets.push('disposition=?'); vals.push(disposition) }
  if (!sets.length) return res.json({ success: true })
  vals.push(Number(req.params.id))
  db.run(`UPDATE communications SET ${sets.join(', ')} WHERE id=?`, vals)
  // Automation trigger: a call outcome was set.
  if (disposition) {
    const cc = db.get('SELECT client_id FROM communications WHERE id=?', [Number(req.params.id)])
    if (cc?.client_id) import('./automations.js').then(m => m.emitAutomationEvent('call_disposition', cc.client_id, { disposition }, `disp_${req.params.id}_${disposition}`)).catch(() => {})
  }
  // "Do not call" during a call → set the lead's status to Do Not Contact. That
  // status pulls the lead out of every active drip + automation campaign
  // (stopSequencesForClient) and excludes them from bulk/automated outreach.
  // It does NOT set the text opt-out — only a STOP reply to our number does that.
  if (String(disposition || '').toLowerCase() === 'do not call') {
    const c = db.get('SELECT client_id FROM communications WHERE id=?', [Number(req.params.id)])
    if (c?.client_id) {
      db.run("UPDATE clients SET status='donotcontact', updated_at=? WHERE id=?", [new Date().toISOString(), c.client_id])
      const removed = stopSequencesForClient(c.client_id, 'do not call disposition')
      return res.json({ success: true, marked_do_not_contact: true, removed })
    }
  }
  res.json({ success: true })
})
router.post('/:id/read', (req, res) => { db.run("UPDATE communications SET status='read' WHERE id=?", [Number(req.params.id)]); res.json({ success: true }) })
router.post('/:id/unread', (req, res) => { db.run("UPDATE communications SET status='unread' WHERE id=?", [Number(req.params.id)]); res.json({ success: true }) })
router.post('/thread/:clientId/read', (req, res) => { db.run("UPDATE communications SET status='read' WHERE client_id=? AND status='unread'", [Number(req.params.clientId)]); res.json({ success: true }) })
router.post('/thread/:clientId/close', (req, res) => { db.run("UPDATE communications SET status='closed' WHERE client_id=?", [Number(req.params.clientId)]); res.json({ success: true }) })
router.delete('/:id', (req, res) => { db.run('DELETE FROM communications WHERE id=?', [Number(req.params.id)]); res.json({ success: true }) })

// ---- BULK TEXT campaign: dedup phones, exclude STOP opt-outs + no-phone, then
// queue sends in the background (safe pacing) so the request returns immediately.
// Returns the recipient breakdown up front; sent messages appear in the inbox. ----
router.post('/bulk-text', async (req, res) => {
  const { client_ids, body, bodies, template_id, name, created_by } = req.body || {}
  if (!Array.isArray(client_ids) || !client_ids.length) return res.status(400).json({ error: 'Select at least one recipient.' })
  // Multi-part: `bodies` is an ordered list of texts sent to each recipient in sequence
  // (e.g. a 3-part FSBO step). Falls back to the single `body`/template for compatibility.
  let parts = Array.isArray(bodies) ? bodies.map(b => String(b || '').trim()).filter(Boolean) : []
  if (!parts.length) {
    let msg0 = body
    if (template_id) { const t = db.get('SELECT body FROM templates WHERE id=?', [Number(template_id)]); if (t) msg0 = msg0 || t.body }
    if (msg0 && String(msg0).trim()) parts = [String(msg0).trim()]
  }
  if (!parts.length) return res.status(400).json({ error: 'A message is required.' })
  // No mass texts on US holidays (Central). Individual manual replies still work.
  if (isUsHoliday()) return res.status(400).json({ error: "It's a US holiday — mass texting is paused so nothing goes out to leads today.", holiday: true })
  if (automatedTextsOff()) return res.status(400).json({ error: 'Automated texts are switched off in Settings, so mass texting is paused too. Nothing was sent. One-to-one texts still work.', switched_off: true })
  const msg = parts.join('\n\n')   // combined form for the campaign record + dup guard
  const { sendSms, twilioConfigured } = await import('../twilio.js')
  if (!twilioConfigured()) return res.status(400).json({ error: 'Texting isn’t connected yet.' })
  const hub = process.env.HUB_BASE_URL || 'https://realestate-hub-1rzu.onrender.com'
  // Double-launch guard: an identical body/name campaign started in the last 2 minutes
  // is almost certainly an accidental re-submit.
  const dupCampaign = db.get("SELECT id FROM text_campaigns WHERE ((name IS NOT NULL AND name = ?) OR body = ?) AND created_at >= datetime('now','-120 seconds') LIMIT 1", [name || null, msg])
  if (dupCampaign && !req.body?.force) return res.status(409).json({ error: 'An identical campaign was just launched moments ago. Re-send anyway?', duplicate: true })
  // Resolve the recipient list synchronously: dedup by phone, drop no-phone + STOP + Do Not Contact,
  // and skip anyone the AI or a human is actively handling / who was just texted (collision guard).
  const { canAutomatedSend } = await import('../ai-followup/policy.js')
  const seen = new Set(); const recipients = []
  let noPhone = 0, optedOut = 0, duplicates = 0, doNotContact = 0, collision = 0
  for (const cid of client_ids) {
    const c = db.get('SELECT * FROM clients WHERE id=?', [Number(cid)])
    const key = c && c.phone ? String(c.phone).replace(/\D/g, '').slice(-10) : ''
    if (!c || key.length < 10) { noPhone++; continue }
    if (seen.has(key)) { duplicates++; continue }
    seen.add(key)
    if (c.hub_text_opt_out) { optedOut++; continue }   // STOP-to-our-number
    if (isStopStatus(c.status)) { doNotContact++; continue }   // Do Not Contact / Junk — no campaign blasts
    // Agent-initiated blast: honor the chosen time (no quiet-hours block), but never
    // stack on an active AI/human conversation or a text we just sent.
    const gate = canAutomatedSend(c, { source: 'bulk', dedupMinutes: 60, respectQuietHours: false })
    if (!gate.ok) { collision++; continue }
    recipients.push(c)
  }
  // Record the campaign up front for auditing.
  const camp = db.run('INSERT INTO text_campaigns (name, created_by, body, template_id, total, queued, excluded_no_phone, excluded_stop, excluded_dnc, excluded_dup, status) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    [name || null, created_by || null, msg, template_id || null, client_ids.length, recipients.length, noPhone, optedOut, doNotContact, duplicates, 'sending'])
  const campaignId = camp.lastInsertRowid
  // Fire the sends in the background so we never hit the HTTP timeout on big lists.
  // Pace BETWEEN people so a blast doesn't fire all at once (better deliverability + looks
  // human). Configurable via pace_seconds; default a natural 5 to 8 second gap, jittered.
  const paceOverrideMs = Number(req.body?.pace_seconds) > 0 ? Number(req.body.pace_seconds) * 1000 : null
  ;(async () => {
    let sent = 0
    for (const c of recipients) {
      try {
        const name2 = `${c.first_name || ''} ${c.last_name || ''}`.trim()
        let anySent = false
        const personPaceMs = paceOverrideMs != null ? paceOverrideMs : (5000 + Math.floor(Math.random() * 3000))
        for (let pi = 0; pi < parts.length; pi++) {
          const outText = fillTemplate(parts[pi], c).replace(/\{\{[^}]+\}\}/g, '').replace(/[ \t]{2,}/g, ' ').trim()
          if (!outText) continue
          const r = await sendSms(c.phone, outText, { statusCallback: hub + '/api/inbox/twilio-status' })
          db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, delivery_status, campaign_id, occurred_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            ['text', 'outgoing', c.id, name2, r.from || '', c.phone, outText.replace(/\s+/g, ' ').slice(0, 160), outText, 'twilio_' + r.sid, `c${c.id}_text`, 'read', r.status || 'queued', campaignId, nowIso()])
          anySent = true
          // ~5s between parts to the same person so they arrive in order; then the per-person pace.
          await new Promise(rs => setTimeout(rs, pi < parts.length - 1 ? 5000 : personPaceMs))
        }
        if (anySent) sent++
      } catch (e) {
        console.error('[bulk-text] send error:', e.message)
        try { const { recordFailure } = await import('../failures.js'); recordFailure('bulk', { ref: c.id, summary: `Bulk text failed to ${c.first_name || ''} ${c.last_name || ''}`.trim(), error: e.message }) } catch {}
      }
    }
    db.run("UPDATE text_campaigns SET status='sent', queued=?, completed_at=? WHERE id=?", [sent, nowIso(), campaignId])
    console.log(`[bulk-text] campaign ${campaignId} done: sent ${sent}`)
  })()
  res.json({ campaign_id: campaignId, queued: recipients.length, excluded: { no_phone: noPhone, opted_out_stop: optedOut, do_not_contact: doNotContact, duplicate_number: duplicates, active_conversation: collision }, total: client_ids.length })
})

// ---- bulk campaign list + per-campaign live counts (delivered/failed/replies/opt-outs) ----
router.get('/campaigns', (_req, res) => {
  const rows = db.all('SELECT * FROM text_campaigns ORDER BY id DESC LIMIT 100')
  const out = rows.map(camp => {
    const agg = db.get(`SELECT
        COUNT(*) sent,
        SUM(CASE WHEN delivery_status='delivered' THEN 1 ELSE 0 END) delivered,
        SUM(CASE WHEN delivery_status IN ('failed','undelivered') THEN 1 ELSE 0 END) failed
      FROM communications WHERE campaign_id=? AND direction='outgoing'`, [camp.id]) || {}
    // replies = distinct recipients who texted us back after the campaign started
    const replies = db.get(`SELECT COUNT(DISTINCT client_id) n FROM communications
      WHERE direction='incoming' AND channel='text' AND occurred_at > ?
        AND client_id IN (SELECT DISTINCT client_id FROM communications WHERE campaign_id=?)`, [camp.created_at, camp.id])?.n || 0
    const optOuts = db.get(`SELECT COUNT(*) n FROM clients WHERE hub_text_opt_out=1 AND id IN (SELECT DISTINCT client_id FROM communications WHERE campaign_id=?)`, [camp.id])?.n || 0
    // WHY the failed ones failed (Twilio error text captured by the status webhook).
    const failureReasons = (agg.failed || 0) > 0 ? db.all(`SELECT COALESCE(error_message, 'no reason recorded') reason, COUNT(*) n
      FROM communications WHERE campaign_id=? AND direction='outgoing' AND delivery_status IN ('failed','undelivered')
      GROUP BY COALESCE(error_message, 'no reason recorded') ORDER BY n DESC`, [camp.id]) : []
    return { ...camp, sent: agg.sent || 0, delivered: agg.delivered || 0, failed: agg.failed || 0, replies, opt_outs: optOuts, failure_reasons: failureReasons }
  })
  res.json(out)
})

// ---- SCHEDULED one-to-one texts: queue now, a background tick sends at send_at ----
router.post('/schedule-text', (req, res) => {
  const { client_id, body, media, send_at, created_by, timezone } = req.body || {}
  const cid = Number(client_id) || null
  const mediaArr = Array.isArray(media) ? media.filter(Boolean).slice(0, 10) : []
  if (!body && !mediaArr.length) return res.status(400).json({ error: 'A message is required.' })
  const when = new Date(send_at)
  if (!send_at || isNaN(when.getTime())) return res.status(400).json({ error: 'A valid send time is required.' })
  if (when.getTime() < Date.now() + 30000) return res.status(400).json({ error: 'Pick a time at least a minute in the future.' })
  const c = cid ? db.get('SELECT id, phone, hub_text_opt_out, sms_undeliverable, sms_undeliverable_reason, status FROM clients WHERE id=?', [cid]) : null
  if (cid && !c) return res.status(404).json({ error: 'client not found' })
  if (c && !c.phone) return res.status(400).json({ error: 'no phone on file for this contact' })
  if (c && c.hub_text_opt_out) return res.status(400).json({ error: 'this contact replied STOP to our number — texting is blocked' })
  // no point scheduling a text to a number the carrier has already refused
  if (c && c.sms_undeliverable) return res.status(400).json({ error: `this number can't receive texts — ${c.sms_undeliverable_reason || 'carrier reported it undeliverable'} (you can still call)` })
  const r = db.run('INSERT INTO scheduled_texts (client_id, phone, body, media_url, send_at, timezone, created_by) VALUES (?,?,?,?,?,?,?)',
    [cid, c ? c.phone : (req.body?.phone || null), body || '', mediaArr.length ? JSON.stringify(mediaArr.map(u => ({ url: u, type: 'image' }))) : null, when.toISOString(), timezone || null, created_by || null])
  res.json({ success: true, id: r.lastInsertRowid, send_at: when.toISOString() })
})
router.get('/scheduled', (req, res) => {
  const cid = Number(req.query.client_id) || null
  const rows = cid
    ? db.all("SELECT * FROM scheduled_texts WHERE client_id=? AND status='scheduled' ORDER BY send_at ASC", [cid])
    : db.all("SELECT * FROM scheduled_texts WHERE status='scheduled' ORDER BY send_at ASC LIMIT 200")
  res.json(rows)
})
router.post('/scheduled/:id/cancel', (req, res) => {
  db.run("UPDATE scheduled_texts SET status='canceled' WHERE id=? AND status='scheduled'", [Number(req.params.id)])
  res.json({ success: true })
})
// Send a scheduled text immediately instead of waiting for its send_at.
router.post('/scheduled/:id/send-now', async (req, res) => {
  try { const m = await import('../scheduled-texts.js'); res.json(await m.sendScheduledNow(Number(req.params.id))) }
  catch (e) { res.status(500).json({ ok: false, error: e.message }) }
})

// ---- VOICEMAIL DROP: during a live outbound call that reached the callee's
// voicemail, redirect the callee leg to play a saved recording, then hang up. ----
router.post('/drop-voicemail', async (req, res) => {
  const { parent_sid, voicemail_id, url } = req.body || {}
  let audioUrl = url
  if (!audioUrl && voicemail_id) { const v = db.get('SELECT url FROM voicemails WHERE id=?', [Number(voicemail_id)]); audioUrl = v?.url }
  if (!audioUrl) return res.status(400).json({ error: 'Pick a voicemail to drop.' })
  const { vmDropChildMap } = await import('../voice-state.js')
  let childSid = parent_sid ? vmDropChildMap.get(parent_sid)?.childSid : null
  if (!childSid) { // fallback: the most recent active callee leg (single softphone)
    let latest = null
    for (const [, val] of vmDropChildMap) if (!latest || val.at > latest.at) latest = val
    childSid = latest?.childSid
  }
  if (!childSid) return res.status(409).json({ error: 'No active call to drop into. Drop once the call is connected to their voicemail.' })
  try {
    const { updateCallTwiml } = await import('../twilio.js')
    await updateCallTwiml(childSid, `<Response><Play>${escHtml(audioUrl)}</Play><Hangup/></Response>`)
    if (parent_sid) db.run("UPDATE communications SET disposition='Left voicemail' WHERE external_id=?", ['twiliocall_' + parent_sid])
    res.json({ success: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ---- contact search for the composer (name / email / phone) ----
router.get('/contacts', (req, res) => {
  const q = (req.query.q || '').trim()
  if (q.length < 2) return res.json([])
  const like = `%${q}%`
  const rows = db.all(
    `SELECT id, first_name, last_name, email, phone FROM clients
     WHERE (first_name || ' ' || last_name LIKE ? OR email LIKE ? OR phone LIKE ?)
     AND status NOT IN ('archived','junk') ORDER BY first_name LIMIT 12`, [like, like, like])
  res.json(rows)
})

// ---- compose + send (Email now; Text arrives with Twilio) ----
router.post('/send', async (req, res) => {
  const { channel, subject, body } = req.body || {}
  const client_ids = Array.isArray(req.body?.client_ids) ? req.body.client_ids : []
  // Raw phone recipients (e.g. team agents not in the CRM): [{ phone, name }] or ["+1..."].
  const rawPhones = Array.isArray(req.body?.phones) ? req.body.phones.map(p => (typeof p === 'string' ? { phone: p } : p)).filter(p => p && p.phone) : []
  // media: array of public https URLs (from /upload-media) to attach as MMS
  const media = Array.isArray(req.body?.media) ? req.body.media.filter(Boolean).slice(0, 10) : []
  // attachments: real email attachments, base64 inline (see cleanEmailAttachments).
  const att = cleanEmailAttachments(req.body?.attachments)
  if (att.error) return res.status(400).json({ error: att.error })
  if (att.ok.length && channel !== 'email') {
    return res.status(400).json({ error: 'A text cannot carry a file attachment. Send it as an email, or attach a photo instead.' })
  }
  if (!client_ids.length && !rawPhones.length) return res.status(400).json({ error: 'Add at least one recipient.' })
  if (!body && !(channel === 'text' && media.length)) return res.status(400).json({ error: 'A message is required.' })

  // ---- TEXT (Twilio) ----
  if (channel === 'text') {
    const { sendSms, twilioConfigured } = await import('../twilio.js')
    if (!twilioConfigured()) return res.status(400).json({ error: 'Texting isn’t connected yet — add your Twilio details in Settings and turn it on.' })
    const hub = process.env.HUB_BASE_URL || 'https://realestate-hub-1rzu.onrender.com'
    const results = []
    for (const cid of client_ids) {
      const c = db.get('SELECT * FROM clients WHERE id = ?', [Number(cid)])
      const savedNums = c ? [c.phone, ...String(c.alt_phones || '').split(',')].map(p => String(p || '').trim()).filter(Boolean) : []
      if (!c || !savedNums.length) { results.push({ client_id: cid, ok: false, error: 'no phone on file' }); continue }
      if (c.hub_text_opt_out) { results.push({ client_id: cid, ok: false, error: 'replied STOP to our number — texting blocked (you can still call)' }); continue }
      // The number itself cannot receive a text - a landline, or one the carrier says
      // does not exist. Automations already skip these; the Hub's own send did not, so a
      // person could keep paying to text a landline (John, 2026-10-08). Editing the phone
      // clears the flag, because the verdict belonged to the old number.
      if (c.sms_undeliverable) {
        results.push({ client_id: cid, ok: false,
          error: `this number can't receive texts — ${c.sms_undeliverable_reason || 'carrier reported it undeliverable'} (you can still call)` })
        continue
      }
      // Optional per-send number pick (single recipient only): must be one of the
      // lead's saved numbers — primary or alt — never an arbitrary number.
      let dest = savedNums[0]
      const want10 = client_ids.length === 1 ? String(req.body?.to_phone || '').replace(/\D/g, '').slice(-10) : ''
      if (want10) {
        const hit = savedNums.find(p => p.replace(/\D/g, '').slice(-10) === want10)
        if (!hit) { results.push({ client_id: cid, ok: false, error: 'that number is not saved on this lead' }); continue }
        dest = hit
      }
      const name = `${c.first_name || ''} ${c.last_name || ''}`.trim()
      // Fill merge fields per recipient, then strip any UNRESOLVED {{...}} so a
      // customer never receives a raw placeholder.
      const outText = fillTemplate(body || '', c).replace(/\{\{[^}]+\}\}/g, '').replace(/[ \t]{2,}/g, ' ').trim()
      if (!outText && !media.length) { results.push({ client_id: cid, ok: false, error: 'message empty after merge fields' }); continue }
      try {
        const r = await sendSms(dest, outText, { statusCallback: hub + '/api/inbox/twilio-status', mediaUrls: media })
        const preview = (String(outText).replace(/\s+/g, ' ').trim() || (media.length ? `[${media.length} photo${media.length === 1 ? '' : 's'}]` : '')).slice(0, 160)
        db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, has_attachment, media_url, delivery_status, agent, sent_by_type, occurred_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          ['text', 'outgoing', c.id, name, r.from || '', dest, null, preview, outText, 'twilio_' + r.sid, `c${c.id}_text`, 'read', media.length ? 1 : 0, media.length ? JSON.stringify(media.map(u => ({ url: u, type: 'image' }))) : null, r.status || 'queued', req.body?.agent || null, 'human', nowIso()])
        // A human texting an AI-managed lead → AI backs off (only if AI already touched this lead).
        if (db.get('SELECT client_id FROM ai_lead_state WHERE client_id=?', [c.id])) { try { const { humanTakeover } = await import('../ai-followup/state.js'); humanTakeover(c.id, 'agent sent a text') } catch {} }
        results.push({ client_id: cid, ok: true })
      } catch (e) { results.push({ client_id: cid, ok: false, error: e.message }) }
    }
    // Raw phone recipients: an inspector, a lender, the other agent. Usually nobody in the
    // CRM, but "usually" was doing far too much work here (John, 2026-10-21).
    //
    // Josh the inspector WAS a lead, record 35885. Texting him by number logged the send
    // against client_id NULL in thread u_3193897599, while his reply matched his record and
    // landed on his profile. One conversation, two places, neither showing the other half.
    //
    // The old comment said "no CRM record, no consumer compliance gate", which is only true
    // while the first half holds. If the number belongs to someone who replied STOP, typing
    // it by hand was a way around their opt-out. So resolve the number first: a match is
    // treated as the person they are, gates and all, and only a genuine stranger takes the
    // ungated path.
    for (const rp of rawPhones) {
      const outText = String(body || '').replace(/\{\{[^}]+\}\}/g, '').replace(/[ \t]{2,}/g, ' ').trim()
      if (!outText && !media.length) { results.push({ phone: rp.phone, ok: false, error: 'empty message' }); continue }
      const p10 = phoneKey(rp.phone)
      const known = p10
        ? db.all("SELECT id, first_name, last_name, phone, alt_phones, hub_text_opt_out, sms_undeliverable, sms_undeliverable_reason FROM clients WHERE merged_into IS NULL AND (phone LIKE ? OR alt_phones LIKE ?)", ['%' + p10.slice(-4), '%' + p10.slice(-4) + '%'])
          .find(c => phoneKey(c.phone) === p10 || String(c.alt_phones || '').split(',').some(p => phoneKey(p.trim()) === p10))
        : null
      if (known?.hub_text_opt_out) {
        results.push({ phone: rp.phone, ok: false, error: `${`${known.first_name || ''} ${known.last_name || ''}`.trim() || 'this contact'} replied STOP to our number — texting blocked (you can still call)` })
        continue
      }
      if (known?.sms_undeliverable) {
        results.push({ phone: rp.phone, ok: false, error: `this number can't receive texts — ${known.sms_undeliverable_reason || 'carrier reported it undeliverable'} (you can still call)` })
        continue
      }
      try {
        const r = await sendSms(rp.phone, outText, { statusCallback: hub + '/api/inbox/twilio-status', mediaUrls: media })
        // No profile for this number: create one in Junk now that we have texted them (see
        // createProfileForTextedNumber). Only after a successful send, so a failed text never
        // leaves an empty profile behind.
        let target = known, created = false
        // The text is already sent: a failure here must never lose its record, so it falls back
        // to the UNKNOWN thread exactly as before and is put on the failures list.
        if (!target && p10) {
          try { const made = createProfileForTextedNumber(rp.phone, rp.name); if (made) { target = made; created = !!made.created } }
          catch (pe) {
            console.error('[inbox] auto profile for texted number failed:', pe.message)
            import('../failures.js').then(m => m.recordFailure('inbox', { ref: 'auto-profile', summary: 'Could not create a profile for a texted number (text was sent and logged under Unknown)', error: pe.message })).catch(() => {})
          }
        }
        const name = target ? (`${target.first_name || ''} ${target.last_name || ''}`.trim() || fmtPhone(rp.phone)) : (rp.name || fmtPhone(rp.phone))
        db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, has_attachment, media_url, delivery_status, agent, sent_by_type, occurred_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          ['text', 'outgoing', target ? target.id : null, name, r.from || '', rp.phone, (outText || `[${media.length} photo]`).slice(0, 160), outText, 'twilio_' + r.sid, target ? `c${target.id}_text` : `u_${p10}`, 'read', media.length ? 1 : 0, media.length ? JSON.stringify(media.map(u => ({ url: u, type: 'image' }))) : null, r.status || 'queued', req.body?.agent || null, 'human', nowIso()])
        // A human texting an AI-managed lead means the AI stands down, same as any other
        // send to that person. Reaching them by number instead of by record changes nothing.
        if (known && db.get('SELECT client_id FROM ai_lead_state WHERE client_id=?', [known.id])) {
          try { const { humanTakeover } = await import('../ai-followup/state.js'); humanTakeover(known.id, 'agent sent a text') } catch {}
        }
        results.push({ phone: rp.phone, ok: true, client_id: target ? target.id : null, matched: !!known, profile_created: created })
      } catch (e) { results.push({ phone: rp.phone, ok: false, error: e.message }) }
    }
    return res.json({ sent: results.filter(r => r.ok).length, results })
  }

  // ---- EMAIL (SendGrid) ----
  if (!subject) return res.status(400).json({ error: 'Subject and message are required.' })
  if (client_ids.length > 1 && isEmailBlackoutDay()) return res.status(400).json({ error: 'Emails to several people are paused for the holidays (Dec 24, 25, 31, Jan 1, 2; this year Dec 24 - Jan 3). Nothing was sent.', holiday: true })
  if (client_ids.length > 1 && automatedEmailsOff()) return res.status(400).json({ error: 'Automated emails are switched off in Settings, so emails to several people are paused too. Nothing was sent. One-to-one emails still work.', switched_off: true })
  const results = []
  for (const cid of client_ids) {
    const c = db.get('SELECT * FROM clients WHERE id = ?', [Number(cid)])
    const hard = emailHardBlock(c)
    if (hard) { results.push({ client_id: cid, ok: false, error: hard }); continue }
    // Opted-out contacts are allowed (tagged in the UI), per team policy.
    const name = `${c.first_name || ''} ${c.last_name || ''}`.trim()
    try {
      const { withPersonalBcc } = await import('./email.js')
      const sg = await sendViaSendGrid(c.email, name, subject, body, null, [], att.ok, withPersonalBcc([], c.email), 'inbox_compose')
      // The email_log row is what SendGrid's events are matched to (by message id). Without
      // it this send's opens, clicks and - now that it carries one - its unsubscribe were
      // dropped on arrival, and the lead stayed marked emailable after opting out.
      try {
        db.run(`INSERT INTO email_log (client_id, to_email, subject, body, status, provider, provider_message_id, sent_by, attachments, has_attachment)
                VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [c.id, c.email, subject, body, 'sent', 'sendgrid', sg?.messageId || null, 'team',
            att.ok.length ? JSON.stringify(att.ok.map(a => ({ filename: a.filename, type: a.type }))) : null,
            att.ok.length ? 1 : 0])
      } catch (le) { console.error('[inbox] email_log row not written:', le.message) }
      let preview = String(body).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
      if (att.ok.length) preview = `${preview} [${att.ok.map(a => a.filename).join(', ')}]`.slice(0, 200)
      db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, has_attachment, media_url, occurred_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ['email', 'outgoing', c.id, name, 'matt@mattsmithteam.com', c.email, subject, preview, body, `out_${Date.now()}_${c.id}`, `c${c.id}_email`, 'read',
          att.ok.length ? 1 : 0,
          // Filenames only. The base64 went to SendGrid and is not kept: see the note on
          // cleanEmailAttachments about what inline base64 did to this table.
          att.ok.length ? JSON.stringify(att.ok.map(a => ({ filename: a.filename, type: a.type }))) : null,
          nowIso()])
      results.push({ client_id: cid, ok: true })
    } catch (e) { results.push({ client_id: cid, ok: false, error: e.message }) }
  }
  res.json({ sent: results.filter(r => r.ok).length, results })
})

// One place to see both service balances in the Hub (Settings). Twilio balance is live;
// Anthropic does NOT expose a live credit balance to a normal API key, so we show the
// Hub's estimated AI spend from our own logs + a link to top up.
router.get('/service-balances', async (_req, res) => {
  const out = { twilio: {}, claude: {}, checked_at: new Date().toISOString() }
  try {
    const { twilioConfig } = await import('../twilio.js')
    const c = twilioConfig()
    if (c.sid && c.token) {
      const auth = 'Basic ' + Buffer.from(`${c.sid}:${c.token}`).toString('base64')
      const get = async (u) => { try { const r = await fetch(u, { headers: { Authorization: auth } }); return r.ok ? await r.json() : {} } catch { return {} } }
      const bal = await get(`https://api.twilio.com/2010-04-01/Accounts/${c.sid}/Balance.json`)
      const acct = await get(`https://api.twilio.com/2010-04-01/Accounts/${c.sid}.json`)
      out.twilio = { balance: bal.balance != null ? Number(bal.balance) : null, currency: bal.currency || 'USD', account_status: acct.status || null, reachable: bal.balance != null, top_up_url: 'https://console.twilio.com/us1/billing/manage-billing/billing-overview' }
    } else out.twilio = { error: 'Twilio not configured' }
  } catch (e) { out.twilio = { error: e.message } }
  try {
    const model = process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6'
    const m = model.toLowerCase()
    const rate = m.includes('opus') ? { i: 15 / 1e6, o: 75 / 1e6 } : m.includes('haiku') ? { i: 0.8 / 1e6, o: 4 / 1e6 } : { i: 3 / 1e6, o: 15 / 1e6 }
    let r = { ti: 0, tout: 0, n: 0 }
    try { r = db.get("SELECT COALESCE(SUM(tokens_input),0) ti, COALESCE(SUM(tokens_output),0) tout, COUNT(*) n FROM ai_actions WHERE created_at >= datetime('now','-30 days') AND status='success'") || r } catch {}
    const savedBal = db.getSetting('anthropic_balance', '')
    out.claude = {
      model, live_balance_available: false,
      saved_balance: savedBal !== '' && savedBal != null ? Number(savedBal) : null,
      saved_balance_at: db.getSetting('anthropic_balance_at', '') || null,
      est_spend_30d: +(((r.ti || 0) * rate.i) + ((r.tout || 0) * rate.o)).toFixed(2),
      ai_actions_30d: r.n || 0,
      note: 'Anthropic doesn\'t expose a live balance via the API, so enter what the console shows and it\'ll be saved here. The estimate below is only partial AI usage from the Hub logs.',
      billing_url: 'https://console.anthropic.com/settings/billing',
    }
  } catch (e) { out.claude = { error: e.message } }
  res.json(out)
})

// Save the Anthropic remaining balance the user reads off the console (no API to pull it).
router.post('/claude-balance', (req, res) => {
  const b = Number(req.body?.balance)
  if (!isFinite(b)) return res.status(400).json({ error: 'balance must be a number' })
  db.setSetting('anthropic_balance', String(b))
  db.setSetting('anthropic_balance_at', new Date().toISOString())
  res.json({ ok: true, saved_balance: b, saved_balance_at: db.getSetting('anthropic_balance_at', '') })
})

// Backfill emails FSBO leads texted us. Scans inbound texts for an email address and writes it
// to the lead's profile ONLY when their current email is empty or a @notvalidemail placeholder
// (never overwrites a real email). ?dry=1 previews. Also updatable for any tag via ?scope=all.
router.post('/backfill-fsbo-emails', (req, res) => {
  const dry = req.query.dry === '1' || req.body?.dry === true
  const all = req.query.scope === 'all'
  const EMAIL = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i
  // Inbound texts stored under a group/conversation (client_id NULL) — map by sender phone so a
  // lead's emailed-in reply is still found even when it lives in a single-participant conversation.
  const groupByPhone = new Map()
  for (const r of db.all("SELECT from_addr, body FROM communications WHERE client_id IS NULL AND channel='text' AND direction='incoming' AND from_addr IS NOT NULL")) {
    const k = phoneKey(r.from_addr); if (!k) continue
    if (!groupByPhone.has(k)) groupByPhone.set(k, [])
    groupByPhone.get(k).push(r.body)
  }
  const rows = db.all(`SELECT id, first_name, last_name, email, phone FROM clients
      WHERE merged_into IS NULL ${all ? '' : "AND fsbo_status IS NOT NULL AND fsbo_status != ''"}`)
  const out = { dry, scanned: rows.length, updated: 0, changes: [], skipped_has_real_email: [] }
  for (const c of rows) {
    const own = db.all("SELECT body FROM communications WHERE client_id=? AND channel='text' AND direction='incoming' ORDER BY occurred_at DESC", [c.id]).map(r => r.body)
    const k = phoneKey(c.phone)
    const bodies = [...own, ...(k ? (groupByPhone.get(k) || []) : [])]
    let found = null
    for (const b of bodies) { const m = String(b || '').match(EMAIL); if (m && !/notvalidemail/i.test(m[0])) { found = m[0].trim(); break } }
    if (!found) continue
    const cur = String(c.email || '')
    const placeholder = !cur || /notvalidemail/i.test(cur)
    if (!placeholder) { if (cur.toLowerCase() !== found.toLowerCase()) out.skipped_has_real_email.push(`${c.first_name} ${c.last_name}: keeps ${cur} (texted ${found})`); continue }
    out.changes.push(`${c.first_name} ${c.last_name}: ${cur || '(none)'} -> ${found}`)
    if (!dry) { db.run("UPDATE clients SET email=?, email_status='Valid', updated_at=? WHERE id=?", [found, new Date().toISOString(), c.id]); out.updated++ }
  }
  res.json(out)
})

// Import historical text history (e.g. copied from Sierra) onto Hub lead profiles. Matches each
// text to a lead by phone, inserts it as a text communication (deduped by a deterministic
// external_id), so the Hub timeline + the "Last Text In" column reflect texts sent/received
// elsewhere. Body: { texts: [{ phone, direction:'in'|'out', body, occurred_at, agent? }] }.
router.post('/import-texts', (req, res) => {
  const items = Array.isArray(req.body?.texts) ? req.body.texts : []
  if (!items.length) return res.status(400).json({ error: 'texts[] required' })
  const out = { matched: 0, inserted: 0, duplicate: 0, unmatched: [], errors: [] }
  for (const t of items) {
    try {
      const phone = String(t.phone || '')
      const client = matchClient('text', phone)
      if (!client) { out.unmatched.push(`${t.phone} — ${String(t.body || '').slice(0, 40)}`); continue }
      out.matched++
      const dir = /^in/i.test(t.direction) ? 'incoming' : 'outgoing'
      let occ = t.occurred_at ? new Date(t.occurred_at) : new Date()
      if (isNaN(occ.getTime())) occ = new Date()
      const occIso = occ.toISOString()
      const body = String(t.body || '').trim()
      const ext = 'import:' + client.id + ':' + createHash('sha1').update(dir + '|' + occIso + '|' + body).digest('hex').slice(0, 16)
      if (db.get('SELECT id FROM communications WHERE external_id=?', [ext])) { out.duplicate++; continue }
      const name = `${client.first_name || ''} ${client.last_name || ''}`.trim()
      const preview = body.replace(/\s+/g, ' ').slice(0, 160)
      db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, delivery_status, agent, sent_by_type, occurred_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ['text', dir, client.id, name, dir === 'incoming' ? phone : '', dir === 'outgoing' ? phone : '', preview, body, ext, `c${client.id}_text`, 'read',
         dir === 'outgoing' ? 'delivered' : null, t.agent || (dir === 'outgoing' ? 'Sierra' : null), 'sierra_import', occIso])
      out.inserted++
    } catch (e) { out.errors.push(e.message) }
  }
  res.json(out)
})

// Read-only: actual Twilio balance + today's & this month's Lookup usage/charges,
// so we can see exactly what the line-type scrub cost (not an estimate).
router.get('/twilio-usage', async (_req, res) => {
  const { twilioConfig } = await import('../twilio.js')
  const c = twilioConfig()
  if (!c.sid || !c.token) return res.status(400).json({ error: 'twilio not configured' })
  const auth = 'Basic ' + Buffer.from(`${c.sid}:${c.token}`).toString('base64')
  const get = async (u) => { try { const r = await fetch(u, { headers: { Authorization: auth } }); return await r.json() } catch (e) { return { error: e.message } } }
  const bal = await get(`https://api.twilio.com/2010-04-01/Accounts/${c.sid}/Balance.json`)
  const pick = (recs) => (recs || []).filter(r => /lookup/i.test(r.category)).map(r => ({ category: r.category, count: Number(r.count || 0), price: Number(r.price || 0), price_unit: r.price_unit }))
  const today = await get(`https://api.twilio.com/2010-04-01/Accounts/${c.sid}/Usage/Records/Today.json?PageSize=500`)
  const month = await get(`https://api.twilio.com/2010-04-01/Accounts/${c.sid}/Usage/Records/ThisMonth.json?PageSize=500`)
  const tRec = pick(today.usage_records), mRec = pick(month.usage_records)
  res.json({
    balance: bal.balance, currency: bal.currency,
    lookup_today: tRec, lookup_today_charge: +tRec.reduce((s, r) => s + r.price, 0).toFixed(4), lookup_today_count: tRec.reduce((s, r) => s + r.count, 0),
    lookup_month: mRec, lookup_month_charge: +mRec.reduce((s, r) => s + r.price, 0).toFixed(4), lookup_month_count: mRec.reduce((s, r) => s + r.count, 0),
  })
})

// Check ONE number before it becomes a lead: is it a real, textable number, and is it
// already in the Hub? Answers "is this a valid number?" without touching any client record.
//
// Cost discipline: the answer is cached in phone_lookups, so asking twice about the same
// number is free, and lookupLineType still honours the kill-switch and the daily cap.
router.get('/check-number', async (req, res) => {
  const raw = String(req.query.phone || '').trim()
  const digits = raw.replace(/\D/g, '')
  const d10 = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits
  if (d10.length !== 10) return res.json({ phone: raw, format_ok: false, why: 'a US number needs 10 digits' })
  const [npa, nxx] = [d10.slice(0, 3), d10.slice(3, 6)]
  // NANP structure: area code and exchange both start 2-9, and N11 codes are reserved.
  const structural = !(npa[0] < '2' || nxx[0] < '2' || /^[0-9]11$/.test(npa) || /^[0-9]11$/.test(nxx) || npa === '555' || nxx === '555')
  const e164 = '+1' + d10
  // Already ours?
  const known = db.all(`SELECT id, first_name, last_name, phone, type, status, source, hub_text_opt_out
                        FROM clients WHERE merged_into IS NULL
                          AND replace(replace(replace(replace(phone,'(',''),')',''),'-',''),' ','') LIKE ?`, ['%' + d10])
  let lookup = db.get('SELECT * FROM phone_lookups WHERE phone_key=?', [d10])
  let cached = !!lookup
  if (!lookup && structural) {
    const { lookupLineType } = await import('../twilio.js')
    const lt = await lookupLineType(e164)
    if (!lt.error) {
      db.run(`INSERT OR REPLACE INTO phone_lookups (phone_key, e164, valid, line_type, carrier_name, textable, checked_at)
              VALUES (?,?,?,?,?,?,?)`,
        [d10, e164, lt.valid ? 1 : 0, lt.line_type || null, lt.carrier_name || null, lt.textable ? 1 : 0, nowIso()])
      lookup = db.get('SELECT * FROM phone_lookups WHERE phone_key=?', [d10])
    } else lookup = { error: lt.error }
  }
  res.json({
    phone: raw, e164, format_ok: structural,
    area_code: npa,
    twilio: lookup ? {
      cached, valid: lookup.valid === 1 ? true : (lookup.valid === 0 ? false : null),
      line_type: lookup.line_type || null, carrier: lookup.carrier_name || null,
      textable: lookup.textable === 1 ? true : (lookup.textable === 0 ? false : null),
      checked_at: lookup.checked_at || null, error: lookup.error || null,
    } : null,
    in_hub: known.map(c => ({ id: c.id, name: `${c.first_name || ''} ${c.last_name || ''}`.trim(), phone: c.phone, type: c.type, status: c.status, source: c.source, opted_out: !!c.hub_text_opt_out })),
  })
})
// Twilio balance watch: what the alert would do right now. `dry` by default, so this can
// be checked any time without sending anything. POST ?send=1 forces a real email.
router.get('/balance-alert', async (req, res) => {
  try {
    const m = await import('../twilio-balance-alert.js')
    const out = await m.checkTwilioBalance({ dry: true })
    res.json({ ...out, recipients: m.alertRecipients(), threshold_setting: 'twilio_balance_alert_threshold', recipients_setting: 'twilio_balance_alert_to' })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
router.post('/balance-alert/test', async (_req, res) => {
  try { const m = await import('../twilio-balance-alert.js'); res.json(await m.checkTwilioBalance({ force: true })) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
// What line-type data we actually RETAINED from the lookups (read-only, no Twilio cost).
router.get('/line-type-stats', (_req, res) => {
  const checked = db.get("SELECT COUNT(*) n FROM clients WHERE sms_line_checked_at IS NOT NULL")?.n || 0
  const byType = db.all("SELECT COALESCE(NULLIF(sms_line_type,''),'(unknown)') t, COUNT(*) n FROM clients WHERE sms_line_checked_at IS NOT NULL GROUP BY 1 ORDER BY n DESC")
  const flaggedLookup = db.get("SELECT COUNT(*) n FROM clients WHERE sms_undeliverable=1 AND sms_undeliverable_reason LIKE 'Twilio Lookup%'")?.n || 0
  res.json({ unique_numbers_recorded: checked, by_line_type: byType, landlines_flagged_from_lookup: flaggedLookup })
})

// Kill-switch + status for Twilio Lookups (line-type). GET shows state + today's count;
// POST {disabled:true/false, daily_cap:N} flips the switch / cap. Safety after the 8/28 incident.
router.get('/twilio-lookup-switch', (_req, res) => {
  const dayKey = 'twilio_lookup_count_' + new Date().toISOString().slice(0, 10)
  res.json({
    disabled: db.getSetting('twilio_lookup_disabled', '0') === '1',
    daily_cap: Number(db.getSetting('twilio_lookup_daily_cap', '500')) || 500,
    used_today: Number(db.getSetting(dayKey, '0')) || 0,
  })
})
router.post('/twilio-lookup-switch', (req, res) => {
  if (typeof req.body?.disabled === 'boolean') db.setSetting('twilio_lookup_disabled', req.body.disabled ? '1' : '0')
  if (req.body?.daily_cap != null) db.setSetting('twilio_lookup_daily_cap', String(Math.max(0, Number(req.body.daily_cap) || 0)))
  res.json({ disabled: db.getSetting('twilio_lookup_disabled', '0') === '1', daily_cap: Number(db.getSetting('twilio_lookup_daily_cap', '500')) || 500 })
})

// Line-type scrub: run Twilio Lookup on AI-on leads and flag landlines / fixed VoIP as
// undeliverable (so they're dropped from the drip and never texted), improving sent rate.
// dry_run:true returns the candidate count + cost estimate. Processes up to `limit` per call
// (re-invoke while remaining>0). Sets sms_undeliverable + cancels their pending drip texts.
router.post('/scrub-line-types', async (req, res) => {
  const dryRun = req.body?.dry_run === true
  const limit = Math.min(Number(req.body?.limit) || 300, 600)
  // Only leads NOT already line-checked (sms_line_checked_at) so we never re-look-up a number.
  const rows = db.all(`SELECT c.id, c.phone, c.first_name, c.last_name FROM clients c
    WHERE c.merged_into IS NULL AND c.phone IS NOT NULL AND TRIM(c.phone) != ''
      AND (c.sms_undeliverable IS NULL OR c.sms_undeliverable = 0)
      AND c.sms_line_checked_at IS NULL
      AND ( EXISTS (SELECT 1 FROM ai_lead_state s WHERE s.client_id=c.id AND (s.ai_enabled=1 OR s.ai_managed=1))
         OR EXISTS (SELECT 1 FROM ai_scheduled_actions a WHERE a.client_id=c.id AND a.state='pending') )`)
  if (dryRun) return res.json({ candidates: rows.length, est_cost_usd: +(rows.length * 0.005).toFixed(2) })
  const batch = rows.slice(0, limit)
  const { lookupLineType } = await import('../twilio.js')
  const out = { checked: 0, mobile: 0, textable_other: 0, flagged_landline: 0, unknown: 0, errors: 0, flagged: [] }
  let idx = 0
  const worker = async () => {
    while (idx < batch.length) {
      const r = batch[idx++]
      const lt = await lookupLineType(r.phone)
      out.checked++
      if (lt.error) { out.errors++; continue }   // leave unchecked so a later run retries
      // Record the result so this number is never looked up again.
      try { db.run("UPDATE clients SET sms_line_type=?, sms_line_checked_at=? WHERE id=?", [lt.line_type || 'unknown', nowIso(), r.id]) } catch {}
      if (lt.textable === false) {
        out.flagged_landline++
        try { db.run("UPDATE clients SET sms_undeliverable=1, sms_undeliverable_reason=?, sms_undeliverable_at=? WHERE id=?", [`Twilio Lookup: ${lt.line_type}`, nowIso(), r.id]) } catch {}
        try { db.run("UPDATE ai_scheduled_actions SET state='canceled', error='landline/fixed-voip - removed from drip', updated_at=datetime('now') WHERE client_id=? AND state='pending'", [r.id]) } catch {}
        if (out.flagged.length < 100) out.flagged.push({ id: r.id, name: `${r.first_name || ''} ${r.last_name || ''}`.trim(), line_type: lt.line_type })
      } else if (lt.line_type === 'mobile') out.mobile++
      else if (lt.line_type) out.textable_other++
      else out.unknown++
    }
  }
  await Promise.all(Array.from({ length: 8 }, worker))
  out.remaining = Math.max(0, rows.length - batch.length)
  res.json(out)
})

// ===================== GROUP TEXTING (Twilio Conversations / group MMS) =====================
// Readiness check: is the account/number able to do true group MMS?
// Heal a group thread from Twilio's own record: insert any inbound group message the
// conversations-webhook missed (e.g. one that landed during a deploy's rolling swap).
// Idempotent — keyed to the same conv_<MessageSid> external_id the webhook writes.
export async function healGroupThread(convSid) {
  const { groupDeliveryReceipts } = await import('../twilio-conversations.js')
  const data = await groupDeliveryReceipts(String(convSid), 10)
  let inserted = 0
  const healed = []
  for (const m of (data.messages || []).filter(x => x.inbound && x.body)) {
    const ext = 'conv_' + m.message_sid
    if (db.get('SELECT id FROM communications WHERE external_id=?', [ext])) continue
    const author = m.author || ''
    const match = matchClient('text', author)
    const name = match ? `${match.first_name || ''} ${match.last_name || ''}`.trim() : fmtPhone(author)
    const when = m.date_created ? new Date(m.date_created).toISOString() : nowIso()
    db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, conversation_sid, occurred_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['text', 'incoming', match ? match.id : null, name, author, '', String(m.body).replace(/\s+/g, ' ').slice(0, 160), String(m.body), ext, 'grp_' + String(convSid), 'unread', String(convSid), when])
    inserted++
    healed.push({ from: name || author, body: String(m.body).slice(0, 60), at: when })
    if (match) notifyInboundText(match, String(m.body), author, { group: true }).catch(() => {})
  }
  return { ok: true, inserted, healed, scanned: (data.messages || []).length }
}
// Scheduled safety net: every group thread with activity in the last 14 days is
// re-checked against Twilio's own record, so an inbound reply whose webhook write
// was lost (deploy rolling swap, transient error) reappears within minutes —
// with the real sender's name, since Twilio stores the author of every message.
export async function resyncRecentGroupThreads() {
  const sids = db.all(`SELECT DISTINCT conversation_sid s FROM communications
    WHERE conversation_sid IS NOT NULL AND occurred_at >= datetime('now','-14 days')
    UNION SELECT DISTINCT replace(thread_key,'grp_','') s FROM communications
    WHERE thread_key LIKE 'grp_%' AND occurred_at >= datetime('now','-14 days')`).map(r => r.s).filter(Boolean).slice(0, 20)
  let healedTotal = 0
  for (const sid of sids) {
    try { const r = await healGroupThread(sid); healedTotal += r.inserted } catch {}
  }
  if (healedTotal) console.log(`[group-resync] healed ${healedTotal} missed group message(s)`)
  return { threads: sids.length, healed: healedTotal }
}
router.post('/group-resync/:convSid', async (req, res) => {
  try { res.json(await healGroupThread(String(req.params.convSid))) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
// Per-recipient delivery receipts for a group thread's recent sends.
router.get('/group-receipts/:convSid', async (req, res) => {
  try { const { groupDeliveryReceipts } = await import('../twilio-conversations.js'); res.json(await groupDeliveryReceipts(String(req.params.convSid))) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
// Read-only: who is ACTUALLY in a group conversation right now vs who the Hub thinks is.
// Matt reported not receiving the 2026-10-06 Deutsch group text; the Hub's snapshot listed
// him but Twilio's live roster is the only thing that governs who a send reaches.
// Read-only audit of EVERY group conversation the Hub has sent into: which ones Twilio can
// still reach, and which have quietly emptied out. Answers "did that group text actually
// land?" for past sends, which nothing could answer before 2026-10-06.
router.get('/group-audit', async (_req, res) => {
  try {
    const { conversationRoster } = await import('../twilio-conversations.js')
    const rows = db.all(`SELECT conversation_sid sid, COUNT(*) sends, MAX(occurred_at) last_sent,
                                MAX(contact_name) label
                         FROM communications
                         WHERE conversation_sid IS NOT NULL AND direction='outgoing'
                         GROUP BY conversation_sid ORDER BY last_sent DESC`)
    const out = []
    for (const r of rows) {
      try {
        const k = await conversationRoster(r.sid)
        const live = (k.live_participants || []).length
        const snap = (k.hub_snapshot || []).length
        out.push({
          conversation_sid: r.sid, label: r.label, sends: r.sends, last_sent: r.last_sent,
          live, snapshot: snap,
          verdict: live === 0 ? 'reaches nobody' : (snap && live < snap ? `missing ${snap - live}` : 'ok'),
          not_reached: k.missing_from_twilio || [],
        })
      } catch (e) { out.push({ conversation_sid: r.sid, label: r.label, sends: r.sends, last_sent: r.last_sent, error: e.message }) }
    }
    res.json({ conversations: out.length, broken: out.filter(x => x.verdict && x.verdict !== 'ok').length, rows: out })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
router.get('/group-roster/:convSid', async (req, res) => {
  try { const { conversationRoster } = await import('../twilio-conversations.js'); res.json(await conversationRoster(String(req.params.convSid))) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
// One-off diagnostic: can one Twilio number hold the same person in two Group MMS
// conversations? Sends no messages and works in a throwaway Conversations Service that it
// deletes afterwards. See server/gmms-binding-test.js for why this cannot be read from the
// docs. Must sit above '/group-:something' style routes.
router.post('/gmms-binding-test', async (req, res) => {
  try {
    const { runGmmsBindingTest } = await import('../gmms-binding-test.js')
    res.json(await runGmmsBindingTest({
      matt: req.body?.matt,
      john: req.body?.john,
      prodConversationSid: req.body?.prod_conversation_sid || null,
    }))
  } catch (e) { res.status(500).json({ error: e.message, stack: String(e.stack || '').split('\n').slice(0, 4) }) }
})
// What texting actually cost, straight from Twilio's billing records. Read-only.
// Group texts bill as MMS even with no picture attached, and bill per recipient, so this
// answers "is the group costing more" with numbers rather than an estimate.
router.get('/twilio-costs', async (req, res) => {
  try {
    const { twilioCostBreakdown } = await import('../twilio-costs.js')
    res.json(await twilioCostBreakdown({ days: Number(req.query.days) || 2, limit: Number(req.query.limit) || 200 }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})
router.get('/group-status', async (_req, res) => {
  try { const { conversationsStatus } = await import('../twilio-conversations.js'); res.json(await conversationsStatus()) }
  catch (e) { res.status(500).json({ error: e.message }) }
})
// One-time setup: provision the Conversations service + point its webhook at the Hub.
router.post('/group-setup', async (_req, res) => {
  try {
    const { ensureConversationsWebhook } = await import('../twilio-conversations.js')
    const hub = process.env.HUB_BASE_URL || 'https://realestate-hub-1rzu.onrender.com'
    res.json({ service_sid: await ensureConversationsWebhook(hub), webhook: hub + '/api/inbox/conversations-webhook' })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
// Send a group text: one real group-MMS conversation to all recipients.
// recipients: [{ client_id?, phone, name }]  — compliance-checked for known clients.
router.post('/group-text', async (req, res) => {
  const body = String(req.body?.body || '').trim()
  const raw = Array.isArray(req.body?.recipients) ? req.body.recipients : []
  if (!body) return res.status(400).json({ error: 'A message is required.' })
  // Resolve + compliance-check known clients; keep raw phones (team agents) as-is.
  const recipients = [], blocked = []
  for (const r of raw) {
    if (r.client_id) {
      const c = db.get('SELECT * FROM clients WHERE id=?', [Number(r.client_id)])
      if (!c || !(r.phone || c.phone)) { blocked.push({ ...r, reason: 'no phone' }); continue }
      if (c.hub_text_opt_out) { blocked.push({ name: `${c.first_name || ''} ${c.last_name || ''}`.trim(), reason: 'replied STOP' }); continue }
      // The 1:1 send has always refused a number the carrier says cannot receive a text.
      // This path skipped that check, which barely showed while the group button was the
      // only way in; from 2026-11-13 the composer routes EVERY multi-recipient text through
      // here, so the same gate has to hold.
      if (c.sms_undeliverable) {
        blocked.push({ name: `${c.first_name || ''} ${c.last_name || ''}`.trim() || c.phone,
          reason: c.sms_undeliverable_reason || 'carrier says this number cannot receive texts' })
        continue
      }
      // r.phone (when given) is WHICH of the lead's saved numbers to use — the
      // composer's picker choice (e.g. the Additional "Liz" number, not the primary).
      recipients.push({ phone: r.phone || c.phone, name: r.name || `${c.first_name || ''} ${c.last_name || ''}`.trim() || c.phone, client_id: c.id })
    } else if (r.phone) {
      recipients.push({ phone: r.phone, name: r.name || null })
    }
  }
  if (recipients.length < 2) return res.status(400).json({ error: 'A group text needs at least 2 eligible recipients.', blocked })
  // Twilio's group MMS holds 10 participants including our own number. The composer stops
  // before this, but the rule belongs here too - a cap enforced only in the browser is not
  // a cap.
  if (recipients.length > 9) {
    return res.status(400).json({ error: `A group text holds at most 9 people (this one has ${recipients.length}). Send it as separate texts, or split the group.`, blocked })
  }
  try {
    // Twilio binds each participant+proxy pair to ONE conversation, so re-texting the SAME
    // group must reuse the existing conversation instead of creating a new one (which errors
    // "binding already exists"). Find a prior group whose participant set matches exactly.
    const wantKeys = new Set(recipients.map(r => phoneKey(r.phone)).filter(Boolean))
    let reuseSid = null
    if (wantKeys.size >= 2) {
      for (const g of db.all("SELECT DISTINCT conversation_sid, group_meta FROM communications WHERE conversation_sid IS NOT NULL AND group_meta IS NOT NULL ORDER BY id DESC")) {
        try {
          const keys = new Set(((JSON.parse(g.group_meta).participants) || []).map(p => phoneKey(p.phone)).filter(Boolean))
          if (keys.size === wantKeys.size && [...wantKeys].every(k => keys.has(k))) { reuseSid = g.conversation_sid; break }
        } catch {}
      }
    }
    const { createGroupText, sendConversationMessage, conversationRoster } = await import('../twilio-conversations.js')
    // The match above came from group_meta, which is a SNAPSHOT written when the group was
    // created and never re-read. Twilio's live roster is what decides who a send reaches,
    // and it drifts: adding one of these phones to a newer group unbinds it from this
    // conversation. So confirm everyone is still really in there before reusing it; if not,
    // fall through and build the group fresh (createGroupText pulls each person back in).
    if (reuseSid) {
      let liveKeys = new Set()
      try {
        const roster = await conversationRoster(reuseSid)
        liveKeys = new Set((roster.live_participants || []).map(p => phoneKey(p.address)).filter(Boolean))
      } catch (e) { console.error('[group-text] roster check failed for', reuseSid, e.message) }
      const intact = liveKeys.size === wantKeys.size && [...wantKeys].every(k => liveKeys.has(k))
      if (!intact) {
        console.log(`[group-text] not reusing ${reuseSid}: Twilio has ${liveKeys.size} of ${wantKeys.size} participants — rebuilding the group`)
        reuseSid = null
      }
    }
    if (reuseSid) {
      const out = await sendConversationMessage(reuseSid, body)
      db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, sent_by_type, conversation_sid, occurred_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ['text', 'outgoing', null, 'You', '', '', body.replace(/\s+/g, ' ').slice(0, 160), body, 'conv_' + out.messageSid, 'grp_' + reuseSid, 'read', 'human', reuseSid, nowIso()])
      return res.json({ success: true, conversation_sid: reuseSid, reused: true, sent_to: recipients.length, blocked })
    }
    const out = await createGroupText({ recipients, body })
    const meta = JSON.stringify({ participants: out.participants.map(p => ({ phone: p.phone, name: p.name, client_id: p.client_id || null })) })
    const names = out.participants.map(p => p.name || p.phone).join(', ')
    db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, sent_by_type, conversation_sid, group_meta, occurred_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['text', 'outgoing', null, `Group: ${names}`.slice(0, 120), '', '', body.replace(/\s+/g, ' ').slice(0, 160), body, 'conv_' + out.messageSid, 'grp_' + out.conversationSid, 'read', 'human', out.conversationSid, meta, nowIso()])
    // Delivery receipts land a few seconds after the send, and the Conversations API fires
    // no status webhook, so nothing would ever fill delivery_status and the thread would sit
    // on "no receipt" forever (John spotted exactly that on the first real send). Ask Twilio
    // shortly after. Fire and forget: a failed reconcile must never fail a sent message, and
    // the periodic pass will catch it anyway.
    setTimeout(() => {
      import('../twilio-conversations.js')
        .then(m => m.reconcileGroupReceipts({ limit: 5 }))
        .catch(() => {})
    }, 25000).unref?.()

    // A participant can now sit in any number of groups at once, so being "already in
    // another group" is no longer a reason to be left out. Anyone still skipped here failed
    // for a real reason, and a real failure should not be silent: send a labeled 1:1 copy
    // of the group message instead, and tell the UI who got copies.
    const copies = []
    for (const s of (out.skipped || [])) {
      try {
        const { sendSms } = await import('../twilio.js')
        const copyBody = `[Copy of a group text with ${out.participants.map(p => p.name || p.phone).slice(0, 3).join(' & ')}]\n${body}`
        const r2 = await sendSms(s.phone, copyBody, {})
        const d10c = String(s.phone || '').replace(/\D/g, '').slice(-10)
        db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, sent_by_type, occurred_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          ['text', 'outgoing', s.client_id || null, s.name || s.phone, r2.from || '', s.phone, copyBody.replace(/\s+/g, ' ').slice(0, 160), copyBody,
            'twilio_' + r2.sid, s.client_id ? `c${s.client_id}_text` : `u_${d10c}`, 'read', 'human', nowIso()])
        copies.push({ phone: s.phone, name: s.name || s.phone })
      } catch (e) { console.error('[group-text] copy fallback failed for', s.phone, e.message) }
    }
    res.json({ success: true, conversation_sid: out.conversationSid, sent_to: out.participants.length, skipped: out.skipped, copies, blocked })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
// Inbound: Twilio Conversations onMessageAdded webhook (group replies). Public.
router.post('/conversations-webhook', async (req, res) => {
  try {
    const b = req.body || {}
    const source = String(b.Source || '')
    const author = String(b.Author || '')
    // Only store INBOUND replies (from an SMS participant), not our own API sends.
    const isInbound = source.toUpperCase() === 'SMS' || /^\+?\d{6,}$/.test(author)
    if (isInbound && b.ConversationSid && b.Body) {
      const ext = 'conv_' + (b.MessageSid || `${b.ConversationSid}_${Date.now()}`)
      if (!db.get('SELECT id FROM communications WHERE external_id=?', [ext])) {
        const match = matchClient('text', author)
        const name = match ? `${match.first_name || ''} ${match.last_name || ''}`.trim() : fmtPhone(author)
        db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, conversation_sid, occurred_at)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          ['text', 'incoming', match ? match.id : null, name, author, '', String(b.Body).replace(/\s+/g, ' ').slice(0, 160), String(b.Body), ext, 'grp_' + b.ConversationSid, 'unread', b.ConversationSid, nowIso()])
        // Notify (the messaging webhook no longer stores/notifies group participants). No AI
        // auto-reply on group threads — a bot replying into a group is undesirable.
        if (match) notifyInboundText(match, String(b.Body), author, { group: true }).catch(() => {})
      }
    }
  } catch (e) { console.error('[conversations-webhook]', e.message) }
  res.sendStatus(204)
})
// Maintenance: remove historical duplicates where a group participant's reply was ALSO
// stored as a 1:1 text by the messaging webhook (different MessageSid → dedup missed).
// Deletes the twilio_ 1:1 copy, keeping the canonical conv_ group row. ?dry=1 to preview.
router.post('/dedupe-group-mirrors', (req, res) => {
  const dry = req.query.dry === '1' || req.body?.dry === true
  const groupRows = db.all("SELECT id, client_id, from_addr, body, occurred_at FROM communications WHERE conversation_sid IS NOT NULL AND direction='incoming' AND channel='text'")
  const victims = new Map()
  for (const g of groupRows) {
    if (!g.body) continue
    const k = phoneKey(g.from_addr)
    const cands = db.all("SELECT id, client_id, from_addr, occurred_at FROM communications WHERE conversation_sid IS NULL AND direction='incoming' AND channel='text' AND external_id LIKE 'twilio_%' AND body = ?", [g.body])
    for (const c of cands) {
      const sameWho = (g.client_id && c.client_id === g.client_id) || (k && phoneKey(c.from_addr) === k)
      const dt = Math.abs(new Date(c.occurred_at).getTime() - new Date(g.occurred_at).getTime())
      if (sameWho && dt <= 5 * 60 * 1000) victims.set(c.id, { id: c.id, client_id: c.client_id, body: g.body.slice(0, 40), at: c.occurred_at })
    }
  }
  const list = [...victims.values()]
  if (!dry) for (const v of list) db.run('DELETE FROM communications WHERE id=?', [v.id])
  res.json({ dry: !!dry, duplicates: list.length, rows: list })
})
// Maintenance: undo natural-language opt-out FALSE POSITIVES. Only reconsiders opt-outs that
// came from the conversational detector (source sms_reply_nl) — literal STOP keywords are left
// alone. If none of a lead's inbound texts still match the (tightened) detector, the STOP flag
// was a misread (e.g. "I don't check my text messages") and is cleared. ?dry=1 to preview.
router.post('/fix-false-optouts', async (req, res) => {
  const dry = req.query.dry === '1' || req.body?.dry === true
  const { isNaturalOptOut } = await import('../ai-followup/policy.js')
  const cands = db.all(`SELECT c.id, c.first_name, c.last_name FROM clients c
    JOIN communication_preferences cp ON cp.client_id = c.id
    WHERE c.hub_text_opt_out = 1 AND cp.sms_opt_out_source = 'sms_reply_nl'`)
  const cleared = []
  for (const c of cands) {
    const texts = db.all("SELECT body, preview FROM communications WHERE client_id=? AND channel='text' AND direction='incoming'", [c.id])
    const stillOptOut = texts.some(t => isNaturalOptOut(t.body || t.preview || ''))
    if (!stillOptOut) {
      if (!dry) {
        db.run('UPDATE clients SET hub_text_opt_out=0, updated_at=? WHERE id=?', [nowIso(), c.id])
        db.run("UPDATE communication_preferences SET sms_status='unknown', sms_opt_out_source=NULL, sms_opt_out_timestamp=NULL, updated_at=? WHERE client_id=?", [nowIso(), c.id])
      }
      cleared.push({ id: c.id, name: `${c.first_name || ''} ${c.last_name || ''}`.trim() })
    }
  }
  res.json({ dry: !!dry, cleared: cleared.length, rows: cleared })
})
// Reply INTO an existing group conversation (message goes to everyone).
router.post('/group-reply', async (req, res) => {
  const sid = String(req.body?.conversation_sid || '')
  const body = String(req.body?.body || '').trim()
  if (!sid || !body) return res.status(400).json({ error: 'A conversation and message are required.' })
  try {
    const { sendConversationMessage } = await import('../twilio-conversations.js')
    const out = await sendConversationMessage(sid, body)
    db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, preview, body, external_id, thread_key, status, sent_by_type, conversation_sid, occurred_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['text', 'outgoing', null, 'You', '', '', body.replace(/\s+/g, ' ').slice(0, 160), body, 'conv_' + out.messageSid, 'grp_' + sid, 'read', 'human', sid, nowIso()])
    res.json({ success: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
// All messages in a group conversation (the group send + every reply), oldest first.
router.get('/group-thread', (req, res) => {
  const sid = String(req.query.sid || '')
  if (!sid) return res.json([])
  const rows = newestThreadRows('conversation_sid = ?', [sid])   // newest 500, oldest first
  try { db.run("UPDATE communications SET status='read' WHERE conversation_sid=? AND status='unread'", [sid]) } catch {}
  res.json(rows)
})

// ---- REAL-TIME inbound receiver (SendGrid Inbound Parse posts here) ----
// Public route (SendGrid can't send an auth token). Only stores the message if
// the sender matches a hub client. Always 200 so SendGrid doesn't retry.
function parseMultipart(req, res, next) {
  if (!/multipart\/form-data/i.test(req.headers['content-type'] || '')) return next()
  try {
    const bb = Busboy({ headers: req.headers, limits: { fileSize: 1 } })
    req.body = {}
    bb.on('field', (name, val) => { req.body[name] = val })
    bb.on('file', (_n, stream) => { req.body._hasAttachment = true; stream.resume() }) // discard attachment bytes
    bb.on('close', () => next())
    bb.on('error', () => next())
    req.pipe(bb)
  } catch { next() }
}
router.post('/parse-inbound', parseMultipart, (req, res) => {
  const b = req.body || {}
  // sender email: from "Name <email>" header, else the SMTP envelope
  let fromEmail = b.from || ''
  const m = String(fromEmail).match(/<([^>]+)>/)
  if (m) fromEmail = m[1]
  else if (!/@/.test(fromEmail)) { try { const env = JSON.parse(b.envelope || '{}'); if (env.from) fromEmail = env.from } catch {} }
  fromEmail = String(fromEmail).trim().toLowerCase()

  const client = matchClient('email', fromEmail)
  if (!client) return res.status(200).json({ matched: false })

  const text = String(b.text || b.html || '').replace(/<[^>]+>/g, ' ')
  const preview = text.replace(/\s+/g, ' ').trim().slice(0, 160)
  const midMatch = String(b.headers || '').match(/Message-ID:\s*<([^>]+)>/i)
  const externalId = midMatch ? `sg_${midMatch[1]}` : `sgparse_${fromEmail}_${Date.now()}`
  const dup = db.get('SELECT id FROM communications WHERE external_id = ?', [externalId])
  if (dup) return res.status(200).json({ matched: true, duplicate: true })

  const name = `${client.first_name || ''} ${client.last_name || ''}`.trim()
  const r = db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, has_attachment, occurred_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['email', 'incoming', client.id, name, fromEmail, b.to || '', b.subject || '(no subject)', preview,
      String(b.html || b.text || ''), externalId, `c${client.id}_email`, 'unread', b._hasAttachment ? 1 : 0, nowIso()])
  res.status(200).json({ matched: true, id: r.lastInsertRowid })
})

// =====================================================================
// AI SUGGESTED REPLY — analyze the incoming email + the full thread + the
// client's HUB/FUB context, then draft a warm, on-point reply. Cached per
// conversation (inbox_ai), keyed to the latest incoming message so it isn't
// regenerated on every open. Reuses the follow-up AI stack.
// =====================================================================
const INTENTS = ['Needs Response', 'Question', 'Scheduling Request', 'Property Interest', 'High Intent', 'Information Request', 'No Response Needed']

const REPLY_SYSTEM = `You are drafting a REPLY as Matt Smith (Matt Smith Team, RE/MAX Concepts, Cedar Rapids / Marion, Iowa) to a client's email. Use ONLY the client records and the email thread provided.

First identify what the client is actually asking or telling you (their intent), then write a reply that directly addresses THAT, not a generic acknowledgement.

HARD RULES
- Never use em dashes or en dashes. Use commas, periods, or the word "to".
- Never invent facts, promises, prices, dates, or availability. Use only what is in the records and thread. If you don't know something, say you'll find out.
- Warm, approachable, conversational, personal, friendly, natural, confident, helpful. Like a real person replying to someone they already know. Not formal, corporate, stiff, or salesy.
- Do NOT use filler like "Thank you for reaching out", "I hope this email finds you well", "Please do not hesitate to contact me", "I wanted to follow up", or "Checking in". Just reply naturally.
- Address their real intent. Add a natural next step ONLY when it fits (answer the question, offer info, suggest a call or appointment, ask one simple clarifying question, send a property, or just continue the conversation with no ask). Do not force a call or appointment into every reply. It is fine to let them know there is no urgency.
- No signature (the app adds it).

Return ONLY this JSON:
{
  "intent": one of ${JSON.stringify(INTENTS)},
  "summary": "1-2 sentence plain summary of what they're asking and where the relationship stands, or ''",
  "reply": { "subject": "Re: ...", "body": "the reply text" }
}`

function parseJson(text) {
  let t = (text || '').trim()
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i); if (fence) t = fence[1].trim()
  const s = t.indexOf('{'), e = t.lastIndexOf('}'); if (s >= 0 && e > s) t = t.slice(s, e + 1)
  return JSON.parse(t)
}
// Newest inbound message of ANY channel (text or email). The suggested reply
// used to only fire on emails, so text conversations never got a suggestion.
const latestIncoming = (rows) => [...rows].reverse().find(m => m.direction === 'incoming' && (m.channel === 'email' || m.channel === 'text'))

// SMS reply prompt — short, natural, no subject, no formal signature. Mirrors the
// team's texting voice (John with Matt Smith Team at RE/MAX; never salesy).
const REPLY_SYSTEM_TEXT = `You are drafting a TEXT MESSAGE reply as John with the Matt Smith Team (RE/MAX Concepts, Cedar Rapids / Marion, Iowa) to a client's text. Use ONLY the client records and the message thread provided.

First identify what the client is actually asking or telling you (their intent), then write a short text that directly addresses THAT, not a generic acknowledgement.

HARD RULES
- This is an SMS. Keep it short and natural, the way a real person texts. Usually 1 to 3 sentences. No greeting block, no formal signature, no email formatting.
- Never use em dashes or en dashes. Use commas, periods, or the word "to".
- Never invent facts, promises, prices, dates, or availability. Use only what is in the records and thread. If you don't know something, say you'll find out.
- Warm, friendly, conversational, confident, helpful. Never salesy, corporate, stiff, or pushy.
- Do NOT use filler like "Thank you for reaching out", "Just checking in", or "I wanted to follow up". Just reply naturally.
- Address their real intent. Add a natural next step ONLY when it fits. It is fine to reply with no ask.

Return ONLY this JSON:
{
  "intent": one of ${JSON.stringify(INTENTS)},
  "summary": "1-2 sentence plain summary of what they're asking and where the relationship stands, or ''",
  "reply": { "body": "the text message" }
}`
function threadTranscript(rows) {
  return rows.slice(-12).map(m => {
    const who = m.direction === 'outgoing' ? 'Matt (agent)' : (m.contact_name || 'Client')
    const when = String(m.occurred_at || '').slice(0, 16).replace('T', ' ')
    const text = m.channel === 'email' ? stripHtml(m.body || m.preview) : (m.body || m.preview || '')
    const tag = m.channel === 'text' ? ' (text)' : ''
    return `[${when}] ${who}${m.subject ? ' — ' + m.subject : ''}${tag}:\n${clip(text, 900)}`
  }).join('\n\n')
}
// Classification-only: label the LATEST inbound message (no reply drafted — tiny token cost).
// Used by the Dashboard so "Needs Attention" can drop loop-closing messages ("here's my email
// address", "thanks!", "ok sounds good") exactly the way the Inbox intent badge does. Cached in
// inbox_ai keyed to the latest incoming message id; a stale cached suggestion is cleared when
// the key moves so the Inbox never shows an old draft as fresh.
export async function classifyLatestInbound(cid) {
  const ai = getAiClient(); if (!ai) return null
  const rows = db.all('SELECT * FROM communications WHERE client_id=? ORDER BY occurred_at ASC', [Number(cid)]).sort(byOccurred)
  const inc = latestIncoming(rows); if (!inc) return null
  const existing = db.get('SELECT based_on_msg_id, intent FROM inbox_ai WHERE client_id=?', [Number(cid)])
  if (existing && existing.based_on_msg_id === inc.id && existing.intent) return existing.intent
  const transcript = threadTranscript(rows.slice(-6))
  const sys = `You label the latest inbound message in a real-estate team's CRM thread. Return ONLY JSON: {"intent": one of ${JSON.stringify(INTENTS)}}. Use "No Response Needed" when the message simply closes a loop and no human reply is required: they provided info we asked for (an email address, a door code, a confirmation), said thanks/ok/sounds good, or acknowledged something. Use "Needs Response" or a more specific label whenever a person should actually reply.`
  try {
    const msg = await ai.messages.create({ model: AI_MODEL, max_tokens: 50, system: sys, messages: [{ role: 'user', content: `THREAD (oldest to newest):\n${transcript}\n\nLatest inbound:\n"${String(inc.body || inc.preview || '').slice(0, 600)}"\n\nReturn the JSON now.` }] })
    const out = parseJson(msg.content?.[0]?.text || '')
    const intent = INTENTS.includes(out?.intent) ? out.intent : null
    if (intent) db.run(`INSERT INTO inbox_ai (client_id, based_on_msg_id, intent, suggestion, updated_at) VALUES (?,?,?,NULL,?)
      ON CONFLICT(client_id) DO UPDATE SET based_on_msg_id=excluded.based_on_msg_id, intent=excluded.intent, suggestion=NULL, updated_at=excluded.updated_at`, [Number(cid), inc.id, intent, nowIso()])
    return intent
  } catch { return null }
}

async function generateReply(client, rows, adjustInstruction, context, current, approach) {
  const ai = getAiClient()
  if (!ai) return { error: 'AI is not configured (ANTHROPIC_API_KEY missing).' }
  // Draft in the channel of the latest inbound message: SMS reply for a text, email reply for an email.
  const inc = latestIncoming(rows)
  const channel = inc && inc.channel === 'text' ? 'text' : 'email'
  let system = channel === 'text' ? REPLY_SYSTEM_TEXT : REPLY_SYSTEM
  // Universal follow-up doctrine: a lead who hasn't replied gets a fresh, natural message that
  // makes them feel we're here when they're ready — never a chase, never pressure.
  system += '\n\n' + FOLLOWUP_DOCTRINE
  // FSBO / expired / cancelled / withdrawn sellers get the cold-seller posture (relationship
  // over pitch, no interrogation, no manufactured appointment) layered on top of the base rules.
  const cold = detectColdSeller(client)
  if (cold) system += '\n\n' + COLD_SELLER_PHILOSOPHY(cold)
  let dossier = {}
  try { const [fub, sn] = await Promise.all([gatherFub(client.fub_person_id), gatherSierraNotes(client)]); dossier = buildDossier(client, fub, sn) } catch {}
  const transcript = threadTranscript(rows)
  const angle = FOLLOWUP_ANGLES[approach] || ''
  // If the thread ends with OUR messages, their last inbound is stale: we may have already
  // answered it and followed up since. Say so explicitly, or the model replies to an old
  // message as if it just arrived (and repeats what we already sent).
  const lastRow = rows.length ? rows[rows.length - 1] : null
  let staleNote = ''
  if (!inc) {
    // No inbound at all: this is proactive OUTREACH, not a reply. (Before 2026-09-11 the
    // suggest route refused these leads outright and the profile composer looked broken.)
    staleNote = `\nSITUATION: This lead has NEVER replied to us${rows.length ? ' (every message in the thread is ours)' : ' and there is no conversation yet'}. This is proactive outreach, not a reply: draft a natural, zero-pressure email that opens a door, grounded in the client context and any website activity. Never reference a conversation that did not happen, and never guilt them about not replying.\n`
  }
  if (inc && lastRow && lastRow.direction === 'outgoing') {
    const days = Math.max(0, Math.round((Date.now() - new Date(inc.occurred_at).getTime()) / 86400000))
    const when = days === 0 ? 'earlier today' : days === 1 ? 'yesterday' : `${days} days ago`
    staleNote = `\nSITUATION: The last message in the thread is OURS. Their most recent message was ${when}, and we have messaged them since. Analyze the WHOLE thread, including every message we sent after their last reply and the time passed. Do NOT respond to their old message as if it just arrived, and do NOT repeat, rephrase, or re-answer anything we already sent. Draft the best fresh next touch for today.\n`
  }
  const extra = (adjustInstruction || context)
    ? `\nADJUST THE REPLY: ${adjustInstruction || ''}${context ? ` Extra context from the agent, treat as true and important: "${String(context).slice(0, 600)}".` : ''}\n`
      + (current && current.body ? `CURRENT DRAFT to revise:\n${current.subject ? `Subject: ${current.subject}\n` : ''}${current.body}\n` : '')
    : ''
  const userMsg = `CLIENT CONTEXT (JSON):\n${JSON.stringify(dossier)}\n\n${channel === 'text' ? 'MESSAGE' : 'EMAIL'} THREAD (oldest to newest):\n${transcript}\n${staleNote}${angle ? '\n' + angle + '\n' : ''}${extra}\nReturn the JSON now.`
  let msg
  try { msg = await ai.messages.create({ model: AI_MODEL, max_tokens: 1200, system, messages: [{ role: 'user', content: userMsg }] }) }
  catch (e) { return { error: e.message } }
  let out; try { out = parseJson(msg.content?.[0]?.text || '') } catch { return { error: 'AI returned an unreadable response.' } }
  out.channel = channel
  if (out.summary) out.summary = noDash(out.summary)
  if (out.reply) {
    out.reply.body = noDash(out.reply.body || '')
    out.reply.subject = channel === 'text' ? '' : noDash(out.reply.subject || '')
  }
  return out
}

// cached suggestion + intent + draft (no model call)
router.get('/thread/:clientId/ai', (req, res) => {
  const cid = Number(req.params.clientId)
  const client = db.get('SELECT id FROM clients WHERE id = ?', [cid])
  if (!client) return res.status(404).json({ error: 'Client not found' })
  const rows = db.all('SELECT id, direction, channel, occurred_at FROM communications WHERE client_id = ? ORDER BY occurred_at ASC', [cid]).sort(byOccurred)
  const inc = latestIncoming(rows)
  const row = db.get('SELECT * FROM inbox_ai WHERE client_id = ?', [cid])
  const parse = (s) => { try { return JSON.parse(s || 'null') } catch { return null } }
  res.json({
    ai_available: !!process.env.ANTHROPIC_API_KEY,
    has_incoming: !!inc,
    channel: inc ? inc.channel : null,
    intent: row ? row.intent : null,
    summary: row ? row.summary : null,
    suggestion: parse(row && row.suggestion),
    draft: parse(row && row.draft),
    stale: inc ? (!row || row.based_on_msg_id !== inc.id) : false,
  })
})

// generate / regenerate the suggestion (model call), cache it, keep any draft
router.post('/thread/:clientId/ai/suggest', async (req, res) => {
  const cid = Number(req.params.clientId)
  const client = db.get('SELECT * FROM clients WHERE id = ?', [cid])
  if (!client) return res.status(404).json({ error: 'Client not found' })
  const rows = db.all('SELECT * FROM communications WHERE client_id = ? ORDER BY occurred_at ASC', [cid]).sort(byOccurred)
  const inc = latestIncoming(rows)
  // No inbound? Still draft — as proactive OUTREACH instead of a reply (the lead-profile
  // composer offers "Suggested reply" on any lead, including ones who've never written back).
  const out = await generateReply(client, rows, null, null, null, String(req.body?.approach || ''))
  if (out.error) return res.status(502).json({ error: out.error })
  const suggestion = out.reply ? JSON.stringify(out.reply) : null
  const existing = db.get('SELECT draft FROM inbox_ai WHERE client_id = ?', [cid])
  db.run(`INSERT INTO inbox_ai (client_id, based_on_msg_id, intent, summary, suggestion, draft, updated_at) VALUES (?,?,?,?,?,?,?)
          ON CONFLICT(client_id) DO UPDATE SET based_on_msg_id=excluded.based_on_msg_id, intent=excluded.intent, summary=excluded.summary, suggestion=excluded.suggestion, updated_at=excluded.updated_at`,
    [cid, inc ? inc.id : null, out.intent || null, out.summary || null, suggestion, existing ? existing.draft : null, nowIso()])
  res.json({ has_incoming: !!inc, channel: out.channel, intent: out.intent || null, summary: out.summary || null, suggestion: out.reply || null, stale: false })
})

// adjust the reply (shorter/casual/direct/warmer/regenerate/free-text context)
router.post('/thread/:clientId/ai/adjust', async (req, res) => {
  const cid = Number(req.params.clientId)
  const client = db.get('SELECT * FROM clients WHERE id = ?', [cid])
  if (!client) return res.status(404).json({ error: 'Client not found' })
  const rows = db.all('SELECT * FROM communications WHERE client_id = ? ORDER BY occurred_at ASC', [cid]).sort(byOccurred)
  const { instruction, context, current } = req.body || {}
  const MAP = { shorter: 'Make it noticeably shorter and tighter while keeping the personal hook.', casual: 'Make it warmer and more casual, like texting a friend, still professional enough to send.', direct: 'Make it more direct and to the point, without losing warmth.', warmer: 'Make it warmer and more personal.', regenerate: 'Rewrite it fresh, same intent, new wording and a new natural opening.' }
  const out = await generateReply(client, rows, MAP[instruction] || (instruction ? '' : 'Rewrite the reply.'), context, current)
  if (out.error) return res.status(502).json({ error: out.error })
  res.json({ reply: out.reply || null, intent: out.intent || null, summary: out.summary || null })
})

// persist the user's edited draft so it survives leaving/returning to the thread
router.post('/thread/:clientId/draft', (req, res) => {
  const cid = Number(req.params.clientId)
  const { subject, body } = req.body || {}
  const draft = (subject || body) ? JSON.stringify({ subject: subject || '', body: body || '' }) : null
  const existing = db.get('SELECT client_id FROM inbox_ai WHERE client_id = ?', [cid])
  if (existing) db.run('UPDATE inbox_ai SET draft = ?, updated_at = ? WHERE client_id = ?', [draft, nowIso(), cid])
  else db.run('INSERT INTO inbox_ai (client_id, draft, updated_at) VALUES (?,?,?)', [cid, draft, nowIso()])
  res.json({ success: true })
})

export default router
