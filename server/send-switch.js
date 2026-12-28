// The team's own OFF switch for automated sending (John, 2026-12-28: "a dedicated switch
// for Drip text and emails and this applies to all kinds of plans").
//
// Until now the only way to stop campaigns was a code release (the 2026 holiday break went
// out as two releases). These two settings do the same thing from Settings, instantly:
//
//   automated_texts_off  = '1'  every plan, campaign, automation and AI text is HELD
//   automated_emails_off = '1'  every drip, plan, automation and campaign email is HELD
//
// HELD, never dropped: each sender checks this where it already checks the holiday rule,
// and either leaves the item where it is or postpones it, exactly as on a holiday. When the
// switch goes back on, everything continues from where it stopped.
//
// What still goes out with a switch off: anything a person sends by hand (1:1 texts and
// emails), the missed-call text-back, and answers to something the lead just did
// (appointment confirmations and reminders, the home value report). The 45-day Home Value
// Response sequence is a plan, so it is held.
import db from './database.js'

const flag = (k) => { try { return String(db.getSetting?.(k, '0')) === '1' } catch { return false } }

export const automatedTextsOff = () => flag('automated_texts_off')
export const automatedEmailsOff = () => flag('automated_emails_off')

// "temporarily" is what tells isTransientBlock (ai-followup/scheduler.js) that this is a
// passing condition: the stage is postponed, never cancelled.
export const TEXTS_OFF_REASON = 'automated texts temporarily switched off in Settings'
export const EMAILS_OFF_REASON = 'automated emails temporarily switched off in Settings'

// How long a held drip or automation step waits before it looks at the switch again.
export const SWITCH_RECHECK_MS = 60 * 60 * 1000

export function sendSwitchState() {
  const get = (k) => { try { return db.getSetting?.(k, null) || null } catch { return null } }
  return {
    texts_off: automatedTextsOff(),
    texts_changed_at: get('automated_texts_off_at'),
    texts_changed_by: get('automated_texts_off_by'),
    emails_off: automatedEmailsOff(),
    emails_changed_at: get('automated_emails_off_at'),
    emails_changed_by: get('automated_emails_off_by'),
  }
}

// patch: { texts_off?: boolean, emails_off?: boolean }. Returns the new state.
export function setSendSwitch(patch = {}, who = null) {
  const at = new Date().toISOString()
  for (const [field, key] of [['texts_off', 'automated_texts_off'], ['emails_off', 'automated_emails_off']]) {
    if (typeof patch[field] !== 'boolean') continue
    if (flag(key) === patch[field]) continue
    db.setSetting(key, patch[field] ? '1' : '0')
    db.setSetting(key + '_at', at)
    db.setSetting(key + '_by', who || 'unknown')
  }
  return sendSwitchState()
}
