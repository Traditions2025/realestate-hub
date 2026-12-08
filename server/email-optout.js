// Who has opted out of OUR email, and who only stopped Sierra's listing alerts
// (John, 2026-12-08: "they only unsubscribe from listing alerts but not on our emails").
//
// Sierra rewrites clients.marketing_email_opt_out and clients.email_status on every sync,
// and in Sierra a listing-alert unsubscribe flips that same marketing flag. So those two
// columns cannot say whether a person opted out of US. This module is the one place that
// decides it; every list, audience and enrollment check reads it.
//
//   OPTED OUT OF OUR EMAIL (blocked from marketing):
//     - hub_email_unsubscribed = 1: they unsubscribed from, or reported, an email WE sent
//       (SendGrid events). Hub-owned; the Sierra sync never writes it.
//     - email_status 'ReportedAsSpam'.
//     - a Sierra opt-out with NO sign it was only about listing alerts (the "unclear"
//       group: John chose to keep them out of email for now).
//
//   LISTING ALERTS ONLY (still emailable by us):
//     - a Sierra opt-out together with a listing-alert sign: ealert_opt_out, or the
//       "E-Alert Unsubscribed" / "Past Client Unsubscribed to E-Alerts" tag,
//     - EXCEPT leads tagged "Imported Stage: Do Not Contact", held until John decides.
//
// Bad addresses (WrongAddress) are a separate block and are not handled here.

const col = (p, c) => (p ? `${p}.${c}` : c)

export function alertOnlySql(p = '') {
  const tags = `COALESCE(${col(p, 'tags')},'')`
  return `((COALESCE(${col(p, 'ealert_opt_out')},0) = 1 OR ${tags} LIKE '%E-Alert Unsubscribed%' OR ${tags} LIKE '%Unsubscribed to E-Alerts%')
    AND ${tags} NOT LIKE '%Imported Stage: Do Not Contact%')`
}

export function sierraOptOutSql(p = '') {
  return `(COALESCE(${col(p, 'marketing_email_opt_out')},0) = 1 OR COALESCE(${col(p, 'email_status')},'') = 'OptedOut')`
}

// TRUE when the lead must not get our marketing email.
export function marketingBlockedSql(p = '') {
  return `(COALESCE(${col(p, 'hub_email_unsubscribed')},0) = 1
    OR COALESCE(${col(p, 'email_status')},'') = 'ReportedAsSpam'
    OR (${sierraOptOutSql(p)} AND NOT ${alertOnlySql(p)}))`
}

const tagText = (c) => String(c && c.tags || '')
export function isAlertOnly(c) {
  if (!c) return false
  const t = tagText(c)
  const alert = !!Number(c.ealert_opt_out) || /E-Alert Unsubscribed|Unsubscribed to E-Alerts/.test(t)
  return alert && !/Imported Stage: Do Not Contact/.test(t)
}
export function isSierraOptOut(c) {
  return !!c && (!!Number(c.marketing_email_opt_out) || c.email_status === 'OptedOut')
}
export function isMarketingBlocked(c) {
  if (!c) return false
  if (Number(c.hub_email_unsubscribed) === 1) return true
  if (c.email_status === 'ReportedAsSpam') return true
  return isSierraOptOut(c) && !isAlertOnly(c)
}

// Our own unsubscribes and spam reports, from the SendGrid event history. A dropped send
// whose reason is "Unsubscribed Address" means the address is on our unsubscribe list.
export const OUR_UNSUBSCRIBE_EVENTS_SQL = `SELECT DISTINCT client_id FROM email_events
  WHERE client_id IS NOT NULL
    AND (event_type IN ('unsubscribe','spamreport') OR (event_type = 'dropped' AND reason LIKE '%nsubscribed%'))`

// One-time fill from the history on file. Returns how many leads it marked.
export function backfillHubUnsubscribed(db) {
  // A bound value on purpose: the Hub's db.run reports a change count only for statements
  // that take parameters.
  const r = db.run(`UPDATE clients SET hub_email_unsubscribed = 1
    WHERE COALESCE(hub_email_unsubscribed,0) = ? AND id IN (${OUR_UNSUBSCRIBE_EVENTS_SQL})`, [0])
  return (r && r.changes) || 0
}

// Mark a lead as opted out of our email. Called from the SendGrid event webhook and the
// spam branch of the bounce policy; the Sierra sync never calls it.
export function markHubUnsubscribed(db, clientId) {
  try { db.run('UPDATE clients SET hub_email_unsubscribed = 1 WHERE id = ? AND COALESCE(hub_email_unsubscribed,0) = 0', [clientId]) } catch {}
}
