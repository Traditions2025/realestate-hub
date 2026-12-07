// Profiles the Hub creates by itself when the team texts a number that matches nobody
// (John, 2026-12-07; see createProfileForTextedNumber in routes/inbox.js). Shared rules:
//   - they are made in status 'junk' with this source, so they can be recognised later;
//   - never for a teammate or one of the Hub's own numbers (the lead-profile composer sends
//     teammates as bare numbers; a teammate must not become a Junk client);
//   - a real lead form (Facebook, Zillow, Home Value) for the same person promotes the profile
//     to 'new' and replaces the "Unknown" placeholder name, so a real lead is never left buried
//     in Junk because someone on the team texted their number first.
import db from './database.js'

export const AUTO_PROFILE_SOURCE = 'Texted by number (Hub)'
const ten = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : null }

export function isTeamOrHubNumber(phone) {
  const p10 = ten(phone)
  if (!p10) return false
  const nums = new Set()
  try { for (const r of db.all("SELECT phone FROM team_agents WHERE phone IS NOT NULL AND phone != ''")) nums.add(ten(r.phone)) } catch {}
  try { for (const r of db.all("SELECT phone FROM users WHERE phone IS NOT NULL AND phone != ''")) nums.add(ten(r.phone)) } catch {}
  try {
    for (const r of db.all("SELECT value FROM app_settings WHERE key LIKE 'twilio%number%' AND value IS NOT NULL AND value != ''")) {
      for (const part of String(r.value).split(/[,\s]+/)) nums.add(ten(part))
    }
  } catch {}
  return nums.has(p10)
}

export function isAutoJunkProfile(c) {
  return !!c && c.source === AUTO_PROFILE_SOURCE && String(c.status || '').toLowerCase() === 'junk'
}

// A lead form arrived for someone whose profile the Hub made automatically: they are a lead
// after all. Returns true when the profile was promoted.
export function promoteAutoJunkProfile(clientId, { first, last } = {}) {
  const c = db.get('SELECT id, first_name, last_name, status, source FROM clients WHERE id = ?', [Number(clientId)])
  if (!isAutoJunkProfile(c)) return false
  const placeholder = c.first_name === 'Unknown' && String(first || '').trim()
  db.run("UPDATE clients SET status = 'new', first_name = ?, last_name = ?, updated_at = ? WHERE id = ?",
    [placeholder ? String(first).trim() : c.first_name, placeholder ? String(last || '').trim() : c.last_name, new Date().toISOString(), c.id])
  return true
}
