// FSBO Education Sequence: 13 seller-education emails, one every 7 days (day 0 to day 84),
// each with its guide ATTACHED as a PDF (John, 2026-12-14), from the Hub Build Spec.
//
// Seeds two ordinary, UI-editable things, by name, so a re-run updates in place:
//   - 13 templates (Templates tab), category "FSBO Education", bodies from
//     scripts/fsbo-education/emails.json (built by scripts/fsbo-education/build-templates.mjs);
//   - one drip (Campaigns tab) whose steps point at those templates and carry
//     `attachments: ["fsbo-education/NN - <guide>.pdf"]`, read at send time from
//     server/assets/drip-attachments/ (server/drip-attachments.js).
//
// Nobody is enrolled. Enrolling is a separate, deliberate step: the trigger is John's call.
// pause_on_reply is OFF per the spec's stop rule: a normal reply does not end the sequence
// (the FSBO text campaign's rule). The Hub's own guards still apply on every send: 30-day
// hold after the lead emails us, 1 email a day / 2 a week, holidays, one active drip per lead.
//
// Usage: node scripts/fsbo-education-sequence.mjs [--dry] [--base <url>]
// Production only after John approves the release.
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const DRY = args.includes('--dry')
const BASE = args.includes('--base') ? args[args.indexOf('--base') + 1] : 'https://realestate-hub-1rzu.onrender.com'
const CAMPAIGN = 'FSBO Education Sequence'
const CATEGORY = 'FSBO Education'

const EMAILS = JSON.parse(fs.readFileSync(path.join(HERE, 'fsbo-education', 'emails.json'), 'utf8'))
if (EMAILS.length !== 13) { console.error(`expected 13 emails, found ${EMAILS.length}`); process.exit(1) }
const ATT = path.join(HERE, '..', 'server', 'assets', 'drip-attachments')
const missing = EMAILS.filter(e => !fs.existsSync(path.join(ATT, e.attachment)))
if (missing.length) { console.error('missing PDFs:', missing.map(e => e.attachment).join(', ')); process.exit(1) }

const pw = fs.readFileSync('C:/Users/USer/.claude/projects/c--Users-USer-Downloads-Claude-Code-Matt-Smith-Team/memory/.hub-automation-pw', 'utf8').trim()
const login = await fetch(BASE + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email: 'automation@mattsmithteam.com', password: pw }) }).then(r => r.json())
if (!login.token) { console.error('login failed'); process.exit(1) }
const H = { 'x-auth-token': login.token, 'content-type': 'application/json' }
// Every write is checked: a failed POST would otherwise leave a step with no template.
async function api(method, url, body) {
  const r = await fetch(BASE + url, { method, headers: H, ...(body ? { body: JSON.stringify(body) } : {}) })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(method + ' ' + url + ' -> ' + r.status + ' ' + (j.error || ''))
  return j
}
// The template images are served by THIS deploy. Seeding before it is live means broken images.
const probe = DRY ? null : await fetch(BASE + '/email/fsbo-education/logo_team_onlight.png', { method: 'HEAD' })
if (probe && (!probe.ok || !/image/.test(probe.headers.get('content-type') || ''))) { console.error('email images not served at ' + BASE + ' yet: deploy first'); process.exit(1) }

const existing = await api('GET', '/api/templates')
const byName = new Map((Array.isArray(existing) ? existing : (existing.templates || [])).map(t => [t.name, t]))

const stepIds = []
for (const e of EMAILS) {
  const payload = { name: e.name, type: 'email', category: CATEGORY, subject: e.subject, body: e.body, is_html: 1,
    tags: 'fsbo, seller-education, weekly' }
  const hit = byName.get(e.name)
  let id
  if (DRY) id = hit ? hit.id : '(new)'
  else if (hit) { await api('PUT', `/api/templates/${hit.id}`, payload); id = hit.id }
  else id = (await api('POST', '/api/templates', payload)).id
  if (!DRY && !(Number(id) > 0)) throw new Error('no template id for ' + e.name)
  stepIds.push({ e, id })
  console.log(`  ${String(e.n).padStart(2)}  tmpl ${String(id).padStart(5)}  ${e.subject}`)
}
if (DRY) { console.log('\n--dry: nothing written'); process.exit(0) }

const steps = stepIds.map(({ e, id }, i) => ({
  id: `fsboedu${String(e.n).padStart(2, '0')}`, template_id: Number(id), attachments: [e.attachment],
  delay_days: i === 0 ? 0 : 7, send_time: '09:00', send_time_end: '17:00', include_properties: false,
}))
const drips = await api('GET', '/api/drips')
const hitDrip = (Array.isArray(drips) ? drips : []).find(d => d.name === CAMPAIGN)
const dripPayload = {
  name: CAMPAIGN,
  description: '13 FSBO seller-education emails from Matt, one every 7 days. Each carries its Science of Selling a Home guide as a PDF attachment. A normal reply does not stop it; no automated replies.',
  steps, pause_on_reply: 0,
}
let dripId
if (hitDrip) { await api('PUT', `/api/drips/${hitDrip.id}`, dripPayload); dripId = hitDrip.id }
else dripId = (await api('POST', '/api/drips', dripPayload)).id
console.log(`\ncampaign "${CAMPAIGN}" -> drip ${dripId}, ${steps.length} steps, 7-day cadence, PDFs attached. Enrolled: nobody.`)
