import { Router } from 'express'
import fsSync from 'fs'
import db from '../database.js'
import { cleanEmailAttachments } from '../email-attachments.js'
import { loadDripAttachments } from '../drip-attachments.js'
import { fubGet, fubConfigured } from '../fub-helper.js'
import { TRANSACTION_TEMPLATES, PRELISTING_TEMPLATES, fillMergeVars, buildMergeVars, lookupCloser } from '../transaction-email-templates.js'
import { buildDigest, sendDigest } from '../transaction-digest.js'
import { autoEmailSuppressedReason, suppressedCampaignReason, isLeadInitiatedEmail } from '../suppressed-campaigns.js'
import { isUsHoliday, isEmailBlackoutDay } from '../holidays.js'
import { automatedEmailsOff, EMAILS_OFF_REASON } from '../send-switch.js'
import { isMarketingBlocked, isSierraOptOut, markHubUnsubscribed } from '../email-optout.js'

const router = Router()
const n = (v) => v === undefined || v === '' ? null : v

const SENDGRID_API_KEY = process.env.SENDGRID_API_KEY || ''
const FROM_EMAIL = process.env.SENDGRID_FROM_EMAIL || 'mattsmithremax@gmail.com'
const FROM_NAME = process.env.SENDGRID_FROM_NAME || 'Matt Smith Team'
const REPLY_TO = process.env.SENDGRID_REPLY_TO || 'matt@mattsmithteam.com'

// Always-CC recipients on transaction-related emails (team coordination)
const TRANSACTION_ALWAYS_CC = ['johnwithmattsmithteam@gmail.com', 'mattsmithremax@gmail.com']

// Closer info — resolved at request time from partners table (with env-var fallback)
// See lookupCloser() in ../transaction-email-templates.js

// Email signature - appended to all template emails
const SIGNATURE = `

—
Matt Smith
Broker Associate | Residential, Commercial, Ag Real Estate
Licensed in the State of Iowa
Matt Smith Team | RE/MAX Concepts
Local Trusted Realtor with 35+ years of Experience | Over 2,000 homes sold

Phone: (319) 431-5859
Website: https://www.mattsmithteam.com
Office: RE/MAX Concepts, 5235 Buffalo Rdg Dr NE, Cedar Rapids, IA 52411`

// Email templates with merge variables: {{first_name}}, {{last_name}}, {{address}}
const TEMPLATES = {
  'follow_up': {
    name: 'Follow Up',
    subject: 'Following up on your home search',
    body: `Hi {{first_name}},

Just checking in to see how your home search is going. I wanted to make sure you have everything you need.

Have any questions about the Cedar Rapids market or specific neighborhoods? I'm here to help.

Talk soon,${SIGNATURE}`
  },
  'just_listed': {
    name: 'Just Listed',
    subject: 'New Listing in {{city}} - You should see this',
    body: `Hi {{first_name}},

A new listing just hit the market in {{city}} that fits what you're looking for. Want to be among the first to see it before this weekend?

Reply or text me back and I'll send the full details + schedule a showing.${SIGNATURE}`
  },
  'market_update': {
    name: 'Market Update',
    subject: 'Cedar Rapids market update for {{city}}',
    body: `Hi {{first_name}},

Quick market snapshot for the Cedar Rapids metro area:

- Inventory continues to favor sellers in your price range
- Average days on market trending shorter
- Interest rates holding steady this month

Curious what your home would sell for in today's market? I'd be glad to put together a free home value estimate.${SIGNATURE}`
  },
  'home_value': {
    name: 'Home Value Check-in',
    subject: 'What\'s your home worth in 2026?',
    body: `Hi {{first_name}},

Quick question - have you wondered what your home at {{address}} is worth in today's market?

Values in your neighborhood have shifted in the last year. I can put together a free, no-obligation home value report based on recent sales nearby.

Just reply "yes" and I'll send it over.${SIGNATURE}`
  },
  'past_client': {
    name: 'Past Client Check-in',
    subject: 'Hope all is well',
    body: `Hi {{first_name}},

Hope you're doing well. Just thinking of you and wanted to check in.

If you ever know anyone thinking about buying or selling in Cedar Rapids, I'd appreciate the introduction. And if you ever have real estate questions yourself, I'm always here.${SIGNATURE}`
  },
  'showing_followup': {
    name: 'Showing Follow-Up',
    subject: 'How was the showing?',
    body: `Hi {{first_name}},

Wanted to follow up on the showing today. What did you think?

Anything specific that stood out (good or bad)? I'm happy to schedule another look or pull comps so we can decide on next steps.${SIGNATURE}`
  },
}

// One-time: migrate the built-in email templates into the editable `templates`
// table so they appear in the Templates tab and can be edited / added to.
// Called at boot after initDb. Idempotent (skips names already present).
export function seedEmailTemplates() {
  try {
    for (const t of Object.values(TEMPLATES)) {
      const exists = db.get("SELECT id FROM templates WHERE type = 'email' AND name = ?", [t.name])
      if (!exists) {
        db.run("INSERT INTO templates (name, type, category, subject, body, is_html) VALUES (?,?,?,?,?,0)",
          [t.name, 'email', 'Built-in', t.subject, t.body])
      }
    }
    // Editable wording for the dynamic "Homes They Viewed" email. The live property
    // cards get injected where {{properties}} appears. Category 'Dynamic' keeps it
    // out of the composer dropdown (the composer uses the 🏡 action), but it shows
    // in the Templates tab so the intro / subject / closing can be edited.
    if (!db.get("SELECT id FROM templates WHERE type = 'email' AND name = 'Homes They Viewed'")) {
      db.run("INSERT INTO templates (name, type, category, subject, body, is_html) VALUES (?,?,?,?,?,1)",
        ['Homes They Viewed', 'email', 'Dynamic',
          'Do you want to see any of these properties?',
          `<p style="margin:0 0 16px;">{{greeting}} {{first_name}}, would you like any more info or to go and see any of these properties?</p>\n{{properties}}\n<p style="margin:16px 0 0;">Just reply and let me know which ones catch your eye and I'll set up the showings.</p>`])
    }
  } catch (e) { console.error('[templates] seed error:', e.message) }
}

// Email templates for the composer — now sourced from the editable `templates`
// table (type='email'), so anything created/edited in the Templates tab shows here.
router.get('/templates', (req, res) => {
  // Exclude 'Dynamic' templates (e.g. Homes They Viewed) — the composer triggers
  // those via a dedicated action, so listing them here would duplicate the option.
  const rows = db.all("SELECT id, name, subject, body FROM templates WHERE type = 'email' AND (category IS NULL OR category != 'Dynamic') ORDER BY name")
  res.json(rows.map(t => ({ id: String(t.id), name: t.name, subject: t.subject, body: t.body })))
})

function currentGreeting() {
  const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: 'America/Chicago' }).format(new Date()))
  return hour < 12 ? 'Morning' : hour < 17 ? 'Afternoon' : 'Evening'
}
function savedSignatureHtml() {
  // Fallback is "RE/MAX Concepts" — never "RE/MAX Real Estate Concepts", which is not the
  // brokerage's name, and always carried with "Matt Smith Team |" (John's standing rule).
  return (db.getSetting?.('email_signature', '') || '')
    || 'Matt Smith<br/>Matt Smith Team | RE/MAX Concepts<br/>319-431-5859'
}

// Does this body ALREADY end in a signature?
//
// The composer used to ask only whether the body contained the {{signature}} token, so a
// designed template carrying its own hand-built signature block got a second one appended.
// A real lead received the home value follow-up with two "Matt Smith" blocks and two phone
// numbers on 2026-09-29.
//
// The test is the signature's own distinctive details — phone, address, domain — and it
// takes TWO of them, so a body that merely mentions the office number once is not mistaken
// for a signed one.
export function alreadySigned(html) {
  const s = String(html == null ? '' : html)
  if (/\{\{\s*signature\s*\}\}/i.test(s)) return true
  const marks = [
    /\b319[-.\s]?431[-.\s]?5859\b/,                  // team phone
    /mattsmithremax@gmail\.com/i,                    // team email
    /mattsmithteam\.com/i,                           // team domain
    /RE\/MAX\s+(Concepts|Real Estate Concepts)/i,    // brokerage line
  ]
  return marks.filter(re => re.test(s)).length >= 2
}

// Build the "homes they viewed" property cards for a client from the STORED
// listings in the Hub (fub_activity). No FUB call — safe for bulk sends. Returns
// '' when the client has no cached listings.
// Render cards from normalized rows: [{ mls, street, city, state, zip, price }]
function cardHtmlFromRows(rows, max = 5) {
  const seen = new Set(); const cards = []
  const usd = (v) => { const n = Number(v); return isFinite(n) && n > 0 ? '$' + n.toLocaleString() : '' }
  for (const v of rows) {
    if (!v.mls || seen.has(v.mls)) continue
    seen.add(v.mls)
    const slug = `${v.street || ''} ${v.city || ''} ${v.state || ''} ${v.zip || ''}`.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
    const url = `https://www.mattsmithteam.com/property-search/detail/352/${v.mls}/${slug}/`
    const photo = `https://cdn.listingphotos.sierrastatic.com/large/352/352_${v.mls}_01.jpg`
    const addr = `${v.street || ''} ${v.city || ''}, ${v.state || ''} ${v.zip || ''}`.replace(/\s+/g, ' ').replace(/\s,/g, ',').trim()
    const price = usd(v.price)
    cards.push(`<table cellpadding="0" cellspacing="0" style="width:100%;max-width:560px;margin:0 0 14px;border:1px solid #e2e8f0;border-radius:8px;"><tr>
<td valign="top" style="padding:12px;width:174px;"><a href="${url}"><img src="${photo}" alt="${addr}" width="150" style="width:150px;height:auto;border-radius:6px;display:block;border:0;"/></a></td>
<td valign="top" style="padding:12px 12px 12px 0;font-family:Arial,Helvetica,sans-serif;">
<a href="${url}" style="color:#2563eb;font-weight:bold;font-size:15px;text-decoration:none;">${addr} | MLS ${v.mls}</a>
${price ? `<div style="color:#334155;font-size:13px;margin-top:6px;">${price}</div>` : ''}
<div style="color:#475569;font-size:13px;margin-top:6px;">Home for sale at ${addr}, with MLS ${v.mls}.</div>
</td></tr></table>`)
    if (cards.length >= max) break
  }
  return cards.join('\n')
}

// Cards from the Hub's STORED listings (fub_activity) — no FUB call.
export function buildPropertyCards(clientId, max = 5) {
  const rows = db.all("SELECT prop_mls, prop_street, prop_city, prop_state, prop_zip, prop_price FROM fub_activity WHERE client_id = ? AND prop_mls IS NOT NULL AND prop_mls != '' ORDER BY occurred_at DESC, id DESC", [clientId])
  return cardHtmlFromRows(rows.map(v => ({ mls: v.prop_mls, street: v.prop_street, city: v.prop_city, state: v.prop_state, zip: v.prop_zip, price: v.prop_price })), max)
}

// Cards from a LIVE FUB pull (real-time). Warms the cache with what it fetches,
// and falls back to the stored cache if FUB errors / rate-limits / returns nothing.
export async function buildPropertyCardsLive(client, max = 5) {
  if (!client?.fub_person_id || !fubConfigured()) return buildPropertyCards(client?.id, max)
  try {
    // One layer of retries only: fubGet already retries a 429 itself; 10 s cap overall.
    const data = await fubGet('/events', { personId: client.fub_person_id, limit: 100, sort: '-created' }, { deadlineMs: 10_000 })
    const seen = new Set(); const rows = []
    for (const e of (data?.events || [])) {
      const p = e.property
      if (!p || !p.mlsNumber || p.forRent || seen.has(p.mlsNumber)) continue
      seen.add(p.mlsNumber)
      rows.push({ mls: p.mlsNumber, street: p.street, city: p.city, state: p.state, zip: p.code, price: p.price, occurred: e.occurred || e.created, eventId: e.id })
      if (rows.length >= max) break
    }
    if (!rows.length) return buildPropertyCards(client.id, max)
    // Warm the cache with the freshly-fetched views (dedup by event id).
    try {
      db.beginBulk?.()
      for (const r of rows) {
        if (!db.get('SELECT id FROM fub_activity WHERE fub_event_id = ?', [r.eventId])) {
          db.run("INSERT INTO fub_activity (fub_event_id, client_id, fub_person_id, type, prop_street, prop_city, prop_state, prop_zip, prop_mls, prop_price, occurred_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            [r.eventId, client.id, client.fub_person_id, 'Viewed Property', r.street || null, r.city || null, r.state || null, r.zip || null, r.mls || null, (r.price != null ? String(r.price) : null), r.occurred])
        }
      }
    } finally { db.endBulk?.() }
    return cardHtmlFromRows(rows, max)
  } catch { return buildPropertyCards(client.id, max) }
}

const fmtMoney = (v) => v ? '$' + Number(v).toLocaleString() : ''
function priceRangeStr(min, max) {
  if (min && max) return `${fmtMoney(min)} to ${fmtMoney(max)}`
  if (max) return `up to ${fmtMoney(max)}`
  if (min) return `${fmtMoney(min)}+`
  return ''
}
// Primary "city of interest" from the FUB viewed-cities list (first = top), else city.
const primaryCity = (client) => (String(client.fub_viewed_cities || '').split(',').map(s => s.trim()).filter(Boolean)[0]) || client.city || ''
// City of the LAST property they viewed in FUB (last_fub_activity_detail is
// "street, city"), which is the freshest interest signal. Falls back to the
// top viewed city, then their own city.
function lastViewedCity(client) {
  const d = String(client.last_fub_activity_detail || '').trim()
  if (d) {
    const parts = d.split(',').map(s => s.trim()).filter(Boolean)
    const last = parts[parts.length - 1]
    if (last && !/\d/.test(last) && last.length <= 40) return last
  }
  return ''
}
// Clean the FUB viewed-cities list into a short, natural phrase: drop street-ish
// noise ("… Road/St/Ave …") and duplicates, keep the top 3, join with "and".
const STREETISH = /\b(road|rd|st|street|ave|avenue|dr|drive|lane|ln|ct|court|blvd|way|cir|circle|pl|place|ter|terrace|hwy|highway|pkwy)\b/i
function listingInterestStr(raw, fallback) {
  const seen = new Set()
  const cities = String(raw || '').split(',').map(s => s.trim())
    .filter(s => s && !/\d/.test(s) && !STREETISH.test(s))
    .filter(s => { const k = s.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true })
    .slice(0, 3)
  if (!cities.length) return fallback || ''
  if (cities.length === 1) return cities[0]
  if (cities.length === 2) return `${cities[0]} and ${cities[1]}`
  return `${cities.slice(0, -1).join(', ')}, and ${cities[cities.length - 1]}`
}

// FUB price point: ONLY the reliable stored FUB value (their budget, recovered by
// the register/price pull). No noisy fallback — averaging recently-viewed listings
// produced outliers (one luxury/commercial view skewing a lead to $2.75M), so when
// we have no real FUB price we show NOTHING rather than a made-up number.
function fubPricePoint(client) {
  return (client && client.fub_price_point) ? String(client.fub_price_point).trim() : ''
}
// Suppress the Sierra saved-search band when it is the shared default so we never
// state a budget the lead never actually chose.
function searchPriceRange(client) {
  const min = Number(client.search_price_min) || 0, max = Number(client.search_price_max) || 0
  if (min === 200000 && max === 600000) return ''   // the ~99% default — not real
  return priceRangeStr(client.search_price_min, client.search_price_max)
}

// Past-client value tools — the team's home-value site, same for everyone.
// Rendered as a hyperlink so the raw URL never shows in the email body.
// ── Address / city that are safe to put in a sentence ─────────────────────────────
// A merge field for an address is not like one for a name: it can land in a SUBJECT
// LINE, where a bad record reads as nonsense rather than as a blank. An audit of the
// 23,674 mailable records on 2026-09-28 found ~126 addresses and ~106 cities that could
// not be repaired by any transform — PO boxes, "None", a bare house number, a street
// sitting in the city column. Those cannot be fixed in the data, so they are handled
// here instead: anything that does not read like a street line degrades to "your home",
// and anything that does not read like a town degrades to "your area". The copy is
// written so both read naturally, so the email still works rather than being skipped.
//
// This also repairs on the fly: a record that still has the city, state and zip jammed
// into the street field is trimmed back to the street before it is used, so a row that
// arrives dirty tomorrow does not need the cleanup run again.
const ADDR_PLACEHOLDER = /^(n\/?a|none|unknown|tbd|test|null|no address|address|\.|-+)$/i
const ADDR_PO_BOX = /\b(p\.?\s*o\.?\s*box|post office box|pobox)\b/i
const AREA_TOWNS = ['Cedar Rapids', 'Marion', 'Hiawatha', 'Robins', 'Fairfax', 'Ely', 'Solon',
  'Swisher', 'Shueyville', 'Walford', 'Atkins', 'Center Point', 'Center Pt', 'Central City',
  'Alburnett', 'Springville', 'Mount Vernon', 'Mt Vernon', 'Lisbon', 'Palo', 'Toddville',
  'Coggon', 'Prairieburg', 'Troy Mills', 'Walker', 'Vinton', 'Blairstown', 'North Liberty',
  'Iowa City', 'Coralville', 'Tiffin', 'Anamosa', 'Independence', 'Monticello', 'Urbana',
  'Norway', 'Van Horne', 'Newhall', 'Watkins', 'Keystone', 'Belle Plaine', 'Amana']
// A jammed "…, Marion, IA 52302" tail, trimmed back to the street. The tail has to be
// MARKED as one -- by a zip, by the state, or by a comma sitting right before the town --
// because plenty of streets are named after towns. Without that, "5328 N. Alburnett Rd."
// came back as "5328 N": the town matched, and under /i the "Rd" filled the state slot.
const TOWNS_ALT = AREA_TOWNS.map(t => t.replace(/ /g, '\\s+')).join('|')
const TOWN_TAIL = new RegExp('(?:' + [
  // ", Marion" / ", Marion IA" / ", Marion, IA 52302"
  ',\\s*(?:' + TOWNS_ALT + ')\\b[\\s,]*(?:IA|Iowa)?\\.?\\s*,?\\s*(?:\\d{5}(?:-\\d{4})?)?',
  // " Marion IA 52302" / " Marion 52302" -- a zip is proof enough on its own
  '[,\\s]+(?:' + TOWNS_ALT + ')\\b[\\s,]*(?:IA|Iowa)?\\.?\\s*,?\\s*\\d{5}(?:-\\d{4})?',
  // " Walford, Iowa" -- the state, spelled out or abbreviated, with no zip
  '[,\\s]+(?:' + TOWNS_ALT + ')\\b[\\s,]*(?:IA|Iowa)\\b\\.?',
].join('|') + ')\\s*$', 'i')
const STATE_ZIP_TAIL = /[,\s]+(?:[A-Z]{2}|Iowa)\.?\s*,?\s*\d{5}(?:-\d{4})?\s*$/i
const ZIP_TAIL = /[,\s]+\d{5}(?:-\d{4})?\s*$/

// An imported ALL-CAPS value would SHOUT from a subject line ("What could 1117 DEER RUN
// DRIVE NORTHEAST be worth today?"), which reads as spam and is exactly the tone this
// campaign is trying not to strike. 3,441 addresses and 3,841 cities in the file are like
// this. Only fully-uppercase values are touched; anything already mixed case is left
// exactly as the team typed it.
function tidyCase(raw) {
  // A quadrant is not a word, so it is uppercased whatever the rest of the value looks
  // like. "3025 Towne House Dr Ne" was already mixed case, so the pass below skipped it
  // and it reached a subject line reading "Dr Ne".
  const orig = String(raw == null ? '' : raw)
  const letters = orig.replace(/[^A-Za-z]/g, '')
  // Applied whatever the case of the rest of the value, for the same reason as the
  // quadrant: "Mcgowan" and "Unit#310" are wrong in any casing, not just in capitals.
  const s = orig
    .replace(/\b(ne|nw|se|sw)\b/gi, m => m.toUpperCase())
    .replace(/\bMc([a-z])/g, (_, c) => 'Mc' + c.toUpperCase())
    .replace(/\bO'([a-z])/g, (_, c) => "O'" + c.toUpperCase())
    .replace(/\b(Unit|Apt|Ste|Suite|Lot|Bldg)#\s*/gi, (_, w) => w + ' ')
    .replace(/\b([NSEW])\.(?=\s)/g, '$1')            // "5328 N. Alburnett Rd" -> "N Alburnett"
  // Only touch a value that is ENTIRELY uppercase; anything already mixed case was typed
  // that way by a person and is left exactly as it is.
  if (letters.length < 4 || letters !== letters.toUpperCase()) return s
  return s.toLowerCase()
    .replace(/\b[a-z]/g, m => m.toUpperCase())                  // first letter of each word
    .replace(/\bMc([a-z])/g, (_, c) => 'Mc' + c.toUpperCase())  // Mcgowan -> McGowan
    .replace(/\bO'([a-z])/g, (_, c) => "O'" + c.toUpperCase())  // O'brien -> O'Brien
    .replace(/\b(Ne|Nw|Se|Sw)\b/g, m => m.toUpperCase())        // quadrants stay capitals
    .replace(/\b(Ii|Iii|Iv)\b/g, m => m.toUpperCase())
}

export function usableStreet(raw) {
  let a = String(raw == null ? '' : raw).replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (!a || ADDR_PLACEHOLDER.test(a) || ADDR_PO_BOX.test(a) || /@/.test(a)) return ''
  // trim a jammed "…, Marion, IA 52302" tail back to the street line
  let t = a.replace(TOWN_TAIL, '')
  if (t === a) t = a.replace(STATE_ZIP_TAIL, '')
  if (t === a) t = a.replace(ZIP_TAIL, '')
  a = t.replace(/[\s,.;:]+$/, '').trim()
  // a street line starts with a number and has a name after it
  if (!/^\d/.test(a) || a.length < 6) return ''
  if (a.split(/\s+/).filter(Boolean).length < 2) return ''
  return tidyCase(a)
}

export function usableCity(raw) {
  let c = String(raw == null ? '' : raw).replace(/[\r\n]+/g, ' ').trim()
  if (!c) return ''
  // a saved-search area list landed in the city column: their own town is the first entry
  if (c.includes('|')) c = c.split('|').map(s => s.trim()).filter(Boolean)[0] || ''
  c = c.replace(/,\s*(?:IA|Iowa|[A-Z]{2})\.?\s*$/i, '').replace(/^[\s,]+|[\s,.;:]+$/g, '').trim()
  if (!c || /^\d/.test(c)) return ''                      // "500 1st" is a street, not a town
  if (/^(ia|iowa|usa|us|linn|n\/?a|none|unknown)$/i.test(c)) return ''
  // 782 imported rows have the street's quadrant sitting alone in the city column
  // ("600 Nilsen Rd" / "Ne"). That is the address split at the wrong point, not a town,
  // and rendering it would greet someone as living in "Ne".
  if (/^(ne|nw|se|sw)$/i.test(c)) return ''
  // 861 more had the street SUFFIX there instead ("301 N Gill" with city "St"), which
  // would have read as living in "St". Only street-type words are listed: Center, Point,
  // Grove and Springs are left out because they are real town names around here.
  if (/^(st|street|ave|avenue|av|rd|road|dr|drive|ln|lane|ct|court|blvd|boulevard|cir|circle|pl|place|trl|trail|ter|terrace|way|pkwy|parkway|hwy|highway|xing|crossing|sq|square|path|walk|bnd|bend|cv|cove|trce|trace|plz|plaza|aly|alley|knl|knoll|mnr|manor|holw|hollow|byp|bypass|spur|rte|route|loop|crst|crest|rdg|ridge|vw|view|gln|glen|hts|heights|cres|crescent|quadrant)\.?$/i.test(c)) return ''
  return tidyCase(c)
}

// ── Is that actually a name? ───────────────────────────────────────────────────────
// {{first_name}} fell back to "there" only when the column was EMPTY, so a column
// holding an email address merged verbatim: "Hi Drewglenn04@hotmail.com,". 1,136
// records in the file hold an email there, 65 hold a placeholder like "None" or
// "Unknown", and some hold mojibake from a bad import. None of them is a name, so all
// of them degrade to "there" the same way an empty column already did.
const NAME_PLACEHOLDER = /^(n\/?a|none|unknown|test|testing|null|nil|no\s*name|noname|owner|home\s*owner|homeowner|resident|current\s*resident|occupant|buyer|seller|lead|client|customer|friend|guest|user|admin|info|sir|madam|first|firstname|lname|fname|xxx+|asdf+|qwerty|\.|-+)$/i
// Deliberately short: only what would be humiliating to send, not a general filter.
const NAME_ABUSE = /\b(fuck|shit|cunt|bitch|dick|penis|asshole)\b/i
function decodeNameEntities(s) {
  return s.replace(/&amp;/gi, '&').replace(/&#0?39;|&apos;/gi, "'").replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&nbsp;/gi, ' ')
}
// Title-case a name that is entirely one case, and fix the capitals inside Mc/Mac/O'
// names whatever the surrounding case. Anything a person shaped deliberately
// ("ShaLynn", "DeWitt", "van Dyke") is left exactly as it is.
export function tidyName(raw) {
  let s = decodeNameEntities(String(raw == null ? '' : raw))
    .replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  const letters = s.replace(/[^A-Za-z]/g, '')
  if (letters.length >= 2 && (letters === letters.toUpperCase() || letters === letters.toLowerCase())) {
    s = s.toLowerCase().replace(/\b[a-z]/g, m => m.toUpperCase())
  }
  // A couple reads "Dave and Liz", never "Dave And Liz". Only the standalone word is
  // touched, so Andrea, Andy and Alexander are untouched.
  s = s.replace(/(?<=\S\s)And(?=\s\S)/g, 'and')
  return s.replace(/\bMc([a-z])/g, (_, c) => 'Mc' + c.toUpperCase())
    .replace(/\bO'([a-z])/g, (_, c) => "O'" + c.toUpperCase())
}

// A place name (city or street address) arrives SHOUTING from the same places a person's
// name does: a CSV import, or Sierra's own copy. Same rule as tidyName — re-case only a
// value that is entirely one case, so anything typed deliberately survives untouched.
// Directionals stay NE/SW, ordinals stay 1st/2nd, state abbreviations stay IA.
// smartParseAddress (routes/clients.js) and the Sierra sync both case through here, so
// a street typed into the Hub and the same street arriving from Sierra end up alike.
function placeWord(w) {
  if (/^(NE|NW|SE|SW|N|S|E|W)$/i.test(w)) return w.toUpperCase()
  // State abbreviations stay ALL CAPS (IA, never Ia). Only unambiguous ones —
  // never tokens that double as English words (in, or, me, ok, hi...).
  if (/^(IA|IL|MN|MO|SD|WI|KS|TX|FL|AZ|CO|IA\.)$/i.test(w.replace(/,$/, ''))) return w.toUpperCase()
  if (/^\d+(ST|ND|RD|TH)$/i.test(w)) return w.toLowerCase()
  if (/^\d/.test(w)) return w // "52402", "123A", "18th" untouched
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
}
export function tidyPlace(raw) {
  const s = String(raw == null ? '' : raw).trim().replace(/\s+/g, ' ')
  if (!s) return raw
  if (s !== s.toUpperCase() && s !== s.toLowerCase()) return s
  return s.split(' ').map(placeWord).join(' ')
}

export function usableFirstName(raw) {
  let n = decodeNameEntities(String(raw == null ? '' : raw))
    .replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (!n) return ''
  if (/@|https?:|www\./i.test(n)) return ''          // an email address is not a name
  if (!/[A-Za-z]/.test(n)) return ''                  // digits or punctuation only
  if (NAME_PLACEHOLDER.test(n)) return ''
  if (NAME_ABUSE.test(n)) return ''
  if (/\u00c3[\u00a0-\u00bf]|\u00e2\u0080/.test(n)) return ''   // mojibake from a bad import
  // A middle initial is dropped ("Katie T" -> "Katie"), but a name that IS initials is
  // kept whole ("B J Seaton" goes by B J, and "B" alone would be wrong).
  const parts = n.split(' ')
  if (parts.length > 1 && parts[0].replace(/[^A-Za-z]/g, '').length > 1 &&
      /^[A-Za-z]\.?$/.test(parts[parts.length - 1])) n = parts.slice(0, -1).join(' ')
  return tidyName(n)
}

// ── Which sends are marketing, and so need an unsubscribe ─────────────────────────
// Every automated send carries a category, but only some of them are marketing. These
// are the bulk ones: drip campaigns (drip_<id>), automation emails (auto_<id>), and the
// bulk composer (campaign_/bulk_). Everything else that carries a category —
// password_reset, appointment, inbox_notify, inbox_compose, ai_handoff, fb_lead_alert —
// is transactional, internal, or a message one person wrote to one person, and must not
// gain an opt-out footer.
const BULK_CATEGORY = /^(drip|drip_test|auto|campaign|camp|bulk)_/i
// Marketing sends whose name does not fit the <prefix>_<id> convention, so the regex above
// would miss them. home_value_followup is the auto-response to a home value form
// submission: it answers something the person asked for, but it also invites further
// contact ("Someone from the Matt Smith Team may reach out"), which is what makes it
// marketing rather than purely transactional. It went out to a real lead on 2026-09-29
// with no opt-out at all, which is the failure this list prevents.
const BULK_CATEGORY_NAMES = new Set(['home_value_followup'])
export function isBulkCategory(category) {
  if (!category) return false
  const c = String(category)
  return BULK_CATEGORY.test(c) || BULK_CATEGORY_NAMES.has(c.toLowerCase())
}

// ── Which sends carry the unsubscribe link: ALL of them, with two exceptions ───────────
// Matt, 2026-12-14: "the unsubscribe should always be on all emails regardless if it's sent
// as bulk, drip or single email". This replaced the marketing-only rule above as the gate.
//
// The two exceptions exist because SendGrid's unsubscribe is ACCOUNT-WIDE (Global
// Unsubscribes): whoever clicks it stops receiving EVERY later Hub email, of any kind.
//   1. A password reset: an opt-out there could lock a team member out of the Hub.
//   2. Mail addressed only to the team (lead alerts, task reminders, digests, backups):
//      one click would silently cut that person off from all of their alerts.
//   3. Deal coordination: transaction and pre-listing emails to lenders, title companies,
//      closers and the clients in the deal. One click there and SendGrid silently drops
//      every later email about the closing, and nobody finds out until something is missed.
//      These also keep the team on the visible CC, so a reply-all still reaches them.
// Everyone else gets it: leads, clients, lenders, title companies, other agents.
// Team members copied on a lead's email get their own copy without it (see sendViaSendGrid).
const NO_UNSUBSCRIBE_CATEGORIES = new Set(['password_reset', 'transaction', 'prelisting'])
const TEAM_ADDRESSES = ['johnwithmattsmithteam@gmail.com', 'mattsmithremax@gmail.com', 'matt@mattsmithteam.com']
function teamAddressSet() {
  const s = new Set(TEAM_ADDRESSES)
  const addAll = (v) => { for (const e of String(v || '').split(/[,;\s]+/)) if (e.includes('@')) s.add(e.trim().toLowerCase()) }
  try { for (const u of db.all('SELECT email FROM users')) addAll(u.email) } catch {}
  // Every address the Hub is configured to send the team's own mail to, so a changed
  // setting cannot turn an internal alert into "lead" mail with an unsubscribe on it.
  try { addAll(db.getSetting('personal_email_bcc', '')); addAll(db.getSetting('inbox_notify_email', '')) } catch {}
  for (const [k, v] of Object.entries(process.env)) {
    if (k === 'BACKUP_RECIPIENTS' || k === 'TEAM_CLOSING_INVITE_RECIPIENTS' || k.startsWith('TASK_REMINDER_')) addAll(v)
  }
  return s
}
export function needsUnsubscribe(category, toEmails) {
  if (NO_UNSUBSCRIBE_CATEGORIES.has(String(category || '').toLowerCase())) return false
  const to = (toEmails || []).map(e => String(e).trim().toLowerCase()).filter(Boolean)
  if (!to.length) return false
  const team = teamAddressSet()
  return to.some(e => !team.has(e))
}

// The line on top of a team member's own copy, so it is clear who the email actually went to.
const escHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
function teamCopyBanner(to, cc) {
  const who = to.join(', ') + (cc.length ? ` (cc ${cc.join(', ')})` : '')
  return {
    html: '<div style="font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#5f6368;background:#f1f3f4;padding:8px 12px;margin:0 0 16px;border-radius:4px;">'
      + `Team copy. This email was sent to ${escHtml(who)}. Opens and clicks on this copy are not tracked.</div>`,
    text: `Team copy. This email was sent to ${who}. Opens and clicks on this copy are not tracked.\n\n`,
  }
}

// ── Logo: delivered WITH the email, not fetched when it opens ─────────────────────
// A hosted <img> is only requested when the reader opens the message, so the logo pops
// in a second or two late (John, 2026-09-28). An inline (cid:) image rides along in the
// message itself, so it is already there the moment the email renders.
//
// Templates still store the hosted URL, which keeps the Hub's own template preview
// working. The swap happens at send time: if the outgoing HTML references the logo, the
// URL is rewritten to a cid: and the file attached inline. email-logo.jpg is the same
// artwork at 2x its display size — 14KB against the 44KB original, which was 800px wide
// to fill a 210px slot.
const EMAIL_LOGO_URLS = [
  'https://realestate-hub-1rzu.onrender.com/logo.jpg',
  'https://realestate-hub-1rzu.onrender.com/email-logo.jpg',
]
const EMAIL_LOGO_CID = 'msteamlogo'
const EMAIL_LOGO_FILE = new URL('../../public/email-logo.jpg', import.meta.url)
let _logoB64 = null
function inlineLogo(html) {
  if (!html || !EMAIL_LOGO_URLS.some(u => html.includes(u))) return { html, attachment: null }
  try {
    if (_logoB64 === null) _logoB64 = fsSync.readFileSync(EMAIL_LOGO_FILE).toString('base64')
  } catch { return { html, attachment: null } }   // file missing: leave the hosted URL alone
  let out = html
  for (const u of EMAIL_LOGO_URLS) out = out.split(u).join(`cid:${EMAIL_LOGO_CID}`)
  return {
    html: out,
    attachment: { content: _logoB64, type: 'image/jpeg', filename: 'matt-smith-team.jpg',
      disposition: 'inline', content_id: EMAIL_LOGO_CID },
  }
}

// The home value tool, in ONE place because 73 templates resolve through it.
// Moved 2026-10-28 off the Sierra seller site onto the native 9-screen questionnaire
// on our own domain. The old framed page /sellers/home-value/ was already returning
// 404 by then, so template 384's hard-coded CTA was dead; every other template uses
// one of the tokens below and followed this line.
const VALUE_TOOL_URL = 'https://www.mattsmithteam.com/home-value/'
const valueLink = (text) => `<a href="${VALUE_TOOL_URL}" style="color:#2563eb;font-weight:600;">${text}</a>`
// Iowa-accurate seasonal maintenance blurb, chosen by the CURRENT month so the
// "seasonal" email is always right for the season it actually sends in.
function seasonalMaintenance() {
  const m = new Date().getMonth() // 0=Jan
  const season = (m === 11 || m <= 1) ? 'winter' : m <= 4 ? 'spring' : m <= 7 ? 'summer' : 'fall'
  const V = {
    winter: ['I was out knocking icicles off my own eaves this weekend, muttering, and thought of you somewhere mid-mutter.', 'Every winter I run the same quick check around my place: gutters and downspouts clear so the melt has somewhere to go, an eye on the attic for ice dams, a fresh furnace filter, and the pipes on exterior walls kept warm on the coldest nights. Five minutes on a cold day has saved me a flooded basement more than once.'],
    spring: ['I spent Saturday morning walking my property looking for what winter left behind, muttering, and thought of you somewhere mid-mutter.', 'Every spring I do the same ten-minute walk around my place: gutters cleared of the last of fall, the roof scanned for shingles the wind loosened, the foundation and driveway checked for fresh cracks, and the AC given a once-over before the first hot week. Ten minutes in April has saved me a small fortune come July.'],
    summer: ['I spent Saturday morning working through my own list, muttering, and thought of you somewhere mid-mutter.', 'Every summer I do the same quick walk around my place: the AC coils cleared and running clean, the dryer vent cleaned out, the deck and exterior wood checked before another Iowa winter, and an eye out for the little water spots that turn into big ones. A few minutes in July has saved me a real headache more than once.'],
    fall: ['I spent Saturday morning on my own gutters, muttering, and thought of you somewhere mid-mutter.', 'Every fall I do the same ten-minute walk around my place: gutters cleared, hose bibs shut off before the first hard freeze, the furnace filter swapped, and the driveway cracks sealed before the cold finds them. Ten minutes in October has saved me a thousand dollars in February more than once.'],
  }
  return V[season].map(p => `<p>${p}</p>`).join('\n')
}

// Whole years since this client's most recent closing — the "Vintage" past-client
// track ({{years_in_home}}). Reads the latest closing_date off their transactions.
// Falls back to "several" so Email 12 ("...years ago I handed you the keys") always
// reads naturally even when we have no exact closing date on file.
function yearsInHome(client) {
  if (!client || !client.id) return 'several'
  try {
    const tx = db.get(`SELECT closing_date FROM transactions
      WHERE client_id = ? AND closing_date IS NOT NULL AND closing_date != ''
      ORDER BY closing_date DESC LIMIT 1`, [client.id])
    if (tx && tx.closing_date) {
      const then = new Date(tx.closing_date)
      if (!isNaN(then.getTime())) {
        const yrs = Math.floor((Date.now() - then.getTime()) / (365.25 * 86400000))
        if (yrs >= 1) return String(yrs)
      }
    }
  } catch {}
  return 'several'
}

// Calendar-month opening line for the monthly past-client emails. Picks by the
// CURRENT month (Chicago), so whichever monthly touch fires, its intro always
// matches the real month — and consecutive monthly sends never repeat the line.
// Cedar Rapids / Eastern Iowa flavored, per Matt's rotation.
function monthlyIntro() {
  const m = Number(new Intl.DateTimeFormat('en-US', { month: 'numeric', timeZone: 'America/Chicago' }).format(new Date())) // 1..12
  const LINES = {
    1: 'A new year always brings a little fresh energy with it.',
    2: "Somehow we're already a month into the new year.",
    3: "You can finally start to feel that spring isn't too far away.",
    4: 'Spring is finally starting to show up around Cedar Rapids.',
    5: 'This is one of my favorite times of year around Eastern Iowa.',
    6: "Summer has officially arrived, and there's plenty happening around town.",
    7: "There's something about July that makes everything feel a little more relaxed.",
    8: "August has a way of reminding us summer doesn't stick around forever.",
    9: 'You can definitely start to feel the seasons changing.',
    10: 'Fall around Eastern Iowa is tough to beat.',
    11: 'This time of year always seems to bring life back to the things that matter most.',
    12: "Hard to believe we're already wrapping up another year.",
  }
  return LINES[m] || ''
}

function timeGreeting() {
  const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Chicago', hour: 'numeric', hour12: false }).format(new Date())) % 24
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'
}

// Rotating intro (John, 2026-09-21): Hi -> Hello -> time-of-day, the same rotation
// the FB text opener bank uses, resolved at send time. The counter advances only
// when a template actually contains {{intro}} (replace() calls this per match).
function nextIntroGreeting() {
  let i = 0
  try { i = Number(db.getSetting('email_intro_rot', '0')) || 0; db.setSetting('email_intro_rot', String((i + 1) % 3)) } catch {}
  return i === 1 ? 'Hello' : i === 2 ? timeGreeting() : 'Hi'
}

export function fillTemplate(text, client) {
  if (!text) return ''
  // Lender: client records rarely carry it, so fall back to the lender on this
  // client's most recent transaction (populated once they're under contract).
  let lenderName = client.lender_name || ''
  let lenderCompany = client.lender_company || ''
  if ((!lenderName || !lenderCompany) && client.id) {
    try {
      const tx = db.get(`SELECT lender_name, lender_company FROM transactions
        WHERE client_id = ? AND (lender_name IS NOT NULL OR lender_company IS NOT NULL)
        ORDER BY updated_at DESC LIMIT 1`, [client.id])
      if (tx) { lenderName = lenderName || tx.lender_name || ''; lenderCompany = lenderCompany || tx.lender_company || '' }
    } catch {}
  }
  return text
    // Time-of-day greeting resolved at send time, Central clock (drip windows can
    // run into the afternoon, so this can never be hardcoded in a template).
    .replace(/\{\{time_greeting\}\}/g, timeGreeting())
    .replace(/\{\{intro\}\}/g, () => nextIntroGreeting())
    .replace(/\{\{first_name\}\}/g, usableFirstName(client.first_name) || 'there')
    .replace(/\{\{last_name\}\}/g, tidyName(client.last_name))
    .replace(/\{\{full_name\}\}/g, `${usableFirstName(client.first_name)} ${tidyName(client.last_name)}`.trim() || 'there')
    .replace(/\{\{email\}\}/g, client.email || '')
    .replace(/\{\{phone\}\}/g, client.phone || '')
    // Address and city go through usableStreet/usableCity rather than straight out of the
    // record: a stored value that is not a street line would otherwise land verbatim in a
    // subject line. See the note above those functions.
    .replace(/\{\{address\}\}/g, usableStreet(client.address) || 'your home')
    // Alias so homeowner copy can say "street_address" and read as what it is.
    .replace(/\{\{street_address\}\}/g, usableStreet(client.address) || 'your home')
    .replace(/\{\{city\}\}/g, usableCity(client.city) || 'Cedar Rapids')
    // {{city}} falls back to Cedar Rapids, which is a claim about where someone lives.
    // Homeowner nurture goes to people whose city we may not know, so this variant
    // degrades to "your area" instead of asserting a town (Home Value Weekly, 2026-09-28).
    .replace(/\{\{city_or_area\}\}/g, usableCity(client.city) || 'your area')
    .replace(/\{\{state\}\}/g, client.state || '')
    .replace(/\{\{zip\}\}/g, client.zip || '')
    .replace(/\{\{city_of_interest\}\}/g, lastViewedCity(client) || primaryCity(client))
    .replace(/\{\{listing_interest\}\}/g, listingInterestStr(client.fub_viewed_cities, primaryCity(client)))
    .replace(/\{\{last_viewed_address\}\}/g, client.last_fub_activity_detail || '')
    .replace(/\{\{search_price_range\}\}/g, searchPriceRange(client))
    .replace(/\{\{price_point\}\}/g, fubPricePoint(client))
    // Self-framing price range clause: reads naturally when present, vanishes when
    // the lead has no FUB price (so a sentence using it works for everyone).
    // {{price_clause}} kept as an alias for anything built before the rename.
    .replace(/\{\{price_range\}\}/g, fubPricePoint(client) ? ` in the ${fubPricePoint(client)} range` : '')
    .replace(/\{\{price_clause\}\}/g, fubPricePoint(client) ? ` in the ${fubPricePoint(client)} range` : '')
    .replace(/\{\{lender_name\}\}/g, lenderName)
    .replace(/\{\{lender_company\}\}/g, lenderCompany)
    // Past-client value tools: hyperlinked text, never the raw URL.
    .replace(/\{\{home_value_link\}\}/g, valueLink('Get your home value here'))
    .replace(/\{\{cma_request_link\}\}/g, valueLink('Request your full home analysis here'))
    // The bare URL, for designed emails that put the value tool behind their own
    // button and need the href rather than a pre-worded sentence.
    .replace(/\{\{home_value_url\}\}/g, VALUE_TOOL_URL)
    // Season-accurate maintenance blurb, picked by the current month.
    .replace(/\{\{seasonal_maintenance\}\}/g, seasonalMaintenance())
    // Whole years since closing — for the Vintage (3+ year) past-client track.
    .replace(/\{\{years_in_home\}\}/g, yearsInHome(client))
    // Calendar-month opening line for the monthly past-client emails.
    .replace(/\{\{monthly_intro\}\}/g, monthlyIntro())
    .replace(/\{\{agent\}\}/g, client.agent_assigned || 'Matt Smith')
    .replace(/\{\{greeting\}\}/g, currentGreeting())
    // Just the word (morning/afternoon/evening) so a template can write "Good {{time_of_day}}".
    .replace(/\{\{time_of_day\}\}/g, currentGreeting().toLowerCase())
    .replace(/\{\{signature\}\}/g, savedSignatureHtml())
}

// Placeholder / known-bad email domains we must never send to. Sierra assigns
// leads with no real email an address at @notvalidemail.com — sending there
// bounces and hurts sender reputation, so every send path is gated on this.
const BLOCKED_EMAIL_DOMAINS = ['@notvalidemail.com']
export function isBlockedEmail(email) {
  const e = String(email || '').toLowerCase().trim()
  if (!e) return true
  return BLOCKED_EMAIL_DOMAINS.some(d => e.endsWith(d))
}

// ---- Emailability guard --------------------------------------------------
// The team's decision (2026-08-12): an "opt-out" should TAG a contact, not hard
// block them, because in Sierra a property-alert unsubscribe also flips the
// marketing-email opt-out — so many "opted out" leads never actually unsubscribed
// from us. We still HARD block the cases that genuinely must never be emailed:
//   - no address / blocked throwaway domain
//   - a spam complaint (ReportedAsSpam) — sending again wrecks deliverability
//   - a bad address (WrongAddress) — it just bounces
// SendGrid's own suppression list remains the backstop for true unsubscribes.
export function emailHardBlock(client) {
  if (!client || !client.email || !String(client.email).trim()) return 'no email'
  if (isBlockedEmail(client.email)) return 'blocked email domain'
  if (client.email_status === 'ReportedAsSpam') return 'reported as spam'
  if (client.email_status === 'WrongAddress') return 'wrong address'
  return null
}
// Which addresses a send goes to (John, 2026-12-08). Normally just the main email. With
// `all` (the "send to all of a lead's emails" option on Bulk Email and drips) it is the main
// email plus every alt_emails entry, once each, for couple profiles that hold both spouses'
// addresses. A bad-address verdict belongs to the main email only, so it drops that one
// address and not the spouse's. Unsubscribes and bounces are per address at SendGrid, which
// refuses a suppressed address on its own, so one spouse opting out does not stop the other.
export function recipientEmails(client, { all = false } = {}) {
  const usable = e => e && e.includes('@') && !isBlockedEmail(e) && !/notvalidemail/i.test(e)
  const main = String(client?.email || '').trim()
  const out = []
  const seen = new Set()
  const add = e => { const k = e.toLowerCase(); if (!seen.has(k) && usable(e)) { seen.add(k); out.push(e) } }
  if (client?.email_status !== 'WrongAddress') add(main)
  else seen.add(main.toLowerCase())
  if (all) for (const e of String(client?.alt_emails || '').split(/[,;\s]+/).map(s => s.trim()).filter(Boolean)) add(e)
  return out
}

// Soft, informational: which kind of opt-out is on file (for tagging), or null.
//   'email' = opted out of our marketing email (see server/email-optout.js)
//   'alert' = only unsubscribed from Sierra's listing alerts (still emailable)
export function emailOptOutTag(client) {
  if (!client) return null
  if (isMarketingBlocked(client)) return 'email'
  if (client.ealert_opt_out || isSierraOptOut(client)) return 'alert'
  return null
}

// Shared sender for sequence/drip/automation emails. Resolves a template if given,
// fills merge fields, injects live property cards where {{properties}} appears (or
// when include_properties is set), respects opt-outs, and tags a SendGrid category
// so the send shows up in Reporting. Returns a short status string.
// Record an outgoing client email in the Inbox (communications) so EVERY email
// we send a client, not just Inbox replies, shows up under Sent and threads with
// that client. Best-effort: never let logging break a send. Skips no-client /
// no-email sends (team notifications, digests, etc. pass no client).
export function logSentToInbox(client, subject, body, externalId, attachments = []) {
  try {
    if (!client || !client.id || !client.email) return
    const name = `${client.first_name || ''} ${client.last_name || ''}`.trim()
    const preview = String(body || '').replace(/<style[^>]*>[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
    // FILENAMES ONLY in media_url. The base64 went to SendGrid; storing it here is what
    // grew this table to 368MB.
    const att = Array.isArray(attachments) ? attachments : []
    db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, has_attachment, media_url, occurred_at)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['email', 'outgoing', client.id, name, FROM_EMAIL, client.email, subject || '', preview, body || '',
        externalId || `out_${Date.now()}_${client.id}_${Math.floor(Math.random() * 1e6)}`, `c${client.id}_email`, 'read',
        att.length ? 1 : 0,
        att.length ? JSON.stringify(att.map(a => ({ filename: a.filename, type: a.type }))) : null,
        new Date().toISOString()])
  } catch { /* logging must never break a send */ }
}

export async function sendSequenceEmail(client, cfg = {}, category = null) {
  // cfg.all_emails: also send to the lead's other addresses (drip option, John 2026-12-08).
  // Then a bad MAIN address no longer stops the send while a spouse's address still works.
  const to = recipientEmails(client, { all: !!cfg.all_emails })
  const hard = emailHardBlock(client)
  if (hard && !(cfg.all_emails && hard === 'wrong address' && to.length)) return { ok: false, reason: hard }
  if (!to.length) return { ok: false, reason: 'no usable email' }
  // Campaign-owned leads get no automated email. Checked HERE because this is the
  // shared sender behind every drip step, listing alert and sequence email, while the
  // manual composers in this file deliberately do not consult it. The category decides
  // what still gets through: an appointment confirmation is an answer, not a campaign.
  const owned = autoEmailSuppressedReason(client, category)
  if (owned) return { ok: false, reason: owned }
  // No marketing or campaign email on a holiday. A reply to something the lead just
  // did still goes: an appointment confirmation or a home value answer is not a
  // nurture queue. Mirrors the SMS rule in ai-followup/policy.js.
  if (isUsHoliday() && !isLeadInitiatedEmail(category)) return { ok: false, reason: 'US holiday - automated email paused' }
  // Dec 24, 25, 31 and Jan 1, 2. Stricter than a holiday: home_value_response is a 45-day
  // sequence rather than the instant answer, so it waits too (its module defers and retries).
  if (isEmailBlackoutDay() && (category === 'home_value_response' || !isLeadInitiatedEmail(category))) return { ok: false, reason: 'holiday pause - no automated emails today (Dec 24, 25, 31, Jan 1, 2; 2026 break Dec 24 - Jan 3)' }   // "holiday" is what marks it temporary to isTransientBlock
  // The team's Settings switch (send-switch.js): the same reach as the blackout days.
  if (automatedEmailsOff() && (category === 'home_value_response' || !isLeadInitiatedEmail(category))) return { ok: false, reason: EMAILS_OFF_REASON }
  // Opted-out contacts are allowed through (tagged), per team policy.
  let subject = cfg.subject, body = cfg.body
  if (cfg.template_id) {
    const t = db.get('SELECT subject, body FROM templates WHERE id = ?', [Number(cfg.template_id)])
    if (t) { subject = subject || t.subject; body = body || t.body }
  }
  if (!subject || !body) throw new Error('email step missing subject/body/template')
  subject = fillTemplate(subject, client)
  body = fillTemplate(body, client)
  if (cfg.include_properties || /\{\{properties\}\}/.test(body)) {
    let cards = ''
    try { cards = await buildPropertyCardsLive(client, Number(cfg.max) || 4) } catch {}
    body = /\{\{properties\}\}/.test(body) ? body.replace(/\{\{properties\}\}/g, cards) : (body + cards)
  }
  // Files the step sends WITH the email (FSBO Education guides, John 2026-12-14). Loaded before
  // the first send, so a missing guide throws here and nothing goes out without it.
  const files = cfg.attachments ? loadDripAttachments(cfg.attachments) : []
  const fileNames = files.length ? JSON.stringify(files.map(a => ({ filename: a.filename, type: a.type }))) : null
  // One email per address, each its own message, so each address gets its own unsubscribe
  // link and its own opens/clicks. The main email goes first and decides success: if it
  // fails the step fails as before; a failed extra address is logged and skipped.
  let sent = 0
  for (const [i, addr] of to.entries()) {
    let sgResp
    try { sgResp = await sendViaSendGrid(addr, `${client.first_name || ''} ${client.last_name || ''}`.trim(), subject, body, cfg.reply_to || null, [], files, [], category) }
    catch (e) { if (i === 0 && to.length === 1) throw e; console.error('[email] extra address failed', addr, e.message); continue }
    sent++
    const who = addr === client.email ? client : { ...client, email: addr }
    logSentToInbox(who, subject, body, category ? `${category}_${Date.now()}_${client.id}${i ? '_' + i : ''}` : null, files)
    // Engagement tracking: sequence/drip sends are the bulk of Hub email volume, and they used
    // to skip email_log entirely — no message id meant the Event Webhook could never attach
    // opens/clicks. Every send now gets a row with the SendGrid message id.
    try {
      db.run(`INSERT INTO email_log (client_id, to_email, from_email, from_name, subject, body, template, status, provider, provider_message_id, sent_by, attachments, has_attachment)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [client.id, addr, FROM_EMAIL, (db.getSetting && db.getSetting('email_from_name', '')) || FROM_NAME, subject, body, category || 'sequence', 'sent', 'sendgrid', sgResp?.messageId || null, 'drip', fileNames, files.length ? 1 : 0])
    } catch { /* logging must never break a send */ }
  }
  if (!sent) throw new Error('send failed for every address')
  return { ok: true, subject, sent_to: sent }
}

// Render a sequence/drip step exactly as sendSequenceEmail would build it, but
// WITHOUT sending — uses STORED property cards (no live FUB call), safe & instant
// for previews. Returns { subject, body }.
export function previewSequenceEmail(client, cfg = {}) {
  let subject = cfg.subject, body = cfg.body
  if (cfg.template_id) {
    const t = db.get('SELECT subject, body FROM templates WHERE id = ?', [Number(cfg.template_id)])
    if (t) { subject = subject || t.subject; body = body || t.body }
  }
  subject = fillTemplate(subject || '', client)
  body = fillTemplate(body || '', client)
  if (cfg.include_properties || /\{\{properties\}\}/.test(body)) {
    let cards = ''
    try { cards = buildPropertyCards(client.id, Number(cfg.max) || 4) } catch {}
    body = /\{\{properties\}\}/.test(body) ? body.replace(/\{\{properties\}\}/g, cards) : (body + cards)
  }
  return { subject, body }
}

// Preview a template filled with client data. Loads from the editable `templates`
// table (numeric id). Falls back to the built-in constant for any legacy string id.
router.get('/preview/:templateId/:clientId', (req, res) => {
  const idNum = Number(req.params.templateId)
  let tpl = idNum ? db.get('SELECT name, subject, body FROM templates WHERE id = ?', [idNum]) : null
  if (!tpl) tpl = TEMPLATES[req.params.templateId]
  if (!tpl) return res.status(404).json({ error: 'Template not found' })
  const client = db.get('SELECT * FROM clients WHERE id = ?', [Number(req.params.clientId)])
  if (!client) return res.status(404).json({ error: 'Client not found' })
  // SIGNATURE ON BY DEFAULT (John, 2026-10-14: Matt "shouldn't have to keep adding it").
  //
  // Only the composer calls this, and picking a template REPLACES the whole body — which
  // wiped the signature the blank composer had already put there. /send and the live
  // preview both append the signature when a body lacks one, so the composer was the one
  // place that showed Matt an unsigned draft, and he was typing it back in by hand.
  //
  // Same append and the same alreadySigned() guard as /send, so what he sees is what
  // sends, and a template carrying its own signature block still gets only one.
  let body = tpl.body
  if (!alreadySigned(body)) body += '<br><br>{{signature}}'
  res.json({
    subject: fillTemplate(tpl.subject, client),
    body: fillTemplate(body, client),
  })
})

// Extract YouTube video ID from a URL (returns null if not a YouTube URL)
function parseYoutubeId(url) {
  if (!url) return null
  const s = String(url).trim()
  let m = s.match(/youtu\.be\/([A-Za-z0-9_-]{6,15})/)
  if (m) return m[1]
  m = s.match(/[?&]v=([A-Za-z0-9_-]{6,15})/)
  if (m) return m[1]
  m = s.match(/youtube\.com\/(?:embed|shorts)\/([A-Za-z0-9_-]{6,15})/)
  if (m) return m[1]
  return null
}

// Build email-safe YouTube preview block (clickable thumbnail with play overlay)
function buildYoutubeEmbedHtml(url) {
  const id = parseYoutubeId(url)
  if (!id) return null
  const watchUrl = `https://www.youtube.com/watch?v=${id}`
  const thumb = `https://img.youtube.com/vi/${id}/hqdefault.jpg`
  return `<div style="margin:14px 0;text-align:center;"><a href="${watchUrl}" target="_blank" rel="noopener" style="display:inline-block;position:relative;text-decoration:none;max-width:560px;width:100%;"><img src="${thumb}" alt="Watch video on YouTube" style="display:block;width:100%;border-radius:8px;box-shadow:0 2px 8px rgba(0,0,0,0.18);" /><span style="position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);background:rgba(255,0,0,0.92);color:#fff;font-family:Arial,sans-serif;font-weight:700;font-size:18px;padding:10px 22px;border-radius:8px;letter-spacing:0.5px;">▶ Play</span></a><div style="font-family:Arial,sans-serif;font-size:12px;color:#666;margin-top:6px;">Click the image to watch on YouTube</div></div>`
}

// Replace bare YouTube URLs in a body with embedded thumbnail blocks.
// Skips URLs already inside <a href="..."> or other attribute contexts.
function autoEmbedYoutubeLinks(body) {
  if (!body) return body
  const re = /(https?:\/\/(?:www\.)?(?:youtube\.com\/(?:watch\?[\w=&-]+|embed\/[A-Za-z0-9_-]{6,15}|shorts\/[A-Za-z0-9_-]{6,15})|youtu\.be\/[A-Za-z0-9_-]{6,15})[^\s<"']*)/gi
  return body.replace(re, (match, url, offset, full) => {
    const before = full.slice(Math.max(0, offset - 80), offset)
    if (/<a\b[^>]*$/i.test(before)) return match
    if (/(href|src)\s*=\s*["'][^"']*$/i.test(before)) return match
    return buildYoutubeEmbedHtml(url) || match
  })
}

// Detect whether a body string contains HTML markup (paragraphs, links, formatting, etc.)
function looksLikeHtml(s) {
  if (!s) return false
  return /<\/?(html|head|body|p|div|br|a|h[1-6]|ul|ol|li|strong|em|b|i|table|tr|td|img|span|hr|blockquote|pre|code|style|center)\b/i.test(s) || /<!DOCTYPE\s+html/i.test(s)
}

// Convert plain text to nicely-formatted HTML:
// - Escape entities, then auto-link URLs / emails / phones
// - Treat blank lines as paragraph breaks (<p>...</p>)
// - Single newlines become <br>
function plainToHtml(text) {
  if (!text) return ''
  let s = String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  // http(s)://... URLs
  s = s.replace(
    /(\b(?:https?|ftp):\/\/[-A-Z0-9+&@#\/%?=~_|!:,.;]*[-A-Z0-9+&@#\/%=~_|])/gi,
    '<a href="$1">$1</a>'
  )
  // www.* URLs (no protocol)
  s = s.replace(
    /(^|\s)(www\.[-A-Z0-9+&@#\/%?=~_|!:,.;]*[-A-Z0-9+&@#\/%=~_|])/gi,
    '$1<a href="https://$2">$2</a>'
  )
  // Email addresses
  s = s.replace(
    /\b([A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,})\b/gi,
    '<a href="mailto:$1">$1</a>'
  )
  // Phone numbers (319-431-5859 / (319) 431-5859 / 319.431.5859)
  s = s.replace(
    /(?<!\d)(\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4})(?!\d)/g,
    (m) => `<a href="tel:${m.replace(/[^0-9+]/g, '')}">${m}</a>`
  )
  // Paragraph breaks on 2+ newlines, line breaks on single newlines
  const paragraphs = s.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
  return paragraphs.map(p => `<p style="margin: 0 0 12px 0;">${p.replace(/\n/g, '<br>')}</p>`).join('\n')
}

// Convert HTML to a readable plain-text alternative for the multipart email
function htmlToPlain(html) {
  if (!html) return ''
  return String(html)
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n\n')
    .replace(/<\/div\s*>/gi, '\n')
    .replace(/<\/li\s*>/gi, '\n')
    .replace(/<\/h[1-6]\s*>/gi, '\n\n')
    .replace(/<\/tr\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// Parse a To field into clean email array — accepts string ("a@x, b@y") or array
function parseEmails(input) {
  if (!input) return []
  const arr = Array.isArray(input)
    ? input
    : String(input).split(/[,;\n]+/)
  return [...new Set(arr.map(s => s && String(s).trim()).filter(Boolean))]
}

// Send a single email via SendGrid (supports multiple To, CC, BCC, attachments)
// Auto-BCC for HUMAN-sent emails only (Inbox replies + personal one-offs) so Matt's
// mailbox holds a copy — drips/automations/notifications are never BCC'd (volume).
// Setting 'personal_email_bcc' (default matt@mattsmithteam.com; set empty to disable).
// Never BCCs an address that is already a recipient (SendGrid rejects duplicates).
export function withPersonalBcc(bccList = [], recipients = '') {
  const addr = String(db.getSetting('personal_email_bcc', 'matt@mattsmithteam.com') || '').trim().toLowerCase()
  if (!addr) return bccList
  const rec = String(recipients || '').toLowerCase()
  const list = Array.isArray(bccList) ? [...bccList] : []
  if (rec.includes(addr)) return list
  if (!list.some(e => String(e).toLowerCase() === addr)) list.push(addr)
  return list
}

export async function sendViaSendGrid(to, toName, subject, body, replyTo, ccList = [], attachments = [], bccList = [], category = null) {
  if (!SENDGRID_API_KEY) {
    throw new Error('SENDGRID_API_KEY not set on server. Add it as an environment variable on Render.')
  }
  const allTo = parseEmails(to).filter(e => !isBlockedEmail(e))
  if (!allTo.length) throw new Error('No valid recipient email (placeholder/blocked domain)')
  // Footer on (needsUnsubscribe) = team members come OFF this message and get their own
  // untracked copy. One message shares one unsubscribe link and open pixel, so a team click
  // on a BCC copy unsubscribed the LEAD and team opens counted as the lead's.
  const unsub = needsUnsubscribe(category, allTo)
  const team = unsub ? teamAddressSet() : null
  const teamCopy = []
  const offTeam = (list) => (list || []).filter(e => {
    if (!e || !team || !team.has(String(e).trim().toLowerCase())) return true
    if (!isBlockedEmail(e)) teamCopy.push(String(e).trim())
    return false
  })
  const toEmails = offTeam(allTo)          // never empty: needsUnsubscribe needs a non-team To
  ccList = offTeam(ccList)
  bccList = offTeam(bccList)
  const personalization = {
    to: toEmails.map((email, i) => ({
      email,
      // the name belongs to the first address the caller gave; keep it only if that one stayed
      name: i === 0 && email === allTo[0] ? (toName || undefined) : undefined,
    })),
  }
  const toLowerSet = new Set(toEmails.map(e => e.toLowerCase()))
  if (ccList && ccList.length) {
    // Dedupe and exclude any primary recipients from CC
    const uniqueCc = [...new Set(ccList.filter(e => e && !toLowerSet.has(e.toLowerCase()) && !isBlockedEmail(e)))]
    if (uniqueCc.length) personalization.cc = uniqueCc.map(email => ({ email }))
  }
  if (bccList && bccList.length) {
    const ccLowerSet = new Set((personalization.cc || []).map(c => c.email.toLowerCase()))
    const uniqueBcc = [...new Set(bccList.filter(e => e && !toLowerSet.has(e.toLowerCase()) && !ccLowerSet.has(e.toLowerCase()) && !isBlockedEmail(e)))]
    if (uniqueBcc.length) personalization.bcc = uniqueBcc.map(email => ({ email }))
  }
  // Two paths: a body with real HTML tags goes as-is (tags stripped for the plain part);
  // plain text is wrapped into HTML. Then the logo is swapped for an inline attachment so
  // it is already present when the email opens rather than fetched on open.
  const _isHtml = looksLikeHtml(body)
  let _html = _isHtml ? body : plainToHtml(body)
  _html = autoEmbedYoutubeLinks(_html)
  // Every other link gets an Open Graph preview card, so the lead receives the image rather
  // than a bare URL (John, 2026-10-13). YouTube stays on the line above because its thumbnail
  // needs no network call. A failure here must never stop a send: expandLinksInHtml resolves
  // to the original html if a site is slow, down, or has no preview data.
  try {
    const { expandLinksInHtml } = await import('../link-preview.js')
    _html = await expandLinksInHtml(_html)
  } catch (e) { console.error('[email] link preview skipped:', e.message) }
  const _plain = _isHtml ? htmlToPlain(body) : body
  const _logo = inlineLogo(_html)
  _html = _logo.html
  const _attachments = [
    ...((Array.isArray(attachments) ? attachments : []).map(a => ({
      content: a.content_base64 || a.content,
      type: a.type || 'application/octet-stream',
      filename: a.filename || 'attachment',
      disposition: a.disposition || 'attachment',
      ...(a.content_id ? { content_id: a.content_id } : {}),
    }))),
    ...(_logo.attachment ? [_logo.attachment] : []),
  ]

  const resp = await fetch('https://api.sendgrid.com/v3/mail/send', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${SENDGRID_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      personalizations: [personalization],
      from: { email: FROM_EMAIL, name: (db.getSetting && db.getSetting('email_from_name', '')) || FROM_NAME },
      reply_to: { email: replyTo || REPLY_TO, name: (db.getSetting && db.getSetting('email_from_name', '')) || FROM_NAME },
      ...(category ? { categories: [String(category)].slice(0, 1) } : {}),
      // Engagement tracking: SendGrid rewrites links + adds an open pixel; the Event Webhook
      // (POST /api/email/events) turns those into per-email open/click stats.
      tracking_settings: {
        open_tracking: { enable: true }, click_tracking: { enable: true, enable_text: false },
        // Unsubscribe on EVERY email except password resets and team-only mail (Matt,
        // 2026-12-14; needsUnsubscribe). The account's own Subscription Tracking is OFF and
        // there are no ASM groups, so this is the only opt-out link the Hub's mail carries.
        //
        // html/text are supplied rather than a substitution_tag: a tag that no template
        // contains would insert nothing, which is exactly how this was missed before.
        // SendGrid swaps `<% %>` for the unsubscribe link.
        ...(unsub ? { subscription_tracking: {
          enable: true,
          // SendGrid appends this AFTER the whole body. It sits on the LEFT, in line with
          // the first letter of the message (John, 2026-12-08): centred in a 640px box it
          // floated mid-screen under a plain left-aligned email.
          html: '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:transparent;">'
            + '<tr><td align="left" style="padding:4px 0 26px;">'
            + '<table role="presentation" width="640" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:640px;">'
            + '<tr><td align="left" style="padding:0;text-align:left;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.6;color:#8a8f98;">'
            // Wording: Matt, 2026-12-14. `<% text %>` makes that text the link.
            + 'I&#39;m a real person and I&#39;ll respond to this email; but if you don&#39;t want to hear from us, <% click here to Unsubscribe %>.'
            + '<br>Matt Smith Team - 5235 Buffalo Rdg Dr NE #116, Cedar Rapids, IA 52411'
            + '</td></tr></table></td></tr></table>',
          text: "I'm a real person and I'll respond to this email; but if you don't want to hear from us, click here to Unsubscribe: <% %>\n"
            + 'Matt Smith Team - 5235 Buffalo Rdg Dr NE #116, Cedar Rapids, IA 52411',
        } } : {}),
      },
      subject,
      content: [
        { type: 'text/plain', value: _plain },
        { type: 'text/html', value: _html },
      ],
      ...(_attachments.length ? { attachments: _attachments } : {}),
    }),
  })

  if (resp.status === 202) {
    const messageId = resp.headers.get('x-message-id')
    // The team's own copy, sent only after the real email went: same subject, body and
    // attachments, a line on top saying who it went to, and NO tracking, so it carries no
    // unsubscribe link and cannot touch the lead's opens, clicks or opt-out. A failure here
    // is logged and never fails the send the lead already received.
    let team_copy = null
    const copyTo = [...new Set(teamCopy.map(e => e.toLowerCase()))]
    if (copyTo.length) {
      try {
        const banner = teamCopyBanner(toEmails, (personalization.cc || []).map(c => c.email))
        const copyHtml = /<body[^>]*>/i.test(_html) ? _html.replace(/<body[^>]*>/i, m => m + banner.html) : banner.html + _html
        const r2 = await fetch('https://api.sendgrid.com/v3/mail/send', {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            personalizations: [{ to: copyTo.map(email => ({ email })) }],
            from: { email: FROM_EMAIL, name: (db.getSetting && db.getSetting('email_from_name', '')) || FROM_NAME },
            reply_to: { email: replyTo || REPLY_TO, name: (db.getSetting && db.getSetting('email_from_name', '')) || FROM_NAME },
            tracking_settings: {
              open_tracking: { enable: false }, click_tracking: { enable: false, enable_text: false },
              subscription_tracking: { enable: false },
            },
            subject,
            content: [
              { type: 'text/plain', value: banner.text + _plain },
              { type: 'text/html', value: copyHtml },
            ],
            ...(_attachments.length ? { attachments: _attachments } : {}),
          }),
        })
        team_copy = r2.status === 202 ? 'sent' : 'failed'
        if (r2.status !== 202) throw new Error(`SendGrid ${r2.status}: ${(await r2.text()).substring(0, 200)}`)
      } catch (e) {
        team_copy = 'failed'
        console.error('[email] team copy not sent:', e.message)
        import('../failures.js').then(m => m.recordFailure('email', { ref: 'team-copy', summary: `Team copy of "${String(subject).slice(0, 80)}" was not sent (the email itself went)`, error: e.message })).catch(() => {})
      }
    }
    return { success: true, messageId, ...(team_copy ? { team_copy } : {}) }
  }
  const errText = await resp.text()
  throw new Error(`SendGrid ${resp.status}: ${errText.substring(0, 200)}`)
}

// Send to a single client
router.post('/send', async (req, res) => {
  // `category` was accepted in the body and then dropped on the floor: it never reached
  // sendViaSendGrid, so a send explicitly marked as marketing got no unsubscribe and the
  // caller had no way to tell. A 1:1 email still passes nothing and still gets no footer,
  // which is correct — the difference is that asking for one now works.
  const { client_id, to_email, subject, body, template, category, cc, bcc, attachments } = req.body
  let client = null
  let recipient = to_email

  if (client_id) {
    client = db.get('SELECT * FROM clients WHERE id = ?', [Number(client_id)])
    if (!client) return res.status(404).json({ error: 'Client not found' })
    recipient = recipient || client.email
  }

  if (!recipient) return res.status(400).json({ error: 'No recipient email' })
  if (!subject || !body) return res.status(400).json({ error: 'Subject and body required' })
  // Clients.jsx posts attachments straight here, so the same rules that guard the
  // inbox composer have to hold on this route: a cap enforced in one composer is
  // not a cap.
  const att = cleanEmailAttachments(attachments)
  if (att.error) return res.status(400).json({ error: att.error })

  // Opt-outs are allowed (tagged, not blocked). Only hard-block undeliverable /
  // spam-complaint / bad-address cases.
  if (client) {
    const hard = emailHardBlock(client)
    if (hard) return res.status(400).json({ error: `Cannot email - ${hard}` })
  }

  const filledSubject = client ? fillTemplate(subject, client) : subject
  // Manual composer emails don't carry a signature. Append Matt's saved signature unless the
  // body already has one — either the {{signature}} token or a signature block already in
  // the copy, which is what alreadySigned() checks and what this used to miss.
  let outBody = String(body || '')
  if (!alreadySigned(outBody)) outBody += '<br><br>{{signature}}'
  const filledBody = client ? fillTemplate(outBody, client) : outBody.replace(/\{\{\s*signature\s*\}\}/gi, savedSignatureHtml())

  try {
    const result = await sendViaSendGrid(
      recipient,
      client ? `${client.first_name} ${client.last_name}` : null,
      filledSubject,
      filledBody,
      REPLY_TO,
      Array.isArray(cc) ? cc : [],
      att.ok,
      withPersonalBcc(Array.isArray(bcc) ? bcc : [], recipient),
      category || null
    )
    db.run(`INSERT INTO email_log (client_id, to_email, from_email, from_name, subject, body,
      template, status, provider, provider_message_id, sent_by, attachments, has_attachment)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [n(client_id), recipient, FROM_EMAIL, FROM_NAME, filledSubject, filledBody,
        n(template), 'sent', 'sendgrid', n(result.messageId), n(req.body.sent_by) || 'team',
        att.ok.length ? JSON.stringify(att.ok.map(a => ({ filename: a.filename, type: a.type }))) : null,
        att.ok.length ? 1 : 0])
    db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
      ['email_sent', 'client', client_id || null, `Email sent to ${recipient}: ${filledSubject}`])
    if (client) logSentToInbox(client, filledSubject, filledBody, null, att.ok)   // show under Inbox → Sent
    res.json({ success: true, messageId: result.messageId,
      attachments: att.ok.map(a => a.filename) })
  } catch (err) {
    db.run(`INSERT INTO email_log (client_id, to_email, subject, body, template, status, error)
      VALUES (?,?,?,?,?,?,?)`,
      [n(client_id), recipient, filledSubject, filledBody, n(template), 'failed', err.message])
    res.status(500).json({ error: err.message })
  }
})

// Live preview for the composer: renders merge fields + the signature exactly as /send
// would, for THIS lead, so the agent sees the final email (signature included) before sending.
router.post('/preview', async (req, res) => {
  const { client_id, subject, body } = req.body || {}
  const client = client_id ? db.get('SELECT * FROM clients WHERE id = ?', [Number(client_id)]) : null
  // ORDER MATTERS. A plain-text body must become HTML BEFORE the signature is appended,
  // because the signature is already HTML: running plainToHtml over the combined string
  // escapes it, so `<br><br><div …>` turns into visible `&lt;br&gt;…` AND the escaped text
  // runs straight on from the URL with no whitespace, so the link-detector swallows it into
  // the href. That shipped and produced nested anchors with corrupted URLs on any plain-text
  // body. HTML bodies were unaffected, which is why the composer looked fine.
  let html = looksLikeHtml(body) ? String(body || '') : plainToHtml(String(body || ''))
  if (!alreadySigned(html)) html += '<br><br>{{signature}}'
  html = client ? fillTemplate(html, client) : html.replace(/\{\{\s*signature\s*\}\}/gi, savedSignatureHtml())
  html = autoEmbedYoutubeLinks(html)
  try {
    const { expandLinksInHtml } = await import('../link-preview.js')
    html = await expandLinksInHtml(html)
  } catch { /* a preview must still render if a linked site is down */ }
  const subj = client ? fillTemplate(String(subject || ''), client) : String(subject || '')
  res.json({ subject: subj, html })
})

// The merge fields the composer offers in its "Insert field" menu. Label = what the agent
// sees; token = what gets inserted and later rendered by fillTemplate on send.
const EMAIL_MERGE_FIELDS = [
  { label: 'First name', token: '{{first_name}}' },
  { label: 'Last name', token: '{{last_name}}' },
  { label: 'Full name', token: '{{full_name}}' },
  { label: 'Greeting (Morning/Afternoon)', token: '{{greeting}}' },
  { label: 'Intro (Hi/Hello/time of day, rotating)', token: '{{intro}}' },
  { label: 'City of interest', token: '{{city_of_interest}}' },
  { label: 'Price range clause', token: '{{price_range}}' },
  { label: 'Home value link', token: '{{home_value_link}}' },
  { label: 'Street address', token: '{{street_address}}' },
  { label: 'City or area', token: '{{city_or_area}}' },
  { label: 'Home value URL', token: '{{home_value_url}}' },
  { label: 'Request CMA link', token: '{{cma_request_link}}' },
  { label: 'Email address', token: '{{email}}' },
  { label: 'Phone', token: '{{phone}}' },
  { label: 'Address', token: '{{address}}' },
  { label: 'Assigned agent', token: '{{agent}}' },
  { label: 'Signature', token: '{{signature}}' },
]
router.get('/merge-fields', (_req, res) => res.json(EMAIL_MERGE_FIELDS))

// Bulk send runs in the BACKGROUND (each recipient does a live FUB pull for their
// listings, so 100s of recipients take a minute+). The client kicks it off and
// polls /bulk-status for progress.
let _bulkState = { running: false, total: 0, done: 0, sent: 0, failed: 0, skipped: 0, noListings: 0, startedAt: null, finishedAt: null, errors: [] }

async function runBulkSend(client_ids, subject, body, template, allEmails = false) {
  _bulkState = { running: true, total: client_ids.length, done: 0, sent: 0, failed: 0, skipped: 0, noListings: 0, startedAt: new Date().toISOString(), finishedAt: null, errors: [] }
  const wantsProperties = (body || '').includes('{{properties}}')
  // Create a campaign row for the Reporting tab; tag every send with its category
  // so SendGrid stats (opens/clicks/bounces) can be pulled per campaign.
  const camp = db.run('INSERT INTO email_campaigns (subject, from_name, recipients, status) VALUES (?,?,?,?)', [subject || '(no subject)', FROM_NAME, client_ids.length, 'sending'])
  const campaignId = camp.lastInsertRowid
  const category = 'camp_' + campaignId
  db.run('UPDATE email_campaigns SET category = ? WHERE id = ?', [category, campaignId])
  try {
    for (const id of client_ids) {
      // A send that started on Dec 23 or 30 stops at midnight rather than running into the pause.
      if (client_ids.length > 1 && (isEmailBlackoutDay() || automatedEmailsOff())) { _bulkState.skipped++; _bulkState.done++; continue }
      const client = db.get('SELECT * FROM clients WHERE id = ?', [Number(id)])
      // "Send to all of a lead's emails" (John, 2026-12-08): see recipientEmails. A bad main
      // address then only drops that address, not the spouse's.
      const to = client ? recipientEmails(client, { all: allEmails }) : []
      const hard = emailHardBlock(client)
      if ((hard && !(allEmails && hard === 'wrong address' && to.length)) || !to.length) { _bulkState.skipped++; _bulkState.done++; continue }
      // A bulk blast is marketing mail, so a campaign-owned lead swept in by a list
      // filter is skipped and counted, exactly as a hard-blocked address would be.
      if (suppressedCampaignReason(client)) { _bulkState.skipped++; _bulkState.done++; continue }
      // Opted-out contacts are included (tagged), per team policy.

      const filledSubject = fillTemplate(subject, client)
      let filledBody = fillTemplate(body, client)
      if (wantsProperties) {
        const cardsHtml = await buildPropertyCardsLive(client, 5)  // real-time, cache fallback
        if (!cardsHtml) { _bulkState.noListings++; _bulkState.skipped++; _bulkState.done++; continue }
        filledBody = filledBody.replace(/\{\{properties\}\}/g, cardsHtml)
      }
      // One message per address (each with its own unsubscribe link and tracking).
      let leadSent = false
      for (const [i, addr] of to.entries()) {
        try {
          const result = await sendViaSendGrid(addr, `${client.first_name} ${client.last_name}`, filledSubject, filledBody, undefined, [], [], [], category)
          db.run(`INSERT INTO email_log (client_id, to_email, from_email, from_name, subject, body,
            template, status, provider, provider_message_id, sent_by, campaign_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
            [client.id, addr, FROM_EMAIL, FROM_NAME, filledSubject, filledBody, n(template), 'sent', 'sendgrid', n(result.messageId), 'team', campaignId])
          logSentToInbox(addr === client.email ? client : { ...client, email: addr }, filledSubject, filledBody, `${category}_${client.id}${i ? '_' + i : ''}`)   // show under Inbox → Sent
          leadSent = true
          if (i) _bulkState.extraAddresses = (_bulkState.extraAddresses || 0) + 1
        } catch (err) {
          if (_bulkState.errors.length < 10) _bulkState.errors.push({ client_id: id, email: addr, error: err.message })
        }
      }
      if (leadSent) _bulkState.sent++
      else _bulkState.failed++
      _bulkState.done++
    }
    db.run('INSERT INTO activity_log (action, entity_type, details) VALUES (?,?,?)',
      ['bulk_email', 'client', `Bulk email: ${_bulkState.sent} sent, ${_bulkState.failed} failed, ${_bulkState.skipped} skipped`])
  } catch (e) {
    if (_bulkState.errors.length < 10) _bulkState.errors.push({ error: e.message })
  } finally {
    _bulkState.running = false
    _bulkState.finishedAt = new Date().toISOString()
    db.run("UPDATE email_campaigns SET sent=?, failed=?, skipped=?, status='finished', finished_at=datetime('now') WHERE id=?",
      [_bulkState.sent, _bulkState.failed, _bulkState.skipped, campaignId])
  }
}

router.post('/bulk', (req, res) => {
  const { client_ids, subject, body, template, all_emails } = req.body
  if (!Array.isArray(client_ids) || client_ids.length === 0) return res.status(400).json({ error: 'client_ids required' })
  // One recipient is a person writing to one lead by hand (recommendations, listing matches).
  if (client_ids.length > 1 && isEmailBlackoutDay()) return res.status(400).json({ error: 'Emails are paused for the holidays (Dec 24, 25, 31, Jan 1, 2; this year Dec 24 - Jan 3). Nothing was sent.', holiday: true })
  if (client_ids.length > 1 && automatedEmailsOff()) return res.status(400).json({ error: 'Automated emails are switched off in Settings, so emails to several people are paused too. Nothing was sent. One-to-one emails still work.', switched_off: true })
  // No recipient cap (Leon, 2026-11-24). The send loop is sequential either way, so a cap
  // only split the operator's work. Nothing here stops a full-list send: the audience the
  // composer passes in is the control.
  if (_bulkState.running) return res.json({ success: true, alreadyRunning: true, progress: _bulkState })
  runBulkSend(client_ids, subject, body, template, !!all_emails).catch(() => { _bulkState.running = false; _bulkState.finishedAt = new Date().toISOString() })
  res.json({ success: true, started: true, total: client_ids.length })
})

router.get('/bulk-status', (_req, res) => res.json(_bulkState))

// Render one recipient's fully-personalized email (fills merge fields + injects
// their viewed listings) — used to PREVIEW a bulk send before sending.
router.post('/render-preview', async (req, res) => {
  const { client_id, subject, body } = req.body || {}
  const client = client_id ? db.get('SELECT * FROM clients WHERE id = ?', [Number(client_id)]) : null
  if (!client) return res.status(404).json({ error: 'client not found' })
  let filledBody = fillTemplate(body || '', client)
  const needsProps = filledBody.includes('{{properties}}')
  const cards = needsProps ? await buildPropertyCardsLive(client, 5) : ''  // real-time pull
  if (needsProps) {
    filledBody = filledBody.replace(/\{\{properties\}\}/g, cards || '<p style="color:#b91c1c;">(no listings found for this client — they would be skipped)</p>')
  }
  res.json({
    to: `${client.first_name} ${client.last_name} <${client.email || 'no email'}>`,
    subject: fillTemplate(subject || '', client),
    body: filledBody,
    has_listings: !!cards,
  })
})

// One-time backfill: emails sent BEFORE 2026-08-07 (when logSentToInbox landed)
// exist only in email_log and are invisible on profile threads (found via Rachel
// Taylor 2026-09-11). Copy every historical sent email into communications,
// skipping any that already have a thread row (same client + subject within 30
// minutes). Idempotent via external_id 'elog_<id>'. dry_run previews counts.
router.post('/backfill-thread-log', (req, res) => {
  const dry = !!req.body?.dry_run
  const rows = db.all("SELECT * FROM email_log WHERE status='sent' AND client_id IS NOT NULL AND to_email IS NOT NULL ORDER BY sent_at ASC")
  let inserted = 0, skipped = 0
  const tsec = "strftime('%s', replace(replace(?, 'T', ' '), 'Z', ''))"
  for (const r of rows) {
    const extId = 'elog_' + r.id
    if (db.get('SELECT id FROM communications WHERE external_id = ?', [extId])) { skipped++; continue }
    const near = db.get(
      `SELECT id FROM communications WHERE client_id = ? AND channel = 'email' AND direction = 'outgoing'
         AND subject = ? AND ABS(strftime('%s', replace(replace(occurred_at, 'T', ' '), 'Z', '')) - ${tsec}) < 1800 LIMIT 1`,
      [r.client_id, r.subject || '', r.sent_at])
    if (near) { skipped++; continue }
    inserted++
    if (!dry) {
      const preview = String(r.body || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)
      const name = (db.get('SELECT first_name, last_name FROM clients WHERE id = ?', [r.client_id]) || {})
      db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, occurred_at)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        ['email', 'outgoing', r.client_id, `${name.first_name || ''} ${name.last_name || ''}`.trim(), r.from_email || FROM_EMAIL, r.to_email,
          r.subject || '', preview, r.body || '', extId, `c${r.client_id}_email`, 'read', r.sent_at])
    }
  }
  res.json({ dry_run: dry, examined: rows.length, inserted, skipped })
})

// Email history for a client
router.get('/history/:clientId', (req, res) => {
  const rows = db.all('SELECT * FROM email_log WHERE client_id = ? ORDER BY sent_at DESC LIMIT 50',
    [Number(req.params.clientId)])
  res.json(rows)
})

// Total email stats
router.get('/stats', (req, res) => {
  const sent = db.get("SELECT COUNT(*) as c FROM email_log WHERE status = 'sent'").c
  const failed = db.get("SELECT COUNT(*) as c FROM email_log WHERE status = 'failed'").c
  const today = db.get("SELECT COUNT(*) as c FROM email_log WHERE status = 'sent' AND sent_at >= date('now')").c
  res.json({ total_sent: sent, total_failed: failed, sent_today: today })
})

// Full email log with filtering + pagination — covers BOTH successful and failed sends
router.get('/log', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500)
  const offset = Number(req.query.offset) || 0
  let sql = 'SELECT * FROM email_log WHERE 1=1'
  const params = []
  if (req.query.search) {
    sql += ' AND (to_email LIKE ? OR subject LIKE ? OR error LIKE ?)'
    const term = `%${req.query.search}%`
    params.push(term, term, term)
  }
  if (req.query.status) { sql += ' AND status = ?'; params.push(req.query.status) }
  if (req.query.template) { sql += ' AND template = ?'; params.push(req.query.template) }
  if (req.query.since) { sql += ' AND sent_at >= ?'; params.push(req.query.since) }
  sql += ' ORDER BY sent_at DESC LIMIT ? OFFSET ?'
  params.push(limit, offset)
  const rows = db.all(sql, params)
  const total = db.get('SELECT COUNT(*) as c FROM email_log').c
  const sentCount = db.get("SELECT COUNT(*) as c FROM email_log WHERE status = 'sent'").c
  const failedCount = db.get("SELECT COUNT(*) as c FROM email_log WHERE status = 'failed'").c
  // Trim body in list response so we don't ship huge HTML over the wire
  const trimmed = rows.map(r => ({ ...r, body: (r.body || '').slice(0, 200) }))
  res.json({ rows: trimmed, total, sent: sentCount, failed: failedCount, limit, offset })
})

// Single email entry with full body
router.get('/log/:id', (req, res) => {
  const row = db.get('SELECT * FROM email_log WHERE id = ?', [Number(req.params.id)])
  if (!row) return res.status(404).json({ error: 'Not found' })
  res.json(row)
})

router.get('/check-config', (req, res) => {
  res.json({
    configured: !!SENDGRID_API_KEY,
    from_email: FROM_EMAIL,
    from_name: FROM_NAME,
  })
})

// =====================================================================
// TC daily digest — preview, force-send, history
// =====================================================================

// Preview the digest as HTML in the browser (renders directly, no email send)
router.get('/tc-digest/preview', (req, res) => {
  const period = req.query.period === 'afternoon' ? 'afternoon' : 'morning'
  const built = buildDigest(period)
  if (req.query.format === 'json') {
    return res.json({ subject: built.subject, html: built.html, transactionCount: built.transactionCount, actionCount: built.actionCount, overdue: built.overdue, dueToday: built.dueToday })
  }
  res.set('Content-Type', 'text/html; charset=utf-8').send(built.html)
})

// Force-send the digest now (ignores idempotency)
router.post('/tc-digest/send', async (req, res) => {
  const period = (req.body?.period || req.query?.period) === 'afternoon' ? 'afternoon' : 'morning'
  const force = req.body?.force !== false  // default true on manual trigger
  try {
    const r = await sendDigest(period, { force })
    res.json(r)
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// History of recent digest fires
router.get('/tc-digest/log', (req, res) => {
  const rows = db.all('SELECT * FROM digest_log ORDER BY sent_at DESC LIMIT 50')
  res.json(rows)
})

// (A second `router.post('/preview')` used to live here. Express matches the FIRST route, so
// it was dead code from the day it was added — which is why the preview endpoint never applied
// the YouTube embed despite a comment saying it did. Its behaviour has been folded into the
// real /preview above. Do not re-add a duplicate path here.)

// =========================================================
// TRANSACTION & PRE-LISTING TEMPLATES + SEND
// =========================================================

// List available transaction templates
router.get('/transaction-templates', (req, res) => {
  const withBody = req.query.body === '1'
  const list = Object.entries(TRANSACTION_TEMPLATES).map(([id, t]) => ({
    id,
    name: t.name,
    role: t.role,
    recipient: t.recipient,
    subject: t.subject,
    ...(withBody ? { body: t.body } : {}),
  }))
  res.json(list)
})

// List available pre-listing templates
router.get('/prelisting-templates', (_req, res) => {
  const list = Object.entries(PRELISTING_TEMPLATES).map(([id, t]) => ({
    id,
    name: t.name,
    recipient: t.recipient,
    subject: t.subject,
  }))
  res.json(list)
})

// Preview a transaction template — fills merge vars from transaction + linked client
router.get('/transaction-preview/:templateId/:transactionId', (req, res) => {
  const tpl = TRANSACTION_TEMPLATES[req.params.templateId]
  if (!tpl) return res.status(404).json({ error: 'Template not found' })
  const tx = db.get('SELECT * FROM transactions WHERE id = ?', [Number(req.params.transactionId)])
  if (!tx) return res.status(404).json({ error: 'Transaction not found' })
  const client = tx.client_id ? db.get('SELECT * FROM clients WHERE id = ?', [tx.client_id]) : null
  const vars = buildMergeVars(client, tx)
  res.json({
    template_id: req.params.templateId,
    name: tpl.name,
    role: tpl.role,
    recipient: tpl.recipient,
    subject: fillMergeVars(tpl.subject, vars),
    body: fillMergeVars(tpl.body, vars),
    suggested_to: resolveRecipient(tpl.recipient, client, tx),
    auto_cc: TRANSACTION_ALWAYS_CC,
    suggested_cc: suggestedCcs(tpl.recipient),
  })
})

// Preview a pre-listing template
router.get('/prelisting-preview/:templateId/:preListingId', (req, res) => {
  const tpl = PRELISTING_TEMPLATES[req.params.templateId]
  if (!tpl) return res.status(404).json({ error: 'Template not found' })
  const pl = db.get('SELECT * FROM pre_listings WHERE id = ?', [Number(req.params.preListingId)])
  if (!pl) return res.status(404).json({ error: 'Pre-listing not found' })
  const client = pl.client_id ? db.get('SELECT * FROM clients WHERE id = ?', [pl.client_id]) : null
  const vars = buildMergeVars(client, { property_address: pl.property_address })
  res.json({
    template_id: req.params.templateId,
    name: tpl.name,
    subject: fillMergeVars(tpl.subject, vars),
    body: fillMergeVars(tpl.body, vars),
    suggested_to: client?.email || '',
  })
})

function resolveRecipient(recipientType, client, tx) {
  if (recipientType === 'client') return client?.email || ''
  if (recipientType === 'lender') return tx?.lender_email || ''
  if (recipientType === 'lender_team') return tx?.lender_email || ''
  if (recipientType === 'closer') return lookupCloser().email || ''
  return ''
}

// Suggested CCs based on recipient type
function suggestedCcs(recipientType) {
  if (recipientType === 'lender_team') {
    const closer = lookupCloser()
    return closer.email ? [closer.email] : []
  }
  return []
}

// Endpoint so the frontend can pre-populate Cherryl's email when "Email Cherryl" is clicked
router.get('/closer-info', (_req, res) => {
  res.json(lookupCloser())
})

// Send a pre-listing email (always CCs the team — same coordination policy)
router.post('/send-prelisting', async (req, res) => {
  const { pre_listing_id, to_email, to_name, subject, body, template_id, additional_cc, attachments } = req.body
  if (!to_email || !subject || !body) {
    return res.status(400).json({ error: 'to_email, subject, and body are required' })
  }
  const pl = pre_listing_id ? db.get('SELECT * FROM pre_listings WHERE id = ?', [Number(pre_listing_id)]) : null
  const client = pl?.client_id ? db.get('SELECT * FROM clients WHERE id = ?', [pl.client_id]) : null

  const ccList = [...TRANSACTION_ALWAYS_CC]
  if (Array.isArray(additional_cc)) ccList.push(...additional_cc.filter(Boolean))

  try {
    const result = await sendViaSendGrid(to_email, to_name, subject, body, REPLY_TO, ccList, attachments, [], 'prelisting')
    db.run(`INSERT INTO email_log (client_id, to_email, from_email, from_name, subject, body,
      template, status, provider, provider_message_id, sent_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [n(client?.id), to_email, FROM_EMAIL, FROM_NAME, subject, body,
        n(template_id), 'sent', 'sendgrid', n(result.messageId), n(req.body.sent_by) || 'team'])
    db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
      ['email_sent', 'pre_listing', pl?.id || null, `Pre-listing email sent to ${to_email}: ${subject}`])
    res.json({ success: true, messageId: result.messageId, cc: ccList })
  } catch (err) {
    db.run(`INSERT INTO email_log (client_id, to_email, subject, body, template, status, error)
      VALUES (?,?,?,?,?,?,?)`,
      [n(client?.id), to_email, subject, body, n(template_id), 'failed', err.message])
    res.status(500).json({ error: err.message })
  }
})

// Send a transaction-related email (always CCs the team)
router.post('/send-transaction', async (req, res) => {
  const { transaction_id, to_email, to_name, subject, body, template_id, additional_cc, attachments } = req.body
  if (!to_email || !subject || !body) {
    return res.status(400).json({ error: 'to_email, subject, and body are required' })
  }
  const tx = transaction_id ? db.get('SELECT * FROM transactions WHERE id = ?', [Number(transaction_id)]) : null
  const client = tx?.client_id ? db.get('SELECT * FROM clients WHERE id = ?', [tx.client_id]) : null

  // Build CC list: always-CC team members + any additional from request
  const ccList = [...TRANSACTION_ALWAYS_CC]
  if (Array.isArray(additional_cc)) ccList.push(...additional_cc.filter(Boolean))

  try {
    const result = await sendViaSendGrid(to_email, to_name, subject, body, REPLY_TO, ccList, attachments, [], 'transaction')
    const recipients = parseEmails(to_email).join(', ')
    const attachNote = Array.isArray(attachments) && attachments.length
      ? ` · ${attachments.length} attachment${attachments.length === 1 ? '' : 's'}: ${attachments.map(a => a.filename).join(', ')}`
      : ''
    db.run(`INSERT INTO email_log (client_id, to_email, from_email, from_name, subject, body,
      template, status, provider, provider_message_id, sent_by) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      [n(client?.id), recipients, FROM_EMAIL, FROM_NAME, subject, body,
        n(template_id), 'sent', 'sendgrid', n(result.messageId), n(req.body.sent_by) || 'team'])
    db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
      ['email_sent', 'transaction', tx?.id || null, `Transaction email sent to ${recipients} (CC: ${ccList.join(', ')})${attachNote}: ${subject}`])
    res.json({ success: true, messageId: result.messageId, cc: ccList, recipients: parseEmails(to_email) })
  } catch (err) {
    db.run(`INSERT INTO email_log (client_id, to_email, subject, body, template, status, error)
      VALUES (?,?,?,?,?,?,?)`,
      [n(client?.id), String(to_email || ''), subject, body, n(template_id), 'failed', err.message])
    res.status(500).json({ error: err.message })
  }
})

// ============================================================================
// EMAIL ENGAGEMENT — SendGrid Event Webhook (authoritative event stream).
// Matching: webhook sg_message_id is "<x-message-id>.<internal>"; its first segment equals the
// provider_message_id we already store on every email_log row, so events map to the exact email
// (and recipient, when one send produced multiple rows) without subject/recipient guessing.
// Idempotent by design: raw events dedupe on sg_event_id (UNIQUE), and all summary numbers are
// RECOMPUTED from the raw rows (MIN/MAX/COUNT), so webhook retries and out-of-order arrivals can
// never double-count or corrupt first/last timestamps. Opens are a soft signal (privacy proxies
// preload pixels) — display as "tracked opens"; clicks carry more behavioral weight.
// ============================================================================

function recomputeEmailEngagement(emailId) {
  const agg = (t) => db.get('SELECT COUNT(*) n, MIN(occurred_at) f, MAX(occurred_at) l FROM email_events WHERE email_id=? AND event_type=?', [emailId, t])
  const o = agg('open'), c = agg('click'), d = agg('delivered')
  const lastClick = db.get("SELECT url FROM email_events WHERE email_id=? AND event_type='click' ORDER BY occurred_at DESC LIMIT 1", [emailId])
  const bad = db.get("SELECT event_type FROM email_events WHERE email_id=? AND event_type IN ('bounce','dropped','spamreport') ORDER BY occurred_at DESC LIMIT 1", [emailId])
  const anyEv = db.get('SELECT event_type FROM email_events WHERE email_id=? ORDER BY occurred_at DESC LIMIT 1', [emailId])
  const status = bad ? bad.event_type : (d.n ? 'delivered' : (anyEv ? anyEv.event_type : null))
  db.run(`UPDATE email_log SET delivered_at=?, delivery_status=?, first_opened_at=?, last_opened_at=?, open_count=?,
          first_clicked_at=?, last_clicked_at=?, click_count=?, last_clicked_url=? WHERE id=?`,
    [d.f || null, status, o.f || null, o.l || null, o.n, c.f || null, c.l || null, c.n, lastClick?.url || null, emailId])
}
function recomputeClientEmailRollup(clientId) {
  const r = db.get(`SELECT MAX(last_opened_at) lo, MAX(last_clicked_at) lc,
    COALESCE(SUM(open_count),0) oc, COALESCE(SUM(click_count),0) cc FROM email_log WHERE client_id=?`, [clientId])
  db.run('UPDATE clients SET last_email_opened_at=?, last_email_clicked_at=?, email_open_count=?, email_click_count=? WHERE id=?',
    [r.lo || null, r.lc || null, r.oc, r.cc, clientId])
}

// Signature verification (ECDSA) — enforced when a public key is configured
// (SENDGRID_WEBHOOK_PUBLIC_KEY env or the sendgrid_webhook_public_key setting).
async function verifySgSignature(req) {
  const pub = process.env.SENDGRID_WEBHOOK_PUBLIC_KEY || (db.getSetting && db.getSetting('sendgrid_webhook_public_key', '')) || ''
  if (!pub) return true
  try {
    const crypto = await import('crypto')
    const sig = req.headers['x-twilio-email-event-webhook-signature']
    const ts = req.headers['x-twilio-email-event-webhook-timestamp']
    if (!sig || !ts || !req.rawBody) return false
    const key = crypto.createPublicKey(`-----BEGIN PUBLIC KEY-----\n${pub}\n-----END PUBLIC KEY-----`)
    const v = crypto.createVerify('sha256')
    v.update(ts); v.update(req.rawBody)
    return v.verify(key, Buffer.from(sig, 'base64'))
  } catch { return false }
}

const SG_EVENT_TYPES = new Set(['delivered', 'open', 'click', 'bounce', 'dropped', 'deferred', 'spamreport', 'unsubscribe'])

router.post('/events', async (req, res) => {
  try {
    if (!(await verifySgSignature(req))) return res.status(403).json({ error: 'bad signature' })
    const events = Array.isArray(req.body) ? req.body : []
    const touchedEmails = new Set(), touchedClients = new Set()
    for (const ev of events) {
      const type = String(ev.event || '').toLowerCase().replace('_', '')
      if (!SG_EVENT_TYPES.has(type)) continue
      const msgId = String(ev.sg_message_id || '').split('.')[0]
      if (!msgId) continue
      const sgEventId = String(ev.sg_event_id || '') || `${msgId}_${type}_${ev.timestamp || ''}_${ev.email || ''}`
      // Exact email row: message id, narrowed by recipient when one send made multiple rows.
      const row = db.get('SELECT id, client_id FROM email_log WHERE provider_message_id = ? AND lower(to_email) = lower(?)', [msgId, String(ev.email || '')])
        || db.get('SELECT id, client_id FROM email_log WHERE provider_message_id = ?', [msgId])
      if (!row) continue
      // Opt-outs and bounces act on the CLIENT only when they came from one of the client's
      // OWN addresses (email or alt_emails). The row's to_email is not enough: transaction and
      // pre-listing rows hold a lender's or title company's address against the client, and
      // a /send can override the recipient. Someone else unsubscribing or bouncing says
      // nothing about the lead and must not mark the lead.
      let fromLead = !ev.email
      if (!fromLead && row.client_id) {
        const cl = db.get('SELECT email, alt_emails FROM clients WHERE id = ?', [row.client_id])
        const own = [cl?.email, ...String(cl?.alt_emails || '').split(/[,;\s]+/)].map(e => String(e || '').trim().toLowerCase()).filter(Boolean)
        fromLead = own.includes(String(ev.email).trim().toLowerCase())
      }
      const occurred = ev.timestamp ? new Date(Number(ev.timestamp) * 1000).toISOString() : new Date().toISOString()
      try {
        db.run(`INSERT INTO email_events (email_id, client_id, event_type, sg_message_id, sg_event_id,
                url, occurred_at, bounce_type, reason, sg_status) VALUES (?,?,?,?,?,?,?,?,?,?)`,
          [row.id, row.client_id, type, String(ev.sg_message_id || ''), sgEventId, ev.url || null, occurred,
           // 'bounce' is a rejection, 'blocked' is reputation or throttling and is usually
           // temporary. Keeping the raw reason is what makes a retry policy possible at all.
           ev.type ? String(ev.type) : null,
           ev.reason ? String(ev.reason).slice(0, 500) : null,
           ev.status ? String(ev.status) : null])
      } catch { continue }   // UNIQUE(sg_event_id) → duplicate webhook retry, already counted
      touchedEmails.add(row.id)
      if (row.client_id) touchedClients.add(row.client_id)
      // Suppression: spam report / unsubscribe respects the existing marketing opt-out flag.
      if (row.client_id && fromLead && (type === 'spamreport' || type === 'unsubscribe')) {
        try { db.run('UPDATE clients SET marketing_email_opt_out=1 WHERE id=?', [row.client_id]) } catch {}
      }
      // The Hub-owned record of it (John, 2026-12-08). Sierra's next sync can reset
      // marketing_email_opt_out to 0; this flag it never touches. A send SendGrid dropped
      // because the address is on our unsubscribe list says the same thing.
      if (row.client_id && fromLead && (type === 'spamreport' || type === 'unsubscribe'
          || (type === 'dropped' && /unsubscribed/i.test(String(ev.reason || ''))))) {
        markHubUnsubscribed(db, row.client_id)
      }
      // THE FEEDBACK LOOP. Without this the bounce stopped here: the lead stayed marked
      // sendable, stayed enrolled, and every later send was discarded by SendGrid before
      // it left the building. 61 sends went that way before this existed.
      //
      // The policy decides whether this particular failure is worth stopping over - a full
      // inbox is not a dead address - and writes a tag saying why when it is.
      if (row.client_id && fromLead && (type === 'bounce' || type === 'dropped' || type === 'spamreport')) {
        try {
          const { applyFailure, removeFromActiveDrips } = await import('../bounce-policy.js')
          const out = applyFailure(row.client_id, {
            event_type: type, sg_status: ev.status, reason: ev.reason, bounce_type: ev.type,
          })
          if (out?.action === 'stopped') removeFromActiveDrips(row.client_id)
        } catch (e) { console.error('[bounce-policy]', e.message) }
      }
      // Soft behavioral signal for the AI: click > open; never a hard intent jump on its own.
      if (row.client_id && (type === 'open' || type === 'click')) {
        try { import('../ai-followup/behavioral.js').then(m => m.recordBehavioralEvent(row.client_id, type === 'click' ? 'email_click' : 'email_open', { source: 'sendgrid', ref: sgEventId })).catch(() => {}) } catch {}
      }
    }
    for (const id of touchedEmails) recomputeEmailEngagement(id)
    for (const cid of touchedClients) recomputeClientEmailRollup(cid)
  } catch (e) { console.error('[sg-events]', e.message) }
  res.status(200).json({ ok: true })   // always 200 so SendGrid doesn't endlessly retry
})

// Read-only: what the SendGrid ACCOUNT is configured to do to our mail. Added while
// working out why drip emails carry no unsubscribe link (John, 2026-09-28): the Hub's
// templates contain no unsubscribe and no substitution tag, so if one is being added it
// is added here, by the account, and the only way to know is to ask. Returns settings
// and group names only — never the API key.
// SendGrid's own suppression lists, with the REASON for each address.
//
// The Hub records that an email bounced but not WHY: the webhook carries `type`
// (hard bounce vs a temporary block) and `reason` (the SMTP response), and neither was
// stored. Without them a dead mailbox and a full one look identical, and you cannot tell
// which addresses are worth retrying (John, 2026-09-30).
//
// SendGrid keeps four separate lists and the difference matters:
//   bounces  - the server rejected it. `status` 5.x.x is permanent, 4.x.x is temporary
//   blocks   - reputation or throttling. Usually temporary and worth retrying later
//   invalid  - malformed or a domain that does not resolve. Never deliverable
//   spam     - the person pressed "report spam". Permanent, and a compliance matter
//
// Read-only.
// Backfill: apply the bounce policy to everything that already failed.
//
// 86 addresses SendGrid had rejected were still marked sendable and 25 were still enrolled,
// because the feedback loop did not exist when they failed. SendGrid's own suppression
// lists are the source of truth here rather than the Hub's log, since the Hub never
// recorded WHY anything bounced.
//
// POST with {dry:true} to see the plan and change nothing.
router.post('/backfill-bounces', async (req, res) => {
  if (!SENDGRID_API_KEY) return res.status(400).json({ error: 'no SendGrid key configured' })
  const dryRun = !!req.body?.dry
  const A = { Authorization: `Bearer ${SENDGRID_API_KEY}` }
  const pull = async (path) => {
    try {
      const r = await fetch(`https://api.sendgrid.com/v3/suppression/${path}?limit=500`, { headers: A })
      return r.ok ? await r.json() : []
    } catch { return [] }
  }
  const [bounces, blocks, invalid, spam] = await Promise.all(
    [pull('bounces'), pull('blocks'), pull('invalid_emails'), pull('spam_reports')])
  const arr = (x) => Array.isArray(x) ? x : []

  const { applyFailure, removeFromActiveDrips, classifyFailure } = await import('../bounce-policy.js')
  const out = { stopped: [], kept: [], unmatched: 0, drips_removed: 0, dry: dryRun }

  const consider = (list, event_type) => list.map(b => ({
    email: String(b.email || '').toLowerCase().trim(),
    failure: { event_type, sg_status: b.status, reason: b.reason },
  }))

  const work = [
    ...consider(arr(spam), 'spamreport'),
    ...consider(arr(invalid), 'bounce'),
    ...consider(arr(bounces), 'bounce'),
    ...consider(arr(blocks), 'bounce'),
  ]

  const seen = new Set()
  for (const w of work) {
    if (!w.email || seen.has(w.email)) continue
    seen.add(w.email)
    const c = db.get('SELECT id FROM clients WHERE lower(email) = ? AND merged_into IS NULL', [w.email])
    if (!c) { out.unmatched++; continue }
    const r = applyFailure(c.id, w.failure, { dryRun })
    if (!r) continue
    if (r.action === 'stopped') {
      out.drips_removed += removeFromActiveDrips(c.id, { dryRun })
      out.stopped.push({ email: w.email, client_id: c.id, tag: r.tag, status: r.status, reason: String(r.reason || '').slice(0, 120) })
    } else if (r.action === 'kept') {
      out.kept.push({ email: w.email, client_id: c.id, why: `${classifyFailure(w.failure)}, failed ${r.history?.count || 0}x over ${r.history?.spanDays || 0}d` })
    }
  }
  out.summary = {
    considered: seen.size,
    stopped: out.stopped.length,
    kept_sending: out.kept.length,
    not_in_hub: out.unmatched,
    drip_enrolments_ended: out.drips_removed,
  }
  res.json(out)
})

router.get('/suppressions', async (_req, res) => {
  if (!SENDGRID_API_KEY) return res.status(400).json({ error: 'no SendGrid key configured' })
  const A = { Authorization: `Bearer ${SENDGRID_API_KEY}` }
  const pull = async (path) => {
    try {
      const r = await fetch(`https://api.sendgrid.com/v3/suppression/${path}?limit=500`, { headers: A })
      if (!r.ok) return { error: `HTTP ${r.status}` }
      return await r.json()
    } catch (e) { return { error: e.message } }
  }
  const [bounces, blocks, invalid, spam] = await Promise.all(
    [pull('bounces'), pull('blocks'), pull('invalid_emails'), pull('spam_reports')])

  // 5.x.x is a permanent failure and must never be retried. 4.x.x is temporary.
  const permanent = (b) => /^5\d\d/.test(String(b.status || '').trim()) ||
    /does not exist|no such user|user unknown|unknown user|mailbox unavailable|invalid recipient|recipient rejected|no mailbox|address rejected/i.test(String(b.reason || ''))

  const arr = (x) => Array.isArray(x) ? x : []
  const hard = arr(bounces).filter(permanent)
  const soft = arr(bounces).filter(b => !permanent(b))

  res.json({
    counts: {
      bounces_total: arr(bounces).length,
      bounces_permanent: hard.length,
      bounces_temporary: soft.length,
      blocks: arr(blocks).length,
      invalid: arr(invalid).length,
      spam_reports: arr(spam).length,
    },
    permanent: hard.slice(0, 200).map(b => ({ email: b.email, status: b.status, reason: String(b.reason || '').slice(0, 160) })),
    temporary: soft.slice(0, 200).map(b => ({ email: b.email, status: b.status, reason: String(b.reason || '').slice(0, 160) })),
    blocks: arr(blocks).slice(0, 100).map(b => ({ email: b.email, reason: String(b.reason || '').slice(0, 160) })),
    invalid: arr(invalid).slice(0, 100).map(b => ({ email: b.email, reason: String(b.reason || '').slice(0, 160) })),
    spam_reports: arr(spam).slice(0, 100).map(b => ({ email: b.email })),
    errors: { bounces: bounces.error, blocks: blocks.error, invalid: invalid.error, spam: spam.error },
  })
})

router.get('/sendgrid-settings', async (_req, res) => {
  if (!SENDGRID_API_KEY) return res.status(400).json({ error: 'no SendGrid key configured' })
  const A = { Authorization: `Bearer ${SENDGRID_API_KEY}` }
  const get = async (p) => {
    try {
      const r = await fetch('https://api.sendgrid.com/v3' + p, { headers: A })
      const j = await r.json().catch(() => null)
      return { status: r.status, body: j }
    } catch (e) { return { error: e.message } }
  }
  const [tracking, mail, groups, suppressions] = await Promise.all([
    get('/tracking_settings'),
    get('/mail_settings'),
    get('/asm/groups'),
    get('/asm/suppressions/global?limit=1'),
  ])
  // SendGrid names these "click" / "open" / "subscription", not "*_tracking" — matching on
  // the longer name silently returned null for all three and looked like "nothing is set".
  const pick = (r, name) => (r.body?.result || []).find(x => x.name === name) || null
  res.json({
    subscription: pick(tracking, 'subscription'),   // the account-level unsubscribe footer
    open: pick(tracking, 'open'),
    click: pick(tracking, 'click'),
    footer: pick(mail, 'footer'),
    asm_groups: (Array.isArray(groups.body) ? groups.body : []).map(g => ({ id: g.id, name: g.name, is_default: g.is_default })),
    tracking_names: (tracking.body?.result || []).map(x => `${x.name}:${x.enabled}`),
    mail_names: (mail.body?.result || []).map(x => `${x.name}:${x.enabled}`),
    raw_status: { tracking: tracking.status, mail: mail.status, groups: groups.status },
  })
})

// One-time: point the SendGrid account's Event Webhook at this Hub.
router.post('/setup-events-webhook', async (_req, res) => {
  try {
    const hub = process.env.HUB_BASE_URL || 'https://realestate-hub-1rzu.onrender.com'
    const url = hub + '/api/email/events'
    const r = await fetch('https://api.sendgrid.com/v3/user/webhooks/event/settings', {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, url, delivered: true, open: true, click: true, bounce: true, dropped: true, deferred: true, spam_report: true, unsubscribe: true, group_unsubscribe: false, group_resubscribe: false, processed: false }),
    })
    const j = await r.json().catch(() => ({}))
    // Turn on signed webhooks and store the verification key, so /events enforces ECDSA
    // signatures from now on (forged engagement posts get a 403).
    let signed = null
    try {
      const sr = await fetch('https://api.sendgrid.com/v3/user/webhooks/event/settings/signed', {
        method: 'PATCH', headers: { Authorization: `Bearer ${SENDGRID_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      })
      const sj = await sr.json().catch(() => ({}))
      if (sj.public_key) { db.setSetting('sendgrid_webhook_public_key', sj.public_key); signed = 'enabled + key stored' }
      else signed = 'response: ' + JSON.stringify(sj).slice(0, 120)
    } catch (e) { signed = 'error: ' + e.message }
    res.status(r.ok ? 200 : 502).json({ ok: r.ok, url, signed, sendgrid: j })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Backfill historical engagement from the SendGrid Email Activity API (per-message
// opens/clicks counts). Coverage is bounded by the account's activity retention (3 days
// standard, 30 with extended history) — messages older than that are unrecoverable
// per-message and correctly stay "No tracking data". Idempotent: synthetic events carry
// bf:-prefixed unique ids, and emails that already have real webhook events are skipped.
// ?days=N (max 30) &dry=1 to preview.
router.post('/backfill-engagement', async (req, res) => {
  try {
    const days = Math.max(1, Math.min(30, Number(req.query.days) || 30))
    const dry = req.query.dry === '1'
    const sinceDay = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10)
    const rows = db.all('SELECT id, client_id, provider_message_id FROM email_log WHERE provider_message_id IS NOT NULL AND sent_at >= ?', [sinceDay])
    const byPmid = new Map(rows.map(r => [r.provider_message_id, r]))
    const out = { candidate_rows: rows.length, activity_msgs: 0, matched: 0, updated: 0, skipped_has_events: 0, per_day: {}, dry }
    const touchedClients = new Set()
    for (let d = 0; d < days; d++) {
      const from = new Date(Date.now() - (d + 1) * 86400000).toISOString().slice(0, 19) + 'Z'
      const to = new Date(Date.now() - d * 86400000).toISOString().slice(0, 19) + 'Z'
      const q = `last_event_time BETWEEN TIMESTAMP "${from}" AND TIMESTAMP "${to}"`
      const r = await fetch(`https://api.sendgrid.com/v3/messages?limit=1000&query=${encodeURIComponent(q)}`, { headers: { Authorization: `Bearer ${SENDGRID_API_KEY}` } })
      if (!r.ok) { out.per_day[to.slice(0, 10)] = 'api ' + r.status; continue }
      const msgs = (await r.json()).messages || []
      out.activity_msgs += msgs.length
      out.per_day[to.slice(0, 10)] = msgs.length
      for (const m of msgs) {
        const pmid = String(m.msg_id || '').split('.')[0]
        if (!pmid) continue
        let row = byPmid.get(pmid)
        if (!row) {
          // No Hub log row — a send from before drip sends stored message ids. Match the
          // client by recipient address and create the email_log row retroactively so the
          // engagement has a home (idempotent: keyed on provider_message_id).
          const prior = db.get('SELECT id, client_id FROM email_log WHERE provider_message_id=?', [pmid])
          if (prior) { row = prior }
          else {
            const to = String(m.to_email || '').trim()
            if (!to) continue
            if (dry) { out.matched++; out.would_create = (out.would_create || 0) + 1; continue }
            const cl = db.get("SELECT id FROM clients WHERE lower(email)=lower(?) AND merged_into IS NULL ORDER BY (CASE WHEN lower(coalesce(status,'')) IN ('junk','donotcontact') THEN 1 ELSE 0 END), id DESC", [to])
            const when0 = m.last_event_time ? new Date(m.last_event_time).toISOString() : new Date().toISOString()
            const ins = db.run('INSERT INTO email_log (client_id, to_email, from_email, subject, status, provider, provider_message_id, sent_by, sent_at) VALUES (?,?,?,?,?,?,?,?,?)',
              [cl ? cl.id : null, to, String(m.from_email || ''), String(m.subject || ''), 'sent', 'sendgrid', pmid, 'backfill', when0])
            row = { id: ins.lastInsertRowid, client_id: cl ? cl.id : null }
            out.created_rows = (out.created_rows || 0) + 1
          }
          byPmid.set(pmid, row)
        }
        out.matched++
        if (dry) continue
        // Emails already carrying events (real webhook or a prior backfill) are left alone.
        if (db.get('SELECT 1 x FROM email_events WHERE email_id=? LIMIT 1', [row.id])) { out.skipped_has_events++; continue }
        const when = m.last_event_time ? new Date(m.last_event_time).toISOString() : new Date().toISOString()
        const mk = (type, i) => { try { db.run('INSERT INTO email_events (email_id, client_id, event_type, sg_message_id, sg_event_id, occurred_at) VALUES (?,?,?,?,?,?)', [row.id, row.client_id, type, String(m.msg_id || ''), `bf:${pmid}:${type}:${i}`, when]) } catch {} }
        if (m.status === 'delivered' || (m.opens_count || 0) > 0 || (m.clicks_count || 0) > 0) mk('delivered', 0)
        for (let i = 0; i < Math.min(50, m.opens_count || 0); i++) mk('open', i)
        for (let i = 0; i < Math.min(50, m.clicks_count || 0); i++) mk('click', i)
        recomputeEmailEngagement(row.id)
        if (row.client_id) touchedClients.add(row.client_id)
        out.updated++
      }
      await new Promise(rr => setTimeout(rr, 250))   // gentle on the Activity API rate limit
    }
    if (!dry) for (const cid of touchedClients) recomputeClientEmailRollup(cid)
    out.clients_updated = touchedClients.size
    res.json(out)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Timeline for one email (the "View Engagement" drawer).
router.get('/engagement/:emailId/events', (req, res) => {
  const id = Number(req.params.emailId)
  res.json(db.all('SELECT event_type, url, occurred_at FROM email_events WHERE email_id=? ORDER BY occurred_at ASC LIMIT 200', [id]))
})

// Tracked engagement aggregates (Reporting).
router.get('/engagement-summary', (req, res) => {
  const days = Math.max(1, Math.min(365, Number(req.query.days) || 30))
  // An explicit `since` answers a calendar question ("this October") rather than a
  // rolling one — "last 7 days" and "since the 1st" are different numbers and it is not
  // worth guessing which was meant.
  const since = /^\d{4}-\d{2}-\d{2}/.test(String(req.query.since || ''))
    ? new Date(String(req.query.since).slice(0, 10) + 'T00:00:00').toISOString()
    : new Date(Date.now() - days * 86400000).toISOString()
  const g = (sql, p = []) => { try { return db.get(sql, p) } catch { return {} } }
  const sent = g('SELECT COUNT(*) c FROM email_log WHERE sent_at >= ?', [since]).c || 0
  const delivered = g("SELECT COUNT(*) c FROM email_log WHERE sent_at >= ? AND delivered_at IS NOT NULL", [since]).c || 0
  const opened = g('SELECT COUNT(*) c FROM email_log WHERE sent_at >= ? AND open_count > 0', [since]).c || 0
  const clicked = g('SELECT COUNT(*) c FROM email_log WHERE sent_at >= ? AND click_count > 0', [since]).c || 0
  const bounced = g("SELECT COUNT(*) c FROM email_log WHERE sent_at >= ? AND delivery_status IN ('bounce','dropped')", [since]).c || 0
  const spam = g("SELECT COUNT(*) c FROM email_log WHERE sent_at >= ? AND delivery_status = 'spamreport'", [since]).c || 0
  const topLinks = db.all(`SELECT url, COUNT(*) n FROM email_events WHERE event_type='click' AND occurred_at >= ? AND url IS NOT NULL GROUP BY url ORDER BY n DESC LIMIT 10`, [since])
  const engagedLeads = db.all(`SELECT c.id, c.first_name, c.last_name, c.agent_assigned, c.last_email_opened_at, c.last_email_clicked_at, c.email_open_count, c.email_click_count
    FROM clients c WHERE c.last_email_opened_at >= ? AND c.merged_into IS NULL ORDER BY c.last_email_opened_at DESC LIMIT 20`, [since])
  res.json({ days, since, sent, delivered, opened, clicked, bounced, spam, top_links: topLinks, engaged_leads: engagedLeads })
})

export default router
