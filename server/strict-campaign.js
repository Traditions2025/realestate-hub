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
// John 2026-12-17: "for our drip emails let's ignore that tag Imported Stage: Do Not Contact ...
// it's an old tag from FUB so it's not updated". It no longer stops this campaign, and no longer
// overrides a listing-alert-only opt-out here. A Do Not Contact STATUS and real opt-outs still stop it.
const OLD_FUB_TAG = /^imported stage: do not contact$/i
const withoutOldFubTag = (c) => ({ ...c, tags: String(c.tags || '').replace(/Imported Stage: Do Not Contact/gi, '') })
// Prime and Closed were here until 2026-12-17. John: "we can apply to prime and closed as well
// because it's a long term follow up ... it's good if they can see us in their inbox". A Closed
// lead is a past client, so email-cap.js still holds them to the past-client cap at send time.
const PERSONAL = new Set(['active', 'pending'])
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
const DONE = "('closed','cancelled','canceled','expired','withdrawn','migrated')"
const OPEN_DEAL = `NOT (lower(COALESCE(t.property_status,'')) LIKE 'closed%' OR lower(COALESCE(t.property_status,'')) LIKE 'terminated%'
  OR lower(COALESCE(t.property_status,'')) LIKE 'cancel%' OR lower(COALESCE(t.property_status,'')) IN ('expired','withdrawn'))`
const SAME_HOME = 'lower(trim(t.property_address)) = lower(trim(p.property_address))'
function workingWithUs(c) {
  if (db.get(`SELECT id FROM listings WHERE (client_id=? OR lower(trim(COALESCE(seller_email,'')))=?) AND lower(COALESCE(stage,'')) NOT IN ${DONE} LIMIT 1`, [c.id, sameEmail(c) || '-'])) return 'has a listing with our team'
  // A pre-listing marked "Listed" is a live listing until the deal at that address has ended (and no
  // other one there is open: we may have sold them the same house years ago).
  if (db.get(`SELECT p.id FROM pre_listings p WHERE p.client_id=? AND lower(COALESCE(p.status,'')) NOT IN ${DONE}
      AND NOT (lower(COALESCE(p.status,'')) = 'listed'
        AND EXISTS (SELECT 1 FROM transactions t WHERE ${SAME_HOME} AND NOT (${OPEN_DEAL}))
        AND NOT EXISTS (SELECT 1 FROM transactions t WHERE ${SAME_HOME} AND ${OPEN_DEAL})) LIMIT 1`, [c.id])) return 'has a pre-listing with our team'
  if (db.get(`SELECT t.id FROM transactions t WHERE ${OPEN_DEAL}
      AND (t.client_id=? OR t.id IN (SELECT transaction_id FROM transaction_people WHERE client_id=?)) LIMIT 1`, [c.id, c.id])) return 'has an open transaction with our team'
  return null
}

function recordBlock(c, status) {
  if (isMarketingBlocked(withoutOldFubTag(c))) return 'opted out of our email'
  const tag = tagsOf(c).find(t => NO_EMAIL_TAG.test(t.trim()) && !OLD_FUB_TAG.test(t.trim()))
  if (tag) return `tagged "${tag.trim()}"`
  if (isStopStatus(status) || PARKED.has(status)) return `lead status is ${status}`
  if (PERSONAL.has(status)) return `lead status is ${status}, so they get personal communication instead`
  if (/active|backup|pending|contingent|sold|closed/i.test(c.mls_status || '')) return `MLS shows their home as ${c.mls_status}`
  if (/available|pending|sold|off market/i.test(c.fsbo_status || '')) return `on the FSBO list (${c.fsbo_status})`
  return workingWithUs(c) || saidNo(c.id)
}

// Merging archives the extra record, so "archived" there says nothing. Only "do not contact" and
// "not in market" are the person speaking: from before the merge (its log line), or on the record
// now, because the Sierra sync still writes to merged records and some merges keep the old status.
function mergedStatus(c) {
  const log = db.get("SELECT details FROM activity_log WHERE action='merged' AND entity_type='client' AND entity_id=? ORDER BY id DESC LIMIT 1", [c.id])
  const was = (/"status":"([^"]*)"/.exec(log?.details || '')?.[1] || '').toLowerCase()
  return [String(c.status || '').toLowerCase(), was].find(s => s === 'donotcontact' || s === 'not_in_market') || ''
}

// Every other record of this person: same email, or merged into this one.
const otherRecords = (c) => db.all(`SELECT * FROM clients WHERE id != ? AND id IN (
  SELECT id FROM clients WHERE lower(trim(email)) = ? UNION SELECT id FROM clients WHERE merged_into = ?)`, [c.id, sameEmail(c) || '-', c.id])

/**
 * Why a strict campaign must not email this PERSON right now, or null. `client` is a full clients
 * row. Their other records count too: one of them may be the one that opted out or is in a deal.
 */
export function strictCampaignBlock(client) {
  if (client.merged_into) return `this record was merged into lead #${client.merged_into}`
  const own = recordBlock(client, String(client.status || '').toLowerCase())
  if (own) return own
  for (const twin of otherRecords(client)) {
    const why = (twin.email_status === 'WrongAddress' && sameEmail(twin) === sameEmail(client) && 'the email is marked a bad address')
      || recordBlock(twin, twin.merged_into ? mergedStatus(twin) : String(twin.status || '').toLowerCase())
    if (why) return `${why} (on their other record, lead #${twin.id})`
  }
  return null
}

/**
 * True when a strict campaign should make way for another campaign this person is being added to.
 * Prime and Closed may now be ON a strict campaign (2026-12-17), but they still give way exactly as
 * before, so no other campaign enrolls differently: someone who closes with us moves to the
 * past-client track, and the strict campaign's next check removes itself (onAnotherCampaign).
 */
export function strictGivesWay(client) {
  if (!client) return false
  const was = (c) => ['prime', 'closed'].includes(String(c.status || '').trim().toLowerCase())
  return was(client) || !!strictCampaignBlock(client) || otherRecords(client).some(t => !t.merged_into && was(t))
}

/**
 * Another campaign this person is on, on any of their records, as a reason, or null. Campaigns that
 * sit alongside the rest (Home Value) do not count. Paused ones do: they replied and a person has them.
 */
export function onAnotherCampaign(client, dripId) {
  const ids = [client.id, ...otherRecords(client).map(c => c.id)]
  const row = db.get(`SELECT e.client_id, d.name FROM drip_enrollments e JOIN drip_campaigns d ON d.id = e.drip_id
    WHERE e.client_id IN (${ids.map(() => '?').join(',')}) AND e.status IN ('active','paused')
      AND COALESCE(d.allow_concurrent,0) = 0 AND NOT (e.client_id = ? AND e.drip_id = ?) LIMIT 1`, [...ids, client.id, Number(dripId)])
  return row ? `already on ${row.name}${row.client_id === client.id ? '' : ` (on their other record, lead #${row.client_id})`}` : null
}

/** Trying again cannot fix these: a missing guide or wording, or an email SendGrid rejects as invalid. */
export const isPermanentSendError = (e) => /^SendGrid (400|413)\b|^attachment |^email step missing/.test(String(e?.message || ''))

// "+status" keeps SQLite off the status index: nearly every row is 'sent', so it would read them all.
export const GUIDES_SENT_SQL = `SELECT attachments, sent_at FROM email_log
  WHERE has_attachment = 1 AND (client_id = ? OR lower(to_email) = ?) AND +status = 'sent'
    AND COALESCE(template,'') NOT LIKE 'drip_test_%' AND COALESCE(delivery_status,'') NOT IN ('bounce','dropped')`

/**
 * Guides this person has been emailed, by ANY campaign or by hand: filename -> when (ms). FSBO,
 * Cancelled/Expired and Potential Seller share the same PDFs, and the email log is the history.
 * Matched on the lead OR the address, so a duplicate or merged record counts. Test sends and
 * emails that bounced do not.
 */
export function guidesReceived(client) {
  const when = new Map()
  for (const r of db.all(GUIDES_SENT_SQL, [client.id, sameEmail(client)])) {
    const at = Date.parse(String(r.sent_at || '').replace(' ', 'T').replace(/Z?$/, 'Z')) || 1
    try { for (const a of JSON.parse(r.attachments || '[]')) when.set(a.filename, Math.max(at, when.get(a.filename) || 0)) } catch {}
  }
  return when
}
export const stepGuides = (step) => [].concat(step?.attachments || []).filter(Boolean).map(a => String(a?.file || a).split('/').pop())
