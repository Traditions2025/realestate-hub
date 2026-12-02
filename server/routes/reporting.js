import { Router } from 'express'
import db from '../database.js'

const router = Router()
const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY || ''

// ---- P2-1: conversion attribution + AI ROI funnel ----
// Descriptive only — these are correlations, not proof the AI caused the outcome.
router.get('/attribution', (_req, res) => {
  try {
    const one = (sql, p = []) => db.get(sql, p)?.n || 0
    const live = 'merged_into IS NULL'
    const total = one(`SELECT COUNT(*) n FROM clients WHERE ${live}`)
    const engaged = one(`SELECT COUNT(DISTINCT c.id) n FROM clients c WHERE ${live} AND (
      EXISTS(SELECT 1 FROM communications co WHERE co.client_id=c.id AND co.direction='incoming')
      OR EXISTS(SELECT 1 FROM lead_intelligence li WHERE li.client_id=c.id AND li.intent_score>=50))`)
    const handoffs = one(`SELECT COUNT(DISTINCT client_id) n FROM ai_handoffs`)
    const closed = one(`SELECT COUNT(*) n FROM clients WHERE ${live} AND lower(status)='closed'`)
    const funnel = [
      { stage: 'All leads', count: total },
      { stage: 'Engaged (replied / high intent)', count: engaged },
      { stage: 'AI handoff to human', count: handoffs },
      { stage: 'Closed', count: closed },
    ]
    // By source: leads + closed + conversion %.
    const bySource = db.all(`SELECT COALESCE(NULLIF(source,''),'(none)') source, COUNT(*) leads,
        SUM(CASE WHEN lower(status)='closed' THEN 1 ELSE 0 END) closed
      FROM clients WHERE ${live} GROUP BY source ORDER BY leads DESC LIMIT 15`)
      .map(r => ({ ...r, conversion: r.leads ? Math.round((r.closed / r.leads) * 1000) / 10 : 0 }))
    // AI-managed vs not (managed = ai_lead_state.ai_managed=1).
    const aiManaged = one(`SELECT COUNT(*) n FROM ai_lead_state WHERE ai_managed=1`)
    const aiManagedClosed = one(`SELECT COUNT(*) n FROM clients c WHERE ${live} AND lower(c.status)='closed'
      AND EXISTS(SELECT 1 FROM ai_lead_state s WHERE s.client_id=c.id AND s.ai_managed=1)`)
    const aiTexts = one(`SELECT COUNT(*) n FROM ai_actions WHERE action_type='SEND_TEXT' AND status='success'`)
    const humanTexts = one(`SELECT COUNT(*) n FROM communications WHERE direction='outgoing' AND channel='text' AND ai_action_id IS NULL`)
    res.json({
      funnel,
      by_source: bySource,
      ai: {
        managed: aiManaged, managed_closed: aiManagedClosed,
        managed_conversion: aiManaged ? Math.round((aiManagedClosed / aiManaged) * 1000) / 10 : 0,
        ai_texts_sent: aiTexts, human_texts_sent: humanTexts,
      },
      note: 'Correlational, not causal — leads are not randomly assigned to AI vs human.',
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Pull opens/clicks/bounces/unsubscribes for a campaign from SendGrid's category
// stats (the campaign tags every send with its category). Summed across days.
async function categoryStats(category, startDate) {
  if (!SENDGRID_API_KEY || !category) return null
  try {
    const url = new URL('https://api.sendgrid.com/v3/categories/stats')
    url.searchParams.set('start_date', startDate)
    url.searchParams.set('categories', category)
    url.searchParams.set('aggregated_by', 'day')
    const r = await fetch(url.toString(), { headers: { Authorization: `Bearer ${SENDGRID_API_KEY}` } })
    if (!r.ok) return null
    const data = await r.json()
    const sum = { delivered: 0, opens: 0, unique_opens: 0, clicks: 0, unique_clicks: 0, bounces: 0, unsubscribes: 0, spam_reports: 0 }
    for (const day of (data || [])) for (const s of (day.stats || [])) { const m = s.metrics || {}; for (const k in sum) sum[k] += (m[k] || 0) }
    return sum
  } catch { return null }
}

// Pull EXISTING batch emails sent through SendGrid Marketing Campaigns (Single
// Sends) — e.g. anything sent before the Hub, like "Deal of the Week" — with stats.
async function sendGridSingleSends() {
  if (!SENDGRID_API_KEY) return []
  const H = { Authorization: `Bearer ${SENDGRID_API_KEY}` }
  try {
    const listR = await fetch('https://api.sendgrid.com/v3/marketing/singlesends?page_size=100', { headers: H })
    if (!listR.ok) return []
    const list = (await listR.json()).result || []
    if (!list.length) return []
    const ids = list.map(s => s.id).slice(0, 50)
    // stats endpoint is paginated by singlesend_ids
    let statsById = {}
    try {
      const stR = await fetch(`https://api.sendgrid.com/v3/marketing/stats/singlesends?singlesend_ids=${ids.join('&singlesend_ids=')}&page_size=50`, { headers: H })
      if (stR.ok) for (const r of ((await stR.json()).results || [])) statsById[r.id] = r.stats || {}
    } catch {}
    return list.map(s => {
      const st = statsById[s.id] || {}
      return {
        id: 'sg_' + s.id, source: 'sendgrid', subject: s.name, from_name: 'SendGrid Campaign',
        recipients: st.requests || st.delivered_count || 0, sent: st.delivered_count || 0,
        status: (s.status || 'finished') === 'triggered' ? 'finished' : (s.status || 'finished'),
        created_at: s.send_at || s.created_at,
        stats: { delivered: st.delivered_count || 0, unique_opens: st.unique_open_count || 0, unique_clicks: st.unique_click_count || 0, bounces: st.bounce_count || 0, unsubscribes: st.unsubscribe_count || 0 },
      }
    })
  } catch { return [] }
}

// Retroactively pull opens/clicks for a specific subject from SendGrid's Email
// Activity API (works even for sends that were NOT category-tagged, like the
// pre-tracking Hub batches). Requires the Email Activity add-on on the account;
// returns null if it isn't available.
async function fetchActivityMessages(subject, dayIso) {
  if (!SENDGRID_API_KEY || !subject) return null
  try {
    const day = String(dayIso || '').slice(0, 10) || new Date().toISOString().slice(0, 10)
    const from = `${day}T00:00:00Z`
    const to = new Date(new Date(from).getTime() + 7 * 86400000).toISOString().slice(0, 19) + 'Z' // 7-day window for late opens
    const safe = String(subject).replace(/"/g, '\\"')
    const q = `subject="${safe}" AND last_event_time BETWEEN TIMESTAMP "${from}" AND TIMESTAMP "${to}"`
    const url = `https://api.sendgrid.com/v3/messages?limit=1000&query=${encodeURIComponent(q)}`
    const r = await fetch(url, { headers: { Authorization: `Bearer ${SENDGRID_API_KEY}` } })
    if (!r.ok) return null
    return (await r.json()).messages || []
  } catch { return null }
}
async function messageActivityStats(subject, dayIso) {
  const msgs = await fetchActivityMessages(subject, dayIso)
  if (msgs == null) return null
  if (!msgs.length) return { delivered: 0, unique_opens: 0, unique_clicks: 0, bounces: 0, unsubscribes: 0, _source: 'activity' }
  return {
    delivered: msgs.filter(m => m.status === 'delivered').length || msgs.length,
    unique_opens: msgs.filter(m => (m.opens_count || 0) > 0).length,
    unique_clicks: msgs.filter(m => (m.clicks_count || 0) > 0).length,
    bounces: msgs.filter(m => m.status === 'bounce' || m.status === 'not_delivered').length,
    unsubscribes: 0,
    _source: 'activity',
  }
}

// The actual sent email (subject/from/body) — pulled from our own email_log so we
// show exactly what went out. Match by campaign_id first, else by subject.
router.get('/email-content', (req, res) => {
  const { subject, campaign_id } = req.query
  let row
  if (campaign_id && /^\d+$/.test(campaign_id)) row = db.get('SELECT subject, from_name, from_email, body, sent_at FROM email_log WHERE campaign_id=? AND body IS NOT NULL ORDER BY sent_at DESC LIMIT 1', [Number(campaign_id)])
  if (!row && subject) row = db.get('SELECT subject, from_name, from_email, body, sent_at FROM email_log WHERE subject=? AND body IS NOT NULL ORDER BY sent_at DESC LIMIT 1', [subject])
  if (!row) return res.status(404).json({ error: 'No stored copy of this email was found. (Emails sent outside the Hub don’t keep a body copy here.)' })
  res.json(row)
})

// Who opened / clicked / bounced / unsubscribed — the recipient list behind a number.
router.get('/recipients', async (req, res) => {
  const { subject, date, metric = 'opens' } = req.query
  const msgs = await fetchActivityMessages(subject, date)
  if (msgs == null) return res.status(200).json({ metric, count: 0, recipients: [], note: 'SendGrid activity feed unavailable.' })
  let rows
  if (metric === 'opens') rows = msgs.filter(m => (m.opens_count || 0) > 0)
  else if (metric === 'clicks') rows = msgs.filter(m => (m.clicks_count || 0) > 0)
  else if (metric === 'bounces') rows = msgs.filter(m => m.status === 'bounce' || m.status === 'not_delivered')
  else if (metric === 'delivered' || metric === 'sent') rows = msgs.filter(m => m.status === 'delivered')
  else rows = msgs
  let recipients = rows.map(m => ({ email: m.to_email, status: m.status, opens: m.opens_count || 0, clicks: m.clicks_count || 0, last_event_time: m.last_event_time }))

  // unsubscribes aren't on the message object — intersect this send's recipients
  // with SendGrid's global unsubscribe suppression list.
  if (metric === 'unsubscribes') {
    let unsub = []
    try {
      const r = await fetch('https://api.sendgrid.com/v3/suppression/unsubscribes?limit=500', { headers: { Authorization: `Bearer ${SENDGRID_API_KEY}` } })
      if (r.ok) unsub = (await r.json()).map(u => String(u.email).toLowerCase())
    } catch {}
    const set = new Set(unsub)
    recipients = msgs.map(m => m.to_email).filter(e => set.has(String(e).toLowerCase())).map(email => ({ email, status: 'unsubscribed' }))
  }

  // attach the contact's name from our CRM
  for (const r of recipients) {
    const c = db.get('SELECT id, first_name, last_name FROM clients WHERE lower(email) = lower(?) LIMIT 1', [r.email])
    r.name = c ? `${c.first_name || ''} ${c.last_name || ''}`.trim() : ''
    r.client_id = c ? c.id : null
  }
  res.json({ metric, count: recipients.length, recipients })
})

// Diagnostic: is open/click tracking on, and is the Email Activity API reachable?
router.get('/_diag', async (req, res) => {
  const H = { Authorization: `Bearer ${SENDGRID_API_KEY}` }
  const out = { sendgrid_key: !!SENDGRID_API_KEY }
  try {
    const t = await fetch('https://api.sendgrid.com/v3/tracking_settings', { headers: H })
    out.tracking_status = t.status
    if (t.ok) { const d = await t.json(); out.tracking = (d.result || []).map(s => `${s.name}:${s.enabled}`) }
  } catch (e) { out.tracking_error = e.message }
  try {
    const m = await fetch('https://api.sendgrid.com/v3/messages?limit=1', { headers: H })
    out.activity_api_status = m.status
    out.activity_api_available = m.ok
    if (!m.ok) out.activity_api_body = (await m.text()).slice(0, 200)
  } catch (e) { out.activity_error = e.message }
  if (req.query.subject) out.subject_stats = await messageActivityStats(req.query.subject, req.query.date)
  res.json(out)
})

// The rows themselves, straight from our DB — instant, no SendGrid.
function baseCampaignRows() {
  const rows = db.all('SELECT * FROM email_campaigns ORDER BY created_at DESC LIMIT 100')
  const hub = rows.map(c => ({ ...c, source: 'hub' }))
  const logGroups = db.all(`
    SELECT subject, MAX(from_name) as from_name, MIN(sent_at) as created_at, COUNT(*) as sent
    FROM email_log
    WHERE campaign_id IS NULL AND status = 'sent' AND sent_at IS NOT NULL AND subject IS NOT NULL
    GROUP BY subject, substr(sent_at, 1, 10)
    HAVING COUNT(*) >= 5
    ORDER BY created_at DESC LIMIT 50`)
  const logCampaigns = logGroups.map((g, i) => ({
    id: 'log_' + i, source: 'hub-log', subject: g.subject, from_name: g.from_name || 'Matt Smith Team',
    recipients: g.sent, sent: g.sent, failed: 0, skipped: 0, status: 'finished', created_at: g.created_at,
    _statKey: { kind: 'activity', subject: g.subject, date: g.created_at },
  }))
  return { hub, logCampaigns }
}

// Attach SendGrid engagement to the base rows (the slow part — several ~6s API calls).
async function withEngagement() {
  const { hub, logCampaigns } = baseCampaignRows()
  const hubStatted = await Promise.all(hub.map(async c => {
    const startDate = String(c.created_at || '').slice(0, 10) || new Date().toISOString().slice(0, 10)
    return { ...c, stats: await categoryStats(c.category, startDate) }
  }))
  const logStatted = await Promise.all(logCampaigns.map(async c => ({ ...c, stats: await messageActivityStats(c._statKey.subject, c._statKey.date) })))
  const sg = (await sendGridSingleSends()).filter(s => (s.recipients || 0) > 0 || (s.sent || 0) > 0)
  return [...hubStatted, ...sg, ...logStatted].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
}

// 10-min cache so repeat loads are instant (engagement numbers don't move by the second).
let campaignsCache = { at: 0, data: null }
const CACHE_MS = 10 * 60 * 1000

router.get('/campaigns', async (req, res) => {
  // Fast path: DB rows only, no SendGrid. The UI renders these immediately.
  if (req.query.stats === '0') {
    const { hub, logCampaigns } = baseCampaignRows()
    const all = [...hub, ...logCampaigns].sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    return res.json({ campaigns: all, sendgrid: !!SENDGRID_API_KEY, pending: true })
  }
  const fresh = campaignsCache.data && (Date.now() - campaignsCache.at < CACHE_MS) && req.query.refresh !== '1'
  if (fresh) return res.json({ campaigns: campaignsCache.data, sendgrid: !!SENDGRID_API_KEY, cached: true })
  const data = await withEngagement()
  campaignsCache = { at: Date.now(), data }
  res.json({ campaigns: data, sendgrid: !!SENDGRID_API_KEY })
})

// Per-campaign recipient log (for the Details view).
router.get('/campaigns/:id/recipients', (req, res) => {
  const rows = db.all('SELECT client_id, to_email, subject, status, error, sent_at FROM email_log WHERE campaign_id = ? ORDER BY sent_at DESC LIMIT 1000', [Number(req.params.id)])
  res.json(rows)
})

// ---- SMS + call analytics (from the communications log; instant, no Twilio calls) ----
// Power Dialer call-list report.
router.get('/dialer', (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365)
  const since = `date('now','-${days} days')`
  const where = `substr(occurred_at,1,10) >= ${since}`
  const total = db.get(`SELECT COUNT(*) n FROM dialer_log WHERE ${where}`).n
  const connected = db.get(`SELECT COUNT(*) n FROM dialer_log WHERE ${where} AND disposition='Connected'`).n
  const appointments = db.get(`SELECT COUNT(*) n FROM dialer_log WHERE ${where} AND disposition='Appointment set'`).n
  const dnc = db.get(`SELECT COUNT(*) n FROM dialer_log WHERE ${where} AND disposition='Do not call'`).n
  const by_disposition = db.all(`SELECT disposition d, COUNT(*) n FROM dialer_log WHERE ${where} AND disposition IS NOT NULL AND disposition != '' GROUP BY disposition ORDER BY n DESC`)
  const by_day = db.all(`SELECT substr(occurred_at,1,10) day, COUNT(*) n FROM dialer_log WHERE ${where} GROUP BY day ORDER BY day`)
  const recent = db.all(`SELECT id, client_id, contact_name, phone, disposition, notes, agent, occurred_at FROM dialer_log WHERE ${where} ORDER BY occurred_at DESC LIMIT 100`)
  res.json({ total, connected, appointments, do_not_call: dnc, by_disposition, by_day, recent })
})

router.get('/comms', (req, res) => {
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365)
  const since = `date('now','-${days} days')`
  const q = (cond) => db.get(`SELECT COUNT(*) n FROM communications WHERE substr(occurred_at,1,10) >= ${since} AND ${cond}`).n
  const textsOut = q("channel='text' AND direction='outgoing'")
  const textsIn = q("channel='text' AND direction='incoming'")
  const delivered = q("channel='text' AND direction='outgoing' AND delivery_status='delivered'")
  const failed = q("channel='text' AND direction='outgoing' AND delivery_status IN ('failed','undelivered')")
  const finalized = q("channel='text' AND direction='outgoing' AND delivery_status IN ('delivered','failed','undelivered','sent')")
  const callsOut = q("channel='call' AND direction='outgoing'")
  const callsIn = q("channel='call' AND direction='incoming'")
  const answered = q("channel='call' AND delivery_status='completed'")
  const missed = q("channel='call' AND delivery_status='missed'")
  const voicemails = q("channel='voicemail'")
  const avgDur = db.get(`SELECT AVG(duration_sec) a FROM communications WHERE substr(occurred_at,1,10) >= ${since} AND channel='call' AND delivery_status='completed' AND duration_sec > 0`).a
  // contacts we texted who replied at least once (a light, honest response signal)
  const textedContacts = db.get(`SELECT COUNT(DISTINCT client_id) n FROM communications WHERE substr(occurred_at,1,10) >= ${since} AND channel='text' AND direction='outgoing'`).n
  const repliedContacts = db.get(`SELECT COUNT(DISTINCT client_id) n FROM communications WHERE substr(occurred_at,1,10) >= ${since} AND channel='text' AND direction='incoming'`).n
  const dispositions = db.all(`SELECT disposition d, COUNT(*) n FROM communications WHERE substr(occurred_at,1,10) >= ${since} AND disposition IS NOT NULL AND disposition != '' GROUP BY disposition ORDER BY n DESC`)
  const byDay = db.all(`SELECT substr(occurred_at,1,10) day,
      SUM(CASE WHEN channel='text' AND direction='outgoing' THEN 1 ELSE 0 END) texts_out,
      SUM(CASE WHEN channel='text' AND direction='incoming' THEN 1 ELSE 0 END) texts_in,
      SUM(CASE WHEN channel IN ('call','voicemail') THEN 1 ELSE 0 END) calls
    FROM communications WHERE substr(occurred_at,1,10) >= ${since} GROUP BY day ORDER BY day`)
  res.json({
    days,
    texts_out: textsOut, texts_in: textsIn, delivered, failed,
    delivery_rate: finalized ? Math.round(delivered / finalized * 100) : null,
    calls_out: callsOut, calls_in: callsIn, answered, missed, voicemails,
    avg_call_sec: avgDur ? Math.round(avgDur) : 0,
    reply_rate: textedContacts ? Math.round(repliedContacts / textedContacts * 100) : null,
    texted_contacts: textedContacts, replied_contacts: repliedContacts,
    dispositions, by_day: byDay,
  })
})

// ---- Email health by lead status (Leon, 2026-12-02) ----
// One question per column: of the people at this status, who can we actually email,
// who have we never emailed, who have we emailed that has never once opened, and
// whose address is dead. Matt's past-client review needed exactly this and there was
// no way to see it in the Hub, so it lives here now.
//
// Bases, so every number can be tied back to a Clients-tab filter:
//  - merged_into IS NULL, the same basis the Clients tab filters on. The status tabs
//    there come from /status-counts, which counts merged duplicates too and so reads
//    about 2,300 higher. These are real people.
//  - "reachable" = has an address, email_status is not WrongAddress / ReportedAsSpam /
//    OptedOut, and marketing_email_opt_out is not set. That is email health only and
//    says nothing about whether we SHOULD email them, which is why junk, do-not-contact
//    and archived are grouped out of the headline rollup instead of counted in it.
//  - "ever emailed" is MAX(occurred_at) over outgoing email in the communications feed,
//    the same source behind the Clients tab's "Last Email Sent" column, so the two
//    always agree. Deliberately NOT the clients-tab filter last_email_days=3650, which
//    misses 38 leads whose only email rows carry a date older than the window.
//  - opened / clicked count PEOPLE who have ever opened or clicked, not sends. A
//    per-send open rate is a different number and belongs on the campaign pages.
//
// The outgoing email is folded up ONCE in a CTE and joined, rather than a correlated
// subquery per client. At 46k clients that would be 46k index probes into the largest
// table on a database far bigger than this instance's RAM, and better-sqlite3 is
// synchronous, so it would freeze every other request while it ran.
const EH_REACHABLE = `c.email IS NOT NULL AND TRIM(c.email) != ''
  AND COALESCE(c.email_status,'') NOT IN ('WrongAddress','ReportedAsSpam','OptedOut')
  AND COALESCE(c.marketing_email_opt_out,0) = 0`
const EH_SENT = `em.last_out IS NOT NULL`
const EH_SUPPRESSED = ['junk', 'donotcontact', 'archived']

router.get('/email-health', (_req, res) => {
  try {
    const rows = db.all(`WITH em AS (
        SELECT client_id, MAX(occurred_at) AS last_out
        FROM communications
        WHERE direction = 'outgoing' AND channel = 'email' AND client_id IS NOT NULL
        GROUP BY client_id
      )
      SELECT
        COALESCE(NULLIF(TRIM(c.status),''),'(no status)') AS status,
        COUNT(*) AS total,
        SUM(CASE WHEN c.email IS NULL OR TRIM(c.email) = '' THEN 1 ELSE 0 END) AS no_address,
        SUM(CASE WHEN c.email_status = 'WrongAddress' THEN 1 ELSE 0 END) AS bad_address,
        SUM(CASE WHEN c.email_status = 'ReportedAsSpam' THEN 1 ELSE 0 END) AS spam_complaint,
        SUM(CASE WHEN COALESCE(c.marketing_email_opt_out,0) = 1 OR c.email_status = 'OptedOut' THEN 1 ELSE 0 END) AS opted_out,
        SUM(CASE WHEN c.email_status = 'Unknown' THEN 1 ELSE 0 END) AS unvalidated,
        SUM(CASE WHEN ${EH_REACHABLE} THEN 1 ELSE 0 END) AS reachable,
        SUM(CASE WHEN ${EH_REACHABLE} AND NOT ${EH_SENT} THEN 1 ELSE 0 END) AS never_emailed,
        SUM(CASE WHEN ${EH_REACHABLE} AND ${EH_SENT} THEN 1 ELSE 0 END) AS emailed,
        SUM(CASE WHEN ${EH_REACHABLE} AND ${EH_SENT} AND COALESCE(c.email_open_count,0) = 0 THEN 1 ELSE 0 END) AS emailed_never_opened,
        SUM(CASE WHEN ${EH_REACHABLE} AND COALESCE(c.email_open_count,0) > 0 THEN 1 ELSE 0 END) AS opened,
        SUM(CASE WHEN ${EH_REACHABLE} AND COALESCE(c.email_click_count,0) > 0 THEN 1 ELSE 0 END) AS clicked,
        SUM(CASE WHEN ${EH_REACHABLE} AND substr(em.last_out,1,10) >= date('now','-30 days') THEN 1 ELSE 0 END) AS emailed_30d,
        SUM(CASE WHEN ${EH_REACHABLE} AND substr(em.last_out,1,10) >= date('now','-90 days') THEN 1 ELSE 0 END) AS emailed_90d
      FROM clients c
      LEFT JOIN em ON em.client_id = c.id
      WHERE c.merged_into IS NULL
      GROUP BY COALESCE(NULLIF(TRIM(c.status),''),'(no status)')
      ORDER BY total DESC`)

    const derive = (r) => {
      r.open_pct = r.emailed ? Math.round(r.opened / r.emailed * 1000) / 10 : null
      r.click_pct = r.emailed ? Math.round(r.clicked / r.emailed * 1000) / 10 : null
      r.reach_pct = r.reachable ? Math.round(r.emailed_30d / r.reachable * 1000) / 10 : null
      return r
    }
    for (const r of rows) {
      r.group = EH_SUPPRESSED.includes(String(r.status).toLowerCase()) ? 'suppressed' : 'worked'
      derive(r)
    }

    // Two rollups. Junk alone is about a third of the database and never gets emailed,
    // so it drags every Hub-wide percentage down; "worked" is the honest denominator
    // for how the email programme is doing, and "all" is there to reconcile to totals.
    const KEYS = ['total', 'no_address', 'bad_address', 'spam_complaint', 'opted_out', 'unvalidated',
      'reachable', 'never_emailed', 'emailed', 'emailed_never_opened', 'opened', 'clicked', 'emailed_30d', 'emailed_90d']
    const roll = (name, list) => {
      const o = { status: name, group: 'total' }
      for (const k of KEYS) o[k] = list.reduce((a, r) => a + r[k], 0)
      return derive(o)
    }
    res.json({
      rows,
      worked: roll('Worked statuses', rows.filter(r => r.group === 'worked')),
      all: roll('Everyone', rows),
      as_of: new Date().toISOString(),
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

export default router
