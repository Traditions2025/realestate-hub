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

const NO_EMAIL_TAG = /do[ _]not[ _]contact|^no_marketing$|^(opted[- ]?out|optout|unsubscribed|opted out - emails|ai: dnc|ai: not interested)$/i
const PERSONAL = new Set(['active', 'prime', 'pending', 'closed'])
const PARKED = new Set(['not_in_market', 'archived', 'trash'])
const SAID_NO = { SOLD: 'told us it sold', LISTED_WITH_AGENT: 'told us they have an agent', NOT_INTERESTED: 'told us they are not interested' }

const tagsOf = (c) => { try { const t = JSON.parse(c.tags || '[]'); return Array.isArray(t) ? t.map(String) : [] } catch { return [String(c.tags)] } }

/** Why a strict campaign must not email this person right now, or null. `client` is a full clients row. */
export function strictCampaignBlock(client) {
  if (isMarketingBlocked(client)) return 'opted out of our email'
  const tag = tagsOf(client).find(t => NO_EMAIL_TAG.test(t.trim()))
  if (tag) return `tagged "${tag}"`
  const status = String(client.status || '').toLowerCase()
  if (PARKED.has(status)) return `lead status is ${client.status}`
  if (PERSONAL.has(status)) return `lead status is ${client.status}, so they get personal communication instead`
  if (/active|pending|contingent|sold|closed/i.test(client.mls_status || '')) return `MLS shows their home as ${client.mls_status}`
  if (/available|pending|sold|off market/i.test(client.fsbo_status || '')) return `on the FSBO list (${client.fsbo_status})`
  if (db.get("SELECT id FROM listings WHERE client_id=? AND lower(COALESCE(stage,'')) NOT IN ('closed','cancelled','canceled','expired','withdrawn') LIMIT 1", [client.id])) return 'has a listing with our team'
  if (db.get("SELECT id FROM transactions WHERE client_id=? AND lower(COALESCE(property_status,'')) NOT LIKE 'closed%' AND lower(COALESCE(property_status,'')) NOT LIKE 'terminated%' AND lower(COALESCE(property_status,'')) NOT LIKE 'cancel%' LIMIT 1", [client.id])) return 'has an open transaction with our team'
  for (const t of ['cx_campaign', 'fsbo_followups']) {
    const said = SAID_NO[db.get(`SELECT response_class FROM ${t} WHERE client_id=?`, [client.id])?.response_class]
    if (said) return said
  }
  return null
}

/** Another lead record with the same email already on a strict campaign: one person, one copy. */
export function sameEmailEnrolled(client) {
  const row = db.get(`SELECT c.id FROM drip_enrollments e
    JOIN drip_campaigns d ON d.id = e.drip_id AND d.strict_checks = 1
    JOIN clients c ON c.id = e.client_id
    WHERE e.status IN ('active','paused') AND c.id != ? AND lower(trim(c.email)) = lower(trim(?)) LIMIT 1`, [client.id, client.email || ''])
  return row ? `the same email is already on this kind of campaign (lead #${row.id})` : null
}

/**
 * Has this person already been emailed every guide this step attaches, by ANY campaign? FSBO,
 * Cancelled/Expired and Potential Seller share the same PDFs. The email log is the history, so
 * there is no second list to keep in step. Test sends and emails that bounced do not count.
 */
export function guidesAlreadySent(client, step) {
  const names = [].concat(step?.attachments || []).filter(Boolean).map(a => String(a?.file || a).split('/').pop())
  if (!names.length) return false
  const sent = db.all(`SELECT attachments FROM email_log
    WHERE client_id = ? AND has_attachment = 1 AND status = 'sent'
      AND COALESCE(template,'') NOT LIKE 'drip_test_%' AND COALESCE(delivery_status,'') NOT IN ('bounce','dropped')`, [client.id])
  const have = new Set()
  for (const r of sent) { try { for (const a of JSON.parse(r.attachments || '[]')) have.add(a.filename) } catch {} }
  return names.every(n => have.has(n))
}
