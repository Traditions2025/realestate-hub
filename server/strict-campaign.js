// STRICT CAMPAIGNS: drip_campaigns.strict_checks = 1 (Potential Seller Education, 2026-12-15).
//
// Every other drip emails Sierra opt-outs on purpose (team policy, see emailHardBlock) and
// re-checks only Junk / Do Not Contact before a send. The Potential Seller brief asks for the
// opposite, because these homeowners never said they were selling: nobody who opted out, and a
// fresh look at the person right before EVERY email, since 30 days pass between them.
//
// Off by default, so no existing campaign changes. "Opted out" is the Hub's own definition in
// email-optout.js: someone who only stopped Sierra's listing alerts is still emailable.
import db from './database.js'
import { isMarketingBlocked } from './email-optout.js'
import { isStopStatus } from './lead-sequences.js'

const NO_EMAIL_TAG = /do[ _]not[ _]contact|^no_marketing$|^(opted[- ]?out|optout|unsubscribed|opted out - emails|ai: dnc|ai: not interested)$/i
const PERSONAL = new Set(['active', 'prime', 'pending', 'closed'])
const PARKED = new Set(['not_in_market', 'archived', 'trash'])
const SAID_NO = { SOLD: 'told us it sold', LISTED_WITH_AGENT: 'told us they have an agent', NOT_INTERESTED: 'told us they are not interested' }

const sameEmail = (c) => String(c?.email || '').trim().toLowerCase()
function tagsOf(c) {
  try { const t = JSON.parse(c.tags || '[]'); if (Array.isArray(t)) return t.map(String) } catch { /* plain or cut-off text */ }
  return String(c.tags || '').split(',').map(t => t.replace(/[[\]"]/g, ''))
}
const saidNo = (id) => {
  for (const t of ['cx_campaign', 'fsbo_followups', 'fsbo_om_campaign']) {
    const said = SAID_NO[db.get(`SELECT response_class FROM ${t} WHERE client_id=?`, [id])?.response_class]
    if (said) return said
  }
  return db.get("SELECT 1 AS n FROM ai_lead_state WHERE client_id=? AND ai_state='NOT_INTERESTED'", [id]) ? SAID_NO.NOT_INTERESTED : null
}
const DONE = "('closed','cancelled','canceled','expired','withdrawn','listed','migrated')"
const OPEN_DEAL = `NOT (lower(COALESCE(t.property_status,'')) LIKE 'closed%' OR lower(COALESCE(t.property_status,'')) LIKE 'terminated%'
  OR lower(COALESCE(t.property_status,'')) LIKE 'cancel%' OR lower(COALESCE(t.property_status,'')) IN ('expired','withdrawn'))`
function workingWithUs(c) {
  if (db.get(`SELECT id FROM listings WHERE (client_id=? OR lower(trim(COALESCE(seller_email,'')))=?) AND lower(COALESCE(stage,'')) NOT IN ${DONE} LIMIT 1`, [c.id, sameEmail(c) || '-'])) return 'has a listing with our team'
  if (db.get(`SELECT id FROM pre_listings WHERE client_id=? AND lower(COALESCE(status,'')) NOT IN ${DONE} LIMIT 1`, [c.id])) return 'has a pre-listing with our team'
  if (db.get(`SELECT t.id FROM transactions t WHERE ${OPEN_DEAL}
      AND (t.client_id=? OR t.id IN (SELECT transaction_id FROM transaction_people WHERE client_id=?)) LIMIT 1`, [c.id, c.id])) return 'has an open transaction with our team'
  return null
}

const addressBlock = (c) => {
  if (isMarketingBlocked(c)) return 'opted out of our email'
  if (c.email_status === 'WrongAddress') return 'email is marked a bad address'
  const tag = tagsOf(c).find(t => NO_EMAIL_TAG.test(t.trim()))
  return tag ? `tagged "${tag.trim()}"` : null
}
function recordBlock(c) {
  const bad = addressBlock(c)
  if (bad) return bad
  const status = String(c.status || '').toLowerCase()
  if (isStopStatus(status) || PARKED.has(status)) return `lead status is ${c.status}`
  if (PERSONAL.has(status)) return `lead status is ${c.status}, so they get personal communication instead`
  if (/active|pending|contingent|sold|closed/i.test(c.mls_status || '')) return `MLS shows their home as ${c.mls_status}`
  if (/available|pending|sold|off market/i.test(c.fsbo_status || '')) return `on the FSBO list (${c.fsbo_status})`
  return workingWithUs(c) || saidNo(c.id)
}

/**
 * Why a strict campaign must not email this PERSON right now, or null. `client` is a full clients
 * row. Every other record with the same email counts too: one of them may be the one that opted
 * out or is under contract. A record already merged away is archived by the merge, so only its
 * opt-out, bad address and tags still speak for the person.
 */
export function strictCampaignBlock(client) {
  if (client.merged_into) return `this record was merged into lead #${client.merged_into}`
  const own = recordBlock(client)
  if (own) return own
  const email = sameEmail(client)
  if (!email) return null
  for (const twin of db.all('SELECT * FROM clients WHERE id != ? AND lower(trim(email)) = ?', [client.id, email])) {
    const why = twin.merged_into ? addressBlock(twin) : recordBlock(twin)
    if (why) return `${why} (on their other record, lead #${twin.id})`
  }
  return null
}

/** Another lead record with the same email already on a strict campaign: one person, one copy. */
export function sameEmailEnrolled(client) {
  const row = db.get(`SELECT c.id FROM drip_enrollments e
    JOIN drip_campaigns d ON d.id = e.drip_id AND d.strict_checks = 1
    JOIN clients c ON c.id = e.client_id
    WHERE e.status IN ('active','paused') AND c.id != ? AND lower(trim(c.email)) = ? LIMIT 1`, [client.id, sameEmail(client)])
  return row ? `the same email is already on this kind of campaign (lead #${row.id})` : null
}

// "+status" keeps SQLite off the status index: nearly every row is 'sent', so it would read them all.
export const GUIDES_SENT_SQL = `SELECT attachments, sent_at FROM email_log
  WHERE has_attachment = 1 AND (client_id = ? OR lower(to_email) = ?) AND +status = 'sent'
    AND COALESCE(template,'') NOT LIKE 'drip_test_%' AND COALESCE(delivery_status,'') NOT IN ('bounce','dropped')`

/**
 * When this person was last emailed every guide this step attaches, by ANY campaign or by hand
 * (ms), or 0 if they are missing one. FSBO, Cancelled/Expired and Potential Seller share the same
 * PDFs. The email log is the history, matched on the lead OR the address so a duplicate or merged
 * record counts. Test sends and emails that bounced do not.
 */
export function guidesAlreadySent(client, step) {
  const names = [].concat(step?.attachments || []).filter(Boolean).map(a => String(a?.file || a).split('/').pop())
  if (!names.length) return 0
  const sent = db.all(GUIDES_SENT_SQL, [client.id, sameEmail(client)])
  const when = new Map()
  for (const r of sent) {
    const at = Date.parse(String(r.sent_at || '').replace(' ', 'T').replace(/Z?$/, 'Z')) || 1
    try { for (const a of JSON.parse(r.attachments || '[]')) when.set(a.filename, Math.max(at, when.get(a.filename) || 0)) } catch {}
  }
  return names.every(n => when.has(n)) ? Math.max(...names.map(n => when.get(n))) : 0
}
