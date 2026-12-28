import { Router } from 'express'
import db from '../database.js'
import { sendSequenceEmail, previewSequenceEmail, emailHardBlock } from './email.js'
import { suppressedCampaignReason } from '../suppressed-campaigns.js'
import { bumpPastNoEmailDays, isNoEmailDay } from '../holidays.js'
import { automatedEmailsOff, SWITCH_RECHECK_MS } from '../send-switch.js'
import { emailCapBlock, emailCapState, weeklyEmailCap, dailyEmailCap } from '../email-cap.js'
import { isStopStatus } from '../lead-sequences.js'
import { automationTasksEnabled } from '../automation-tasks.js'
import { strictCampaignBlock, strictGivesWay, onAnotherCampaign, guidesReceived, stepGuides, isPermanentSendError } from '../strict-campaign.js'

const router = Router()
const parse = (s, d) => { try { return s ? JSON.parse(s) : d } catch { return d } }
const nowIso = () => new Date().toISOString()

// ---------------------------------------------------------------------------
// timezone: convert a Chicago wall-clock (Y-M-D H:M) into a UTC ISO instant.
// double-applies the tz offset so DST is handled correctly.
// ---------------------------------------------------------------------------
function tzOffsetMs(tz, date) {
  const dtf = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const p = dtf.formatToParts(date).reduce((a, x) => (a[x.type] = x.value, a), {})
  const asUTC = Date.UTC(p.year, p.month - 1, p.day, p.hour === '24' ? 0 : p.hour, p.minute, p.second)
  return asUTC - date.getTime()
}
// pick the send minute-of-day: fixed at send_time, or a RANDOM minute in
// [send_time, send_time_end] when a window is set (e.g. 9:00–11:00 → each email
// goes at a different, natural-looking time inside that window).
function pickSendMinutes(start, end) {
  const toMin = (t, def) => { const [hh, mm] = String(t || def).split(':').map(Number); return (hh || 0) * 60 + (mm || 0) }
  const s = toMin(start, '09:00')
  if (!end) return s
  const e = toMin(end, start)
  if (e <= s) return s
  return s + Math.floor(Math.random() * (e - s + 1))
}
const _chParts = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false })
  .formatToParts(new Date(ms)).reduce((a, x) => (a[x.type] = x.value, a), {})
// Next send instant: on the target day (enroll/prev-send + delay_days), at a RANDOM
// minute in [send_time, send_time_end] (Chicago). If that day.s window already passed
// (e.g. enrolled after 11am for a Day-0 step), roll to the NEXT day.s window so a send
// never fires outside the window. Holidays skipped too.
function nextSendIso(fromMs, step) {
  const toMin = (t, def) => { const [hh, mm] = String(t || def).split(":").map(Number); return (hh || 0) * 60 + (mm || 0) }
  const startM = toMin(step.send_time, "09:00")
  const endM = Math.max(toMin(step.send_time_end, step.send_time), startM)
  const now = _chParts(Date.now())
  const todayYMD = `${now.year}-${now.month}-${now.day}`
  const nowMin = Number(now.hour === "24" ? 0 : now.hour) * 60 + Number(now.minute)
  let dayMs = fromMs + (Number(step.delay_days) || 0) * 86400000
  for (let i = 0; i < 45; i++) {
    const p = _chParts(dayMs)
    const isToday = `${p.year}-${p.month}-${p.day}` === todayYMD
    const lo = isToday ? Math.max(startM, nowMin + 1) : startM
    if (lo > endM) { dayMs += 86400000; continue }
    const mins = endM > lo ? lo + Math.floor(Math.random() * (endM - lo + 1)) : lo
    const guess = new Date(Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Math.floor(mins / 60), mins % 60))
    const off = tzOffsetMs("America/Chicago", guess)
    return bumpPastNoEmailDays(new Date(guess.getTime() - off).toISOString())
  }
  return bumpPastNoEmailDays(new Date(fromMs + 86400000).toISOString())
}

// ---------------------------------------------------------------------------
// enrollment (called from Clients UI or the automation engine)
// ---------------------------------------------------------------------------
// WHY a lead cannot go into this drip, in words a person can act on, or null when
// it can. The UI used to guess ("likely already in a drip, no email on file, or
// Do-Not-Contact"), which sent John hunting the phone on Doug Riniker #26281 when
// the real answer was a bounced email address (2026-11-03). enrollInDrip is the
// only caller that matters, so the reasons cannot drift from the actual gates.
// Returns { reason } or { enrolledId } for an already-active enrollment.
export function dripBlockReason(dripId, clientId, opts = {}) {
  const drip = db.get('SELECT * FROM drip_campaigns WHERE id = ?', [Number(dripId)])
  if (!drip) return { reason: 'that campaign no longer exists' }
  if (!parse(drip.steps, []).length) return { reason: 'that campaign has no steps yet' }
  // never enroll a lead we've been told to stop contacting (Junk / DNC), or one who
  // confirmed they're Not in Market (only the annual human recheck touches them)
  const cli = db.get('SELECT status, email, email_status, tags FROM clients WHERE id = ?', [Number(clientId)])
  if (cli && isStopStatus(cli.status)) return { reason: `lead status is ${cli.status} — that removes them from every campaign` }
  if (cli && String(cli.status || '').toLowerCase() === 'not_in_market') return { reason: 'lead is Not in Market — only the annual human recheck touches them' }
  // A landing-page campaign owns this lead: keep them OUT of the drip altogether,
  // rather than enrolling them and having sendSequenceEmail refuse every step - which
  // would leave them on the roster looking nurtured while nothing was ever sent.
  const ownedDrip = cli && suppressedCampaignReason(cli)
  if (ownedDrip) return { reason: ownedDrip }
  // drips are email-only: skip contacts we could never actually email (no address,
  // throwaway domain, prior spam complaint, known-bad address) so they don't clutter
  // the roster as enrolled-but-silent. Mirrors emailHardBlock at send time. Opt-outs
  // are NOT skipped here — team policy still emails them, tagged.
  const mail = cli && emailHardBlock(cli)
  if (mail) {
    const say = {
      'no email': 'no email address on file, and drips are email-only',
      'blocked email domain': 'that email domain is blocked',
      'reported as spam': 'that address reported us as spam',
      'wrong address': `email ${cli.email} is marked a wrong address (it bounced) — put a good address on the record and this clears itself`,
    }[mail] || mail
    return { reason: say }
  }
  if (cli && drip.strict_checks) {
    const full = db.get('SELECT * FROM clients WHERE id = ?', [Number(clientId)])
    const strict = strictCampaignBlock(full) || onAnotherCampaign(full, dripId)
    if (strict) return { reason: strict }
  }
  // One drip per lead by default: never stack a second active campaign on a contact.
  // Already active in THIS drip -> treat as enrolled (no-op).
  //
  // allowConcurrent lifts that for a campaign that genuinely sits alongside the others
  // rather than competing with them (Home Value Weekly, John 2026-09-29). It is not a
  // free-for-all: two emails must still never land on the same DAY, and that is enforced
  // at SEND time in advanceDrip, not here. A one-off check at enrollment cannot hold for
  // six months of weekly sends — the collision it needs to catch happens in week 14.
  // 'paused' counts as being on the campaign: the enrollment still exists and resuming it
  // sends from wherever it stopped. Matching only 'active' let a paused lead be enrolled a
  // second time, and resuming the first one then gave them two live rows on one campaign
  // and two copies of every step. This is the same test home-value-sms.js already makes
  // before its handoff insert, which is the other way into this table.
  const sameDrip = db.get("SELECT id FROM drip_enrollments WHERE client_id=? AND drip_id=? AND status IN ('active','paused') LIMIT 1", [clientId, Number(dripId)])
  if (sameDrip) return { enrolledId: sameDrip.id }
  // drip_campaigns.allow_concurrent makes this a property of the CAMPAIGN, so every
  // enrollment path agrees. It used to be opts-only, which meant the Home Value sweeper
  // could add a lead the profile's own button then refused — same campaign, same lead,
  // different caller (Alison Graham, John 2026-11-03).
  if (!opts.allowConcurrent && !drip.allow_concurrent) {
    // ...and symmetrically, a concurrent campaign is not "the one drip" either. Being in
    // Home Value must not be what blocks a lead from joining Lifelong Friends, or the
    // exception would just move the problem one campaign along.
    // A strict campaign that is about to let this person go (now an FSBO, listed, opted out) is
    // not "the one drip": its next check removes it, so it must not hold up the right campaign.
    const others = db.all(`SELECT e.drip_id, d.name, d.strict_checks FROM drip_enrollments e
      JOIN drip_campaigns d ON d.id = e.drip_id
      WHERE e.client_id = ? AND e.status = 'active' AND COALESCE(d.allow_concurrent, 0) = 0`, [clientId])
    const activeOther = others.find(o => !o.strict_checks || !strictGivesWay(db.get('SELECT * FROM clients WHERE id = ?', [Number(clientId)])))
    if (activeOther) {
      return { reason: `already in an active drip${activeOther.name ? ` (${activeOther.name})` : ''} — one drip per lead` }
    }
  }
  return null
}

export function enrollInDrip(dripId, clientId, opts = {}) {
  const blocked = dripBlockReason(dripId, clientId, opts)
  if (blocked?.reason) return null
  if (blocked?.enrolledId) return blocked.enrolledId
  const steps = parse(db.get('SELECT steps FROM drip_campaigns WHERE id = ?', [Number(dripId)])?.steps, [])
  const next = nextSendIso(Date.now(), steps[0])
  const r = db.run('INSERT INTO drip_enrollments (drip_id, client_id, status, current_step, next_run_at, source, automation_id) VALUES (?,?,?,?,?,?,?)',
    [dripId, clientId, 'active', 0, next, opts.source || 'manual', opts.automation_id || null])
  return r.lastInsertRowid
}

// ---------------------------------------------------------------------------
// engine tick — send any due step, schedule the next
// ---------------------------------------------------------------------------
export async function dripTick() {
  const due = db.all("SELECT * FROM drip_enrollments WHERE status='active' AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT 100", [nowIso()])
  for (const enr of due) {
    // Claim the row before sending. The scheduler starts a tick every minute even when the
    // last one is still running, so on a slow Hub several ticks hold this same row and each
    // sent the email (11 people, 2026-12-10). Only the tick that moves next_run_at sends;
    // the step itself sets the real next date, and a crash mid-send retries in 15 minutes.
    const claim = db.run("UPDATE drip_enrollments SET next_run_at=? WHERE id=? AND status='active' AND next_run_at=?",
      [new Date(Date.now() + 15 * 60000).toISOString(), enr.id, enr.next_run_at])
    if (!claim.changes) continue
    try { await advanceDrip(enr) }
    catch (e) { console.error('[drips] step error:', e.message); db.run('UPDATE drip_enrollments SET last_error=? WHERE id=?', [e.message, enr.id]) }
  }
}

async function advanceDrip(enr) {
  const drip = db.get('SELECT * FROM drip_campaigns WHERE id = ?', [enr.drip_id])
  if (!drip) return db.run("UPDATE drip_enrollments SET status='removed', completed_at=? WHERE id=?", [nowIso(), enr.id])
  const steps = parse(drip.steps, [])
  const idx = enr.current_step
  if (idx >= steps.length) return db.run("UPDATE drip_enrollments SET status='completed', completed_at=?, next_run_at=NULL WHERE id=?", [nowIso(), enr.id])
  const step = steps[idx]
  const client = db.get('SELECT * FROM clients WHERE id = ?', [enr.client_id])
  if (!client) return db.run("UPDATE drip_enrollments SET status='removed', completed_at=? WHERE id=?", [nowIso(), enr.id])

  // stop-contact guard: if the lead was moved to Junk/DNC, pull them out here too
  // (belt-and-suspenders in case the status hook didn't fire), no send.
  if (isStopStatus(client.status)) return db.run("UPDATE drip_enrollments SET status='removed', completed_at=? WHERE id=?", [nowIso(), enr.id])

  // PAUSE-ON-REPLY campaigns (Fix It or Skip It, 2026-09-21): the entire goal of the
  // emails is to get a reply — and once they reply, a HUMAN owns the conversation.
  // Any inbound text or email since enrollment pauses the drip before this send, with
  // a follow-up task + notification so the reply never sits unanswered.
  //
  // pause_on_reply = 2 counts EMAIL replies only (FSBO Education, John 2026-12-15): its leads are
  // also on the texting plan, and a text reply belongs to that plan. A STOP text still ends
  // everything, because it moves the lead to Junk (applyOptOut).
  if (drip.pause_on_reply) {
    // Replies since they joined, or since a person resumed them. SQLite writes entered_at with a
    // space and occurred_at has a "T", so without the replace a reply from earlier that day counts.
    const since = [enr.entered_at, enr.resumed_at].map(t => String(t || '').replace(' ', 'T')).sort().pop()
    const channels = Number(drip.pause_on_reply) === 2 ? "'email'" : "'text','email'"
    const reply = db.get(`SELECT id, channel, occurred_at, preview FROM communications WHERE client_id=? AND direction='incoming' AND channel IN (${channels}) AND replace(occurred_at,' ','T') > ? ORDER BY occurred_at ASC LIMIT 1`, [enr.client_id, since])
    if (reply) {
      db.run("UPDATE drip_enrollments SET status='paused', next_run_at=NULL, last_error=? WHERE id=?", [REPLY_PAUSE, enr.id])
      const name = `${client.first_name || ''} ${client.last_name || ''}`.trim() || 'Lead'
      const taskTitle = `Replied during ${drip.name} — ${name}`
      try {
        if (!db.get("SELECT id FROM tasks WHERE title = ? AND status != 'done'", [taskTitle])) {
          if (automationTasksEnabled()) {   // Tasks tab is the team's, not the automations' (John 2026-10-05)
            db.run(`INSERT INTO tasks (title, description, priority, status, due_date, assigned_to, category, related_type, related_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
              [taskTitle, `They replied (${reply.channel}, ${reply.occurred_at.slice(0, 10)}): "${String(reply.preview || '').slice(0, 140)}"\nDrip paused — a person owns this conversation now.`,
               'high', 'todo', nowIso().slice(0, 10), 'Matt', 'Seller Lead', 'client', enr.client_id, nowIso(), nowIso()])
          }
        }
      } catch {}
      try { const { notify } = await import('../notifications.js'); notify({ type: 'drip_reply', title: `Drip paused (replied): ${name}`, body: `${drip.name} — take over the conversation`, link: `/clients/${enr.client_id}`, client_id: enr.client_id, dedupKey: `dripreply_${enr.id}_${reply.id}` }) } catch {}
      db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
        ['drip_paused', 'client', enr.client_id, `${drip.name} paused — lead replied via ${reply.channel} on ${reply.occurred_at.slice(0, 10)}`])
      return
    }
  }

  // STRICT campaign: look at the person again before every email (strict-campaign.js). After
  // the reply check, so somebody who wrote to us is still handed to a person with an alert.
  if (drip.strict_checks) {
    const why = strictCampaignBlock(client) || emailHardBlock(client) || onAnotherCampaign(client, enr.drip_id)
    if (why) {
      db.run("UPDATE drip_enrollments SET status='removed', completed_at=?, next_run_at=NULL, last_error=? WHERE id=?", [nowIso(), why, enr.id])
      db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
        ['drip_removed', 'client', enr.client_id, `${drip.name} stopped before email ${idx + 1}: ${why}`])
      return
    }
    const got = guidesReceived(client), mine = stepGuides(step)
    const DAY = 86400000
    // They already have this guide from another campaign: move on to the next one, no email.
    if (mine.length && mine.every(g => got.has(g))) {
      db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
        ['drip_skipped', 'client', enr.client_id, `${drip.name} email ${idx + 1} skipped: they already have this guide`])
      const rest = steps[idx + 1]
      if (!rest) return db.run("UPDATE drip_enrollments SET status='completed', current_step=?, completed_at=?, next_run_at=NULL WHERE id=?", [idx + 1, nowIso(), enr.id])
      return db.run('UPDATE drip_enrollments SET current_step=?, next_run_at=? WHERE id=?', [idx + 1, nextSendIso(Date.now(), { ...rest, delay_days: 0 }), enr.id])
    }
    // Somebody sent one of this campaign's guides early: keep the same gap after it. The day of
    // slack is for send times, which move around inside the 9 to 5 window.
    const last = Math.max(0, ...steps.flatMap(stepGuides).map(g => got.get(g) || 0))
    const gap = (Number(step.delay_days) || 0) * DAY
    if (last && Date.now() < last + gap - DAY) {
      return db.run('UPDATE drip_enrollments SET next_run_at=? WHERE id=?', [nextSendIso(last + gap, { ...step, delay_days: 0 }), enr.id])
    }
  }

  // THEY WROTE TO US, SO THE DRIP BACKS OFF FOR A MONTH (John, 2026-10-15: "if someone
  // responded to any of our emails or emailed us we hold on sending next plan by a month").
  //
  // This is NOT the same as pause_on_reply, which stops a campaign dead and hands the lead
  // to a person. This holds the next step and then carries on by itself, so a lead who asks
  // one question in March is not quietly dropped out of a six-month sequence.
  //
  // The hold expires on its own: it is measured from THEIR last email, so a second reply
  // simply extends it, and nobody has to remember to resume anything.
  if (!drip.pause_on_reply) {
    const HOLD_DAYS = Number(db.getSetting('drip_hold_days_after_email_reply', '30')) || 30
    const lastIn = db.get(
      `SELECT occurred_at FROM communications
        WHERE client_id=? AND direction='incoming' AND channel='email'
        ORDER BY occurred_at DESC LIMIT 1`, [enr.client_id])
    const lastInMs = lastIn ? Date.parse(String(lastIn.occurred_at).replace(' ', 'T')) : NaN
    if (Number.isFinite(lastInMs) && Date.now() < lastInMs + HOLD_DAYS * 86400000) {
      const when = nextSendIso(lastInMs + HOLD_DAYS * 86400000, { ...step, delay_days: 0 })
      db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
        ['drip_deferred', 'client', enr.client_id,
         `${drip.name} held to ${when.slice(0, 10)} — they emailed us on ${String(lastIn.occurred_at).slice(0, 10)}`])
      return db.run('UPDATE drip_enrollments SET next_run_at=? WHERE id=?', [when, enr.id])
    }
  }

  // HOW MANY EMAILS ONE PERSON MAY GET: 1 a day and 2 in a rolling 7 days, counted
  // across EVERY campaign and manual send, not per drip (John, 2026-09-29 for the day
  // rule, 2026-10-14 for the week). A lead can sit in several drips at once and still
  // catch a manual listing blast on top, and nothing used to add those up.
  //
  // Checked here, at send time, so it covers every enrollment that already exists
  // instead of only the ones created from now on. The capped send waits; the emails
  // that already went keep their place. See server/email-cap.js for what counts.
  const cap = emailCapBlock(enr.client_id, `drip_${enr.drip_id}`, { sameInbox: !!drip.strict_checks })
  if (cap) {
    // Resume the moment the window clears rather than re-checking daily for a week, then
    // snap that instant onto this step's own send window. nextSendIso already moves off
    // holidays. Falling back to tomorrow rather than now matters: a missing
    // next_eligible_at must not turn into a same-tick retry that is still capped.
    const clear = Date.parse(cap.next_eligible_at)
    const from = Math.max(Number.isFinite(clear) ? clear : Date.now() + 86400000, Date.now())
    const when = nextSendIso(from, { ...step, delay_days: 0 })
    db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
      ['drip_deferred', 'client', enr.client_id, `${drip.name} held to ${when.slice(0, 10)} — ${cap.reason}`])
    return db.run('UPDATE drip_enrollments SET next_run_at=? WHERE id=?', [when, enr.id])
  }

  // no sends on holidays or the Dec 24 - Jan 2 blackout days — defer to the next open day
  if (isNoEmailDay(new Date())) return db.run('UPDATE drip_enrollments SET next_run_at=? WHERE id=?', [bumpPastNoEmailDays(nowIso()), enr.id])
  // Settings switch off: hold this step and look again in an hour. Nothing is skipped.
  if (automatedEmailsOff()) return db.run('UPDATE drip_enrollments SET next_run_at=? WHERE id=?', [new Date(Date.now() + SWITCH_RECHECK_MS).toISOString(), enr.id])

  // idempotency: one successful send per (enrollment, step)
  const key = `drip${enr.id}_step${idx}`
  const prior = db.get('SELECT * FROM drip_executions WHERE idempotency_key = ?', [key])
  if (!prior || prior.status !== 'success') {
    try {
      // The campaign's "send to all of a lead's emails" setting rides along with the step.
      const res = await sendSequenceEmail(client, drip.all_emails ? { ...step, all_emails: true } : step, `drip_${enr.drip_id}`)
      const status = res.ok ? 'success' : 'success' // a skip (opt-out) still advances; recorded with reason
      if (prior) db.run('UPDATE drip_executions SET status=?, sent_at=?, error=? WHERE id=?', [status, nowIso(), res.ok ? null : res.reason, prior.id])
      else db.run('INSERT INTO drip_executions (enrollment_id, drip_id, step_index, idempotency_key, status, error) VALUES (?,?,?,?,?,?)', [enr.id, enr.drip_id, idx, key, status, res.ok ? null : res.reason])
    } catch (e) {
      // STRICT campaign: an error that trying again cannot fix pauses this person and tells
      // somebody. Outages and rate limits fall through to the normal 15-minute retry below.
      if (drip.strict_checks && isPermanentSendError(e)) {
        db.run("UPDATE drip_enrollments SET status='paused', next_run_at=NULL, last_error=? WHERE id=?", [e.message, enr.id])
        try { const { notify } = await import('../notifications.js'); notify({ type: 'drip_failed', title: `${drip.name}: email ${idx + 1} could not be sent`, body: `Paused for this person. ${e.message}`, link: `/clients/${enr.client_id}`, client_id: enr.client_id, dedupKey: `dripfail_${enr.id}_${idx}_${nowIso().slice(0, 10)}` }) } catch {}
        return
      }
      // hard failure -> record + retry in ~15 min, up to a few times
      if (prior) db.run('UPDATE drip_executions SET status=?, error=? WHERE id=?', ['failed', e.message, prior.id])
      else db.run('INSERT INTO drip_executions (enrollment_id, drip_id, step_index, idempotency_key, status, error) VALUES (?,?,?,?,?,?)', [enr.id, enr.drip_id, idx, key, 'failed', e.message])
      const attempts = db.get('SELECT COUNT(*) c FROM drip_executions WHERE enrollment_id=? AND step_index=? AND status=\'failed\'', [enr.id, idx]).c
      if (attempts >= 3) return db.run("UPDATE drip_enrollments SET status='failed', last_error=?, completed_at=?, next_run_at=NULL WHERE id=?", [e.message, nowIso(), enr.id])
      // retry this same step shortly (unique key means we won't double-send on success)
      db.run('DELETE FROM drip_executions WHERE idempotency_key=?', [key])
      return db.run('UPDATE drip_enrollments SET next_run_at=?, last_error=? WHERE id=?', [new Date(Date.now() + 15 * 60000).toISOString(), e.message, enr.id])
    }
  }

  // advance to the next step (or complete)
  const nextIdx = idx + 1
  if (nextIdx >= steps.length) {
    db.run("UPDATE drip_enrollments SET status='completed', current_step=?, completed_at=?, next_run_at=NULL WHERE id=?", [nextIdx, nowIso(), enr.id])
  } else {
    const next = nextSendIso(Date.now(), steps[nextIdx])
    db.run('UPDATE drip_enrollments SET current_step=?, next_run_at=? WHERE id=?', [nextIdx, next, enr.id])
  }
}

// ---------------------------------------------------------------------------
// stats
// ---------------------------------------------------------------------------
function dripStats(id) {
  const s = db.get(`SELECT
    SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active,
    SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) AS completed,
    SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed,
    COUNT(*) AS total FROM drip_enrollments WHERE drip_id=?`, [id]) || {}
  const sent = db.get("SELECT COUNT(*) c FROM drip_executions WHERE drip_id=? AND status='success'", [id]).c
  return { active: s.active || 0, completed: s.completed || 0, failed: s.failed || 0, total: s.total || 0, emails_sent: sent }
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------
router.get('/', (_req, res) => {
  const rows = db.all('SELECT * FROM drip_campaigns ORDER BY updated_at DESC')
  res.json(rows.map(d => ({ ...d, steps: parse(d.steps, []), stats: dripStats(d.id) })))
})
// Every campaign at once: who is on it and how its email is doing. Read-only.
//
// "How many do we have on drip and which plans" took a call per campaign before, and the
// per-campaign numbers never added up to a total anyone could quote (John, 2026-10-07).
// `since` restricts the email counts to a window; the enrolment counts are live totals,
// because "on a drip right now" is not a windowed question.
router.get('/performance-all', (req, res) => {
  const since = /^\d{4}-\d{2}-\d{2}/.test(String(req.query.since || ''))
    ? String(req.query.since).slice(0, 10) + 'T00:00:00' : null
  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0)
  // drip_campaigns has no on/off column: a campaign runs because something enrolls into
  // it, not because of a flag on the row. Selecting one 500'd the whole endpoint.
  const rows = db.all('SELECT id, name FROM drip_campaigns ORDER BY name')
  const out = rows.map(d => {
    const tag = `drip_${d.id}`
    const w = since ? ' AND sent_at >= ?' : ''
    const p = since ? [tag, since] : [tag]
    const n = (sql) => { try { return (db.get(sql, p) || {}).c || 0 } catch { return 0 } }
    const sent = n(`SELECT COUNT(*) c FROM email_log WHERE template = ?${w}`)
    const delivered = n(`SELECT COUNT(*) c FROM email_log WHERE template = ?${w} AND delivered_at IS NOT NULL`)
    const opened = n(`SELECT COUNT(*) c FROM email_log WHERE template = ?${w} AND open_count > 0`)
    const clicked = n(`SELECT COUNT(*) c FROM email_log WHERE template = ?${w} AND click_count > 0`)
    const bounced = n(`SELECT COUNT(*) c FROM email_log WHERE template = ?${w} AND delivery_status IN ('bounce','dropped')`)
    const e = db.get(`SELECT
        SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) active,
        SUM(CASE WHEN status='completed' THEN 1 ELSE 0 END) completed,
        COUNT(*) total FROM drip_enrollments WHERE drip_id=?`, [d.id]) || {}
    return {
      drip_id: d.id, name: d.name,
      on_drip_now: e.active || 0, completed: e.completed || 0, ever_enrolled: e.total || 0,
      sent, delivered, opened, clicked, bounced,
      open_rate_pct: pct(opened, delivered || sent), click_rate_pct: pct(clicked, delivered || sent),
    }
  })
  const sum = (k) => out.reduce((a, b) => a + b[k], 0)
  res.json({
    since, campaigns: out,
    totals: {
      campaigns: out.length,
      campaigns_with_people: out.filter(c => c.on_drip_now > 0).length,
      on_drip_now: sum('on_drip_now'), ever_enrolled: sum('ever_enrolled'),
      sent: sum('sent'), delivered: sum('delivered'), opened: sum('opened'),
      clicked: sum('clicked'), bounced: sum('bounced'),
      open_rate_pct: pct(sum('opened'), sum('delivered') || sum('sent')),
      click_rate_pct: pct(sum('clicked'), sum('delivered') || sum('sent')),
    },
    note: 'Enrolment counts are live totals; the email counts respect `since`. Opens are a floor.',
  })
})

// ---- email frequency cap (John, 2026-10-14) -------------------------------
// Read-only: where the caps sit, and who is currently being held by them.
// MUST stay above '/:id' — Express takes the first matching route, and a one-segment
// path like /email-cap matches /:id, which would make this dead code.
router.get('/email-cap', (_req, res) => {
  const held = db.all(`SELECT e.id, e.client_id, e.drip_id, e.next_run_at, d.name AS drip_name,
                              c.first_name, c.last_name, c.email
                         FROM drip_enrollments e
                         JOIN drip_campaigns d ON d.id = e.drip_id
                         LEFT JOIN clients c ON c.id = e.client_id
                        WHERE e.status='active' AND e.next_run_at > datetime('now','+1 day')
                        ORDER BY e.next_run_at ASC LIMIT 100`)
  res.json({
    weekly_cap: weeklyEmailCap(), daily_cap: dailyEmailCap(),
    counts: 'every email the Hub sent the lead in the trailing 7 days — drips, campaigns, automations and manual sends',
    exempt: 'transactional and first-contact sends (home value answer, new-lead reply, AI handoff)',
    gated: 'automated sends only; a manual email is never blocked, but it does count',
    held_sample: held,
  })
})
router.get('/email-cap/:clientId', (req, res) => {
  res.json(emailCapState(Number(req.params.clientId)))
})
router.post('/email-cap/settings', (req, res) => {
  const w = Number(req.body?.weekly_cap), d = Number(req.body?.daily_cap)
  if (Number.isFinite(w) && w > 0) db.setSetting('max_emails_per_week', String(Math.floor(w)))
  if (Number.isFinite(d) && d > 0) db.setSetting('max_emails_per_day', String(Math.floor(d)))
  res.json({ weekly_cap: weeklyEmailCap(), daily_cap: dailyEmailCap() })
})

router.get('/:id', (req, res) => {
  const d = db.get('SELECT * FROM drip_campaigns WHERE id=?', [Number(req.params.id)])
  if (!d) return res.status(404).json({ error: 'Drip not found' })
  d.steps = parse(d.steps, []); d.stats = dripStats(d.id)
  res.json(d)
})
// Written on the enrollment when a reply paused it, so Resume can tell that apart from a pause by hand.
const REPLY_PAUSE = 'Paused: they replied'
// 0 = a reply does not pause it, 1 = any text or email reply does, 2 = only an email reply does
const replyMode = (v) => (Number(v) === 2 ? 2 : (v ? 1 : 0))
router.post('/', (req, res) => {
  const b = req.body || {}
  const r = db.run('INSERT INTO drip_campaigns (name, description, steps, pause_on_reply, all_emails, strict_checks) VALUES (?,?,?,?,?,?)',
    [b.name || 'Untitled drip', b.description || null, JSON.stringify(b.steps || []), replyMode(b.pause_on_reply), b.all_emails ? 1 : 0, b.strict_checks ? 1 : 0])
  res.status(201).json({ id: r.lastInsertRowid })
})
router.put('/:id', (req, res) => {
  const b = req.body || {}
  const cur = db.get('SELECT * FROM drip_campaigns WHERE id=?', [Number(req.params.id)])
  if (!cur) return res.status(404).json({ error: 'Drip not found' })
  db.run("UPDATE drip_campaigns SET name=?, description=?, steps=?, pause_on_reply=?, strict_checks=?, all_emails=?, updated_at=datetime('now') WHERE id=?",
    [b.name ?? cur.name, b.description ?? cur.description, JSON.stringify(b.steps ?? parse(cur.steps, [])),
     b.pause_on_reply === undefined ? (cur.pause_on_reply || 0) : replyMode(b.pause_on_reply),
     b.strict_checks === undefined ? (cur.strict_checks || 0) : (b.strict_checks ? 1 : 0),
     b.all_emails === undefined ? (cur.all_emails || 0) : (b.all_emails ? 1 : 0), Number(req.params.id)])
  res.json({ success: true })
})
router.delete('/:id', (req, res) => {
  db.run('DELETE FROM drip_campaigns WHERE id=?', [Number(req.params.id)])
  res.json({ success: true })
})

// ---- enroll contacts manually ----
router.post('/:id/enroll', (req, res) => {
  const ids = req.body?.client_ids || []
  let n = 0
  const reasons = []
  for (const cid of ids) {
    if (enrollInDrip(Number(req.params.id), Number(cid), { source: 'manual' })) { n++; continue }
    // Say WHY, per lead. A bare count made the UI invent a reason, and the invented
    // one pointed at the wrong field (Doug Riniker #26281, John 2026-11-03).
    const b = dripBlockReason(Number(req.params.id), Number(cid), { source: 'manual' })
    reasons.push({ client_id: Number(cid), reason: b?.reason || 'could not be enrolled' })
  }
  // Enrollment usually PROTECTS these leads — refresh their coverage now.
  import('../followup-coverage.js').then(m => { for (const cid of ids) m.recalcCoverage(Number(cid), { actorType: 'drip' }) }).catch(() => {})
  res.json({ success: true, enrolled: n, skipped: ids.length - n, total: ids.length, reasons })
})
router.post('/enrollments/:eid/remove', (req, res) => {
  const row = db.get('SELECT client_id FROM drip_enrollments WHERE id=?', [Number(req.params.eid)])
  db.run("UPDATE drip_enrollments SET status='removed', completed_at=? WHERE id=?", [nowIso(), Number(req.params.eid)])
  // Removing a drip can leave the lead with NOTHING — recalc immediately.
  if (row?.client_id) import('../followup-coverage.js').then(m => m.recalcCoverage(row.client_id, { actorType: 'drip' })).catch(() => {})
  res.json({ success: true })
})

// ---- Action Plans controls: pause / resume / delay a single enrollment ----
// The drip tick only processes status='active', so 'paused' halts sends with no engine change.
router.post('/enrollments/:eid/pause', (req, res) => {
  const e = db.get('SELECT id, status FROM drip_enrollments WHERE id=?', [Number(req.params.eid)])
  if (!e) return res.status(404).json({ error: 'enrollment not found' })
  if (e.status === 'active') db.run("UPDATE drip_enrollments SET status='paused' WHERE id=?", [e.id])
  res.json({ success: true, status: 'paused' })
})
router.post('/enrollments/:eid/resume', (req, res) => {
  const e = db.get('SELECT * FROM drip_enrollments WHERE id=?', [Number(req.params.eid)])
  if (!e) return res.status(404).json({ error: 'enrollment not found' })
  if (e.status !== 'paused') return res.json({ success: true, status: e.status })
  // If the scheduled time passed while paused (or is missing), reschedule the current step for
  // the next send window; otherwise keep the existing future time.
  let next = e.next_run_at
  if (!next || next <= nowIso()) {
    const d = db.get('SELECT steps FROM drip_campaigns WHERE id=?', [e.drip_id])
    const step = parse(d?.steps, [])[e.current_step] || { send_time: '09:00' }
    next = nextSendIso(Date.now(), { ...step, delay_days: 0 })
  }
  // Resuming after a reply means a person has read the conversation, so those replies are done with.
  // After a pause by hand they are not: a reply that came in meanwhile must still pause and alert.
  const seen = e.last_error === REPLY_PAUSE ? nowIso() : e.resumed_at
  db.run("UPDATE drip_enrollments SET status='active', next_run_at=?, resumed_at=?, last_error=NULL WHERE id=?", [next, seen, e.id])
  res.json({ success: true, status: 'active', next_run_at: next })
})
// Delay the next email either by a preset { days } OR to an exact { until: 'YYYY-MM-DD' }.
// An explicit date is scheduled inside the campaign's normal send window on that calendar day
// (rolled forward off holidays / a passed window), so a hand-picked date still lands in-hours.
// ---- Home Value Weekly automatic enrollment (OFF until switched on) ----
// preview: who would go next and why everyone else would not. Sends nothing.
router.get('/home-value/preview', async (req, res) => {
  try {
    const { homeValuePreview } = await import('../home-value-enroll.js')
    res.json(homeValuePreview({ limit: Math.min(Number(req.query.limit) || 25, 200) }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})
// ---- Home Value RESPONSE sequence (READ-ONLY) ----
// The 13-step email+text sequence that runs once someone actually asks what their home is
// worth. It is NOT a drip row: it lives in home-value-sms.js and is driven by the intake,
// so this screen can show it but never enroll into it.
//
// Why it was never modelled as a drip: runStep() sends every step through
// sendSequenceEmail() and nothing branches on `channel`, so the seven SMS steps would have
// gone out as emails. Until the runner learns to text, this stays in code and the UI
// reads it from here.
//
// ---------------------------------------------------------------------------
// The value we send back. Matt or John review the submission against local sales and
// enter a RANGE here; this builds the report email around it (John, 2026-11-05).
//
// The response promises a value within 24 hours and nothing in the Hub produced it, so
// the promise was being kept by hand with no record of what was quoted to whom.
// ---------------------------------------------------------------------------

// The review queue: home value requests with no report sent since the submission.
router.get('/home-value/reports/pending', async (_req, res) => {
  // An async handler that throws never answers at all - Express 4 does not catch it, so
  // the caller hangs instead of seeing an error (found live, 2026-11-05).
  try {
    const { initHvReports, pendingReviews } = await import('../home-value-report.js')
    initHvReports()
    res.json({ pending: pendingReviews({ limit: 100 }) })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Record a submission the answer store missed. The storage arrived after the response did,
// so a request made before it exists only as a line on the timeline: Barney Foley #108
// asked at 12:23 on 2026-11-05 and the intake, being idempotent, skipped him on the next
// pass rather than storing his answers (John, 2026-11-05).
//
// Takes the notification text and runs the SAME parser the live intake uses, so a
// backfilled submission is stored exactly as a fresh one would be rather than typed in by
// hand. It writes to the answer store only - no email, no text, no change to the lead.
router.post('/home-value/answers/:clientId', async (req, res) => {
  try {
    const cid = Number(req.params.clientId)
    if (!db.get('SELECT id FROM clients WHERE id = ? AND merged_into IS NULL', [cid])) {
      return res.status(404).json({ error: 'lead not found' })
    }
    const raw = String(req.body?.raw || '')
    if (!raw.trim()) return res.status(400).json({ error: 'paste the notification text as `raw`' })
    const { parseHomeValueEmail } = await import('../home-value-intake.js')
    const { initHvAnswers, saveAnswers, latestAnswers } = await import('../home-value-answers.js')
    const sub = parseHomeValueEmail(raw)
    if (!sub.submission_id) return res.status(400).json({ error: 'no HV_Submission_ID in that text' })
    initHvAnswers()
    const submittedAt = req.body?.submitted_at || new Date().toISOString()
    saveAnswers(cid, sub, { submittedAt })
    res.json({ success: true, client_id: cid, submission_id: sub.submission_id, stored: latestAnswers(cid) || null })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// What the profile card needs to decide whether to show itself at all: did this lead ask
// for a home value, and have we answered it?
router.get('/home-value/reports/:clientId', async (req, res) => {
 try {
  const { initHvReports, latestReport } = await import('../home-value-report.js')
  initHvReports()
  const cid = Number(req.params.clientId)
  // The whole questionnaire, as the questions they were asked and the answers they gave,
  // so the box on the profile reads like the conversation rather than a row of fields.
  let qa = null
  try {
    const { submissionQA } = await import('../home-value-answers.js')
    qa = submissionQA(cid)
  } catch { /* the table arrives with the first submission */ }
  res.json({ submission: qa, last_report: latestReport(cid) || null })
 } catch (e) { res.status(500).json({ error: e.message }) }
})

// Build the email WITHOUT sending it, so the number can be read before it goes out.
router.post('/home-value/reports/:clientId/preview', async (req, res) => {
 try {
  const { initHvReports, buildReport, latestReport } = await import('../home-value-report.js')
  initHvReports()
  const client = db.get('SELECT * FROM clients WHERE id = ? AND merged_into IS NULL', [Number(req.params.clientId)])
  if (!client) return res.status(404).json({ error: 'lead not found' })
  const out = buildReport(client, { low: req.body?.low, high: req.body?.high, notes: req.body?.notes })
  if (out.error) return res.status(400).json({ error: out.error })
  res.json({ ...out, to: client.email || null, last_sent: latestReport(client.id) || null })
 } catch (e) { res.status(500).json({ error: e.message }) }
})

// Send it. The range is re-validated here rather than trusted from the preview, because
// the preview and the send are two separate requests and only this one is irreversible.
router.post('/home-value/reports/:clientId/send', async (req, res) => {
 try {
  const { initHvReports, buildReport, saveReport } = await import('../home-value-report.js')
  initHvReports()
  const client = db.get('SELECT * FROM clients WHERE id = ? AND merged_into IS NULL', [Number(req.params.clientId)])
  if (!client) return res.status(404).json({ error: 'lead not found' })
  if (!String(client.email || '').trim()) return res.status(400).json({ error: 'no email address on this lead' })
  const out = buildReport(client, { low: req.body?.low, high: req.body?.high, notes: req.body?.notes })
  if (out.error) return res.status(400).json({ error: out.error })
  // A reviewed value a homeowner is waiting for is not marketing, so it does not queue
  // behind the weekly cap the automated steps obey. It is one person answering a request.
  const r = await sendSequenceEmail(client, { subject: out.subject, body: out.html }, 'home_value_report')
  if (!r.ok) return res.status(400).json({ error: r.reason || 'the email could not be sent' })
  const id = saveReport(client.id, {
    low: out.low, high: out.high, notes: req.body?.notes,
    preparedBy: req.user?.email || 'hub', submissionId: req.body?.submission_id, status: 'sent',
  })
  // On the lead's own timeline, so what was quoted and when is on the record.
  db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
    ['home_value_sent', 'client', client.id,
      `Home value sent: $${out.low.toLocaleString()} - $${out.high.toLocaleString()}`])
  res.json({ success: true, report_id: id, subject: out.subject, to: client.email })
 } catch (e) { res.status(500).json({ error: e.message }) }
})

// Rendered with sample merge values so the copy reads the way it sends. Sends nothing.
router.get('/home-value/response-sequence', async (req, res) => {
  try {
    const { HV_STEPS } = await import('../home-value-sms.js')
    const ctx = {
      first_name: String(req.query.first_name || 'Sarah'),
      street: String(req.query.street || '1234 Oak Street NE'),
    }
    const steps = HV_STEPS.map(s => s.channel === 'email'
      ? { day: s.day, key: s.key, channel: 'email', purpose: s.purpose, subject: s.subject(ctx), paras: s.paras(ctx) }
      : { day: s.day, key: s.key, channel: 'sms', purpose: s.purpose, text: s.text(ctx) })
    res.json({
      name: 'Home Value Response',
      description: 'Runs after someone requests a home value',
      read_only: true,
      source_file: 'server/home-value-sms.js',
      sample: ctx,
      counts: {
        email: steps.filter(s => s.channel === 'email').length,
        sms: steps.filter(s => s.channel === 'sms').length,
      },
      steps,
    })
  } catch (e) { res.status(500).json({ error: e.message }) }
})
router.post('/home-value/settings', async (req, res) => {
  const b = req.body || {}
  // Named people the team is actively working with — a listing being prepared, a
  // valuation visit last week. The data cannot know this; a person does.
  if (b.excluded_ids !== undefined) {
    const ids = String(b.excluded_ids).split(',').map(x => Number(String(x).trim())).filter(Boolean)
    db.setSetting('home_value_excluded_ids', ids.join(','))
  }
  if (b.enabled !== undefined) db.setSetting('home_value_enroll_enabled', b.enabled ? '1' : '0')
  // Pause the RESPONSE (intake email + Day 0 question + the 45-day SMS sequence). Separate
  // from `enabled`, which governs enrolling past clients into the long-term nurture. While
  // paused, requests are still recorded and tagged; only the outbound half stops.
  if (b.response_paused !== undefined) db.setSetting('home_value_response_paused', b.response_paused ? '1' : '0')
  // TEXTING ONLY (John, 2026-11-17: "the questionnaire are almost covering all of the
  // items... disable the texting part of that for now"). Narrower than response_paused:
  // the answer email and the report still go, only the Day 0 condition question and the
  // 45-day SMS sequence stop. Both read home_value_sms_enabled.
  if (b.texting_enabled !== undefined) db.setSetting('home_value_sms_enabled', b.texting_enabled ? '1' : '0')
  if (b.daily_limit !== undefined) db.setSetting('home_value_enroll_daily_limit', String(Math.max(1, Number(b.daily_limit) || 200)))
  if (b.ramp !== undefined) db.setSetting('home_value_enroll_ramp', b.ramp ? '1' : '0')
  // The saved exclusion list is echoed back. It was write-only, so the one setting that
  // protects named people could not be read to confirm it had saved.
  const { homeValueConfig, effectiveDailyLimit, rampDayIndex, rampSchedule, homeValueDrip } = await import('../home-value-enroll.js')
  const cfg = homeValueConfig()
  const d = homeValueDrip()
  res.json({
    success: true, ...cfg,
    excluded_ids: String(db.getSetting('home_value_excluded_ids', '') || ''),
    // Echoed back so a pause can be CONFIRMED rather than assumed.
    response_paused: String(db.getSetting('home_value_response_paused', '0')) === '1',
    texting_enabled: String(db.getSetting('home_value_sms_enabled', '1')) === '1',
    ramp_day: d ? rampDayIndex(d.id) : 0,
    todays_limit: d ? effectiveDailyLimit(cfg, d.id) : cfg.daily_limit,
    // what the ramp will allow next, so raising the ceiling does not look like nothing
    // happened while the ramp is still climbing to it
    ramp_schedule: d ? rampSchedule(cfg, d.id) : [],
  })
})
// Run a batch now. `force` runs it even while enrollment is switched off, for a
// controlled first batch under supervision.
router.post('/home-value/run', async (req, res) => {
  try {
    const { homeValueEnrollTick } = await import('../home-value-enroll.js')
    res.json(await homeValueEnrollTick({ force: !!req.body?.force }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ---- Home value form submissions, read off the notification email ----
// dry=1 shows what it would do and writes nothing. Without it, each new submission
// creates or updates the lead, tags it, sends the follow-up, and steps the Home
// Value campaign aside for 90 days.
router.post('/home-value/intake', async (req, res) => {
  try {
    const { pollHomeValueSubmissions } = await import('../home-value-intake.js')
    // repair=1 re-stores the ANSWERS of past submissions only (no email, text or lead change).
    const repair = !!req.body?.repair
    res.json(await pollHomeValueSubmissions({
      sinceDays: Math.min(Number(req.body?.sinceDays) || 3, repair ? 120 : 60),
      max: Math.min(Number(req.body?.max) || 25, repair ? 300 : 100),
      dryRun: !!req.body?.dry,
      recordOnly: !!req.body?.recordOnly,
      repair,
    }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ---- send the next step now, instead of waiting for its scheduled slot ----
// /delay can only push a send later. This is the other direction: somebody enrolled a
// lead and wants the first email to go today rather than tomorrow morning.
// It runs the real advanceDrip, so the enrollment moves on exactly as if the scheduler
// had picked it up — step advances, the next one is scheduled, the send is logged — and
// every guard still applies (junk/DNC pulls them out, a reply pauses the campaign).
// Deliberately ignores the step's send-time window: asking for it now IS the intent.
router.post('/enrollments/:eid/send-now', async (req, res) => {
  const e = db.get('SELECT * FROM drip_enrollments WHERE id=?', [Number(req.params.eid)])
  if (!e) return res.status(404).json({ error: 'enrollment not found' })
  if (e.status !== 'active') return res.status(400).json({ error: `enrollment is ${e.status}, not active` })
  const before = { step: e.current_step, next_run_at: e.next_run_at }
  try {
    await advanceDrip(e)
    const after = db.get('SELECT current_step, next_run_at, status FROM drip_enrollments WHERE id=?', [e.id])
    // A step can also advance without an email (a guide they already had), and that is not a send.
    const sent = after.current_step > before.step && !!db.get('SELECT id FROM drip_executions WHERE enrollment_id=? AND step_index=?', [e.id, before.step])
    res.json({ success: true, sent, before, after })
  } catch (err) { res.status(500).json({ error: err.message }) }
})

router.post('/enrollments/:eid/delay', (req, res) => {
  const e = db.get('SELECT id, drip_id, current_step, next_run_at FROM drip_enrollments WHERE id=?', [Number(req.params.eid)])
  if (!e) return res.status(404).json({ error: 'enrollment not found' })
  const until = String(req.body?.until || '').trim()
  let next
  if (until) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(until)) return res.status(400).json({ error: 'until must be YYYY-MM-DD' })
    const targetMs = Date.parse(until + 'T12:00:00Z')
    if (isNaN(targetMs)) return res.status(400).json({ error: 'invalid date' })
    const step = parse(db.get('SELECT steps FROM drip_campaigns WHERE id=?', [e.drip_id])?.steps, [])[e.current_step] || {}
    next = nextSendIso(Math.max(targetMs, Date.now()), { ...step, delay_days: 0 })   // that day, in the send window
  } else {
    const days = Math.floor(Number(req.body?.days) || 0)
    if (!(days > 0)) return res.status(400).json({ error: 'days must be positive, or pass until' })
    const baseMs = Math.max(Date.now(), e.next_run_at ? new Date(e.next_run_at).getTime() : Date.now())
    next = bumpPastNoEmailDays(new Date(baseMs + days * 86400000).toISOString())
  }
  db.run('UPDATE drip_enrollments SET next_run_at=? WHERE id=?', [next, e.id])
  res.json({ success: true, next_run_at: next })
})

// ---- activity ----
// ---- send one step to an address, for a look before the campaign goes live ----
// Goes through sendSequenceEmail, the SAME path the campaign itself uses, so what arrives
// is what a homeowner would get. The composer route (/api/email/send) appends the saved
// signature to whatever it is handed, which a drip send never does — testing through it
// would show a signature block that the real email does not have.
// Merge fields render against a real client (`as_client_id`), so the test exercises the
// actual address/city handling rather than a made-up record.
router.post('/:id/test-send', async (req, res) => {
  const d = db.get('SELECT * FROM drip_campaigns WHERE id=?', [Number(req.params.id)])
  if (!d) return res.status(404).json({ error: 'Drip not found' })
  const steps = parse(d.steps, [])
  const idx = Math.max(0, Number(req.body?.step ?? 0))
  const step = steps[idx]
  if (!step) return res.status(400).json({ error: `step ${idx} does not exist (drip has ${steps.length})` })
  const to = String(req.body?.to || '').trim()
  if (!to) return res.status(400).json({ error: 'to required' })
  const client = db.get('SELECT * FROM clients WHERE id=?', [Number(req.body?.as_client_id)])
  if (!client) return res.status(400).json({ error: 'as_client_id required — merge fields render against that lead' })
  try {
    // Send to the address asked for, not the lead's own, so any lead can be used as the
    // merge source without mailing them.
    const r = await sendSequenceEmail({ ...client, email: to }, step, `drip_test_${d.id}`)
    res.json({ ok: !!r.ok, drip: d.name, step: idx, to, as: `${client.first_name || ''} ${client.last_name || ''}`.trim(), reason: r.reason || null })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// How a campaign is actually doing. Read-only.
//
// sendSequenceEmail stamps email_log.template as `drip_<id>`, so a campaign's sends can be
// counted without guessing from subject lines, and the SendGrid Event Webhook attaches
// opens and clicks to the same rows. Opens are a floor, never a ceiling: a client that
// blocks the tracking pixel reads the email and never reports it.
router.get('/:id/performance', (req, res) => {
  const id = Number(req.params.id)
  const d = db.get('SELECT id, name FROM drip_campaigns WHERE id=?', [id])
  if (!d) return res.status(404).json({ error: 'Drip not found' })
  const tag = `drip_${id}`
  const g = (sql, p = []) => { try { return db.get(sql, p) || {} } catch { return {} } }
  const n = (sql, p = [tag]) => g(sql, p).c || 0

  const sent = n('SELECT COUNT(*) c FROM email_log WHERE template = ?')
  const delivered = n('SELECT COUNT(*) c FROM email_log WHERE template = ? AND delivered_at IS NOT NULL')
  const opened = n('SELECT COUNT(*) c FROM email_log WHERE template = ? AND open_count > 0')
  const clicked = n('SELECT COUNT(*) c FROM email_log WHERE template = ? AND click_count > 0')
  const bounced = n("SELECT COUNT(*) c FROM email_log WHERE template = ? AND delivery_status IN ('bounce','dropped')")
  const spam = n("SELECT COUNT(*) c FROM email_log WHERE template = ? AND delivery_status = 'spamreport'")
  const people = n('SELECT COUNT(DISTINCT client_id) c FROM email_log WHERE template = ?')
  const peopleOpened = n('SELECT COUNT(DISTINCT client_id) c FROM email_log WHERE template = ? AND open_count > 0')

  const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0)
  res.json({
    drip_id: id, name: d.name,
    enrollments: g('SELECT COUNT(*) c FROM drip_enrollments WHERE drip_id=?', [id]).c || 0,
    sent, delivered, opened, clicked, bounced, spam,
    people_emailed: people, people_who_opened: peopleOpened,
    // open rate is of DELIVERED, not of sent: an email that bounced was never a chance to open
    open_rate_pct: pct(opened, delivered || sent),
    click_rate_pct: pct(clicked, delivered || sent),
    bounce_rate_pct: pct(bounced, sent),
    person_open_rate_pct: pct(peopleOpened, people),
    by_step: db.all(`SELECT step_index, COUNT(*) n, SUM(CASE WHEN status='success' THEN 1 ELSE 0 END) ok
                     FROM drip_executions WHERE drip_id=? GROUP BY step_index ORDER BY step_index`, [id]),
    top_links: db.all(`SELECT e.url, COUNT(*) n FROM email_events e
                       JOIN email_log l ON l.id = e.email_id
                       WHERE l.template = ? AND e.event_type='click' AND e.url IS NOT NULL
                       GROUP BY e.url ORDER BY n DESC LIMIT 8`, [tag]),
    note: 'Opens are a floor: a mail client that blocks the tracking pixel never reports one.',
  })
})

router.get('/:id/activity', (req, res) => {
  const rows = db.all(`SELECT e.*, c.first_name, c.last_name, c.email
    FROM drip_enrollments e LEFT JOIN clients c ON c.id = e.client_id
    WHERE e.drip_id = ? ORDER BY e.entered_at DESC LIMIT 500`, [Number(req.params.id)])
  res.json(rows)
})


// ---- preview a step exactly as it will send (merge fields + signature + property cards) ----
router.get('/:id/preview/:step/:clientId', (req, res) => {
  const d = db.get('SELECT * FROM drip_campaigns WHERE id=?', [Number(req.params.id)])
  if (!d) return res.status(404).json({ error: 'Drip not found' })
  const steps = parse(d.steps, [])
  const step = steps[Number(req.params.step) || 0]
  if (!step) return res.status(404).json({ error: 'Step not found' })
  const client = db.get('SELECT * FROM clients WHERE id=?', [Number(req.params.clientId)])
  if (!client) return res.status(404).json({ error: 'Client not found' })
  const out = previewSequenceEmail(client, step)
  res.json({ ...out, drip: d.name, step_index: Number(req.params.step) || 0, client_name: `${client.first_name||''} ${client.last_name||''}`.trim(), client_email: client.email })
})

export default router
