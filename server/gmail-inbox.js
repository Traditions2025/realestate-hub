// Direct inbox connections (no DNS). Reads new mail over IMAP with App Passwords
// and drops client-matched incoming emails into the Inbox. Supports MULTIPLE
// mailboxes (e.g. mattsmithremax@gmail.com + matt@mattsmithteam.com), each read
// directly so neither inbox has to forward the other's promo/spam. Cursor-based
// per mailbox so old mail is never re-read. Inert until a mailbox is added.
import { statfsSync } from 'fs'
import { reservedBytes } from './storage-guard.js'
import { ImapFlow } from 'imapflow'
import { simpleParser } from 'mailparser'
import db, { getSetting, setSetting } from './database.js'
import { sendViaSendGrid } from './routes/email.js'
import { classifyEmail, rescueThreadParents } from './email-is-human.js'
import { NOT_CAMPAIGN_EMAIL_SQL } from './lead-sequences.js'

const esc = (s) => String(s == null ? '' : s).replace(/[<>&]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]))

// Email a heads-up when a client emails the inbox. Recipient is configurable in
// app_settings (inbox_notify_email); defaults to the team's ops inbox. Fire and
// forget so it never blocks or breaks the poll loop.
// Senders we never want a heads-up about: our own operational accounts (John /
// the team) and hosting-platform status mail (Render). The message still lands in
// the inbox; we just skip the email nudge so real client mail isn't buried.
const NOTIFY_SKIP_SENDERS = ['johnwithmattsmithteam@gmail.com', 'mattsmithremax@gmail.com', 'matt@mattsmithteam.com']

// Transaction partners, not leads. Escrow, title, lenders and inspectors email
// constantly during a deal and every one of those raised a "<name> replied to your
// email" nudge with an Open Lead Profile button, which is wrong: they are not leads
// and the thread is already in Matt's own mailbox (Leon, 2026-11-30, Cherryl Kennedy
// at At Your Service Escrow). The message STILL lands in the Hub Inbox; only the
// email nudge is skipped.
//
// A bare domain matches anybody at that company, so a colleague of Cherryl's does not
// reopen this. Add more from Settings without a deploy via the app_settings key
// `inbox_notify_skip_senders` (comma separated, addresses or bare domains).
const NOTIFY_SKIP_PARTNERS = ['atyourserviceescrow.com']

function notifySkipList() {
  let extra = []
  try { extra = String(getSetting('inbox_notify_skip_senders', '') || '').split(/[,;\s]+/) } catch {}
  return [...NOTIFY_SKIP_SENDERS, ...NOTIFY_SKIP_PARTNERS, ...extra]
    .map(e => String(e || '').toLowerCase().trim()).filter(Boolean)
}

function skipInboxNotify(fromEmail, subject, client) {
  const from = String(fromEmail || '').toLowerCase().trim()
  const cname = `${client?.first_name || ''} ${client?.last_name || ''}`.toLowerCase()
  const subj = String(subject || '').toLowerCase()
  const domain = from.includes('@') ? from.split('@').pop() : ''
  // An entry with an @ must match the whole address; one without is a domain.
  for (const entry of notifySkipList()) {
    if (entry.includes('@') ? entry === from : (domain === entry || domain.endsWith('.' + entry))) return true
  }
  if (/john with the matt smith team/.test(cname)) return true        // matched to John's record
  if (/@?(render\.com|onrender\.com)/.test(from)) return true         // Render platform mail
  if (/server failure|exited with status|render\.com|onrender\.com|deploy (failed|succeeded|live)/.test(subj)) return true
  return false
}

// Base notification recipients: John + Matt ALWAYS get inbox-email alerts (same
// pair the TC digest uses). Anything in the inbox_notify_email setting is ADDED on
// top and de-duped, so both always get it regardless of any older single-address setting.
const BASE_NOTIFY_RECIPIENTS = 'johnwithmattsmithteam@gmail.com,mattsmithremax@gmail.com'

// Strip stacked Re:/Fwd: prefixes and report whether it was a reply, so the alert
// subject can read: <name> replied to your email "<original subject>".
function cleanReplySubject(subject) {
  let s = String(subject || '').trim()
  const isReply = /^\s*(re|fwd?|aw|antwort)\s*:/i.test(s)
  s = s.replace(/^\s*((re|fwd?|aw|antwort)\s*:\s*)+/i, '').trim()
  return { clean: s, isReply }
}

// Strip the quoted history ("On Wed, Sep 9 ... wrote:", gmail_quote blocks,
// "> " lines) from an inbound reply so each stored email holds ONLY the new
// message. Earlier emails already live as their own items on the lead profile.
// Never strips down to nothing — falls back to the original when unsure.
export function stripQuotedReply(input) {
  const raw = String(input || '')
  let s = raw
  // Real markup only — "<matt@mattsmithteam.com>" in a plain-text reply is NOT HTML.
  const isHtml = /<\s*(html|body|div|p|br|table|tr|td|span|blockquote|a|img|strong|em)\b/i.test(s)
  if (isHtml) {
    s = s.replace(/<div[^>]*class=["']?gmail_quote[\s\S]*$/i, '')
      .replace(/<blockquote[\s\S]*$/i, '')
      .replace(/<div[^>]*id=["']?(divRplyFwdMsg|appendonsend)[\s\S]*$/i, '')
  } else {
    const cuts = [
      /\r?\n\s*On (Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*, .{4,90}wrote:\s*[\s\S]*$/,
      /\bOn (Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*, [A-Z][a-z]{2,8} \d{1,2}, \d{4},? at .{1,50}wrote:[\s\S]*$/,
      /\r?\n-{3,}\s*Original Message\s*-{3,}[\s\S]*$/i,
      /\r?\nFrom:\s?.{1,120}\r?\n(Sent|Date):[\s\S]*$/i,
      /(\r?\n\s*>[^\n]*){2,}[\s\S]*$/,
    ]
    for (const re of cuts) s = s.replace(re, '')
  }
  const out = s.trim()
  return out || raw
}

export async function notifyNewInbound(client, subject, preview, fromEmail) {
  if (skipInboxNotify(fromEmail, subject, client)) return
  // John + Matt always, plus any configured extra recipients.
  const extra = getSetting('inbox_notify_email', '') || ''
  const recipients = [...new Set((BASE_NOTIFY_RECIPIENTS + ',' + extra)
    .split(/[,;]+/).map(e => e.trim().toLowerCase()).filter(Boolean))]
  if (!recipients.length) return
  const name = `${client.first_name || ''} ${client.last_name || ''}`.trim() || fromEmail
  const { clean, isReply } = cleanReplySubject(subject)
  const shortClean = clean.length > 90 ? clean.slice(0, 89) + '…' : clean
  // Detailed subject line so it's clear at a glance what the reply is about.
  const notifySubject = isReply
    ? `${name} replied to your email "${shortClean || '(no subject)'}"`
    : (clean ? `${name} emailed you: "${shortClean}"` : `${name} emailed you`)
  const hub = process.env.HUB_BASE_URL || 'https://realestate-hub-1rzu.onrender.com'
  const lead = isReply
    ? `<strong>${esc(name)}</strong> replied to your email:`
    : `<strong>${esc(name)}</strong> just emailed the inbox:`
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#0f172a;line-height:1.5;">
    <p style="margin:0 0 10px;">${lead}</p>
    <p style="margin:0 0 12px;font-size:16px;color:#0f172a;"><strong>&ldquo;${esc(shortClean || subject || '(no subject)')}&rdquo;</strong></p>
    <p style="margin:0 0 4px;"><strong>From:</strong> ${esc(fromEmail)}</p>
    <p style="margin:0 0 14px;color:#475569;">${esc(preview || '')}</p>
    <p style="margin:0 0 12px;"><a href="${hub}/clients/${client.id}" style="display:inline-block;background:#B9963B;color:#241a04;font-weight:700;padding:9px 16px;border-radius:8px;text-decoration:none;">Open Lead Profile</a></p>
    <p style="margin:0;"><a href="${hub}/inbox" style="color:#2563eb;font-weight:600;">Open it in the Hub Inbox</a></p>
  </div>`
  await sendViaSendGrid(recipients.join(','), 'Matt Smith Team', notifySubject, html, null, [], [], [], 'inbox_notify')
}

/**
 * Email the team when a LEAD TEXTS US.
 *
 * John, 2026-10-21: "I need to see why text notification I've been getting on email did not
 * go to my email johnwithmattsmithteam@gmail.com". The answer was that the Hub never sent
 * one. An inbound text raised the in-app bell and a web push, and nothing else — so no
 * address was wrong, there was simply no email to address. The text alerts he had been
 * getting came from another system.
 *
 * Same recipients as the inbound-EMAIL alert, so both channels reach the same people, and
 * the same `inbox_notify_email` setting adds anyone else. Settable off with
 * `text_notify_email_enabled` = '0' if it ever becomes noise.
 */
export async function notifyNewText(client, body, fromNumber) {
  if (String(getSetting('text_notify_email_enabled', '1')) !== '1') return
  const extra = getSetting('inbox_notify_email', '') || ''
  const recipients = [...new Set((BASE_NOTIFY_RECIPIENTS + ',' + extra)
    .split(/[,;]+/).map(e => e.trim().toLowerCase()).filter(Boolean))]
  if (!recipients.length) return
  const name = `${client.first_name || ''} ${client.last_name || ''}`.trim() || fromNumber || 'A lead'
  const text = String(body || '').trim() || '[photo or media]'
  const short = text.length > 90 ? text.slice(0, 89) + '…' : text
  const hub = process.env.HUB_BASE_URL || 'https://realestate-hub-1rzu.onrender.com'
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#0f172a;line-height:1.5;">
    <p style="margin:0 0 10px;"><strong>${esc(name)}</strong> just texted:</p>
    <p style="margin:0 0 14px;font-size:16px;"><strong>&ldquo;${esc(text)}&rdquo;</strong></p>
    <p style="margin:0 0 14px;color:#475569;"><strong>From:</strong> ${esc(fromNumber || '')}</p>
    <p style="margin:0 0 12px;"><a href="${hub}/clients/${client.id}" style="display:inline-block;background:#B9963B;color:#241a04;font-weight:700;padding:9px 16px;border-radius:8px;text-decoration:none;">Open Lead Profile</a></p>
    <p style="margin:0;"><a href="${hub}/inbox" style="color:#2563eb;font-weight:600;">Reply in the Hub Inbox</a></p>
  </div>`
  await sendViaSendGrid(recipients.join(','), 'Matt Smith Team', `${name} texted: "${short}"`, html, null, [], [], [], 'text_notify')
}

const nowIso = () => new Date().toISOString()
const parse = (s, d) => { try { return s ? JSON.parse(s) : d } catch { return d } }
const mkId = () => 'mb' + Math.random().toString(36).slice(2, 8)

// Mailbox list lives in app_settings (never in git). One-time migration folds the
// old single-mailbox keys into the list so the existing connection carries over.
function getMailboxes() {
  let list = parse(getSetting('inbox_mailboxes', null), null)
  if (!list) {
    const u = getSetting('gmail_user', ''), p = getSetting('gmail_app_password', '')
    list = (u && p) ? [{
      id: mkId(), user: u, host: 'imap.gmail.com', port: 993, app_password: p, enabled: true,
      cursor: Number(getSetting('gmail_last_uid', '0')) || 0, connected: getSetting('gmail_connected', '0') === '1',
      last_error: getSetting('gmail_last_error', '') || '', last_poll: getSetting('gmail_last_poll', null),
      imported: Number(getSetting('gmail_imported_count', '0')) || 0,
    }] : []
    setSetting('inbox_mailboxes', JSON.stringify(list))
  }
  return list
}
function saveMailboxes(list) { setSetting('inbox_mailboxes', JSON.stringify(list)) }

export function mailboxesPublic() {
  return getMailboxes().map(m => ({
    id: m.id, user: m.user, host: m.host, enabled: m.enabled !== false, connected: !!m.connected,
    last_poll: m.last_poll || null, last_error: m.last_error || '', imported: m.imported || 0, has_password: !!m.app_password,
  }))
}
export function addMailbox({ user, app_password, host }) {
  const list = getMailboxes()
  const pw = String(app_password || '').replace(/\s+/g, '')
  const existing = list.find(m => m.user.toLowerCase() === String(user).trim().toLowerCase())
  if (existing) {
    if (pw) existing.app_password = pw
    if (host) existing.host = host
    existing.enabled = true; existing.cursor = 0; existing.connected = false; existing.last_error = ''
  } else {
    list.push({ id: mkId(), user: String(user).trim(), host: host || 'imap.gmail.com', port: 993, app_password: pw, enabled: true, cursor: 0, connected: false, last_error: '', last_poll: null, imported: 0 })
  }
  saveMailboxes(list)
  return list.find(m => m.user.toLowerCase() === String(user).trim().toLowerCase())?.id
}
export function removeMailbox(id) { saveMailboxes(getMailboxes().filter(m => m.id !== id)) }

function matchClientByEmail(email) {
  if (!email) return null
  return db.get('SELECT id, first_name, last_name FROM clients WHERE lower(email) = lower(?) LIMIT 1', [String(email).trim()])
}

// Poll one mailbox, mutating its runtime fields (cursor/connected/last_error…).
async function pollOne(m) {
  const pass = String(m.app_password || '').replace(/\s+/g, '')
  const client = new ImapFlow({ host: m.host || 'imap.gmail.com', port: m.port || 993, secure: true, auth: { user: m.user, pass }, logger: false, greetingTimeout: 10000, socketTimeout: 45000 })
  // ImapFlow is an EventEmitter — an unhandled 'error' event (e.g. the Gmail socket
  // dropping mid-idle overnight) would otherwise crash the whole process. Absorb it.
  client.on('error', (e) => { console.error('[gmail-inbox] imap socket error:', e && e.message ? e.message : e) })
  try {
    await client.connect()
    const lock = await client.getMailboxLock('INBOX')
    try {
      const status = await client.status('INBOX', { uidNext: true })
      const uidNext = status.uidNext || 1
      if (!m.cursor) {
        m.cursor = uidNext - 1                       // first connect: start from "now"
      } else if (uidNext - 1 > m.cursor) {
        let maxUid = m.cursor, count = 0
        for await (const msg of client.fetch(`${m.cursor + 1}:*`, { uid: true, source: true, internalDate: true }, { uid: true })) {
          if (!msg.uid || msg.uid <= m.cursor) continue
          // Cap the batch BEFORE advancing the cursor, so the message that trips
          // the cap stays above it and gets imported on the next poll.
          if (++count > 200) break
          maxUid = Math.max(maxUid, msg.uid)
          let parsed; try { parsed = await simpleParser(msg.source) } catch { continue }
          const fromEmail = (parsed.from?.value?.[0]?.address || '').toLowerCase()
          // FUB lead-notification emails ARE the Facebook-ad lead trigger (John,
          // 2026-09-17): "New Lead from Facebook" → pull the lead into the Hub;
          // "Lead Alert from Facebook" (existing person) → notification only.
          // Never stored as a client communication; other sources left alone.
          if (fromEmail === 'leads@followupboss.com') {
            try { const { handleFubLeadEmail } = await import('./fub-leads.js'); await handleFubLeadEmail(parsed) } catch (e) { console.error('[fub-lead-email]', e.message) }
            continue
          }
          // HOME VALUE NOTIFICATIONS, answered on this pass rather than ten minutes later.
          //
          // The seller site emails the moment somebody submits the form. A separate poller
          // searched All Mail for it every 10 minutes, so the wait was entirely ours:
          // James Osullivan submitted at 20:25:47 on 2026-10-27 and was answered at
          // 20:35:08. Nothing was broken — we simply were not looking yet, and the form
          // said "Seller CMA Request".
          //
          // This pass already runs every 60 seconds, already holds the connection, and
          // already has the message parsed, so reading one more subject costs nothing.
          // The 10-minute All Mail sweep STAYS as the backstop: a Gmail filter that files
          // these under a label and skips the inbox would make this interception blind,
          // which is exactly how the FUB lead notifications above were missed on
          // 2026-09-17. Processing twice is free — handleHomeValueSubmission dedupes on
          // the submitted-at string inside the body, which is identical either way.
          // Both destinations: the retiring seller site titles its notification after
          // its own domain, the native page after the request type. Matching only the
          // old domain would have left every submission on the new form unanswered -
          // no follow-up email, and so no sequence at all, since enrolment is gated on
          // that email succeeding. A reply on either thread carries the same subject
          // and is still handed on below, because `handled` is only set once a real
          // submission has parsed out of the body.
          if (/sierrasellersites\.com|home\s*value\s*request/i.test(String(parsed.subject || ''))) {
            let handled = false
            try {
              const { parseHomeValueEmail, handleHomeValueSubmission } = await import('./home-value-intake.js')
              const text = String(parsed.text || (parsed.html ? parsed.html.replace(/<[^>]+>/g, ' ') : ''))
              const sub = parseHomeValueEmail(text)
              if (sub.email) {
                const r = await handleHomeValueSubmission(sub, { submittedAt: (msg.internalDate || parsed.date || new Date()).toISOString() })
                handled = true
                if (!r?.skipped) console.log(`[home-value] answered from the inbox poll: ${sub.email} (${sub.request_type || 'request'})`)
              }
            } catch (e) { console.error('[home-value] inbox-poll intake failed:', e.message) }
            // Only swallow the message if it really was a submission. A person replying
            // on the thread carries the same subject, and their reply belongs on their
            // profile like any other email rather than disappearing into this branch.
            if (handled) continue
          }
          const c = matchClientByEmail(fromEmail)
          if (!c) continue
          const extId = 'gmail_' + (parsed.messageId || `${m.user}_${msg.uid}`)
          if (db.get('SELECT id FROM communications WHERE external_id = ?', [extId])) continue
          // Store ONLY the new message — the quoted history below "On ... wrote:" is
          // noise here; every earlier email is already its own item on the profile.
          const bodyStored = stripQuotedReply(String(parsed.html || parsed.text || ''))
          const text = stripQuotedReply(String(parsed.text || '')) || bodyStored.replace(/<[^>]+>/g, ' ')
          const preview = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
          const name = `${c.first_name || ''} ${c.last_name || ''}`.trim()
          db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, has_attachment, occurred_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            ['email', 'incoming', c.id, name, fromEmail, m.user, parsed.subject || '(no subject)', preview,
              bodyStored, extId, `c${c.id}_email`, 'unread',
              (parsed.attachments && parsed.attachments.length) ? 1 : 0, (msg.internalDate || parsed.date || new Date()).toISOString()])
          m.imported = (m.imported || 0) + 1
          notifyNewInbound(c, parsed.subject, preview, fromEmail).catch(() => {})
        }
        m.cursor = maxUid
      }
      m.connected = true; m.last_error = ''; m.last_poll = nowIso()
    } finally { lock.release() }
    // ---- FUB LEAD-EMAIL SWEEP: a Gmail filter files leads@followupboss.com mail
    // under the "FUB" label and SKIPS THE INBOX, so the INBOX poll never sees the
    // lead notifications (missed Stephanie Lange + Christi Masters, 2026-09-17).
    // Sweep All Mail for that sender over the last 48h every cycle — the handler's
    // Message-ID dedupe makes re-scans free, and disabled mode makes it a no-op.
    try {
      if (db.getSetting('fub_lead_email_enabled', '0') === '1') {
        let allPath = null
        try { const list = await client.list(); const all = list.find(b => b.specialUse === '\\All') || list.find(b => /all mail/i.test(b.path)); if (all) allPath = all.path } catch {}
        if (allPath) {
          const lock3 = await client.getMailboxLock(allPath)
          try {
            const uids = await client.search({ from: 'leads@followupboss.com', since: new Date(Date.now() - 48 * 3600e3) }, { uid: true }) || []
            for await (const msg of client.fetch(uids.slice(-30), { uid: true, source: true }, { uid: true })) {
              let parsed; try { parsed = await simpleParser(msg.source) } catch { continue }
              try { const { handleFubLeadEmail } = await import('./fub-leads.js'); const r = await handleFubLeadEmail(parsed); if (r?.processed) m.imported = (m.imported || 0) + 1 } catch (e) { console.error('[fub-lead-sweep]', e.message) }
            }
          } finally { lock3.release() }
        }
      }
    } catch (e) { console.error('[gmail-inbox] fub-lead sweep:', e.message || e) }
    // ---- SENT-FOLDER SYNC: emails Matt sends DIRECTLY from Gmail (composing or
    // replying in the mail client, not through the Hub) auto-log onto the matching
    // client's profile as outgoing human email. Own cursor per mailbox; first
    // connect starts from "now" (no backfill flood — history imports are explicit).
    try {
      let sentPath = null
      try { const list = await client.list(); const s = list.find(b => b.specialUse === '\\Sent') || list.find(b => /sent/i.test(b.path)); if (s) sentPath = s.path } catch {}
      if (sentPath) {
        const lock2 = await client.getMailboxLock(sentPath)
        try {
          const st = await client.status(sentPath, { uidNext: true })
          const uidNext = st.uidNext || 1
          if (!m.sent_cursor) {
            m.sent_cursor = uidNext - 1
          } else if (uidNext - 1 > m.sent_cursor) {
            let maxUid = m.sent_cursor, count = 0
            for await (const msg of client.fetch(`${m.sent_cursor + 1}:*`, { uid: true, source: true, internalDate: true }, { uid: true })) {
              if (!msg.uid || msg.uid <= m.sent_cursor) continue
              if (++count > 200) break
              maxUid = Math.max(maxUid, msg.uid)
              let parsed; try { parsed = await simpleParser(msg.source) } catch { continue }
              const when = (msg.internalDate || parsed.date || new Date()).toISOString()
              const r2 = logDirectOutboundEmail(m.user, parsed, when)
              if (r2.logged) m.imported = (m.imported || 0) + r2.logged
            }
            m.sent_cursor = maxUid
          }
        } finally { lock2.release() }
      }
    } catch (e) { console.error('[gmail-inbox] sent-folder sync:', e.message || e) }
    await client.logout()
  } catch (e) {
    m.connected = false; m.last_error = e.message || String(e)
    try { await client.logout() } catch {}
  }
}

// Log one directly-sent Gmail message onto every matching client profile (To + CC,
// team addresses skipped). Deduped by Message-ID AND by same-subject-within-45-min
// against existing rows, so a Hub-sent email that also passes through the mailbox
// never doubles up. Counts as HUMAN contact (campaigns/AI defer around it).
const TEAM_ADDRESSES = new Set(['johnwithmattsmithteam@gmail.com', 'mattsmithremax@gmail.com', 'matt@mattsmithteam.com', 'automation@mattsmithteam.com'])
export function logDirectOutboundEmail(mailboxUser, parsed, whenIso, { excludeStatuses = [] } = {}) {
  const extId = 'gmail_' + (parsed.messageId || `${mailboxUser}_${whenIso}`)
  if (db.get('SELECT id FROM communications WHERE external_id = ?', [extId])) return { logged: 0, clients: [] }
  const rcpts = [...(parsed.to?.value || []), ...(parsed.cc?.value || [])]
    .map(v => String(v.address || '').toLowerCase()).filter(a => a && !TEAM_ADDRESSES.has(a))
  let logged = 0
  const loggedClients = []
  const subjNorm = String(parsed.subject || '').replace(/^\s*((re|fwd?)\s*:\s*)+/i, '').trim().toLowerCase()
  for (const addr of [...new Set(rcpts)].slice(0, 5)) {
    const c = matchClientByEmail(addr)
    if (!c) continue
    if (excludeStatuses.length) {
      const st = String(db.get('SELECT status FROM clients WHERE id=?', [c.id])?.status || '').toLowerCase()
      if (excludeStatuses.includes(st)) continue
    }
    // proximity dedupe: an outgoing email to this client with the same subject ±45 min
    // (a campaign email does not count: Matt's "Re:" to one is his own message, not a copy of it)
    const near = db.all(`SELECT id, subject FROM communications WHERE client_id=? AND channel='email' AND direction='outgoing'
      AND ${NOT_CAMPAIGN_EMAIL_SQL}
      AND datetime(occurred_at) BETWEEN datetime(?, '-45 minutes') AND datetime(?, '+45 minutes')`, [c.id, whenIso, whenIso])
      .some(r => String(r.subject || '').replace(/^\s*((re|fwd?)\s*:\s*)+/i, '').trim().toLowerCase() === subjNorm)
    if (near) continue
    const bodyStored = stripQuotedReply(String(parsed.html || parsed.text || ''))
    const text = stripQuotedReply(String(parsed.text || '')) || bodyStored.replace(/<[^>]+>/g, ' ')
    const preview = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
    const name = `${c.first_name || ''} ${c.last_name || ''}`.trim()
    db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, has_attachment, agent, sent_by_type, occurred_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['email', 'outgoing', c.id, name, mailboxUser, addr, parsed.subject || '(no subject)', preview,
        bodyStored, logged ? extId + '_' + c.id : extId, `c${c.id}_email`, 'read',
        (parsed.attachments && parsed.attachments.length) ? 1 : 0, mailboxUser, 'human', whenIso])
    try { import('./followup-coverage.js').then(x => x.recalcCoverage(c.id, { actorType: 'system' })).catch(() => {}) } catch {}
    loggedClients.push({ id: c.id, name, email: addr })
    logged++
  }
  return { logged, clients: loggedClients }
}

let _polling = false
export async function pollAllMailboxes() {
  if (_polling) return
  _polling = true
  try {
    const all = getMailboxes()
    const active = all.filter(m => m.enabled !== false && m.app_password)
    if (!active.length) return
    for (const m of active) await pollOne(m)   // mutates objects in `all`
    saveMailboxes(all)
  } finally { _polling = false }
}
export const pollGmail = pollAllMailboxes   // scheduler compatibility

export async function testMailbox(id) {
  const all = getMailboxes()
  const m = all.find(x => x.id === id)
  if (!m) return { error: 'mailbox not found' }
  await pollOne(m)
  saveMailboxes(all)
  return { connected: m.connected, last_error: m.last_error || '' }
}

// Pull the FULL email history with one contact across every configured mailbox,
// searching Gmail's "All Mail" (which contains BOTH sent and received), so we can
// reconstruct a complete two-way thread even for mail that predates the inbox poll
// (the poller only stores incoming mail after it was connected). Read-only.
export async function searchMailboxesForContact(email, { max = 600, keepHeaders = false } = {}) {
  const target = String(email || '').trim().toLowerCase()
  if (!target) return { email: target, messages: [], mailboxes: [] }
  const boxes = getMailboxes().filter(m => m.enabled !== false && m.app_password)
  const out = []
  const boxInfo = []
  for (const m of boxes) {
    const pass = String(m.app_password || '').replace(/\s+/g, '')
    const client = new ImapFlow({ host: m.host || 'imap.gmail.com', port: m.port || 993, secure: true, auth: { user: m.user, pass }, logger: false, greetingTimeout: 12000, socketTimeout: 60000 })
    client.on('error', () => {})
    try {
      await client.connect()
      // Find Gmail's "All Mail" (special-use \All) which holds sent + received.
      let folder = 'INBOX'
      try { const list = await client.list(); const all = list.find(b => b.specialUse === '\\All') || list.find(b => /all mail/i.test(b.path)); if (all) folder = all.path } catch {}
      const lock = await client.getMailboxLock(folder)
      let found = 0
      try {
        const uids = await client.search({ or: [{ from: target }, { to: target }, { cc: target }] }, { uid: true }) || []
        const pick = uids.slice(-max)
        for await (const msg of client.fetch(pick, { uid: true, source: true, internalDate: true }, { uid: true })) {
          let p; try { p = await simpleParser(msg.source) } catch { continue }
          const from = (p.from?.value?.[0]?.address || '').toLowerCase()
          const dir = from === target ? 'incoming' : 'outgoing'
          const body = String(p.text || (p.html ? p.html.replace(/<[^>]+>/g, ' ') : '')).replace(/ /g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
          // Automated listing alerts are not conversation history (John, 2026-10-05).
          // The verdict and its reason travel WITH the message so a sample can be
          // reviewed before anything is imported.
          const verdict = classifyEmail({
            headers: p.headers, from: p.from?.value?.[0]?.address || '',
            subject: p.subject || '', body,
            inReplyTo: p.inReplyTo || '', references: Array.isArray(p.references) ? p.references.join(' ') : (p.references || ''),
            messageId: p.messageId || '',
          })
          out.push({
            mailbox: m.user, direction: dir,
            date: (msg.internalDate || p.date || new Date()).toISOString(),
            from: p.from?.text || '', to: p.to?.text || '', subject: p.subject || '(no subject)',
            messageId: p.messageId || `${m.user}_${msg.uid}`,
            human: verdict.human, why: verdict.why,
            inReplyTo: p.inReplyTo || '',
            references: Array.isArray(p.references) ? p.references.join(' ') : (p.references || ''),
            // only for inspecting WHY a message was judged the way it was; never stored
            headers: keepHeaders ? Object.fromEntries(p.headers || []) : undefined,
            body: body.slice(0, 6000),
          })
          found++
        }
      } finally { lock.release() }
      boxInfo.push({ mailbox: m.user, folder, matched: found })
      await client.logout()
    } catch (e) { boxInfo.push({ mailbox: m.user, error: e.message }); try { await client.logout() } catch {} }
  }
  // Dedup by messageId, then sort oldest -> newest.
  const seen = new Set(); const dedup = []
  for (const x of out) { if (seen.has(x.messageId)) continue; seen.add(x.messageId); dedup.push(x) }
  dedup.sort((a, b) => new Date(a.date) - new Date(b.date))
  // bring back any dropped message a KEPT reply actually points at, so a thread never
  // arrives as an answer with no question
  rescueThreadParents(dedup)
  for (const m of dedup) { delete m.inReplyTo; delete m.references }
  const human = dedup.filter(x => x.human)
  return { email: target, count: dedup.length, human_count: human.length,
           automated_count: dedup.length - human.length, mailboxes: boxInfo, messages: dedup }
}

// Search the team mailboxes by SUBJECT, read-only.
//
// The poller only stores messages it can match to a client, by design, so anything from a
// system rather than a person — a Sierra "Contact Request", a portal notification — never
// lands in the Hub and cannot be found there. This asks the mailbox directly.
// Searches Gmail's All Mail, so archived messages count too. Nothing is written.
export async function searchMailboxesBySubject(subject, { max = 40, since = null } = {}) {
  const term = String(subject || '').trim()
  if (!term) return { subject: term, count: 0, mailboxes: [], messages: [] }
  const boxes = getMailboxes().filter(m => m.enabled !== false && m.app_password)
  const out = [], boxInfo = []
  for (const m of boxes) {
    const pass = String(m.app_password || '').replace(/\s+/g, '')
    const client = new ImapFlow({ host: m.host || 'imap.gmail.com', port: m.port || 993, secure: true, auth: { user: m.user, pass }, logger: false, greetingTimeout: 12000, socketTimeout: 60000 })
    client.on('error', () => {})
    try {
      await client.connect()
      let folder = 'INBOX'
      try { const list = await client.list(); const all = list.find(b => b.specialUse === '\\All') || list.find(b => /all mail/i.test(b.path)); if (all) folder = all.path } catch {}
      const lock = await client.getMailboxLock(folder)
      let found = 0
      try {
        const q = { subject: term }
        if (since) q.since = new Date(since)
        const uids = await client.search(q, { uid: true }) || []
        const pick = uids.slice(-max)
        for await (const msg of client.fetch(pick, { uid: true, source: true, internalDate: true }, { uid: true })) {
          let p; try { p = await simpleParser(msg.source) } catch { continue }
          const body = String(p.text || (p.html ? p.html.replace(/<[^>]+>/g, ' ') : '')).replace(/ /g, ' ').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
          out.push({
            mailbox: m.user,
            date: (msg.internalDate || p.date || new Date()).toISOString(),
            from: p.from?.text || '', to: p.to?.text || '', subject: p.subject || '(no subject)',
            messageId: p.messageId || `${m.user}_${msg.uid}`,
            body: body.slice(0, 4000),
            // The attachment parts as they exist ON THE DELIVERED MESSAGE. This is the
            // only honest answer to "was the PDF really attached": everything else in the
            // Hub records what we MEANT to send.
            attachments: (p.attachments || []).map(a => ({
              filename: a.filename || '(unnamed)',
              type: a.contentType || '',
              bytes: a.size || (a.content ? a.content.length : 0),
            })),
          })
          found++
        }
      } finally { lock.release() }
      boxInfo.push({ mailbox: m.user, folder, matched: found, totalHits: 0 })
      await client.logout()
    } catch (e) { boxInfo.push({ mailbox: m.user, error: e.message }); try { await client.logout() } catch {} }
  }
  const seen = new Set(); const dedup = []
  for (const x of out) { if (seen.has(x.messageId)) continue; seen.add(x.messageId); dedup.push(x) }
  dedup.sort((a, b) => new Date(b.date) - new Date(a.date))   // newest first
  return { subject: term, count: dedup.length, mailboxes: boxInfo, messages: dedup }
}

// Import a contact's FULL Gmail history (both directions, all mailboxes) into their
// profile feed. Deduped by Message-ID and by same-direction same-subject ±45 min, so
// Hub-logged sends and already-polled emails never double up. Explicit action only —
// the live poller stays cursor-based.
// Backfill: walk a mailbox's SENT folder for the last N days and log every
// directly-sent email onto matching lead profiles (junk / do-not-contact leads
// skipped; Message-ID + subject-proximity dedupe means safe to re-run).
export async function backfillSentFolder({ mailboxUser, days = 30 } = {}) {
  const boxes = getMailboxes().filter(m => m.enabled !== false && m.app_password
    && (!mailboxUser || m.user.toLowerCase() === String(mailboxUser).toLowerCase()))
  if (!boxes.length) return { error: 'mailbox not found or not configured' }
  const since = new Date(Date.now() - (Number(days) || 30) * 86400000)
  const byClient = new Map()
  let scanned = 0, logged = 0
  for (const m of boxes) {
    const pass = String(m.app_password || '').replace(/\s+/g, '')
    const client = new ImapFlow({ host: m.host || 'imap.gmail.com', port: m.port || 993, secure: true, auth: { user: m.user, pass }, logger: false, greetingTimeout: 12000, socketTimeout: 60000 })
    client.on('error', () => {})
    try {
      await client.connect()
      let sentPath = null
      try { const list = await client.list(); const s = list.find(b => b.specialUse === '\\Sent') || list.find(b => /sent/i.test(b.path)); if (s) sentPath = s.path } catch {}
      if (!sentPath) { await client.logout(); continue }
      const lock = await client.getMailboxLock(sentPath)
      try {
        const uids = await client.search({ since }, { uid: true }) || []
        for await (const msg of client.fetch(uids, { uid: true, source: true, internalDate: true }, { uid: true })) {
          scanned++
          let parsed; try { parsed = await simpleParser(msg.source) } catch { continue }
          const when = (msg.internalDate || parsed.date || new Date()).toISOString()
          const r2 = logDirectOutboundEmail(m.user, parsed, when, { excludeStatuses: ['junk', 'donotcontact'] })
          logged += r2.logged
          for (const lc of r2.clients) {
            if (!byClient.has(lc.id)) byClient.set(lc.id, { client_id: lc.id, name: lc.name, email: lc.email, count: 0 })
            byClient.get(lc.id).count++
          }
        }
      } finally { lock.release() }
      await client.logout()
    } catch (e) { try { await client.logout() } catch {}; return { error: e.message, scanned, logged } }
  }
  return { days: Number(days) || 30, scanned_sent_emails: scanned, logged, clients: [...byClient.values()].sort((a, b) => b.count - a.count) }
}

// Remove Gmail-imported rows that duplicate an existing non-Gmail record (same
// direction + subject within 45 min) — self-heals any over-import.
export function cleanupImportDuplicates(clientId) {
  const norm = (s) => String(s || '').replace(/^\s*((re|fwd?)\s*:\s*)+/i, '').trim().toLowerCase()
  const rows = db.all("SELECT id, direction, subject, occurred_at FROM communications WHERE client_id=? AND channel='email' AND external_id LIKE 'gmail_%'", [Number(clientId)])
  let removed = 0
  for (const r of rows) {
    const sibling = db.all(`SELECT subject FROM communications WHERE client_id=? AND channel='email' AND direction=? AND id != ?
        AND external_id NOT LIKE 'gmail_%'
        AND datetime(occurred_at) BETWEEN datetime(?, '-45 minutes') AND datetime(?, '+45 minutes')`,
      [Number(clientId), r.direction, r.id, r.occurred_at, r.occurred_at])
      .some(x => norm(x.subject) === norm(r.subject))
    if (sibling) { db.run('DELETE FROM communications WHERE id=?', [r.id]); removed++ }
  }
  return removed
}

export async function importContactHistory(clientId, { includeAutomated = false } = {}) {
  const c = db.get('SELECT id, first_name, last_name, email FROM clients WHERE id=?', [Number(clientId)])
  if (!c) return { error: 'client not found' }
  if (!c.email) return { error: 'client has no email on file' }
  const cleaned = cleanupImportDuplicates(c.id)
  const res = await searchMailboxesForContact(c.email)
  const name = `${c.first_name || ''} ${c.last_name || ''}`.trim()
  let imported = 0, skipped = 0, automated = 0
  const norm = (s) => String(s || '').replace(/^\s*((re|fwd?)\s*:\s*)+/i, '').trim().toLowerCase()
  for (const msg of res.messages || []) {
    // Listing alerts and marketing blasts are not conversation history (John, 2026-10-05).
    // searchMailboxesForContact already judged each message and carried the reason along.
    if (!includeAutomated && msg.human === false) { automated++; continue }
    const extId = 'gmail_' + msg.messageId
    if (db.get('SELECT id FROM communications WHERE external_id = ?', [extId])) { skipped++; continue }
    const near = db.all(`SELECT id, subject, body FROM communications WHERE client_id=? AND channel='email' AND direction=?
      AND external_id NOT LIKE 'gmail_%'
      AND datetime(occurred_at) BETWEEN datetime(?, '-45 minutes') AND datetime(?, '+45 minutes')`, [c.id, msg.direction, msg.date, msg.date])
      .find(r => norm(r.subject) === norm(msg.subject))
    if (near) {
      // Same email already logged by the Hub — but if that record is a bodyless
      // shell, fill it from the Gmail copy instead of losing the content.
      if (!String(near.body || '').trim() && String(msg.body || '').trim()) {
        const b = stripQuotedReply(msg.body)
        db.run('UPDATE communications SET body=?, preview=? WHERE id=?', [b, b.replace(/\s+/g, ' ').trim().slice(0, 160), near.id])
      }
      skipped++; continue
    }
    const body = stripQuotedReply(msg.body || '')
    db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, agent, sent_by_type, occurred_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['email', msg.direction, c.id, name, msg.from || '', msg.to || '', msg.subject || '(no subject)',
        body.replace(/\s+/g, ' ').trim().slice(0, 160), body, extId, `c${c.id}_email`, 'read',
        msg.direction === 'outgoing' ? msg.mailbox : null, msg.direction === 'outgoing' ? 'human' : null, msg.date])
    imported++
  }
  if (imported) { try { import('./followup-coverage.js').then(x => x.recalcCoverage(c.id, { actorType: 'system' })).catch(() => {}) } catch {} }
  return { client_id: c.id, email: c.email, found_in_gmail: res.count, imported, skipped_duplicates: skipped, skipped_automated: automated, removed_prior_duplicates: cleaned }
}

// legacy status helper (kept so any old caller keeps working)
export function gmailStatus() {
  const boxes = mailboxesPublic()
  return { configured: boxes.length > 0, mailboxes: boxes }
}

// ── Bulk: pull every lead's real email history out of the team mailboxes ─────────────
// John, 2026-10-08: "we need to start getting those emails from mattsmithremax to be
// recorded in HUB".
//
// FUB has never exposed email content and never will, so Gmail is the only route. Each
// lead costs a full IMAP search of \All across every mailbox, which is slow and not free,
// so this is a resumable sweep rather than one long request:
//
//   - ordered by client id, resumable with afterId, so a Render timeout loses nothing
//   - only leads with a real email, skipping the placeholder addresses the Hub generates
//   - the disk is re-checked DURING the run, not once at the start, because ten retained
//     backups multiply every megabyte that lands here
//   - automated listing alerts are dropped by the classifier; importContactHistory
//     already reports what it skipped
export async function importEmailHistoryBulk({
  limit = 25, afterId = 0, dryRun = false, includeAutomated = false, minFreeGb = 2.0,
  statuses = null, perLeadMs = 150000,
} = {}) {
  // 45,000 leads at roughly six seconds each is about 75 hours, and the first run showed
  // why that order is wrong: the oldest ids are long-standing clients whose mail the
  // inbox poller already has, so every message found was a duplicate. `statuses` sweeps
  // the people whose history is actually worth recovering first - closed, pending,
  // active - which is a few thousand rather than forty-five (John, 2026-10-08).
  const st = Array.isArray(statuses) && statuses.length ? statuses.map(x => String(x).toLowerCase()) : null
  const stWhere = st ? ` AND lower(COALESCE(status,'')) IN (${st.map(() => '?').join(',')})` : ''
  const EMAIL_OK = `email IS NOT NULL AND trim(email) <> '' AND email LIKE '%@%'
       AND email NOT LIKE 'noemail-%' AND email NOT LIKE '%@notvalidemail.com'`
  const rows = db.all(`SELECT id, first_name, last_name, email FROM clients
     WHERE id > ? AND merged_into IS NULL AND ${EMAIL_OK}${stWhere}
     ORDER BY id ASC LIMIT ?`,
    [Number(afterId) || 0, ...(st || []), Math.max(1, Math.min(Number(limit) || 25, 100))])

  const out = { scanned: 0, imported: 0, skipped_duplicates: 0, skipped_automated: 0,
                with_mail: 0, errors: 0, last_id: Number(afterId) || 0, stopped: null, leads: [] }
  const remaining = db.get(`SELECT COUNT(*) c FROM clients
     WHERE id > ? AND merged_into IS NULL AND ${EMAIL_OK}${stWhere}`,
    [Number(afterId) || 0, ...(st || [])])?.c || 0

  for (const c of rows) {
    // re-checked every lead: a long sweep can fill a disk that was fine when it started
    const free = freeGbLocal()
    if (free != null && free < minFreeGb) { out.stopped = `disk below ${minFreeGb} GB free`; break }
    out.scanned++
    out.last_id = c.id
    try {
      if (dryRun) {
        const r = await searchMailboxesForContact(c.email, { max: 200 })
        if (r.count) out.with_mail++
        out.leads.push({ id: c.id, email: c.email, found: r.count, human: r.human_count, automated: r.automated_count })
      } else {
        // One lead with a huge mailbox can out-run any client-side timeout, and when the
        // request dies the caller gets nothing back - not even how far it got - so the
        // cursor cannot advance and the same lead is retried forever. Bounding it HERE
        // means the batch always returns, last_id moves past the slow lead, and the lead
        // is reported as an error instead of stalling the sweep (John, 2026-10-08).
        const r = await Promise.race([
          importContactHistory(c.id, { includeAutomated }),
          new Promise((_, rej) => setTimeout(() => rej(new Error(`lead timed out after ${Math.round(perLeadMs/1000)}s`)), perLeadMs)),
        ])
        if (r.error) { out.errors++; out.leads.push({ id: c.id, email: c.email, error: r.error }); continue }
        out.imported += r.imported || 0
        out.skipped_duplicates += r.skipped_duplicates || 0
        out.skipped_automated += r.skipped_automated || 0
        if (r.found_in_gmail) out.with_mail++
        if (r.imported) out.leads.push({ id: c.id, email: c.email, imported: r.imported })
      }
    } catch (e) { out.errors++; out.leads.push({ id: c.id, email: c.email, error: String(e.message).slice(0, 140) }) }
  }
  out.remaining_after = Math.max(0, remaining - out.scanned)
  out.done = out.remaining_after === 0 && !out.stopped
  return out
}

// `require` does not exist in an ES module, so statfsSync is imported at the top. The
// first version called require() here and would have thrown on the first lead, inside a
// try that returns null - a silently disabled disk guard, which is the worst kind.
function freeGbLocal() {
  try {
    const st = statfsSync(process.env.DB_DIR || '.')
    // Space other jobs have reserved is not free for this import (Phase 0 review S3).
    return Math.max(0, st.bavail * st.bsize - reservedBytes()) / 1073741824
  } catch { return null }
}
