// HUB AI — centralized communication policy. EVERY outbound path (manual, bulk,
// scheduled, automation, AI) should ultimately consult these. STOP-to-our-number
// (hub_text_opt_out) and do_not_text are independent from do_not_call. Autonomous
// AI adds further gates (per-lead AI enable, pause, global flag). Returns a
// decision object with an auditable reason.
import db from '../database.js'
import { rule } from '../rules.js'
import { isStopStatus } from '../lead-sequences.js'
import { inQuietHours } from './flags.js'
import { isUsHoliday } from '../holidays.js'
import { automatedTextsOff, TEXTS_OFF_REASON } from '../send-switch.js'
import { aiForbiddenReason } from './forbidden.js'
import { suppressedCampaignReason } from '../suppressed-campaigns.js'

const nowIso = () => new Date().toISOString()
export const phoneKey = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : null }

// Natural-language opt-out (training book §83). Twilio + optKeyword() only catch a
// message that IS a single keyword ("STOP"). This catches conversational revocations
// like "stop texting me", "take me off your list", "don't message me again".
// Deliberately CONSERVATIVE: an opt-out verb must sit next to a messaging word, so
// "stop by the house" or "stop sending me listings in that range" do NOT match. Two
// guards prevent benign false positives (e.g. "I don't check my text messages" or "I
// don't always answer texts", which are NOT opt-outs): the opt-out verb must not be
// followed by a reading/answering verb, nor by a possessive + messaging noun ("my texts").
const NL_OPTOUT_RE = /(?:\b(?:stop|quit|cease|no more|don'?t|do not|please stop|please no)\b(?![^.!?\n]{0,24}\b(?:check|read|see|get|got|receiv\w*|answer|reply|respond|return|miss)\b)(?![^.!?\n]{0,24}\b(?:my|your|his|her|our|their)\b\s*(?:text|message|sms))[^.!?\n]{0,18}\b(?:text|texts|texting|messag(?:e|es|ing)|contact(?:ing)?|sms|reach(?:ing)? out)\b)|\btake me off\b|\bremove me\b|\bunsubscribe me\b|\bleave me alone\b|\blose my number\b|\bstop bothering me\b/i
export function isNaturalOptOut(body) {
  const s = String(body || '').trim()
  if (!s) return false
  return NL_OPTOUT_RE.test(s)
}

// Ensure a communication_preferences row exists; seed it from the client record.
export function ensurePrefs(client) {
  const cid = client?.id
  if (!cid) return null
  let p = db.get('SELECT * FROM communication_preferences WHERE client_id=?', [cid])
  if (!p) {
    // Seed: a STOP on file (hub_text_opt_out) starts opted_out; else unknown.
    const optedOut = !!client.hub_text_opt_out
    db.run(`INSERT OR IGNORE INTO communication_preferences (client_id, phone_e164, sms_status, do_not_text, created_at, updated_at)
            VALUES (?,?,?,?,?,?)`,
      [cid, client.phone || null, optedOut ? 'opted_out' : 'unknown', 0, nowIso(), nowIso()])
    p = db.get('SELECT * FROM communication_preferences WHERE client_id=?', [cid])
  }
  return p
}

// Decision for an outbound SMS. context.channel: 'manual'|'bulk'|'automation'|'ai'.
export function canSendSms(client, context = {}) {
  const channel = context.channel || 'manual'
  if (!client) return deny('no client')
  if (!client.phone || !phoneKey(client.phone)) return deny('no valid phone on file')
  const p = ensurePrefs(client)
  // Hard blocks that apply to EVERY channel:
  if (client.hub_text_opt_out) return deny('replied STOP to our number')          // legacy hard block
  if (p?.do_not_text) return deny('do_not_text is set')
  if (p?.sms_status === 'opted_out') return deny('SMS opted out')
  if (p?.sms_status === 'blocked') return deny('SMS blocked')
  // Campaign-style + AI channels also exclude Do Not Contact / Junk status:
  if (channel !== 'manual' && isStopStatus(client.status)) return deny(`lead status ${client.status}`)
  // Not in Market: no PROACTIVE automated outreach (the annual human recheck is the
  // touch). Replies to their inbound messages stay allowed under normal policy.
  if (channel !== 'manual' && context.mode !== 'responsive' && String(client.status || '').toLowerCase() === 'not_in_market') return deny('Not in Market — proactive outreach paused')
  // ...and numbers a prior send hard-failed as landline / can't-receive-SMS (auto-cleared if they text us).
  if (channel !== 'manual' && client.sms_undeliverable) return deny('number is undeliverable (likely a landline)')
  // No automated/campaign/AI texts on US federal holidays (Central). Manual 1:1 replies still work,
  // so you can answer a lead who texts you on a holiday.
  if (channel !== 'manual' && isUsHoliday()) return deny('US holiday — automated sends paused')
  // The team's Settings switch (send-switch.js). Same reach as the holiday rule, except an
  // appointment confirmation or reminder, which answers a booking the lead just made.
  if (channel !== 'manual' && !context.appointment && automatedTextsOff()) return deny(TEXTS_OFF_REASON)
  // Cancelled/Expired connection-campaign leads: the AI never texts them at all —
  // not responsive, not proactive, not forced. The campaign's approved templates
  // (channel 'automation'/'drip') and human 1:1 sends are the only outbound paths.
  //
  // EVERY campaign fence, re-asked at send time. ai-enrollment.js refuses all of these too,
  // but only when the lead JOINS - a lead who becomes FSBO, or MLS-tracked, or is picked up
  // by a seller campaign AFTER enrolment stays AI-managed and the fence never runs again.
  // That is how the AI came to answer Joseph Green, a FSBO seller enrolled months earlier as
  // a cold buyer. Shared with enrolment through forbidden.js so the two cannot drift apart.
  // A landing-page campaign owns this lead: no automated text on ANY channel, not
  // just the AI one. aiForbiddenReason below would only cover channel 'ai', and the
  // whole point of Leon's instruction is that the drips and automations stay quiet too.
  // `transactional` is the narrow exception for a message the lead themselves set off
  // (the reminder for an appointment they booked). A human send is never touched.
  if (channel !== 'manual' && !context.transactional) {
    const owned = suppressedCampaignReason(client)
    if (owned) return deny(owned)
  }

  if (channel === 'ai') {
    const why = aiForbiddenReason(client)
    if (why) return deny(why)
  }

  // AI-specific gates — skipped for a manual agent-triggered send (context.force),
  // which only needs the hard compliance blocks above (STOP / opt-out / status).
  if (channel === 'ai' && !context.force) {
    if (getFlag('ai_followup_enabled') !== '1') return deny('AI follow-up disabled globally')
    if (getFlag('ai_responsive_text_enabled') !== '1' && context.mode === 'responsive') return deny('responsive AI disabled')
    if (getFlag('ai_proactive_text_enabled') !== '1' && context.mode === 'proactive') return deny('proactive AI disabled')
    if (p && p.ai_text_enabled === 0) return deny('AI text disabled for this contact')
    if (p && p.ai_followup_paused) return deny('AI paused for this contact')
    const st = db.get('SELECT ai_enabled, ai_pause_until, ai_state FROM ai_lead_state WHERE client_id=?', [client.id])
    if (st && st.ai_enabled === 0) return deny('AI disabled for this contact')
    if (st && st.ai_pause_until && st.ai_pause_until > nowIso()) return deny('AI paused until ' + st.ai_pause_until)
    if (st && ['HUMAN_TAKEOVER', 'DO_NOT_TEXT', 'NOT_INTERESTED', 'AI_DISABLED', 'CLOSED_CONVERTED'].includes(st.ai_state)) return deny('AI state ' + st.ai_state)
  }
  return { ok: true, reason: `${channel} send allowed` }
}

// COLLISION GUARD (Phase 17 / P0-2). The single gate EVERY automated text path
// (drip, automation, bulk) must consult before sending, so nothing talks over the AI,
// over a human, or stacks a duplicate on top of a message just sent. Layers on the
// hard compliance in canSendSms. Returns { ok, reason }.
//
//   source: 'drip' | 'automation' | 'bulk' | 'ai'
//   dedupMinutes: suppress if any outgoing text was sent within this window (0 = off)
//   respectQuietHours: block during configured quiet hours (agent-initiated bulk may pass false)
const AI_ACTIVE_STATES = ['AI_CONVERSATION_ACTIVE', 'AI_ENGAGED', 'AI_WAITING_FOR_REPLY', 'AI_HIGH_INTENT']
//   takeoverBefore: ISO time. A HUMAN_TAKEOVER / HUMAN_HANDOFF_REQUIRED set BEFORE it belongs
//     to an earlier conversation and does not block (Off Market passes its enrolment time:
//     the takeover came from the FSBO Active texts, never from the Off Market ones; John,
//     2026-12-14). A takeover with no readable time still blocks.
const toMs = s => { if (!s) return NaN; const t = String(s).trim().replace(' ', 'T'); return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? t : t + 'Z') }
export function canAutomatedSend(client, { source = 'automation', dedupMinutes = null, respectQuietHours = true, takeoverBefore = null } = {}) {
  if (dedupMinutes === null || dedupMinutes === undefined) dedupMinutes = rule('text_dedupe_minutes')
  if (!client) return deny('no client')
  const cid = client.id
  // 1) Hard compliance (STOP / do_not_text / opted-out / DNC status).
  const base = canSendSms(client, { channel: 'automation' })
  if (!base.ok) return base
  const st = db.get('SELECT ai_state, ai_managed, ai_state_changed_at FROM ai_lead_state WHERE client_id=?', [cid])
  // 2) A human owns the conversation → automated systems back off.
  if (st && ['HUMAN_TAKEOVER', 'HUMAN_HANDOFF_REQUIRED'].includes(st.ai_state)
    && !(toMs(st.ai_state_changed_at) < toMs(takeoverBefore))) return deny('a human is handling this lead')
  // 3) The AI is actively conversing → do not talk over it (unless WE are the AI).
  if (source !== 'ai') {
    if (db.get("SELECT id FROM ai_scheduled_actions WHERE client_id=? AND state='pending' LIMIT 1", [cid])) return deny('AI has a pending action for this lead')
    if (st && st.ai_managed === 1 && AI_ACTIVE_STATES.includes(st.ai_state)) return deny('AI is actively conversing with this lead')
  }
  // 4) An active human 1:1 conversation is in progress (recent human send after a reply).
  const lastOut = db.get("SELECT sent_by_type, occurred_at FROM communications WHERE client_id=? AND channel='text' AND direction='outgoing' ORDER BY occurred_at DESC LIMIT 1", [cid])
  if (lastOut && (lastOut.sent_by_type === 'human' || lastOut.sent_by_type == null)) {
    const lastIn = db.get("SELECT occurred_at FROM communications WHERE client_id=? AND channel='text' AND direction='incoming' ORDER BY occurred_at DESC LIMIT 1", [cid])
    const recent = new Date(lastOut.occurred_at).getTime() > Date.now() - rule('human_conversation_hours') * 3600 * 1000
    if (recent && lastIn) return deny('an active human conversation is in progress')
  }
  // 5) Duplicate / stacking guard — a text already went out very recently.
  if (dedupMinutes > 0) {
    const since = new Date(Date.now() - dedupMinutes * 60000).toISOString()
    if (db.get("SELECT id FROM communications WHERE client_id=? AND channel='text' AND direction='outgoing' AND occurred_at >= ? LIMIT 1", [cid, since])) return deny(`another text was sent in the last ${dedupMinutes} min`)
  }
  // 6) Quiet hours.
  if (respectQuietHours && inQuietHours()) return deny('quiet hours')
  return { ok: true, reason: `${source} send allowed` }
}

// Decision for an outbound VOICE call. Independent of texting permission.
export function canAiCall(client, context = {}) {
  if (!client) return deny('no client')
  if (!client.phone || !phoneKey(client.phone)) return deny('no valid phone on file')
  const p = ensurePrefs(client)
  if (p?.do_not_call) return deny('do_not_call is set')
  if (isStopStatus(client.status)) return deny(`lead status ${client.status}`)
  if (getFlag('ai_voice_enabled') !== '1') return deny('AI voice disabled globally')
  if (p && p.ai_voice_enabled === 0) return deny('AI voice disabled for this contact')
  if (p && p.voice_consent_status === 'opted_out') return deny('voice opted out')
  return { ok: true, reason: 'AI call allowed' }
}

// STOP / START from our number flows here (keeps the two channels independent):
// STOP sets sms opted_out + hub_text_opt_out; it does NOT set do_not_call.
export function applyOptOut(clientId, kind, source = 'sms_reply') {
  const cid = Number(clientId); if (!cid) return
  const c = db.get('SELECT id, phone, hub_text_opt_out FROM clients WHERE id=?', [cid]); if (!c) return
  ensurePrefs(c)
  if (kind === 'stop') {
    db.run('UPDATE clients SET hub_text_opt_out=1, updated_at=? WHERE id=?', [nowIso(), cid])
    db.run(`UPDATE communication_preferences SET sms_status='opted_out', sms_opt_out_timestamp=?, sms_opt_out_source=?, updated_at=? WHERE client_id=?`, [nowIso(), source, nowIso(), cid])

    // AN OPT-OUT MOVES THEM TO JUNK (John, 2026-10-15: "if someone says STOP we
    // automatically moved them to Junk", then "move both to Junk").
    //
    // Junk is the status that pulls somebody out of EVERYTHING — every drip, every
    // automation, and all AI — rather than just the text channel.
    //
    // BOTH routes qualify: the literal STOP keyword and the natural-language opt-out
    // ("take me off your list", "lose my number"). Someone asking to be left alone in
    // plain English means it just as much as someone who typed the magic word, and
    // leaving them emailable was the inconsistency.
    //
    // This leans on isNaturalOptOut staying conservative. It already requires an opt-out
    // verb sitting next to a messaging word, and guards against "I don't check my texts"
    // and "stop sending me listings in that range". Junking on a false positive costs a
    // lead, so if that pattern is ever loosened, this consequence has to be re-weighed.
    {
      try {
        const cur = db.get('SELECT status FROM clients WHERE id=?', [cid])
        if (String(cur?.status || '').toLowerCase() !== 'junk') {
          db.run('UPDATE clients SET status=?, updated_at=? WHERE id=?', ['Junk', nowIso(), cid])
          db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
            ['status_change', 'client', cid,
             `Moved to Junk automatically — ${source === 'sms_reply_nl' ? 'asked to be left alone by text' : 'replied STOP'} (was ${cur?.status || 'unset'})`])
          // Junk means out of everything, not just texting.
          import('../lead-sequences.js')
            .then(m => m.stopSequencesForClient(cid, 'replied STOP — moved to Junk'))
            .catch(() => {})
        }
      } catch {}
    }
  } else if (kind === 'start') {
    db.run('UPDATE clients SET hub_text_opt_out=0, updated_at=? WHERE id=?', [nowIso(), cid])
    db.run(`UPDATE communication_preferences SET sms_status='eligible', sms_opt_in_timestamp=?, updated_at=? WHERE client_id=?`, [nowIso(), nowIso(), cid])
  }
}

function deny(reason) { return { ok: false, reason } }
function getFlag(key) { try { return db.getSetting(key, '0') } catch { return '0' } }
