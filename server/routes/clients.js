import { Router } from 'express'
import { marketingBlockedSql } from '../email-optout.js'
import crypto from 'crypto'
import db from '../database.js'
import { stopSequencesForClient, isStopStatus, activeSequencesForClient } from '../lead-sequences.js'
import { gradeFromRealistScore, BACKFILLED_FIELDS } from '../sierra-helper.js'
import { fubGet, fubConfigured } from '../fub-helper.js'
import { phoneSearchClauses } from '../phone-search.js'
import * as tagHistory from '../tag-history.js'
import { ensureState, releaseWrongNumberBlock } from '../ai-followup/state.js'
import { ensureStamped, prependNote, replaceNote, removeNote, splitNotes } from '../client-notes.js'
import { commSummaryReady } from '../comm-summary.js'
import { addressKey as addressKeyOf } from './admin.js'
import { tidyPlace } from './email.js'
import { carryFsboDecisionToSurvivor } from '../fsbo-followup.js'
import { toOffMarketDay } from '../off-market-date.js'

const router = Router()

// sql.js doesn't accept undefined, convert to null
const n = (v) => v === undefined ? null : v

function logActivity(action, entityType, entityId, details) {
  db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?, ?, ?, ?)', [action, entityType, entityId, details])
}

// Get counts per status for tabs
router.get('/status-counts', (req, res) => {
  const rows = db.all(`SELECT status, COUNT(*) as count FROM clients
    WHERE status IS NOT NULL AND status != ''
    GROUP BY status ORDER BY count DESC`)
  res.json(rows)
})

// Counts for the Clients page "Smart Lists" tabs (server-computed segments).
// These are the BADGE NUMBERS beside each smart list: one COUNT(*) over every lead per list
// (33 of them), and the whole set ran on every mount of the Clients tab before anyone clicked
// a list. They are counts on a sidebar, not a transaction: a couple of minutes stale is fine,
// and a list itself is always computed live when opened. So the set is computed once and
// reused for 2 minutes (re-landed from 3d7f1dc, 2026-12-02). ?timing=1 bypasses the cache so
// the diagnostic still measures real work.
const SMART_COUNT_TTL_MS = 2 * 60 * 1000
let _smartCounts = { at: 0, data: null }

// Badges that read the messages table are NOT counted on a page open (2026-12-03). Eight smart
// lists (responded_email, responded_text, cx_no_response, ...) test each lead's messages. Before
// Release 1.2 that froze the whole Hub for 20+ minutes: with no planner statistics, SQLite
// walked every incoming message once per lead (see the ANALYZE step in database.js). Since
// Release 1.3 they read the per-lead summary once its first fill is complete; their rules then
// no longer mention communications, so they count like any other badge. Until then they show
// a dot. ?heavy=1 includes them (diagnostic only). Every rule is in docs/SMART-LISTS.md.
const isHeavySmartList = key => /communications/i.test(SMART_LIST_SQL[key] || '')
export const HEAVY_SMART_LISTS = () => Object.keys(SMART_LIST_SQL).filter(isHeavySmartList)

router.get('/smart-lists', (req, res) => {
  // ?timing=1 reports how long each count takes. "The page is slow" is not a diagnosis;
  // this says WHICH list is slow, which is the only way to fix the right one.
  const timing = req.query.timing === '1' ? {} : null
  const heavy = req.query.heavy === '1'

  if (!timing && !heavy && _smartCounts.data && Date.now() - _smartCounts.at < SMART_COUNT_TTL_MS) {
    res.set('X-Cache', 'hit')
    res.set('X-Cache-Age-Ms', String(Date.now() - _smartCounts.at))
    return res.json(_smartCounts.data)
  }

  const out = {}
  for (const key of Object.keys(SMART_LIST_SQL)) {
    if (!heavy && isHeavySmartList(key)) continue
    const t0 = Date.now()
    try { out[key] = db.get(`SELECT COUNT(*) n FROM clients WHERE merged_into IS NULL AND ${SMART_LIST_SQL[key]}`).n }
    catch (e) { out[key] = 0 }
    if (timing) timing[key] = Date.now() - t0
  }
  if (!timing && !heavy) {
    _smartCounts = { at: Date.now(), data: out }
    res.set('X-Cache', 'miss')
  }
  res.json(timing ? { counts: out, ms: timing,
    total_ms: Object.values(timing).reduce((a, b) => a + b, 0),
    slowest: Object.entries(timing).sort((a, b) => b[1] - a[1]).slice(0, 6) } : out)
})

// Diagnostic: sample FUB texts/emails account-wide and report which are content-hidden,
// grouped by owning user/email account — pinpoints WHOSE sharing settings cause redaction.
router.get('/fub-privacy-probe', async (_req, res) => {
  try {
    const { fubGet } = await import('../fub-helper.js')
    const out = {}
    try {
      const u = await fubGet('/users', { limit: 50 })
      out.users = (u?.users || []).map(x => ({ id: x.id, name: x.name, role: x.role }))
    } catch (e) { out.users_error = e.message }
    try {
      const t = await fubGet('/textMessages', { limit: 50 })
      const items = t?.textmessages || []
      const agg = {}
      for (const m of items) {
        const k = `user:${m.userId ?? '?'} ${m.userName || ''}`.trim()
        agg[k] = agg[k] || { total: 0, hidden: 0 }
        agg[k].total++
        if (/hidden for privacy/i.test(String(m.message || ''))) agg[k].hidden++
      }
      out.texts = agg
      out.text_visible_sample = items.find(m => m.message && !/hidden for privacy/i.test(m.message))?.message?.slice(0, 60) || null
    } catch (e) { out.texts_error = e.message }
    try {
      const em = await fubGet('/emails', { limit: 50 })
      const items = em?.emails || []
      const agg = {}
      for (const m of items) {
        const k = `user:${m.userId ?? '?'} acct:${m.emailAccountId ?? '?'}`
        agg[k] = agg[k] || { total: 0, hidden: 0 }
        agg[k].total++
        if (m.showContent === false || /CONTENT HIDDEN/i.test(String(m.subject || ''))) agg[k].hidden++
      }
      out.emails = agg
    } catch (e) { out.emails_error = e.message }
    res.json(out)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Pull a lead's communication history (texts, emails, calls) from Follow Up Boss into the
// Hub timeline. Deduped by FUB record id (fub_text_/fub_email_/fub_call_ external ids), so
// it's rerunnable. ?dry=1 returns counts + a raw sample of each type without inserting.
router.post('/:id/import-fub-comms', async (req, res) => {
  try {
    const cid = Number(req.params.id)
    const client = db.get('SELECT * FROM clients WHERE id=?', [cid])
    if (!client) return res.status(404).json({ error: 'Client not found' })
    if (!client.fub_person_id) return res.status(400).json({ error: 'No FUB person linked to this lead' })
    const { fubGet } = await import('../fub-helper.js')
    const dry = req.query.dry === '1'
    const name = `${client.first_name || ''} ${client.last_name || ''}`.trim()
    const fetchAll = async (endpoint, listKey) => {
      const out = []
      for (let offset = 0; offset < 2000; offset += 100) {
        const j = await fubGet(endpoint, { personId: client.fub_person_id, limit: 100, offset })
        const items = j?.[listKey] || []
        out.push(...items)
        if (items.length < 100) break
      }
      return out
    }
    // Self-heal: remove redaction stubs imported by runs that predate the privacy guard.
    if (!dry) {
      db.run("DELETE FROM communications WHERE client_id=? AND external_id LIKE 'fub_text_%' AND body LIKE '%hidden for privacy%'", [cid])
      db.run("DELETE FROM communications WHERE client_id=? AND external_id LIKE 'fub_email_%' AND (COALESCE(subject,'') LIKE '%CONTENT HIDDEN%' OR COALESCE(preview,'') LIKE '%CONTENT HIDDEN%')", [cid])
    }
    const result = { dry, client: name, fub_person_id: client.fub_person_id }
    const specs = [
      { key: 'texts', endpoint: '/textMessages', listKey: 'textmessages', channel: 'text' },
      { key: 'emails', endpoint: '/emails', listKey: 'emails', channel: 'email' },
      { key: 'calls', endpoint: '/calls', listKey: 'calls', channel: 'call' },
    ]
    for (const spec of specs) {
      try {
        const items = await fetchAll(spec.endpoint, spec.listKey)
        result[spec.key] = { found: items.length, sample: items[0] || null }
        if (dry) continue
        let inserted = 0, dup = 0, hidden = 0
        for (const m of items) {
          // FUB redacts content when the API key's user lacks conversation visibility
          // ("* Body is hidden for privacy reasons *" / "[CONTENT HIDDEN]"). Skip those —
          // a timeline full of redaction stubs is worse than none. Fix on the FUB side:
          // use an API key from an owner/admin who can view all conversations, then rerun.
          if (spec.channel === 'text' && /hidden for privacy/i.test(String(m.message || ''))) { hidden++; continue }
          if (spec.channel === 'email' && (m.showContent === false || /CONTENT HIDDEN/i.test(String(m.subject || '')))) { hidden++; continue }
          const ext = `fub_${spec.channel}_${m.id}`
          if (db.get('SELECT id FROM communications WHERE external_id=?', [ext])) { dup++; continue }
          const incoming = (m.isIncoming ?? m.incoming ?? (String(m.direction || '').toLowerCase() === 'inbound')) ? true : false
          const when = m.created || m.createdAt || m.timestamp || m.updated || new Date().toISOString()
          const occurred = new Date(when).toISOString()
          let body = '', preview = ''
          if (spec.channel === 'text') { body = String(m.message || m.body || ''); preview = body.replace(/\s+/g, ' ').slice(0, 160) }
          else if (spec.channel === 'email') { body = String(m.body || m.bodyHtml || m.html || ''); preview = String(m.subject || '').slice(0, 160) || body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 160) }
          else { preview = [m.outcome, m.note].filter(Boolean).join(' — ').slice(0, 160) || (incoming ? 'Inbound call' : 'Outbound call') }
          db.run(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body, external_id, thread_key, status, duration_sec, occurred_at)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [spec.channel, incoming ? 'incoming' : 'outgoing', cid, name,
              incoming ? (m.fromNumber || m.fromEmail || client.phone || '') : '',
              incoming ? '' : (m.toNumber || m.toEmail || client.phone || ''),
              spec.channel === 'email' ? (m.subject || null) : null,
              preview, body, ext, `c${cid}_${spec.channel}`, 'read',
              spec.channel === 'call' ? (Number(m.duration) || null) : null, occurred])
          inserted++
        }
        result[spec.key].inserted = inserted
        result[spec.key].duplicates = dup
        result[spec.key].hidden_by_fub_privacy = hidden
      } catch (e) { result[spec.key] = { error: e.message } }
    }
    res.json(result)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// Remove a wrongly-attached FSBO listing from a lead (phone collision: the number matched
// but this person isn't the owner). Clears the FSBO fields, pulls them from the FSBO
// follow-up sequence, and sets fsbo_excluded so the master sync never re-attaches it.
router.post('/:id/remove-fsbo', (req, res) => {
  const id = Number(req.params.id)
  const c = db.get('SELECT id, fsbo_status FROM clients WHERE id=?', [id])
  if (!c) return res.status(404).json({ error: 'client not found' })
  db.run(`UPDATE clients SET fsbo_status=NULL, fsbo_status_at=NULL, fsbo_list_date=NULL,
            fsbo_dom=NULL, fsbo_notes=NULL, fsbo_link=NULL, fsbo_listings=NULL,
            fsbo_excluded=1, updated_at=? WHERE id=?`, [new Date().toISOString(), id])
  try { db.run("UPDATE fsbo_followups SET status='stopped' WHERE client_id=?", [id]) } catch {}
  res.json({ ok: true, id })
})

// Get just the IDs matching a filter (for "select all" mass actions)
// By default returns ALL matching IDs regardless of email/opt-out status.
// Pass ?email_ready=1 to only return clients with valid email + not opted out (for bulk email button).
router.get('/ids', (req, res) => {
  const lim = Math.floor(Number(req.query.limit))
  const limit = lim > 0 ? Math.min(lim, 50000) : 10000   // non-positive or junk = the default
  const filterInput = { ...req.query }
  if (req.query.email_ready === '1' || req.query.email_ready === 'true') {
    filterInput.has_email = '1'
    filterInput.exclude_optouts = '1'
  }
  const { where, params } = buildClientFilter(filterInput)
  // Honor the on-screen sort so "select first N" grabs the SAME top N the user sees.
  // pageIdsSql is the list's own first pass, so the order (ties included) is identical, and
  // the communication sorts work here too (they used to fail: "no such column: last_text_in").
  // Object.hasOwn: a sort name like `constructor` must not reach the SQL (security release).
  const orderBy = (Object.hasOwn(SORT_OPTIONS, req.query.sort) && SORT_OPTIONS[req.query.sort]) || 'updated_at DESC'
  const ids = db.all(`${pageIdsSql(where, orderBy)} LIMIT ?`,
    [...params, limit]).map(r => r.id)
  res.json({ ids, count: ids.length })
})

// Lightweight breakdown - just counts, no rows
router.get('/breakdown', (req, res) => {
  const total = db.get('SELECT COUNT(*) as c FROM clients').c
  const buyers = db.get("SELECT COUNT(*) as c FROM clients WHERE type IN ('buyer','both')").c
  const sellers = db.get("SELECT COUNT(*) as c FROM clients WHERE type IN ('seller','both')").c
  res.json({ total, buyers, sellers })
})

// Build the WHERE clause + params from query/body filters
// Paste-a-full-address support: "3191 SILVER OAK TRL, MARION, IA 52302" typed into
// the Address field splits into address/city/state/zip and gets its casing fixed
// (directionals stay NE/SW, ordinals stay 1st/2nd, states go IA). Mixed-case input
// is respected — only ALL-CAPS / all-lowercase text is re-cased.
export function smartParseAddress(raw) {
  const clean = String(raw || '').trim().replace(/\s+/g, ' ')
  if (!clean) return null
  // The casing rule itself lives with tidyName in routes/email.js, so a street typed
  // in here and the same street arriving from Sierra are cased by one piece of code.
  const fixCase = tidyPlace
  const parts = clean.split(',').map(p => p.trim()).filter(Boolean)
  let street = clean, city = null, state = null, zip = null
  const stZip = /^([A-Za-z]{2}|iowa)\.?\s*(\d{5})(?:-\d{4})?$/i
  const zipOnly = /^(\d{5})(?:-\d{4})?$/
  const cityStZip = /^(.+?)[\s]+([A-Za-z]{2}|iowa)\.?\s+(\d{5})(?:-\d{4})?$/i
  let m
  if (parts.length >= 3 && (m = parts[parts.length - 1].match(stZip))) {
    state = m[1]; zip = m[2]; city = parts[parts.length - 2]; street = parts.slice(0, -2).join(', ')
  } else if (parts.length >= 4 && (m = parts[parts.length - 1].match(zipOnly))) {
    zip = m[1]; state = parts[parts.length - 2]; city = parts[parts.length - 3]; street = parts.slice(0, -3).join(', ')
  } else if (parts.length >= 2 && (m = parts[parts.length - 1].match(cityStZip))) {
    city = m[1]; state = m[2]; zip = m[3]; street = parts.slice(0, -1).join(', ')
  } else if (parts.length === 2 && (m = parts[1].match(stZip))) {
    // "1606 Hunters Green Way Marion, IA 52302" — no comma between street and city.
    // Split off state+zip, then peel the city from the street's tail: 1-2 words after
    // the last street-suffix/directional word are the city; otherwise city stays blank.
    state = m[1]; zip = m[2]; street = parts[0]
    const words = street.split(' ')
    const SUFFIX = /^(RD|ST|AVE|DR|CT|LN|CIR|TRL|BLVD|PKWY|TER|PL|WAY|RIDGE|RUN|LOOP|NE|NW|SE|SW|ROAD|STREET|AVENUE|DRIVE|COURT|LANE|CIRCLE|TRAIL|BOULEVARD|PARKWAY|TERRACE|PLACE)\.?$/i
    for (let tail = 2; tail >= 1; tail--) {
      if (words.length > tail + 1 && SUFFIX.test(words[words.length - tail - 1]) && words.slice(-tail).every(w => /^[A-Za-z.'-]+$/.test(w))) {
        city = words.slice(-tail).join(' '); street = words.slice(0, -tail).join(' '); break
      }
    }
  }
  const out = { address: fixCase(street) }
  if (city) out.city = fixCase(city)
  if (state) out.state = /^iowa$/i.test(state) ? 'IA' : state.toUpperCase()
  if (zip) out.zip = zip
  return out
}

export function buildClientFilter(q) {
  let where = ' WHERE 1=1'
  const params = []
  // Hide records that were merged into another client (kept for history, not shown).
  if (!q.include_merged) where += ' AND merged_into IS NULL'

  // ---- Follow-Up Coverage criteria (from the followup_coverage summary table) ----
  if (q.coverage_status) {
    const arr = String(q.coverage_status).split(',').map(s => s.trim()).filter(s => ['protected', 'at_risk', 'unprotected', 'snoozed', 'excluded'].includes(s))
    if (arr.length) where += ` AND clients.id IN (SELECT client_id FROM followup_coverage WHERE coverage_status IN (${arr.map(s => `'${s}'`).join(',')}))`
  }
  if (q.relationship_level) {
    const arr = String(q.relationship_level).split(',').map(s => s.trim()).filter(s => ['never_connected', 'connected', 'qualified', 'active_opportunity', 'client'].includes(s))
    if (arr.length) where += ` AND clients.id IN (SELECT client_id FROM followup_coverage WHERE relationship_level IN (${arr.map(s => `'${s}'`).join(',')}))`
  }
  if (q.coverage_overdue === '1') where += ' AND clients.id IN (SELECT client_id FROM followup_coverage WHERE overdue_by_days > 0)'
  if (q.snoozed === '1') where += ' AND clients.snooze_until IS NOT NULL'
  if (q.snoozed === '0') where += ' AND clients.snooze_until IS NULL'
  if (q.no_owner === '1') where += " AND (clients.agent_assigned IS NULL OR trim(clients.agent_assigned) = '')"
  if (q.next_action === 'none') where += " AND EXISTS (SELECT 1 FROM followup_coverage fc WHERE client_id = clients.id AND next_action_at IS NULL AND coverage_status IN ('unprotected','at_risk'))"
  if (q.next_action === 'has') where += ' AND clients.id IN (SELECT client_id FROM followup_coverage WHERE next_action_at IS NOT NULL)'
  if (q.days_since_contact_min) { where += ' AND EXISTS (SELECT 1 FROM followup_coverage fc WHERE client_id = clients.id AND days_since_contact >= ?)'; params.push(Number(q.days_since_contact_min) || 0) }

  // Type filter: 'buyer' / 'seller' includes 'both' (clients flagged as both buyer & seller match either filter)
  if (q.type === 'buyer') {
    where += " AND type IN ('buyer', 'both')"
  } else if (q.type === 'seller') {
    where += " AND type IN ('seller', 'both')"
  } else if (q.type === 'both') {
    where += " AND type = 'both'"
  } else if (q.type) {
    where += ' AND type = ?'; params.push(q.type)
  }

  // Single status (legacy)
  if (q.status) { where += ' AND status = ?'; params.push(q.status) }

  // Multi-status include/exclude
  if (q.statuses_include) {
    const arr = Array.isArray(q.statuses_include) ? q.statuses_include : q.statuses_include.split(',').filter(Boolean)
    if (arr.length) {
      where += ' AND status IN (' + arr.map(() => '?').join(',') + ')'
      params.push(...arr)
    }
  }
  if (q.statuses_exclude) {
    const arr = Array.isArray(q.statuses_exclude) ? q.statuses_exclude : q.statuses_exclude.split(',').filter(Boolean)
    if (arr.length) {
      where += ' AND (status IS NULL OR status NOT IN (' + arr.map(() => '?').join(',') + '))'
      params.push(...arr)
    }
  }

  // Tags include - lead must have ANY of these tags (OR logic)
  if (q.tags_include) {
    const arr = Array.isArray(q.tags_include) ? q.tags_include : q.tags_include.split(',').map(s => s.trim()).filter(Boolean)
    if (arr.length) {
      where += ' AND (' + arr.map(() => 'tags LIKE ?').join(' OR ') + ')'
      arr.forEach(tag => params.push(`%"${tag}"%`))
    }
  }
  // Tags exclude - lead must NOT have any of these tags
  if (q.tags_exclude) {
    const arr = Array.isArray(q.tags_exclude) ? q.tags_exclude : q.tags_exclude.split(',').map(s => s.trim()).filter(Boolean)
    for (const tag of arr) {
      where += ' AND (tags IS NULL OR tags NOT LIKE ?)'
      params.push(`%"${tag}"%`)
    }
  }

  // Zip include/exclude
  if (q.zips_include) {
    const arr = Array.isArray(q.zips_include) ? q.zips_include : q.zips_include.split(',').map(s => s.trim()).filter(Boolean)
    if (arr.length) {
      where += ' AND zip IN (' + arr.map(() => '?').join(',') + ')'
      params.push(...arr)
    }
  }
  if (q.zips_exclude) {
    const arr = Array.isArray(q.zips_exclude) ? q.zips_exclude : q.zips_exclude.split(',').map(s => s.trim()).filter(Boolean)
    if (arr.length) {
      where += ' AND (zip IS NULL OR zip NOT IN (' + arr.map(() => '?').join(',') + '))'
      params.push(...arr)
    }
  }

  // City include/exclude
  if (q.cities_include) {
    const arr = Array.isArray(q.cities_include) ? q.cities_include : q.cities_include.split(',').map(s => s.trim()).filter(Boolean)
    if (arr.length) {
      where += ' AND city IN (' + arr.map(() => '?').join(',') + ')'
      params.push(...arr)
    }
  }
  if (q.cities_exclude) {
    const arr = Array.isArray(q.cities_exclude) ? q.cities_exclude : q.cities_exclude.split(',').map(s => s.trim()).filter(Boolean)
    if (arr.length) {
      where += ' AND (city IS NULL OR city NOT IN (' + arr.map(() => '?').join(',') + '))'
      params.push(...arr)
    }
  }

  // Viewed-cities include/exclude ("where they're looking" — from FUB property views).
  // fub_viewed_cities is a comma-joined string, so match ANY requested city as a substring.
  if (q.viewed_cities_include) {
    const arr = Array.isArray(q.viewed_cities_include) ? q.viewed_cities_include : q.viewed_cities_include.split(',').map(s => s.trim()).filter(Boolean)
    if (arr.length) {
      where += ' AND (' + arr.map(() => 'fub_viewed_cities LIKE ?').join(' OR ') + ')'
      arr.forEach(c => params.push(`%${c}%`))
    }
  }
  if (q.viewed_cities_exclude) {
    const arr = Array.isArray(q.viewed_cities_exclude) ? q.viewed_cities_exclude : q.viewed_cities_exclude.split(',').map(s => s.trim()).filter(Boolean)
    for (const c of arr) { where += ' AND (fub_viewed_cities IS NULL OR fub_viewed_cities NOT LIKE ?)'; params.push(`%${c}%`) }
  }

  // Source include/exclude
  if (q.sources_include) {
    const arr = Array.isArray(q.sources_include) ? q.sources_include : q.sources_include.split(',').map(s => s.trim()).filter(Boolean)
    if (arr.length) {
      where += ' AND source IN (' + arr.map(() => '?').join(',') + ')'
      params.push(...arr)
    }
  }
  if (q.sources_exclude) {
    const arr = Array.isArray(q.sources_exclude) ? q.sources_exclude : q.sources_exclude.split(',').map(s => s.trim()).filter(Boolean)
    if (arr.length) {
      where += ' AND (source IS NULL OR source NOT IN (' + arr.map(() => '?').join(',') + '))'
      params.push(...arr)
    }
  }

  // Assigned agent include/exclude. Use the sentinel '__unassigned__' to match leads with no agent.
  if (q.agents_include) {
    const arr = Array.isArray(q.agents_include) ? q.agents_include : q.agents_include.split(',').map(s => s.trim()).filter(Boolean)
    if (arr.length) {
      const named = arr.filter(a => a !== '__unassigned__'), parts = []
      if (named.length) { parts.push('agent_assigned IN (' + named.map(() => '?').join(',') + ')'); params.push(...named) }
      if (arr.includes('__unassigned__')) parts.push("(agent_assigned IS NULL OR TRIM(agent_assigned) = '')")
      if (parts.length) where += ' AND (' + parts.join(' OR ') + ')'
    }
  }
  if (q.agents_exclude) {
    const arr = Array.isArray(q.agents_exclude) ? q.agents_exclude : q.agents_exclude.split(',').map(s => s.trim()).filter(Boolean)
    const named = arr.filter(a => a !== '__unassigned__')
    if (named.length) { where += ' AND (agent_assigned IS NULL OR agent_assigned NOT IN (' + named.map(() => '?').join(',') + '))'; params.push(...named) }
    if (arr.includes('__unassigned__')) where += " AND agent_assigned IS NOT NULL AND TRIM(agent_assigned) != ''"
  }

  // Has email / has phone (with / without)
  if (q.has_email === '1' || q.has_email === 'true') where += " AND email IS NOT NULL AND TRIM(email) != ''"
  else if (q.has_email === '0') where += " AND (email IS NULL OR TRIM(email) = '')"
  if (q.has_phone === '1' || q.has_phone === 'true') where += " AND phone IS NOT NULL AND TRIM(phone) != ''"
  else if (q.has_phone === '0') where += " AND (phone IS NULL OR TRIM(phone) = '')"
  if (q.exclude_optouts === '1' || q.exclude_optouts === 'true') {
    // Opted out of OUR email; a Sierra listing-alert unsubscribe alone does not count.
    where += ` AND NOT ${marketingBlockedSql()}`
  }

  // Email status filter
  if (q.email_statuses) {
    const arr = Array.isArray(q.email_statuses) ? q.email_statuses : q.email_statuses.split(',').filter(Boolean)
    if (arr.length) {
      // A blank status counts as Unknown (John, 2026-12-08): about 160 leads have none, including
      // every lead whose bad address was replaced, and an IN list can never match a blank.
      const blank = arr.includes('Unknown') ? " OR email_status IS NULL OR email_status = ''" : ''
      where += ' AND (email_status IN (' + arr.map(() => '?').join(',') + ')' + blank + ')'
      params.push(...arr)
    }
  }

  // Lead score min/max
  if (q.score_min) {
    where += ' AND CAST(lead_score AS INTEGER) >= ?'
    params.push(Number(q.score_min))
  }
  if (q.score_max) {
    where += ' AND CAST(lead_score AS INTEGER) <= ?'
    params.push(Number(q.score_max))
  }

  // Visits min/max
  if (q.visits_min) {
    where += ' AND visits >= ?'
    params.push(Number(q.visits_min))
  }
  if (q.visits_max) {
    where += ' AND visits <= ?'
    params.push(Number(q.visits_max))
  }

  // Activity date filters - "active in past N days"
  if (q.activity_days) {
    where += " AND sierra_update_date IS NOT NULL AND sierra_update_date >= datetime('now', ?)"
    params.push(`-${Number(q.activity_days)} days`)
  }
  // Created in past N days (new leads)
  if (q.created_days) {
    where += " AND sierra_creation_date IS NOT NULL AND sierra_creation_date >= datetime('now', ?)"
    params.push(`-${Number(q.created_days)} days`)
  }
  // Inactive for N+ days (need re-engagement)
  if (q.inactive_days) {
    where += " AND (sierra_update_date IS NULL OR sierra_update_date < datetime('now', ?))"
    params.push(`-${Number(q.inactive_days)} days`)
  }

  // FUB listing-activity filters (property/listing views from Follow Up Boss).
  // Only clients who have viewed listings.
  if (q.has_listing_views === '1' || q.has_listing_views === 'true') {
    where += " AND last_fub_activity_at IS NOT NULL AND last_fub_activity_at != ''"
  }
  // Actually viewed properties: N+ distinct listings (from stored FUB property views).
  // Stricter than has_listing_views — guarantees the lead has homes to show.
  if (q.properties_viewed_min) {
    where += " AND (SELECT COUNT(DISTINCT prop_mls) FROM fub_activity fa WHERE fa.client_id = clients.id AND fa.prop_mls IS NOT NULL AND fa.prop_mls != '') >= ?"
    params.push(Number(q.properties_viewed_min))
  }
  // Last listing visit at LEAST N days ago (e.g. 90+ => older, cold).
  if (q.fub_days_min) {
    where += " AND last_fub_activity_at IS NOT NULL AND last_fub_activity_at <= datetime('now', ?)"
    params.push(`-${Number(q.fub_days_min)} days`)
  }
  // Last listing visit at MOST N days ago (e.g. within 30 => recent, hot).
  if (q.fub_days_max) {
    where += " AND last_fub_activity_at IS NOT NULL AND last_fub_activity_at >= datetime('now', ?)"
    params.push(`-${Number(q.fub_days_max)} days`)
  }

  // ---- Drip campaign enrollment filters ----
  // in_drip = '1' -> only leads currently enrolled in an ACTIVE drip
  // in_drip = '0' -> only leads NOT in any active drip
  // drip_id (optional) -> scope the include/exclude to one specific campaign
  if (q.in_drip === '1' || q.in_drip === 'true') {
    where += " AND EXISTS (SELECT 1 FROM drip_enrollments de WHERE de.client_id = clients.id AND de.status = 'active'"
    if (q.drip_id) { where += ' AND de.drip_id = ?'; params.push(Number(q.drip_id)) }
    where += ')'
  } else if (q.in_drip === '0' || q.in_drip === 'false') {
    where += " AND NOT EXISTS (SELECT 1 FROM drip_enrollments de WHERE de.client_id = clients.id AND de.status = 'active'"
    if (q.drip_id) { where += ' AND de.drip_id = ?'; params.push(Number(q.drip_id)) }
    where += ')'
  }

  // Address present / absent
  if (q.has_address === '1') {
    where += " AND address IS NOT NULL AND TRIM(address) != ''"
  } else if (q.has_address === '0') {
    where += " AND (address IS NULL OR TRIM(address) = '')"
  }

  // ---- Property criteria filters (from saved search) ----
  // "Looking for price ≥ X" — the lead's price ceiling has to allow X
  if (q.search_price_at_least) {
    where += ' AND search_price_max IS NOT NULL AND search_price_max >= ?'
    params.push(Number(q.search_price_at_least))
  }
  // "Looking for price ≤ X" — the lead's price floor has to allow X
  if (q.search_price_at_most) {
    where += ' AND (search_price_min IS NULL OR search_price_min <= ?)'
    params.push(Number(q.search_price_at_most))
  }
  // Lead is willing to pay at least this much (their max ≥ value)
  if (q.search_max_price_min) {
    where += ' AND search_price_max >= ?'
    params.push(Number(q.search_max_price_min))
  }
  if (q.search_max_price_max) {
    where += ' AND search_price_max <= ?'
    params.push(Number(q.search_max_price_max))
  }
  // Beds/baths/sqft minimums the lead is looking for
  if (q.search_beds_min) {
    where += ' AND search_beds_min >= ?'
    params.push(Number(q.search_beds_min))
  }
  if (q.search_beds_max) {
    where += ' AND search_beds_min <= ?'
    params.push(Number(q.search_beds_max))
  }
  if (q.search_baths_min) {
    where += ' AND search_baths_min >= ?'
    params.push(Number(q.search_baths_min))
  }
  if (q.search_sqft_min) {
    where += ' AND search_sqft_min >= ?'
    params.push(Number(q.search_sqft_min))
  }
  // Has at least one saved search
  if (q.has_saved_search === '1') {
    where += ' AND has_saved_search = 1'
  }

  // ---- Realist enrichment filters ----
  if (q.realist_value_min) {
    where += ' AND realist_market_value >= ?'
    params.push(Number(q.realist_value_min))
  }
  if (q.realist_value_max) {
    where += ' AND realist_market_value <= ?'
    params.push(Number(q.realist_value_max))
  }
  if (q.realist_year_built_min) {
    where += ' AND realist_year_built >= ?'
    params.push(Number(q.realist_year_built_min))
  }
  if (q.realist_year_built_max) {
    where += ' AND realist_year_built <= ?'
    params.push(Number(q.realist_year_built_max))
  }
  if (q.realist_sell_score_min) {
    where += ' AND realist_sell_score >= ?'
    params.push(Number(q.realist_sell_score_min))
  }
  if (q.realist_owner_occupied === '1') {
    where += ' AND realist_owner_occupied = 1'
  }
  if (q.realist_owner_occupied === '0') {
    where += ' AND realist_owner_occupied = 0'
  }
  if (q.has_realist === '1') {
    where += ' AND realist_property_id IS NOT NULL'
  }
  // FSBO master file: only clients carrying an fsbo_status (Available / Off Market).
  if (q.has_fsbo_status === '1' || q.has_fsbo_status === 1 || q.has_fsbo_status === true) {
    where += " AND fsbo_status IS NOT NULL AND fsbo_status != ''"
  }
  const fsboStatuses = q.fsbo_statuses_include
    ? (Array.isArray(q.fsbo_statuses_include) ? q.fsbo_statuses_include : String(q.fsbo_statuses_include).split(',').filter(Boolean))
    : []
  if (fsboStatuses.length) {
    where += ' AND fsbo_status IN (' + fsboStatuses.map(() => '?').join(',') + ')'
    fsboStatuses.forEach(s => params.push(s))
  }
  // Property types (any-of)
  const searchTypes = q.search_property_types
    ? (Array.isArray(q.search_property_types) ? q.search_property_types : String(q.search_property_types).split(',').filter(Boolean))
    : []
  if (searchTypes.length) {
    where += ' AND (' + searchTypes.map(() => 'search_property_types LIKE ?').join(' OR ') + ')'
    searchTypes.forEach(t => params.push(`%"${t}"%`))
  }
  // Regions (any-of)
  const searchRegions = q.search_regions
    ? (Array.isArray(q.search_regions) ? q.search_regions : String(q.search_regions).split(',').filter(Boolean))
    : []
  if (searchRegions.length) {
    where += ' AND (' + searchRegions.map(() => 'search_regions LIKE ?').join(' OR ') + ')'
    searchRegions.forEach(r => params.push(`%${r}%`))
  }

  // Search
  if (q.search) {
    const term = `%${q.search}%`
    const clauses = [
      'first_name LIKE ?', 'last_name LIKE ?', "(first_name || ' ' || last_name) LIKE ?",
      'email LIKE ?', 'phone LIKE ?',
      'address LIKE ?', 'city LIKE ?', 'zip LIKE ?',
      'source LIKE ?', 'agent_assigned LIKE ?',
    ]
    const searchParams = Array(clauses.length).fill(term)
    // Any phone format finds the lead, and alternate numbers count too (see phone-search.js).
    const phone = phoneSearchClauses(q.search)
    clauses.push(...phone.clauses)
    searchParams.push(...phone.params)
    where += ' AND (' + clauses.join(' OR ') + ')'
    params.push(...searchParams)
  }

  // Last outgoing email / text recency. op 'less' = sent within N days; 'more' = NOT sent in
  // the last N days (last was longer ago, or never). Uses the communications feed.
  const recency = (channel, op, days) => {
    const n = Math.floor(Number(days))
    if (!['more', 'less'].includes(op) || !(n > 0)) return
    const sub = `EXISTS (SELECT 1 FROM communications co WHERE co.client_id=clients.id AND co.channel='${channel}' AND co.direction='outgoing' AND co.occurred_at >= datetime('now','-${n} days'))`
    where += op === 'less' ? ` AND ${sub}` : ` AND NOT ${sub}`
  }
  recency('email', q.last_email_op, q.last_email_days)
  recency('text', q.last_text_op, q.last_text_days)

  // Off Market Date recency (cancelled/expired): went off market more/less than N days ago.
  if (['more', 'less'].includes(q.off_market_op)) {
    const n = Math.floor(Number(q.off_market_days))
    if (n > 0) {
      where += q.off_market_op === 'more'
        ? ` AND off_market_date IS NOT NULL AND off_market_date != '' AND ${OFF_MARKET_DAY} <= date('now','-${n} days')`
        : ` AND off_market_date IS NOT NULL AND off_market_date != '' AND ${OFF_MARKET_DAY} >= date('now','-${n} days')`
    }
  }

  // FSBO Days on Market: more/less than N days. fsbo_dom is stored as a numeric string, so cast.
  if (['more', 'less'].includes(q.fsbo_dom_op)) {
    const n = Math.floor(Number(q.fsbo_dom_days))
    if (n >= 0) {
      where += q.fsbo_dom_op === 'more'
        ? " AND fsbo_dom IS NOT NULL AND fsbo_dom != '' AND CAST(fsbo_dom AS INTEGER) > ?"
        : " AND fsbo_dom IS NOT NULL AND fsbo_dom != '' AND CAST(fsbo_dom AS INTEGER) < ?"
      params.push(n)
    }
  }

  // Email engagement filters (tracked opens/clicks from the SendGrid Event Webhook rollups).
  // email_opened / email_clicked: 'ever' | 'never' | '<N>' (within the last N days).
  for (const [param, col] of [['email_opened', 'last_email_opened_at'], ['email_clicked', 'last_email_clicked_at']]) {
    const v = String(q[param] || '')
    if (v === 'ever') where += ` AND ${col} IS NOT NULL`
    else if (v === 'never') where += ` AND ${col} IS NULL`
    else if (/^\d+$/.test(v)) where += ` AND ${col} >= datetime('now','-${Number(v)} days')`
  }
  if (q.email_opens_min && /^\d+$/.test(String(q.email_opens_min))) where += ` AND COALESCE(email_open_count,0) >= ${Number(q.email_opens_min)}`
  if (q.email_clicks_min && /^\d+$/.test(String(q.email_clicks_min))) where += ` AND COALESCE(email_click_count,0) >= ${Number(q.email_clicks_min)}`

  // "Last Text Sent" state: never texted (no outgoing text ever) vs has been texted. Lets you
  // filter, from the Last Text Sent column, the leads we have not yet texted.
  if (q.texted_out === 'never') where += " AND NOT EXISTS (SELECT 1 FROM communications co WHERE co.client_id=clients.id AND co.channel='text' AND co.direction='outgoing')"
  else if (q.texted_out === 'yes') where += " AND EXISTS (SELECT 1 FROM communications co WHERE co.client_id=clients.id AND co.channel='text' AND co.direction='outgoing')"

  // FSBO / Cancelled-Expired category include/exclude. Lets you isolate or hide prospecting
  // leads on any view (e.g. show only the Watch leads that are NOT FSBO / Cancelled-Expired).
  // Matches the same signals the tabs + smart lists use: the structured columns first, then a
  // tag/source substring fallback. Values: 'only' (include only these) | 'exclude' (hide these).
  const FSBO_PRED = "((fsbo_status IS NOT NULL AND fsbo_status != '') OR lower(coalesce(tags,'') || ' ' || coalesce(source,'')) LIKE '%fsbo%')"
  const CX_PRED = "((mls_status IS NOT NULL AND mls_status != '') OR lower(coalesce(tags,'') || ' ' || coalesce(source,'')) LIKE '%expired%' OR lower(coalesce(tags,'') || ' ' || coalesce(source,'')) LIKE '%cancelled%' OR lower(coalesce(tags,'') || ' ' || coalesce(source,'')) LIKE '%canceled%')"
  if (q.fsbo_mode === 'only') where += ' AND ' + FSBO_PRED
  else if (q.fsbo_mode === 'exclude') where += ' AND NOT ' + FSBO_PRED
  if (q.cx_mode === 'only') where += ' AND ' + CX_PRED
  else if (q.cx_mode === 'exclude') where += ' AND NOT ' + CX_PRED

  // AI Applied: has the AI been applied to this lead (enrolled/managed, or it has sent an AI
  // text). 'yes' = applied, 'no' = never touched by the AI.
  if (q.ai_applied === 'yes' || q.ai_applied === 'no') {
    const sub = `(EXISTS (SELECT 1 FROM ai_lead_state s WHERE s.client_id=clients.id AND s.ai_managed=1) OR EXISTS (SELECT 1 FROM communications co WHERE co.client_id=clients.id AND co.sent_by_type IN ('ai','fsbo_ai')))`
    where += q.ai_applied === 'yes' ? ` AND ${sub}` : ` AND NOT ${sub}`
  }

  // Smart lists — server-computed segments (Clients page "Smart Lists" tabs). Static SQL only
  // (no user input), so injected as a literal predicate.
  if (q.smart && SMART_LIST_SQL[q.smart]) where += ' AND ' + SMART_LIST_SQL[q.smart]

  return { where, params }
}

// Past client = closed status OR a genuine "past client" tag (excluding the E-Alerts
// unsubscribe noise tag). Kept as a reusable fragment for the smart lists below.
const PAST_CLIENT_SQL = "(lower(coalesce(clients.status,''))='closed' OR (lower(coalesce(clients.tags,'')) LIKE '%past client%' AND lower(coalesce(clients.tags,'')) NOT LIKE '%unsubscribed%'))"

// Each smart list is a correlated predicate against clients.id (matches buildClientFilter's style).
// Dead / DNC / archived / STOP never belong in a prospecting smart list.
const WORKABLE = `(lower(COALESCE(clients.status,'')) NOT IN ('junk','donotcontact','archived')
  AND COALESCE(clients.hub_text_opt_out,0) = 0)`

// Marion condos, from the MLS export John supplied (condo_properties). It is the only
// authoritative statement of what IS a condo: FUB's property.type comes through empty on
// this account and listings.property_type is unpopulated (John, 2026-10-08).
//
// prop_price is free text like "265000" or "$265,000", so the digits are what compare.
const CONDO_PRICE = `CAST(REPLACE(REPLACE(REPLACE(fa.prop_price,'$',''),',',''),' ','') AS REAL)`

export const SMART_LIST_SQL = {
  // EVERYONE WHO ASKED WHAT THEIR HOME IS WORTH (John, 2026-10-28).
  //
  // Two sources, OR'd, because neither alone is the whole set:
  //   activity_log  - one 'home_value_submission' row per submission, written by the
  //                   intake. This is the authoritative record and reaches back furthest.
  //   the site tag  - added to the lead at the same moment. Kept because a lead can carry
  //                   it from a Sierra sync without the intake ever having run.
  // A repeat requester has several log rows and appears once, which is what EXISTS gives.
  //
  // Dead and DNC are excluded, as asked. Deliberately NOT the WORKABLE predicate: that also
  // drops hub_text_opt_out, and someone who stopped our TEXTS still asked what their house
  // is worth and still belongs on this list - the home value campaign is email.
  // EXCLUDING SOMEONE BY HAND: tag the record `HV: Exclude - <reason>`.
  //
  // Deleting their submission row would be the quick fix, but it is true history. The tag
  // keeps the record and its log intact and takes it off THIS list only.
  //
  // The marker is deliberately specific to home value. It started as `Not a Lead`, which
  // was wrong the first time it met a real case: Kim Vipond is a PAST CLIENT who sold with
  // another agent (John, 2026-10-28) — not a lead to exclude everywhere, just not a home
  // value prospect. A generic phrase would also have followed her into every list written
  // later. Reasons in use: `internal test` (John's own 2026-10-08 submission),
  // `sold with another agent`.
  home_value_requested:
    `(lower(COALESCE(clients.status,'')) NOT IN ('junk','donotcontact','archived')
      AND clients.tags NOT LIKE '%HV: Exclude%'
      AND (clients.tags LIKE '%cedarrapidsmetroareahomevalue.sierrasellersites.com%'
           OR EXISTS (SELECT 1 FROM activity_log al
                       WHERE al.entity_type = 'client' AND al.entity_id = clients.id
                         AND al.action = 'home_value_submission')))`,

  // Viewed a Marion condo between $150k and $300k, ever. A single view counts.
  // Two separate EXISTS rather than one join with an OR: an OR across two different
  // columns cannot use either index, which is what made this a full scan of 38k view
  // rows for every one of 46k clients.
  // The Oct 2026 past-client blast list — all 66 READY rows of
  // past-clients-sierra-blast-ready-2026-10-09.csv. Tag-driven, so adding or removing
  // someone is a tag edit and the list follows (John, 2026-10-09).
  //
  // NO_MARKETING is deliberately NOT filtered here. It is an imported tag from the
  // 2026-05-11 bulk load, always paired with NO_TEXT, present on thousands of records,
  // created by nothing in this codebase and honoured by nothing in it either -
  // emailHardBlock checks email_status and isBlockedEmail, and a real opt-out is decided by
  // marketingBlockedSql (server/email-optout.js; a Sierra listing-alert unsubscribe alone is
  // not one, John 2026-12-08). Filtering on NO_MARKETING excluded ten past
  // clients the source file had already cleared, whose OptOutFlags column was empty.
  //
  // The real blocks still apply through WORKABLE and the send path's own checks.
  past_client_blast_ready:
    `(${WORKABLE} AND clients.tags LIKE '%Blast Ready 2026-10-09%'
      AND COALESCE(clients.email,'') <> ''
      AND NOT ${marketingBlockedSql('clients')}
      AND COALESCE(clients.email_status,'') NOT IN ('ReportedAsSpam','WrongAddress'))`,

  // Marion Condo · Viewers and · Owners were removed (John, 2026-12-08). Their data stays:
  // fub_activity.marion_condo_band and condo_properties are untouched, and the rules are in
  // docs/SMART-LISTS.md and git history if the lists are wanted back.

  // Past client who came back to the website in the last 30 days after being away 180+ days
  // (a recent FUB visit with NO prior visit in the 180 days before it).
  returned_past_client:
    `(${PAST_CLIENT_SQL} AND EXISTS (
        SELECT 1 FROM fub_activity fa1
        WHERE fa1.client_id = clients.id AND fa1.occurred_at >= datetime('now','-30 days')
          AND NOT EXISTS (
            SELECT 1 FROM fub_activity fa2
            WHERE fa2.client_id = clients.id AND fa2.occurred_at < fa1.occurred_at
              AND fa2.occurred_at >= datetime(fa1.occurred_at, '-180 days'))))`,
  // Past client we have NOT sent an email to in the last 90 days (outgoing email on the feed).
  past_client_no_email:
    `(${PAST_CLIENT_SQL} AND NOT EXISTS (
        SELECT 1 FROM communications co
        WHERE co.client_id = clients.id AND co.channel='email' AND co.direction='outgoing'
          AND co.occurred_at >= datetime('now','-90 days')))`,
  // Very active: 20+ DISTINCT listings viewed in the last 30 days.
  most_active:
    `((SELECT COUNT(DISTINCT fa.prop_mls) FROM fub_activity fa
        WHERE fa.client_id = clients.id AND fa.prop_mls IS NOT NULL AND fa.prop_mls != ''
          AND fa.occurred_at >= datetime('now','-30 days')) >= 20)`,
  // Replied to one of our emails (an incoming email on the feed), excluding Junk / DNC.
  responded_email:
    `(EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id AND co.channel='email' AND co.direction='incoming')
      AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact'))`,
  // Replied to one of our texts (an incoming text on the feed), excluding Junk / DNC.
  responded_text:
    `(EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id AND co.channel='text' AND co.direction='incoming')
      AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact'))`,
  // Hot right now: a live PROSPECT who viewed in the last 24 hours (either activity source).
  // Excludes junk/DNC, past clients + Closed, FSBO, Cancelled/Expired imports, and Pending —
  // this is meant to surface active buyer/seller leads worth reaching today, not those buckets.
  viewed_24h:
    `((EXISTS (SELECT 1 FROM fub_activity fa WHERE fa.client_id = clients.id AND fa.occurred_at >= datetime('now','-1 day'))
        OR EXISTS (SELECT 1 FROM lead_activity la WHERE la.client_id = clients.id AND la.created_at >= datetime('now','-1 day')))
      AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact','closed','pending','archived')
      AND (clients.fsbo_status IS NULL OR clients.fsbo_status = '')
      AND lower(coalesce(clients.tags,'')) NOT LIKE '%past client%'
      AND lower(coalesce(clients.tags,'') || ' ' || coalesce(clients.source,'')) NOT LIKE '%fsbo%'
      AND lower(coalesce(clients.tags,'') || ' ' || coalesce(clients.source,'')) NOT LIKE '%expired%'
      AND lower(coalesce(clients.tags,'') || ' ' || coalesce(clients.source,'')) NOT LIKE '%cancelled%')`,
  // Opened one of our emails in the last 7 days (tracked opens; soft signal). Excludes
  // Junk/DNC and Closed/Pending — a working list of leads warming up by email.
  email_engaged_7d:
    `(clients.last_email_opened_at >= datetime('now','-7 days')
      AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact','closed','pending'))`,
  // Clicked an email link in the last 7 days but hasn't messaged us since the click —
  // a strong follow-up signal (clicks carry more weight than opens).
  email_clicked_no_reply:
    `(clients.last_email_clicked_at >= datetime('now','-7 days')
      AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact')
      AND NOT EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id
        AND co.direction='incoming' AND co.occurred_at >= clients.last_email_clicked_at))`,
  // FSBO with 14+ days on market that we have NOT texted yet (no outgoing text ever). Excludes Junk / DNC.
  fsbo_dom14_untexted:
    `(clients.fsbo_status IS NOT NULL AND clients.fsbo_status != ''
      AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact')
      AND clients.fsbo_dom IS NOT NULL AND clients.fsbo_dom != '' AND CAST(clients.fsbo_dom AS INTEGER) >= 14
      AND NOT EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id AND co.channel='text' AND co.direction='outgoing'))`,
  // Cancelled/Expired that have not responded — no INCOMING text from them. Uses the SAME
  // definition as the Cancelled/Expired list tab (status new/qualify/watch + an MLS/Sierra
  // Cancelled/Expired tag) so this is a strict subset of that tab, not a broader population.
  cx_no_response:
    `(clients.status IN ('new','qualify','watch')
      AND (clients.tags LIKE '%"Sierra: Cancelled"%' OR clients.tags LIKE '%"Sierra: Expired"%'
           OR clients.tags LIKE '%"MLS: Cancelled"%' OR clients.tags LIKE '%"MLS: Expired"%')
      AND NOT EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id AND co.channel='text' AND co.direction='incoming'))`,
  // FSBO with 14+ days on market that we have NOT texted in the last 14 days (may have texted earlier). Excludes Junk / DNC.
  fsbo_dom14_no_text_2w:
    `(clients.fsbo_status IS NOT NULL AND clients.fsbo_status != ''
      AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact')
      AND clients.fsbo_dom IS NOT NULL AND clients.fsbo_dom != '' AND CAST(clients.fsbo_dom AS INTEGER) >= 14
      AND NOT EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id AND co.channel='text' AND co.direction='outgoing' AND co.occurred_at >= datetime('now','-14 days')))`,
  // ==== FSBO CAMPAIGN lists (server/fsbo-followup.js evaluator is authoritative;
  // these are fast SQL views of the campaign state + the approach to the threshold) ====
  // Available FSBOs at DOM 10-13 — reaching the auto-campaign threshold soon.
  fsbo_reaching_dom14:
    `(clients.fsbo_status='Available'
      AND CAST(COALESCE(NULLIF(clients.fsbo_dom,''),'0') AS INTEGER) BETWEEN 10 AND 13)`,
  // Actively enrolled in the FSBO campaign with a future send.
  fsbo_campaign_active:
    `(EXISTS (SELECT 1 FROM fsbo_followups ff WHERE ff.client_id = clients.id AND ff.status='active'))`,
  // FSBO campaign leads who responded — humans own these conversations now.
  fsbo_campaign_responded:
    `(EXISTS (SELECT 1 FROM fsbo_followups ff WHERE ff.client_id = clients.id AND (ff.status='responded' OR ff.replied=1)))`,
  // ==== AI AUTO-ENROLLMENT lists (server/ai-enrollment.js is the authoritative
  // evaluator; the candidate list is a fast SQL APPROXIMATION of its cheap pre-filter) ====
  // New-status leads that LOOK auto-enrollable (textable, non-prospecting source, not
  // FSBO/C-E-tracked, AI not already on). The evaluator may still defer/exclude them.
  ai_enroll_candidates:
    `(lower(coalesce(clients.status,''))='new'
      AND clients.phone IS NOT NULL AND clients.phone != ''
      AND COALESCE(clients.hub_text_opt_out,0)=0 AND COALESCE(clients.sms_undeliverable,0)=0
      AND (clients.fsbo_status IS NULL OR clients.fsbo_status='')
      AND (clients.mls_status IS NULL OR clients.mls_status='')
      AND lower(trim(coalesce(clients.source,''))) NOT IN ('realist','import','imported','csv import','piesync','forewarn','batchleads','fsbo','fsbo zillow','expired','expired/cancelled mls','cancelled','cancel','withdrawn','foreclosure','foreclosures')
      AND trim(coalesce(clients.first_name,'')) != '' AND trim(coalesce(clients.last_name,'')) != ''
      AND clients.first_name NOT LIKE '%@%' AND clients.last_name NOT LIKE '%@%'
      AND lower(coalesce(clients.tags,'') || ' ' || coalesce(clients.source,'')) NOT LIKE '%mls: expired%'
      AND lower(coalesce(clients.tags,'') || ' ' || coalesce(clients.source,'')) NOT LIKE '%mls: cancelled%'
      AND NOT EXISTS (SELECT 1 FROM cx_campaign cx WHERE cx.client_id = clients.id)
      AND NOT EXISTS (SELECT 1 FROM ai_lead_state s WHERE s.client_id = clients.id AND (s.ai_managed=1 OR s.ai_enabled=1 OR s.auto_enroll_excluded=1)))`,
  // Leads the engine actually enrolled today (either lane), from the audit log.
  ai_enrolled_today:
    `(EXISTS (SELECT 1 FROM ai_enrollment_log el WHERE el.client_id = clients.id
        AND el.enrolled=1 AND date(el.enrolled_at)=date('now')))`,
  // ==== FOLLOW-UP COVERAGE lists (driven by the followup_coverage summary table —
  // one authoritative evaluator in server/followup-coverage.js, never re-derived here) ====
  // The headline list: meaningful (connected+) leads with NO future action of any kind.
  falling_through_cracks:
    `(clients.id IN (SELECT client_id FROM followup_coverage WHERE coverage_status = 'unprotected'
        AND relationship_level IN ('connected','qualified','active_opportunity','client')))`,
  // Prime/Active pipeline statuses with no future coverage — regardless of relationship level.
  active_no_next_action:
    `(clients.status IN ('prime','active')
      AND clients.id IN (SELECT client_id FROM followup_coverage WHERE coverage_status = 'unprotected'))`,
  connected_sellers_going_cold:
    `(clients.id IN (SELECT client_id FROM followup_coverage WHERE risk_flags LIKE '%seller_going_cold%'))`,
  connected_buyers_going_cold:
    `(clients.id IN (SELECT client_id FROM followup_coverage WHERE risk_flags LIKE '%buyer_going_cold%'))`,
  high_intent_no_human:
    `(clients.id IN (SELECT client_id FROM followup_coverage WHERE risk_flags LIKE '%high_intent_no_human_contact%' AND coverage_status IN ('unprotected','at_risk')))`,
  followup_overdue:
    `(clients.id IN (SELECT client_id FROM followup_coverage WHERE overdue_by_days > 0 AND coverage_status IN ('at_risk','unprotected')))`,
  // Snoozes waking in the next 7 days (or already due) — plan the week's re-engagement.
  snooze_waking:
    `(clients.snooze_until IS NOT NULL AND clients.snooze_until <= datetime('now','+7 days'))`,
  past_clients_due:
    `(lower(coalesce(clients.status,'')) = 'closed'
      AND clients.id IN (SELECT client_id FROM followup_coverage WHERE coverage_status IN ('unprotected','at_risk')))`,
  // Meaningful leads with nobody responsible — an operational error, not a lead state.
  ownerless_meaningful:
    `((clients.agent_assigned IS NULL OR trim(clients.agent_assigned) = '')
      AND clients.id IN (SELECT client_id FROM followup_coverage WHERE relationship_level IN ('connected','qualified','active_opportunity','client')))`,
  // ==== NOT IN MARKET lists ====
  // Confirmed no-current-intent leads recently moved in (review window).
  nim_recent:
    `(clients.status = 'not_in_market' AND clients.not_in_market_at >= datetime('now','-30 days'))`,
  // Annual recheck due or coming within 30 days — the intentional yearly touch.
  nim_recheck_due:
    `(clients.status = 'not_in_market' AND EXISTS (SELECT 1 FROM tasks t WHERE t.related_type='client' AND t.related_id=clients.id
        AND t.title='Annual Not in Market Recheck' AND t.status NOT IN ('done','completed','cancelled','canceled')
        AND t.due_date <= date('now','+30 days')))`,
  // Signals they may be BACK: meaningful inbound message in 14d, or real browsing again.
  nim_possible_return:
    `(clients.status = 'not_in_market'
      AND (EXISTS (SELECT 1 FROM communications co WHERE co.client_id=clients.id AND co.direction='incoming' AND co.occurred_at >= datetime('now','-14 days'))
           OR (SELECT COUNT(*) FROM fub_activity fa WHERE fa.client_id=clients.id AND fa.occurred_at >= datetime('now','-7 days')) >= 3))`,
  // AI-managed leads whose engine has no scheduled next action (and nothing else covers them).
  ai_no_next_action:
    `(EXISTS (SELECT 1 FROM ai_lead_state s WHERE s.client_id = clients.id AND s.ai_enabled = 1)
      AND NOT EXISTS (SELECT 1 FROM ai_scheduled_actions a WHERE a.client_id = clients.id AND a.state = 'pending')
      AND clients.id IN (SELECT client_id FROM followup_coverage WHERE coverage_status IN ('unprotected','at_risk')))`,
}

// ---- The eight message-based lists, answered from the per-lead summary (Release 1.3) ----
// Same meaning as the rules above, but read from comm_summary (one small row per lead, see
// server/comm-summary.js) instead of each lead's messages in the ~1 GB communications table.
// Why each one is the same:
//   "no outgoing email since X"     = latest outgoing email is before X (or none)
//   "has replied by email/text"     = at least one incoming email/text
//   "never texted"                  = zero outgoing texts
//   "no incoming message since X"   = latest incoming message (any channel) is before X (or none)
// Checked lead-for-lead against the rules above on a copy of the 3 Dec backup, and in
// test/comm-summary.test.mjs. Until the summary's first fill is complete, the rules above are
// used, exactly as before.
const CS = col => `(SELECT cs.${col} FROM comm_summary cs WHERE cs.client_id = clients.id)`
const NOT_JUNK_DNC = `lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact')`
const FSBO_DOM14 = `clients.fsbo_status IS NOT NULL AND clients.fsbo_status != ''
      AND ${NOT_JUNK_DNC}
      AND clients.fsbo_dom IS NOT NULL AND clients.fsbo_dom != '' AND CAST(clients.fsbo_dom AS INTEGER) >= 14`
export const SMART_LIST_SQL_SUMMARY = {
  past_client_no_email:
    `(${PAST_CLIENT_SQL} AND COALESCE(${CS('last_email_out')}, '') < datetime('now','-90 days'))`,
  responded_email: `(COALESCE(${CS('email_in_n')}, 0) > 0 AND ${NOT_JUNK_DNC})`,
  responded_text: `(COALESCE(${CS('text_in_n')}, 0) > 0 AND ${NOT_JUNK_DNC})`,
  email_clicked_no_reply:
    `(clients.last_email_clicked_at >= datetime('now','-7 days') AND ${NOT_JUNK_DNC}
      AND COALESCE(${CS('last_in_any')}, '') < clients.last_email_clicked_at)`,
  fsbo_dom14_untexted: `(${FSBO_DOM14} AND COALESCE(${CS('text_out_n')}, 0) = 0)`,
  cx_no_response:
    `(clients.status IN ('new','qualify','watch')
      AND (clients.tags LIKE '%"Sierra: Cancelled"%' OR clients.tags LIKE '%"Sierra: Expired"%'
           OR clients.tags LIKE '%"MLS: Cancelled"%' OR clients.tags LIKE '%"MLS: Expired"%')
      AND COALESCE(${CS('text_in_n')}, 0) = 0)`,
  fsbo_dom14_no_text_2w:
    `(${FSBO_DOM14} AND COALESCE(${CS('last_text_out')}, '') < datetime('now','-14 days'))`,
  nim_possible_return:
    `(clients.status = 'not_in_market'
      AND (COALESCE(${CS('last_in_any')}, '') >= datetime('now','-14 days')
           OR (SELECT COUNT(*) FROM fub_activity fa WHERE fa.client_id=clients.id AND fa.occurred_at >= datetime('now','-7 days')) >= 3))`,
}
// The original message-table rules, kept for the fallback and for the equivalence tests.
export const SMART_LIST_SQL_MESSAGES = Object.fromEntries(Object.keys(SMART_LIST_SQL_SUMMARY).map(k => [k, SMART_LIST_SQL[k]]))
// Every reader (badges, the list route, the Dashboard, automation audiences) keeps using
// SMART_LIST_SQL[key]; for these eight keys it now answers from the summary once it is ready.
for (const k of Object.keys(SMART_LIST_SQL_SUMMARY)) {
  Object.defineProperty(SMART_LIST_SQL, k, {
    enumerable: true, configurable: false,
    get: () => (commSummaryReady() ? SMART_LIST_SQL_SUMMARY[k] : SMART_LIST_SQL_MESSAGES[k]),
  })
}

// off_market_date is stored two ways: 'YYYY-MM-DD' (typed in the Hub) and 'MM/DD/YYYY' (the
// Expired master sheet, written as-is). SQLite's date() reads only the first, so 121 of 181
// sheet dates came back NULL and sank below everything under "newest first": December's new
// Cancelled/Expired leads never reached the top (John, 2026-12-07). This reads both as a
// 'YYYY-MM-DD' day, single-digit month or day included; anything else stays NULL. Every writer
// now stores YYYY-MM-DD (off-market-date.js) and boot converts the old ones, so this is the
// safety net for a value that arrives some other way.
export const OFF_MARKET_DAY = `(CASE WHEN off_market_date LIKE '%/%/%' THEN date(printf('%04d-%02d-%02d',
  substr(substr(off_market_date, instr(off_market_date,'/')+1), instr(substr(off_market_date, instr(off_market_date,'/')+1),'/')+1, 4),
  substr(off_market_date, 1, instr(off_market_date,'/')-1),
  substr(substr(off_market_date, instr(off_market_date,'/')+1), 1, instr(substr(off_market_date, instr(off_market_date,'/')+1),'/')-1)))
  ELSE date(off_market_date) END)`

// Map sort key to SQL ORDER BY. Every entry gets a final `id ASC` tiebreak at query time
// (totalOrder below) unless it already ends on id.
export const SORT_OPTIONS = {
  // The only sort with a UNIQUE key, and so the only one that is safe to page through.
  // Every other option ties — thousands of rows share a NULL sierra_update_date — and
  // SQLite orders ties arbitrarily, so paging 5,000 at a time silently skipped and
  // duplicated rows. A bulk audit that walks the whole file must ask for this one
  // (found while auditing name formatting, 2026-09-29).
  id_asc: 'id ASC',
  recent_activity: 'sierra_update_date DESC NULLS LAST',
  // "Recently Added" must mean WHEN THE LEAD LANDED IN THE HUB. register_date is
  // the Sierra/FUB website-registration date, which prospecting leads never have:
  // Cancelled/Expired and FSBO leads are created straight from the master files,
  // so 1,705 of 1,712 C/E leads had no register/Sierra date and the whole list
  // sorted to the bottom as blanks — the newest ones looked missing and the top
  // of the list froze at the last lead that happened to register on the website
  // (John, 2026-09-23). created_at is the final fallback so every lead sorts.
  // SAME DAY, MOST RECENT FIRST (John, 2026-10-23).
  //
  // register_date is a DATE with no time: five leads off the Ranmar ad all carried
  // "2026-10-23", so they tied on the only key the sort had and came back in whatever
  // order SQLite felt like. They landed oldest-first under a newest-first sort.
  //
  // So sort by the calendar DAY first, taken from whichever source supplied it, and break
  // the tie with the most precise timestamp that row actually has. The day is compared via
  // substr so a row with a bare date and a row with a full timestamp are judged on the same
  // thing; without it, anything lacking register_date would outrank the whole day. id last,
  // so the order is total and a refresh never reshuffles equal rows.
  recent_added: "substr(COALESCE(NULLIF(register_date,''), sierra_creation_date, created_at),1,10) DESC NULLS LAST, replace(COALESCE(sierra_creation_date, created_at, register_date),' ','T') DESC, id DESC",
  most_visits: 'visits DESC',
  least_visits: 'visits ASC',
  fsbo_available_first: "CASE fsbo_status WHEN 'Available' THEN 0 WHEN 'Off Market' THEN 1 ELSE 2 END ASC, updated_at DESC",
  fsbo_offmarket_first: "CASE fsbo_status WHEN 'Off Market' THEN 0 WHEN 'Available' THEN 1 ELSE 2 END ASC, updated_at DESC",
  fsbo_dom_high: 'CAST(fsbo_dom AS INTEGER) DESC NULLS LAST',
  fsbo_dom_low: 'CAST(fsbo_dom AS INTEGER) ASC NULLS LAST',
  // Listing price (John, 2026-09-24). One Price column serves both prospecting
  // lists, so the sort has to read whichever field the lead actually carries:
  // FSBO leads price from the master file, Cancelled/Expired from the MLS record.
  // Both are text columns, so CAST before comparing or '$99,000' outranks '$525,000'.
  // A 0 is not a price — NULLIF keeps priceless leads out of the top of the ascending sort.
  price_high: `CAST(NULLIF(COALESCE(NULLIF(fsbo_price,''), NULLIF(mls_list_price,'')), '0') AS REAL) DESC NULLS LAST`,
  price_low: `CAST(NULLIF(COALESCE(NULLIF(fsbo_price,''), NULLIF(mls_list_price,'')), '0') AS REAL) ASC NULLS LAST`,
  highest_score: 'CAST(lead_score AS INTEGER) DESC NULLS LAST',
  lowest_score: 'CAST(lead_score AS INTEGER) ASC NULLS LAST',
  off_market_recent: `${OFF_MARKET_DAY} DESC NULLS LAST`,
  off_market_oldest: `${OFF_MARKET_DAY} ASC NULLS LAST`,
  name_az: 'last_name ASC, first_name ASC',
  name_za: 'last_name DESC, first_name DESC',
  zip_az: "NULLIF(zip,'') ASC NULLS LAST",
  zip_za: "NULLIF(zip,'') DESC NULLS LAST",
  recent_update: 'updated_at DESC',
  // Mirror of recent_added, so flipping the column reverses what you were looking at
  // rather than producing a different ordering within each day.
  oldest_first: "substr(COALESCE(NULLIF(register_date,''), sierra_creation_date, created_at),1,10) ASC NULLS LAST, replace(COALESCE(sierra_creation_date, created_at, register_date),' ','T') ASC, id ASC",
  // Follow Up Boss last web visit (most/least active)
  recent_fub_visit: 'last_fub_activity_at DESC NULLS LAST',
  oldest_fub_visit: 'last_fub_activity_at ASC NULLS LAST',
  // Realist enrichment sorts
  highest_value: 'realist_market_value DESC NULLS LAST',
  lowest_value: 'realist_market_value ASC NULLS LAST',
  highest_sell_score: 'realist_sell_score DESC NULLS LAST',
  lowest_sell_score: 'realist_sell_score ASC NULLS LAST',
  newest_built: 'realist_year_built DESC NULLS LAST',
  oldest_built: 'realist_year_built ASC NULLS LAST',
  highest_last_sale: 'realist_last_sale_price DESC NULLS LAST',
  // Follow-Up Coverage sorts (scalar subqueries against the coverage summary table)
  most_overdue: '(SELECT fc.overdue_by_days FROM followup_coverage fc WHERE fc.client_id=clients.id) DESC NULLS LAST',
  longest_since_contact: '(SELECT fc.days_since_contact FROM followup_coverage fc WHERE fc.client_id=clients.id) DESC NULLS LAST',
  coverage_risk: "(SELECT CASE fc.coverage_status WHEN 'unprotected' THEN 0 WHEN 'at_risk' THEN 1 WHEN 'snoozed' THEN 2 WHEN 'protected' THEN 3 ELSE 4 END FROM followup_coverage fc WHERE fc.client_id=clients.id) ASC NULLS LAST",
  next_action_soonest: '(SELECT fc.next_action_at FROM followup_coverage fc WHERE fc.client_id=clients.id) ASC NULLS LAST',
  highest_ai_intent: '(SELECT fc.intent_score FROM followup_coverage fc WHERE fc.client_id=clients.id) DESC NULLS LAST',
  // Hub-tracked site activity (last 14 days). Uses a correlated subquery
  // against lead_activity; with the index on (client_id, created_at) this
  // is acceptable for the typical clients page size.
  hub_activity: "(SELECT COUNT(*) FROM lead_activity la WHERE la.client_id = clients.id AND la.created_at >= datetime('now','-14 days')) DESC, sierra_update_date DESC NULLS LAST",
  // Communication recency — sort by latest inbound text / inbound email / outbound call.
  // These reference the computed aliases added to the rows SELECT below.
  last_text_recent: 'last_text_in DESC NULLS LAST',
  last_text_oldest: 'last_text_in ASC NULLS LAST',
  last_email_recent: 'last_email_in DESC NULLS LAST',
  last_email_oldest: 'last_email_in ASC NULLS LAST',
  last_email_out_recent: 'last_email_out DESC NULLS LAST',
  last_email_out_oldest: 'last_email_out ASC NULLS LAST',
  last_call_recent: 'last_call_made DESC NULLS LAST',
  last_call_oldest: 'last_call_made ASC NULLS LAST',
  last_text_any_recent: 'last_text_any DESC NULLS LAST',
  last_text_any_oldest: 'last_text_any ASC NULLS LAST',
  last_text_out_recent: 'last_text_out DESC NULLS LAST',
  last_text_out_oldest: 'last_text_out ASC NULLS LAST',
  last_email_opened_recent: 'last_email_opened_at DESC NULLS LAST',
  last_email_opened_oldest: 'last_email_opened_at ASC NULLS LAST',
  last_email_clicked_recent: 'last_email_clicked_at DESC NULLS LAST',
  last_email_clicked_oldest: 'last_email_clicked_at ASC NULLS LAST',
  email_opens_high: 'COALESCE(email_open_count,0) DESC',
  email_clicks_high: 'COALESCE(email_click_count,0) DESC',
}

// Correlated per-lead comm-recency columns (list columns). MAX(occurred_at) of an inbound
// text, inbound email, outbound call, etc., plus the follow-up coverage summary.
//
// COST (P0-2, 2026-12-02): these used to be computed in the same statement that sorts and
// pages. SQLite evaluates result columns for every row that enters the ORDER BY sorter, not
// only the rows it returns, and each MAX() walks that lead's whole message history, so one
// Clients page load did thousands of lookups for leads nobody would see, with the whole
// (synchronous) server frozen meanwhile. They are now computed ONLY for the page's own ids
// (listRowsFor), except a column the chosen sort orders by (pageIdsSql), which has to exist
// for every candidate row - that is what is being sorted.
const COMM_RECENCY_COLS = {
  last_text_in: "(SELECT MAX(co.occurred_at) FROM communications co WHERE co.client_id=clients.id AND co.channel='text'  AND co.direction='incoming')",
  last_email_in: "(SELECT MAX(co.occurred_at) FROM communications co WHERE co.client_id=clients.id AND co.channel='email' AND co.direction='incoming')",
  last_email_out: "(SELECT MAX(co.occurred_at) FROM communications co WHERE co.client_id=clients.id AND co.channel='email' AND co.direction='outgoing')",
  last_call_made: "(SELECT MAX(co.occurred_at) FROM communications co WHERE co.client_id=clients.id AND co.channel='call'  AND co.direction='outgoing')",
  last_text_any: "(SELECT MAX(co.occurred_at) FROM communications co WHERE co.client_id=clients.id AND co.channel='text')",
  last_text_out: "(SELECT MAX(co.occurred_at) FROM communications co WHERE co.client_id=clients.id AND co.channel='text' AND co.direction='outgoing')",
  coverage_status: '(SELECT fc.coverage_status FROM followup_coverage fc WHERE fc.client_id=clients.id)',
  fc_next_action_at: '(SELECT fc.next_action_at FROM followup_coverage fc WHERE fc.client_id=clients.id)',
  fc_next_action_type: '(SELECT fc.next_action_type FROM followup_coverage fc WHERE fc.client_id=clients.id)',
  fc_days_since_contact: '(SELECT fc.days_since_contact FROM followup_coverage fc WHERE fc.client_id=clients.id)',
  fc_last_meaningful_at: '(SELECT fc.last_meaningful_contact_at FROM followup_coverage fc WHERE fc.client_id=clients.id)',
}
export const COMM_RECENCY_SELECT = Object.entries(COMM_RECENCY_COLS).map(([alias, sql]) => `,\n  ${sql} AS ${alias}`).join('')

// A TOTAL order. Most sorts tie (thousands of NULL sierra_update_date, visits = 0, bulk-stamped
// updated_at) and SQLite orders ties arbitrarily - with LIMIT/OFFSET not even consistently
// from one page to the next, which is how paging skipped and repeated leads. id ASC is the
// order the old single statement gave ties on a full ordering, and with the
// idx_clients_sierra_upd (DESC) index it costs nothing: the index already yields ties in
// rowid order. (id DESC would force a sort.)
function totalOrder(orderBy) {
  return /\bid (ASC|DESC)$/.test(orderBy) ? orderBy : `${orderBy}, id ASC`
}

// Pass 1: the ordered ids, carrying only the computed column(s) the ORDER BY names.
function pageIdsSql(where, orderBy) {
  const needed = Object.entries(COMM_RECENCY_COLS).filter(([alias]) => new RegExp(`(?<![\\w.])${alias}\\b`).test(orderBy))
  return `SELECT id${needed.map(([alias, sql]) => `, ${sql} AS ${alias}`).join('')} FROM clients${where} ORDER BY ${totalOrder(orderBy)}`
}

// Pass 2: full rows + every comm column, for just these ids, returned in the given order.
// Runs synchronously right after pass 1 on the one shared connection, so nothing can change
// in between.
function listRowsFor(ids) {
  if (!ids.length) return []
  const rows = db.all(`SELECT *${COMM_RECENCY_SELECT} FROM clients WHERE id IN (${ids.map(() => '?').join(',')})`, ids)
  const byId = new Map(rows.map(r => [r.id, r]))
  return ids.map(id => byId.get(id)).filter(Boolean)
}

router.get('/', (req, res) => {
  const lim = Math.floor(Number(req.query.limit))
  const limit = lim > 0 ? Math.min(lim, 5000) : 100   // non-positive or junk = the default (pass 2 binds one variable per id)
  const offset = Number(req.query.offset) || 0
  const { where, params } = buildClientFilter(req.query)

  const sortKey = req.query.sort || 'recent_activity'
  const orderBy = (Object.hasOwn(SORT_OPTIONS, sortKey) && SORT_OPTIONS[sortKey]) || SORT_OPTIONS.recent_activity

  const total = db.get(`SELECT COUNT(*) as c FROM clients${where}`, params).c
  const page = db.all(`${pageIdsSql(where, orderBy)} LIMIT ? OFFSET ?`, [...params, limit, offset])
  const rows = listRowsFor(page.map(r => r.id))

  res.set('X-Total-Count', String(total))
  res.set('X-Page-Limit', String(limit))
  res.set('X-Page-Offset', String(offset))
  res.json(rows)
})

// ---- P2-5: duplicate detection + safe merge ----
// Find likely duplicate clients grouped by normalized phone (last 10) or exact name+zip.
// READ-ONLY audit: which 'new' leads look like an existing Past Client (status='closed'
// or tagged "past client") by phone / email / address / name? Reports only; changes nothing.
router.get('/audit/new-vs-past', (req, res) => {
  const normName = (f, l) => `${f || ''} ${l || ''}`.toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\b[a-z]\b/g, ' ').replace(/\s+/g, ' ').trim()
  const normPhone = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : '' }
  const normEmail = (e) => { const s = String(e || '').trim().toLowerCase(); return (!s || s.includes('notvalidemail.com')) ? '' : s }
  const normAddr = (a) => { let s = String(a || '').toLowerCase().split(',')[0].replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim(); return (/\d/.test(s) && s.replace(/\d/g, '').trim().length >= 4) ? s : '' }
  // A GENUINE past-client tag is any "past client" tag EXCEPT the automation-noise
  // "Past Client Unsubscribed to E-Alerts" (created by an e-alert unsubscribe automation,
  // not a real past client). CavesservicesLLC tags ARE genuine (Hunter's past clients).
  const isGenuinePC = (tagsStr) => String(tagsStr || '').split(',').some(t => { const x = t.toLowerCase(); return x.includes('past client') && !x.includes('unsubscribed') })
  const past = db.all("SELECT id, first_name, last_name, phone, email, address, status, tags FROM clients WHERE lower(status)='closed' OR lower(coalesce(tags,'')) LIKE '%past client%'")
    .filter(p => String(p.status || '').toLowerCase() === 'closed' || isGenuinePC(p.tags))
  // Recs carry their normalized keys so we can score field overlap PER past record
  // (name+address to the SAME record = same person; name to one + address to another = noise).
  const recs = past.map(p => ({ id: p.id, name: `${p.first_name || ''} ${p.last_name || ''}`.trim(), status: p.status,
    nk: normName(p.first_name, p.last_name), pk: normPhone(p.phone), ek: normEmail(p.email), ak: normAddr(p.address) }))
  const byName = new Map(), byPhone = new Map(), byEmail = new Map(), byAddr = new Map()
  const add = (map, k, r) => { if (!k) return; if (!map.has(k)) map.set(k, []); map.get(k).push(r) }
  for (const r of recs) { add(byName, r.nk, r); add(byPhone, r.pk, r); add(byEmail, r.ek, r); add(byAddr, r.ak, r) }

  // (A) New-status leads that carry a GENUINE past-client tag (noise tag excluded) — mis-status.
  const taggedNew = db.all("SELECT id, first_name, last_name, tags FROM clients WHERE lower(status)='new' AND lower(coalesce(tags,'')) LIKE '%past client%'")
    .filter(t => isGenuinePC(t.tags))

  const news = db.all("SELECT id, first_name, last_name, phone, email, address FROM clients WHERE lower(status)='new'")
  const high = [], weak = []
  for (const n of news) {
    const nm = normName(n.first_name, n.last_name), ph = normPhone(n.phone), em = normEmail(n.email), ad = normAddr(n.address)
    const cand = new Map()
    for (const [k, map] of [[nm, byName], [ph, byPhone], [em, byEmail], [ad, byAddr]]) if (k && map.has(k)) for (const r of map.get(k)) if (r.id !== n.id) cand.set(r.id, r)
    if (!cand.size) continue
    let best = null
    for (const r of cand.values()) {
      const f = []
      if (nm && r.nk === nm) f.push('name')
      if (ph && r.pk === ph) f.push('phone')
      if (em && r.ek === em) f.push('email')
      if (ad && r.ak === ad) f.push('address')
      if (!best || f.length > best.f.length) best = { r, f }
    }
    const f = best.f
    // Same person = email match, OR name matches the SAME record as a phone/email/address.
    const isHigh = f.includes('email') || (f.includes('name') && (f.includes('phone') || f.includes('email') || f.includes('address')))
    const row = { new_id: n.id, new_name: `${n.first_name || ''} ${n.last_name || ''}`.trim(), fields: f, past: { id: best.r.id, name: best.r.name, status: best.r.status } }
    ;(isHigh ? high : weak).push(row)
  }
  res.json({
    definition: "past = status 'closed' OR tag contains 'past client'; new = status 'new'. Fields scored per past record.",
    past_pool: recs.length, new_pool: news.length,
    tagged_in_new_count: taggedNew.length,
    tagged_in_new_sample: taggedNew.slice(0, 40).map(t => ({ id: t.id, name: `${t.first_name || ''} ${t.last_name || ''}`.trim() })),
    high_confidence_count: high.length, high_confidence_sample: high.slice(0, 60),
    weak_count: weak.length, weak_sample: weak.slice(0, 25),
  })
})

// READ-ONLY: inspect which "past client"-containing tags exist (to separate a genuine
// "Past Client" tag from automation noise like "Past Client Unsubscribed to E-Alerts").
router.get('/audit/past-client-tags', (req, res) => {
  const rows = db.all("SELECT tags FROM clients WHERE lower(coalesce(tags,'')) LIKE '%past client%'")
  const tagCounts = new Map()
  for (const r of rows) for (const t of String(r.tags || '').split(',').map(s => s.trim()).filter(Boolean)) if (t.toLowerCase().includes('past client')) tagCounts.set(t, (tagCounts.get(t) || 0) + 1)
  const distinct = [...tagCounts.entries()].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count)
  const taggedNew = db.all("SELECT id, first_name, last_name, tags FROM clients WHERE lower(status)='new' AND lower(coalesce(tags,'')) LIKE '%past client%'")
  const withTags = taggedNew.map(t => ({ id: t.id, name: `${t.first_name || ''} ${t.last_name || ''}`.trim(), pc_tags: String(t.tags || '').split(',').map(s => s.trim()).filter(x => x.toLowerCase().includes('past client')) }))
  res.json({ distinct_past_client_tags: distinct, tagged_in_new_count: withTags.length, tagged_in_new: withTags })
})

router.get('/duplicates', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 500)
  // Phone groups: same last-10 digits, more than one live (non-merged) client.
  // Cap the group size at 4 — a real household duplicate is 2-4 records; a number on
  // many contacts is a SHARED / brokerage / placeholder line (e.g. 555-5555) and must
  // never be merged (per the contact-cleanup rule). Also reject placeholder patterns.
  const isPlaceholder = (pk) => {
    const last7 = pk.slice(-7)
    if (/^(\d)\1{6}$/.test(last7)) return true          // all same digit
    if (last7 === '5555555' || last7 === '1234567' || last7 === '0000000') return true
    if (/5{4,}$/.test(pk)) return true                   // …5555 fake tails
    return false
  }
  const phoneRows = db.all(`
    SELECT substr(replace(replace(replace(replace(replace(phone,'(',''),')',''),'-',''),' ',''),'+',''), -10) AS pk,
           COUNT(*) n, GROUP_CONCAT(id) ids
    FROM clients
    WHERE phone IS NOT NULL AND phone != '' AND merged_into IS NULL
    GROUP BY pk HAVING n > 1 AND n <= 4 AND length(pk) = 10
    ORDER BY n DESC LIMIT ?`, [limit])
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  const groups = phoneRows.filter(g => !isPlaceholder(g.pk)).map(g => {
    const ids = String(g.ids).split(',').map(Number)
    const members = db.all(`SELECT id, first_name, last_name, phone, email, address, city, status, source, type, sierra_lead_id,
      (SELECT COUNT(*) FROM communications co WHERE co.client_id=clients.id) comms
      FROM clients WHERE id IN (${ids.map(() => '?').join(',')}) ORDER BY comms DESC, id ASC`, ids)
    return { key: g.pk, match: 'phone', count: g.n, members }
  }).filter(g => {
    // Only a real duplicate if members actually look like the same person: at least two
    // share a last name OR a street address. A shared phone with all-different names is a
    // household/brokerage/shared line, never merged.
    const counts = {}
    for (const m of g.members) { const k = norm(m.last_name); if (k) counts[k] = (counts[k] || 0) + 1 }
    const sharedName = Object.values(counts).some(n => n >= 2)
    const addrs = {}
    for (const m of g.members) { const k = norm(m.address); if (k) addrs[k] = (addrs[k] || 0) + 1 }
    const sharedAddr = Object.values(addrs).some(n => n >= 2)
    return sharedName || sharedAddr
  })
  res.json({ groups, total: groups.length })
})

// Merge duplicates into a primary. Reassigns ALL child records to the primary (nothing is
// lost), fills the primary's blank fields from the dupes, then archives each dupe with a
// merged_into pointer so the merge is reversible. Never hard-deletes.
// Tags may be stored as a JSON array string (["a","b"]) or a comma list; parse either.
function parseTags(s) {
  if (!s) return []
  try { const a = JSON.parse(s); if (Array.isArray(a)) return a.map(x => String(x).trim()).filter(Boolean) } catch {}
  return String(s).split(',').map(x => x.trim().replace(/^[\[\]"']+|[\[\]"']+$/g, '').trim()).filter(Boolean)
}
// Core merge: fold dupIds into primaryId. Reassigns every child record, keeps both
// contacts (alt_emails/alt_phones), UNIONS tags, fills primary blanks, archives dups
// (merged_into pointer → reversible). The survivor keeps the PRIMARY's status + contact.
function doMerge(primaryId, dupIds, keepBoth = true) {
  const primary = db.get('SELECT * FROM clients WHERE id=?', [primaryId])
  if (!primary) return { error: 'primary not found' }
  const reassignClientId = ['communications', 'ai_actions', 'behavioral_events', 'lead_events', 'ai_handoffs', 'showings', 'transactions', 'lead_activity']
  const norm10 = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : d }
  const emailKeep = String(primary.email || '').trim().toLowerCase()
  const phoneKeep10 = norm10(primary.phone)
  const altEmails = new Set(String(primary.alt_emails || '').split(',').map(s => s.trim()).filter(Boolean))
  const altPhones = new Set(String(primary.alt_phones || '').split(',').map(s => s.trim()).filter(Boolean))
  const tagSet = new Set(parseTags(primary.tags))
  const merged = []
  for (const dupId of dupIds) {
    if (!dupId || dupId === primaryId) continue
    const dup = db.get('SELECT * FROM clients WHERE id=?', [dupId])
    if (!dup) continue
    for (const tbl of reassignClientId) { try { db.run(`UPDATE ${tbl} SET client_id=? WHERE client_id=?`, [primaryId, dupId]) } catch {} }
    try { db.run("UPDATE notes SET related_id=? WHERE related_type='client' AND related_id=?", [primaryId, dupId]) } catch {}
    try { db.run("UPDATE tasks SET related_id=? WHERE related_type='client' AND related_id=?", [primaryId, dupId]) } catch {}
    const fillable = ['phone', 'email', 'address', 'city', 'state', 'zip', 'source', 'agent_assigned', 'sierra_lead_id', 'lead_score', 'lead_grade', 'fsbo_status', 'closed_date']
    const sets = [], vals = []
    for (const f of fillable) { const pv = primary[f], dv = dup[f]; if ((pv === null || pv === undefined || pv === '') && dv !== null && dv !== undefined && dv !== '') { sets.push(`${f}=?`); vals.push(dv); primary[f] = dv } }
    if (sets.length) db.run(`UPDATE clients SET ${sets.join(', ')} WHERE id=?`, [...vals, primaryId])
    if (keepBoth) {
      for (const e of [dup.email, ...String(dup.alt_emails || '').split(',')].map(s => String(s || '').trim()).filter(Boolean)) { if (e.toLowerCase() !== emailKeep && String(primary.email || '').trim().toLowerCase() !== e.toLowerCase()) altEmails.add(e) }
      for (const p of [dup.phone, ...String(dup.alt_phones || '').split(',')].map(s => String(s || '').trim()).filter(Boolean)) { if (norm10(p) !== phoneKeep10 && norm10(p) !== norm10(primary.phone)) altPhones.add(p) }
    }
    for (const t of parseTags(dup.tags)) tagSet.add(t)   // union tags onto survivor
    // Cancel any pending AI drip actions on the record being archived (never text a merged-away lead).
    try { db.run("UPDATE ai_scheduled_actions SET state='canceled', error='merged into ' || ?, updated_at=datetime('now') WHERE client_id=? AND state='pending'", [primaryId, dupId]) } catch {}
    // An FSBO campaign exclusion follows the person onto the survivor. fsbo_status is in
    // `fillable` above, so without this the FSBO identity moves across while the decision
    // stays on the archived row and the sweep enrolls the survivor.
    try { carryFsboDecisionToSurvivor(primaryId, dupId, 'merge') } catch {}
    db.run("UPDATE clients SET status='archived', merged_into=?, updated_at=datetime('now') WHERE id=?", [primaryId, dupId])
    db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)',
      ['merged', 'client', dupId, `Merged into ${primaryId}. Snapshot: ${JSON.stringify({ id: dup.id, first_name: dup.first_name, last_name: dup.last_name, phone: dup.phone, email: dup.email, address: dup.address, status: dup.status, source: dup.source }).slice(0, 900)}`])
    merged.push(dupId)
  }
  db.run("UPDATE clients SET tags=?, updated_at=datetime('now') WHERE id=?", [JSON.stringify([...tagSet]), primaryId])
  if (keepBoth) db.run("UPDATE clients SET alt_emails=?, alt_phones=?, updated_at=datetime('now') WHERE id=?", [[...altEmails].join(', ') || null, [...altPhones].join(', ') || null, primaryId])
  return { success: true, primary_id: primaryId, merged, count: merged.length, alt_emails: [...altEmails], alt_phones: [...altPhones], tags: [...tagSet] }
}

// Repair: move rows that still point at a merged/archived duplicate onto the surviving record
// (follows merge chains). Fixes texts/activity that landed on a duplicate after it was merged.
router.post('/reassign-merged-comms', (_req, res) => {
  const merged = db.all('SELECT id, merged_into FROM clients WHERE merged_into IS NOT NULL')
  const map = Object.fromEntries(merged.map(m => [m.id, m.merged_into]))
  const survivor = (id) => { let cur = id, g = 0; while (map[cur] && g++ < 20) cur = map[cur]; return cur }
  const tbls = ['communications', 'ai_actions', 'behavioral_events', 'lead_activity', 'showings', 'transactions', 'ai_handoffs']
  const counts = {}; let commsMoved = 0
  for (const m of merged) {
    const surv = survivor(m.id); if (surv === m.id) continue
    for (const t of tbls) { try { const r = db.run(`UPDATE ${t} SET client_id=? WHERE client_id=?`, [surv, m.id]); counts[t] = (counts[t] || 0) + (r.changes || 0); if (t === 'communications') commsMoved += r.changes || 0 } catch {} }
  }
  res.json({ merged_records: merged.length, communications_moved: commsMoved, moved: counts })
})

router.post('/merge', (req, res) => {
  const primaryId = Number(req.body?.primary_id)
  const dupIds = (Array.isArray(req.body?.duplicate_ids) ? req.body.duplicate_ids : []).map(Number).filter(x => x && x !== primaryId)
  const keepBoth = req.body?.keep_both !== false
  if (!primaryId || !dupIds.length) return res.status(400).json({ error: 'primary_id and duplicate_ids required' })
  const r = doMerge(primaryId, dupIds, keepBoth)
  if (r.error) return res.status(r.error === 'primary not found' ? 404 : 400).json(r)
  res.json(r)
})

// Fold FSBO Sierra-duplicate twins. The same FSBO seller imported into Sierra twice becomes two
// Hub records with the same phone+name — one carrying fsbo_status (on the FSBO list), the other
// where texts/activity may have landed. Merge the twins INTO the fsbo record so the FSBO list
// shows the full history. Name-guarded so a shared household phone isn't collapsed. ?dry=1 previews.
router.post('/fsbo-merge-dups', (req, res) => {
  const dry = req.query.dry === '1' || req.body?.dry === true
  const key = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : null }
  const nameMatch = (a, b) => {
    const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
    const x = norm(`${a.first_name || ''} ${a.last_name || ''}`), y = norm(`${b.first_name || ''} ${b.last_name || ''}`)
    if (!x.length || !y.length) return false
    const sy = new Set(y)
    if (x.filter(t => sy.has(t)).length >= 2) return true
    return x[x.length - 1] === y[y.length - 1] && x[0][0] === y[0][0]
  }
  const rows = db.all("SELECT id, first_name, last_name, phone, fsbo_status FROM clients WHERE phone IS NOT NULL AND phone != '' AND merged_into IS NULL")
  const groups = new Map()
  for (const c of rows) { const k = key(c.phone); if (!k) continue; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(c) }
  const plan = []; let mergedRecords = 0
  for (const g of groups.values()) {
    if (g.length < 2) continue
    const fsbo = g.filter(c => c.fsbo_status && String(c.fsbo_status).trim())
    if (!fsbo.length) continue
    fsbo.sort((a, b) => ((b.fsbo_status === 'Available') - (a.fsbo_status === 'Available')) || (a.id - b.id))
    const primary = fsbo[0]
    const foldIds = g.filter(c => c.id !== primary.id && nameMatch(primary, c)).map(c => c.id)
    if (!foldIds.length) continue
    plan.push({ primary: primary.id, name: `${primary.first_name || ''} ${primary.last_name || ''}`.trim(), fold: foldIds })
    if (!dry) { const r = doMerge(primary.id, foldIds, true); if (!r.error) mergedRecords += foldIds.length }
  }
  res.json({ dry, leads_with_dups: plan.length, merged_records: mergedRecords, plan: plan.slice(0, 60) })
})

// Group B: cluster the high-confidence New-vs-PastClient duplicates and merge each cluster
// into its PAST-CLIENT record (closed preferred, else genuine-PC-tagged). Handles chains
// (e.g. 3 Kirk Watson records -> one). dry_run:true returns the plan and changes nothing.
router.post('/merge-past-client-dups', (req, res) => {
  const dryRun = req.body?.dry_run === true
  const normName = (f, l) => `${f || ''} ${l || ''}`.toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\b[a-z]\b/g, ' ').replace(/\s+/g, ' ').trim()
  const normPhone = (p) => { const d = String(p || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : '' }
  const normEmail = (e) => { const s = String(e || '').trim().toLowerCase(); return (!s || s.includes('notvalidemail.com')) ? '' : s }
  const normAddr = (a) => { let s = String(a || '').toLowerCase().split(',')[0].replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim(); return (/\d/.test(s) && s.replace(/\d/g, '').trim().length >= 4) ? s : '' }
  const isGenuinePC = (tagsStr) => String(tagsStr || '').split(',').some(t => { const x = t.toLowerCase(); return x.includes('past client') && !x.includes('unsubscribed') })
  const past = db.all("SELECT id, first_name, last_name, phone, email, address, status, tags FROM clients WHERE (lower(status)='closed' OR lower(coalesce(tags,'')) LIKE '%past client%') AND merged_into IS NULL")
    .filter(p => String(p.status || '').toLowerCase() === 'closed' || isGenuinePC(p.tags))
  const recs = past.map(p => ({ id: p.id, nk: normName(p.first_name, p.last_name), pk: normPhone(p.phone), ek: normEmail(p.email), ak: normAddr(p.address) }))
  const byName = new Map(), byPhone = new Map(), byEmail = new Map(), byAddr = new Map()
  const add = (m, k, r) => { if (!k) return; if (!m.has(k)) m.set(k, []); m.get(k).push(r) }
  for (const r of recs) { add(byName, r.nk, r); add(byPhone, r.pk, r); add(byEmail, r.ek, r); add(byAddr, r.ak, r) }
  const news = db.all("SELECT id, first_name, last_name, phone, email, address FROM clients WHERE lower(status)='new' AND merged_into IS NULL")
  const pairs = []
  for (const n of news) {
    const nm = normName(n.first_name, n.last_name), ph = normPhone(n.phone), em = normEmail(n.email), ad = normAddr(n.address)
    const cand = new Map()
    for (const [k, m] of [[nm, byName], [ph, byPhone], [em, byEmail], [ad, byAddr]]) if (k && m.has(k)) for (const r of m.get(k)) if (r.id !== n.id) cand.set(r.id, r)
    if (!cand.size) continue
    let best = null
    for (const r of cand.values()) { const f = []; if (nm && r.nk === nm) f.push('name'); if (ph && r.pk === ph) f.push('phone'); if (em && r.ek === em) f.push('email'); if (ad && r.ak === ad) f.push('address'); if (!best || f.length > best.f.length) best = { r, f } }
    const f = best.f
    if (f.includes('email') || (f.includes('name') && (f.includes('phone') || f.includes('email') || f.includes('address')))) pairs.push({ new_id: n.id, past_id: best.r.id })
  }
  // Union-find cluster the pairs (chains: 3 records of the same person collapse to one group).
  const parent = new Map()
  const find = (x) => { if (!parent.has(x)) parent.set(x, x); while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x) } return x }
  const union = (a, b) => { parent.set(find(a), find(b)) }
  for (const p of pairs) union(p.new_id, p.past_id)
  const allIds = new Set(); pairs.forEach(p => { allIds.add(p.new_id); allIds.add(p.past_id) })
  const clusters = new Map()
  for (const id of allIds) { const root = find(id); if (!clusters.has(root)) clusters.set(root, new Set()); clusters.get(root).add(id) }
  const nm = (m) => `${m.first_name || ''} ${m.last_name || ''}`.trim()
  const score = (m) => { const st = String(m.status || '').toLowerCase(); if (st === 'closed') return 3; if (isGenuinePC(m.tags)) return 2; if (st !== 'new' && st !== 'archived') return 1; return 0 }
  const plan = []
  for (const ids of clusters.values()) {
    const members = [...ids].map(id => db.get('SELECT id, first_name, last_name, status, tags FROM clients WHERE id=? AND merged_into IS NULL', [id])).filter(Boolean)
    if (members.length < 2) continue
    members.sort((a, b) => score(b) - score(a) || a.id - b.id)
    const primary = members[0], dups = members.slice(1)
    plan.push({ primary: { id: primary.id, name: nm(primary), status: primary.status }, dups: dups.map(d => ({ id: d.id, name: nm(d), status: d.status })) })
  }
  if (dryRun) return res.json({ _v: 'gbmerge2', cluster_count: plan.length, records_to_merge: plan.reduce((s, c) => s + c.dups.length, 0), clusters: plan })
  const results = []
  for (const c of plan) results.push({ cluster: c, result: doMerge(c.primary.id, c.dups.map(d => d.id), true) })
  res.json({ merged_clusters: plan.length, records_merged: results.reduce((s, r) => s + (r.result.count || 0), 0), results })
})

// Extract MLS # and Off Market Date from the Sierra notes of Cancelled/Expired leads and
// populate the mls_number / off_market_date fields. dry_run previews. Processes up to `limit`
// (re-invoke while remaining>0). Returns leads where nothing could be found (for hand-off).
router.post('/cancelled-expired/extract-mls', async (req, res) => {
  const dryRun = req.body?.dry_run === true
  const limit = Math.min(Number(req.body?.limit) || 50, 100)
  const normDate = (s) => {
    const m = String(s).match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/); if (!m) return null
    let [, mo, da, yr] = m; if (yr.length === 2) yr = '20' + yr
    return `${yr}-${String(mo).padStart(2, '0')}-${String(da).padStart(2, '0')}`
  }
  const extractMls = (t) => { const m = t.match(/MLS\s*#?\s*:?\s*(\d{6,8})\b/i); return m ? m[1] : null }
  const extractOff = (t) => {
    const m = t.match(/Off\s*Market\s*Date\s*:?\s*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i)
      || t.match(/\bExpired\s*:?\s*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i)
      || t.match(/Expire\s*Date\s*:?\s*(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/i)
    return m ? normDate(m[1]) : null
  }
  const tagLikes = ['%"Sierra: Cancelled"%', '%"Sierra: Expired"%', '%"MLS: Cancelled"%', '%"MLS: Expired"%']
  const inSet = `merged_into IS NULL AND sierra_lead_id IS NOT NULL AND lower(status) IN ('new','qualify','watch') AND (${tagLikes.map(() => 'tags LIKE ?').join(' OR ')})`
  // Only leads not yet attempted this run — so each lead's Sierra notes are fetched ONCE.
  const all = db.all(`SELECT id, sierra_lead_id, first_name, last_name, mls_number, off_market_date FROM clients
    WHERE ${inSet} AND mls_extract_attempted_at IS NULL
      AND (mls_number IS NULL OR mls_number='' OR off_market_date IS NULL OR off_market_date='')`, tagLikes)
  if (dryRun) {
    // The definitive still-missing list (regardless of attempted) — for the hand-off.
    const miss = db.all(`SELECT id, first_name, last_name, mls_number, off_market_date FROM clients
      WHERE ${inSet} AND (mls_number IS NULL OR mls_number='' OR off_market_date IS NULL OR off_market_date='')`, tagLikes)
      .map(c => ({ id: c.id, name: `${c.first_name || ''} ${c.last_name || ''}`.trim(), missing_mls: !c.mls_number, missing_off: !c.off_market_date }))
    return res.json({ candidates_unattempted: all.length, still_missing_total: miss.length, still_missing: miss })
  }
  const batch = all.slice(0, limit)
  const { sierraGet } = await import('../sierra-helper.js')
  const out = { processed: 0, mls_found: 0, off_found: 0, both_found: 0, none_found: 0, not_found: [] }
  for (const c of batch) {
    out.processed++
    let text = '', fetchOk = false
    try {
      const data = await sierraGet(`/notes/${c.sierra_lead_id}`, { pageSize: 50, pageNumber: 1 })
      text = (data.data?.records || []).map(n => String(n.contents || '').replace(/<[^>]+>/g, ' ')).join('  ').replace(/&gt;/g, '>').replace(/&lt;/g, '<')
      fetchOk = true
    } catch { }
    // Mark attempted only if the fetch worked, so a Sierra error retries later instead of being skipped forever.
    if (fetchOk) { try { db.run("UPDATE clients SET mls_extract_attempted_at=datetime('now') WHERE id=?", [c.id]) } catch {} }
    const mls = (!c.mls_number || c.mls_number === '') ? extractMls(text) : null
    const off = (!c.off_market_date || c.off_market_date === '') ? extractOff(text) : null
    const sets = [], vals = []
    if (mls) { sets.push('mls_number=?'); vals.push(mls); out.mls_found++ }
    if (off) { sets.push('off_market_date=?'); vals.push(off); out.off_found++ }
    if (mls && off) out.both_found++
    if (sets.length) { sets.push("updated_at=datetime('now')"); db.run(`UPDATE clients SET ${sets.join(', ')} WHERE id=?`, [...vals, c.id]) }
    // Still missing something after this pass → hand-off candidate
    const stillMissMls = !(c.mls_number || mls), stillMissOff = !(c.off_market_date || off)
    if (stillMissMls || stillMissOff) { out.none_found++; if (out.not_found.length < 200) out.not_found.push({ id: c.id, name: `${c.first_name || ''} ${c.last_name || ''}`.trim(), missing_mls: stillMissMls, missing_off: stillMissOff }) }
    await new Promise(r => setTimeout(r, 250))   // pace Sierra to avoid 429s
  }
  out.remaining = Math.max(0, all.length - batch.length)
  res.json(out)
})

// Reclassify leads to Past Client (status='closed'), optionally assigning an agent.
// Hub-only (does not push to Sierra). dry_run:true previews. Reversible via activity_log.
router.post('/reclassify-past-client', (req, res) => {
  const ids = (Array.isArray(req.body?.client_ids) ? req.body.client_ids : []).map(Number).filter(Boolean)
  const assignAgent = (req.body?.assign_agent || '').trim() || null
  const dryRun = req.body?.dry_run === true
  if (!ids.length) return res.status(400).json({ error: 'client_ids required' })
  const rows = ids.map(id => db.get('SELECT id, first_name, last_name, status, agent_assigned FROM clients WHERE id=? AND merged_into IS NULL', [id])).filter(Boolean)
  if (dryRun) return res.json({ would_change: rows.map(r => ({ id: r.id, name: `${r.first_name || ''} ${r.last_name || ''}`.trim(), from: r.status, to: 'closed', agent: assignAgent || r.agent_assigned })) })
  let n = 0
  for (const r of rows) {
    const sets = [], vals = []
    if (String(r.status || '').toLowerCase() !== 'closed') sets.push("status='closed'")
    if (assignAgent) { sets.push('agent_assigned=?'); vals.push(assignAgent) }
    if (!sets.length) continue
    sets.push("updated_at=datetime('now')")
    db.run(`UPDATE clients SET ${sets.join(', ')} WHERE id=?`, [...vals, r.id])
    db.run('INSERT INTO activity_log (action, entity_type, entity_id, details) VALUES (?,?,?,?)', ['reclassify', 'client', r.id, `Past-client audit: status ${r.status} -> closed${assignAgent ? `; agent -> ${assignAgent}` : ''}`])
    n++
  }
  res.json({ changed: n, ids: rows.map(r => r.id) })
})

// ---- P2-2: Unified contact timeline ----
// Merges communications, notes, tasks, AI actions, handoffs, showings, behavioral events,
// transaction milestones, and status/assignment audit into one time-sorted stream.
router.get('/:id/timeline', (req, res) => {
  const id = Number(req.params.id)
  if (!db.get('SELECT id FROM clients WHERE id=?', [id])) return res.status(404).json({ error: 'not found' })
  const limit = Math.min(Number(req.query.limit) || 200, 1000)
  const ev = []
  const at = (t) => t ? String(t).replace(' ', 'T') : null
  try {
    for (const c of db.all("SELECT channel, direction, preview, body, occurred_at FROM communications WHERE client_id=? ORDER BY occurred_at DESC LIMIT 300", [id]))
      ev.push({ type: 'comm', channel: c.channel, dir: c.direction, icon: c.direction === 'incoming' ? '📥' : '📤', title: `${c.direction === 'incoming' ? 'Received' : 'Sent'} ${c.channel}`, detail: (c.preview || c.body || '').slice(0, 240), at: at(c.occurred_at) })
    for (const n of db.all("SELECT title, content, created_at FROM notes WHERE related_type='client' AND related_id=? ORDER BY created_at DESC LIMIT 100", [id]))
      ev.push({ type: 'note', icon: '📝', title: 'Note' + (n.title ? `: ${n.title}` : ''), detail: (n.content || '').slice(0, 240), at: at(n.created_at) })
    for (const t of db.all("SELECT title, status, due_date, completed_at, created_at FROM tasks WHERE related_type='client' AND related_id=? ORDER BY created_at DESC LIMIT 100", [id]))
      ev.push({ type: 'task', icon: t.status === 'done' ? '✅' : '☑️', title: `Task: ${t.title}`, detail: `${t.status}${t.due_date ? ' · due ' + String(t.due_date).slice(0, 10) : ''}`, at: at(t.completed_at || t.created_at) })
    for (const a of db.all("SELECT action_type, reason, output_text, status, created_at FROM ai_actions WHERE client_id=? ORDER BY id DESC LIMIT 100", [id]))
      ev.push({ type: 'ai', icon: '🤖', title: `AI ${String(a.action_type || '').replace(/_/g, ' ').toLowerCase()}`, detail: (a.output_text || a.reason || a.status || '').slice(0, 240), at: at(a.created_at) })
    for (const h of db.all("SELECT reason, urgency, status, created_at FROM ai_handoffs WHERE client_id=? ORDER BY id DESC LIMIT 40", [id]))
      ev.push({ type: 'handoff', icon: '⚑', title: `Handoff (${h.urgency || 'high'})`, detail: `${h.reason || ''} · ${h.status}`, at: at(h.created_at) })
    // `showings` has no status column — it carries interest_level and feedback instead.
    // Selecting a column that does not exist threw, and because the whole timeline is
    // built inside one try/catch, the error took EVERY other section down with it: the
    // endpoint returned {"error":"no such column: status"} for every client in the Hub.
    // That is why a home value request could be recorded correctly and still look like it
    // had never arrived (James Osullivan, 2026-10-27).
    for (const s of db.all("SELECT showing_date, interest_level, address FROM showings WHERE client_id=? ORDER BY showing_date DESC LIMIT 40", [id]))
      ev.push({ type: 'showing', icon: '🏡', title: 'Showing', detail: `${s.address || ''}${s.interest_level ? ' · ' + s.interest_level : ''}`, at: at(s.showing_date) })
    for (const b of db.all("SELECT event_type, weight, source, occurred_at FROM behavioral_events WHERE client_id=? ORDER BY occurred_at DESC LIMIT 60", [id]))
      ev.push({ type: 'behavior', icon: '📈', title: String(b.event_type || '').replace(/_/g, ' '), detail: `${b.source || ''} · weight ${b.weight}`, at: at(b.occurred_at) })
    for (const l of db.all("SELECT action, details, created_at FROM activity_log WHERE entity_type='client' AND entity_id=? ORDER BY id DESC LIMIT 80", [id]))
      ev.push({ type: 'audit', icon: '•', title: String(l.action || '').replace(/_/g, ' '), detail: (l.details || '').slice(0, 240), at: at(l.created_at) })
    // The columns are property_status / property_address, not status / address.
    for (const t of db.all("SELECT id, property_status, property_address, updated_at, created_at FROM transactions WHERE client_id=? ORDER BY updated_at DESC LIMIT 20", [id]))
      ev.push({ type: 'transaction', icon: '📄', title: `Transaction: ${t.property_status || 'open'}`, detail: t.property_address || '', at: at(t.updated_at || t.created_at) })
  } catch (e) { return res.status(500).json({ error: e.message }) }
  ev.sort((a, b) => (b.at || '').localeCompare(a.at || ''))
  res.json(ev.slice(0, limit))
})

// ---- CSV export ----
// Export selected leads (by id) OR the current filter as a CSV download. Export is
// always CSV. Body: { ids: [...] } for a selection, or the same filter params the list
// uses to export a whole list.
const EXPORT_COLUMNS = [
  ['first_name', 'First Name'], ['last_name', 'Last Name'], ['email', 'Email'], ['phone', 'Phone'],
  ['type', 'Type'], ['status', 'Status'], ['source', 'Source'], ['agent_assigned', 'Agent'],
  ['address', 'Address'], ['city', 'City'], ['state', 'State'], ['zip', 'Zip'],
  ['lead_score', 'Lead Score'], ['lead_grade', 'Grade'], ['fsbo_status', 'FSBO Status'],
  ['tags', 'Tags'], ['register_date', 'Registered'], ['created_at', 'Added'],
]
const csvEscape = (v) => {
  let s = v == null ? '' : String(v)
  // tags are stored as a JSON array string — flatten to a readable "a; b; c"
  if (s.startsWith('[') && s.endsWith(']')) { try { const a = JSON.parse(s); if (Array.isArray(a)) s = a.join('; ') } catch {} }
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
}
function clientsToCsv(rows) {
  const head = EXPORT_COLUMNS.map(c => c[1]).join(',')
  const body = rows.map(r => EXPORT_COLUMNS.map(([k]) => csvEscape(r[k])).join(',')).join('\r\n')
  return head + '\r\n' + body + (body ? '\r\n' : '')
}
router.post('/export', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? [...new Set(req.body.ids.map(Number).filter(Boolean))] : []
  let rows = []
  if (ids.length) {
    // Chunk the IN() to stay well under SQLite's bound-parameter limit.
    for (let i = 0; i < ids.length; i += 900) {
      const chunk = ids.slice(i, i + 900)
      rows.push(...db.all(`SELECT * FROM clients WHERE id IN (${chunk.map(() => '?').join(',')})`, chunk))
    }
  } else {
    const { where, params } = buildClientFilter(req.body || {})
    const orderBy = (Object.hasOwn(SORT_OPTIONS, req.body?.sort) && SORT_OPTIONS[req.body?.sort]) || SORT_OPTIONS.recent_activity
    rows = db.all(`SELECT * FROM clients${where} ORDER BY ${orderBy} LIMIT 100000`, params)
  }
  const stamp = new Date().toISOString().slice(0, 10)
  res.setHeader('Content-Type', 'text/csv; charset=utf-8')
  res.setHeader('Content-Disposition', `attachment; filename="clients-export-${stamp}.csv"`)
  res.send(clientsToCsv(rows))
})

// Get distinct values for filter dropdowns (zips, cities, sources)
// One-time (authenticated) setup: generates + returns the webhook key for Zapier.
router.get('/fb-webhook-setup', (req, res) => {
  let key = db.getSetting('fb_lead_webhook_key', '')
  if (!key) { key = 'fbw_' + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10); db.setSetting('fb_lead_webhook_key', key) }
  const base = process.env.HUB_BASE_URL || 'https://realestate-hub-1rzu.onrender.com'
  res.json({ url: `${base}/api/clients/fb-webhook?key=${key}`, fields: ['first_name', 'last_name', 'email', 'phone_number', 'timeline', 'listing (or campaign_name)'] })
})

// Tags already in use, for the type-ahead on the lead profile. Typing a tag with no
// suggestions is how "Past Client", "past client" and "Past Clients" all end up in the
// same database (there are 1,696 distinct tags). Ranked so the thing you are part-way
// through typing comes first: exact, then starts-with, then contains, then by how many
// leads carry it. Case-insensitive on purpose — a near-duplicate is exactly what the
// person needs to SEE so they pick the existing one instead of minting another.
router.get('/tag-options', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase()
  const limit = Math.min(Number(req.query.limit) || 12, 50)
  const counts = new Map()
  for (const row of db.all("SELECT tags FROM clients WHERE tags IS NOT NULL AND tags != ''")) {
    for (const t of parseTags(row.tags)) counts.set(t, (counts.get(t) || 0) + 1)
  }
  let list = [...counts.entries()].map(([tag, count]) => ({ tag, count }))
  if (q) {
    const rank = (t) => { const s = t.toLowerCase(); return s === q ? 0 : s.startsWith(q) ? 1 : s.includes(q) ? 2 : 3 }
    list = list.filter(x => rank(x.tag) < 3).sort((a, b) => rank(a.tag) - rank(b.tag) || b.count - a.count)
  } else {
    list.sort((a, b) => b.count - a.count)
  }
  res.json({ tags: list.slice(0, limit), total_distinct: counts.size })
})

router.get('/filter-options', (req, res) => {
  const zips = db.all("SELECT DISTINCT zip FROM clients WHERE zip IS NOT NULL AND zip != '' ORDER BY zip").map(r => r.zip)
  const cities = db.all("SELECT DISTINCT city FROM clients WHERE city IS NOT NULL AND city != '' ORDER BY city").map(r => r.city)
  const sources = db.all("SELECT DISTINCT source FROM clients WHERE source IS NOT NULL AND source != '' ORDER BY source").map(r => r.source)
  // Get popular tags
  const allTagsRows = db.all("SELECT tags FROM clients WHERE tags IS NOT NULL AND tags != ''")
  const tagCounts = {}
  for (const row of allTagsRows) {
    try {
      const parsed = JSON.parse(row.tags)
      for (const t of parsed) tagCounts[t] = (tagCounts[t] || 0) + 1
    } catch {}
  }
  // Return ALL tags so user can search/filter accurately
  const tags = Object.entries(tagCounts).sort((a, b) => b[1] - a[1]).map(([t, c]) => ({ tag: t, count: c }))
  // Distinct "viewed cities" (where leads are looking, from FUB) — split the comma-joined field
  const viewedCounts = {}
  for (const row of db.all("SELECT fub_viewed_cities FROM clients WHERE fub_viewed_cities IS NOT NULL AND fub_viewed_cities != ''")) {
    for (const c of String(row.fub_viewed_cities).split(',').map(s => s.trim()).filter(Boolean)) {
      viewedCounts[c] = (viewedCounts[c] || 0) + 1
    }
  }
  const viewed_cities = Object.entries(viewedCounts).sort((a, b) => b[1] - a[1]).map(([c]) => c)
  const agents = db.all("SELECT DISTINCT agent_assigned FROM clients WHERE agent_assigned IS NOT NULL AND TRIM(agent_assigned) != '' ORDER BY agent_assigned").map(r => r.agent_assigned)
  res.json({ zips, cities, sources, tags, viewed_cities, agents })
})

// The assessor parcel page for a lead.
//
// There is no URL that takes an address and lands on a parcel - the site gates on a
// SameSite cookie and searches by POST, which a browser cannot carry cross-site. The
// server can, so it resolves here and the button gets a real link. See assessor-lookup.js.
router.get('/:id/assessor', async (req, res) => {
  try {
    const { assessorFor } = await import('../assessor-lookup.js')
    res.json(await assessorFor(Number(req.params.id), { refresh: req.query.refresh === '1' }))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// When each tag on this lead arrived. Declared BEFORE /:id so the literal path wins.
// Pre-2026-11-17 tags come back as pre_existing with no date, because none was ever
// recorded and guessing one would be a confident wrong answer.
router.get('/:id/tag-history', async (req, res) => {
  try {
    const { tagHistoryFor } = await import('../tag-history.js')
    res.json(tagHistoryFor(Number(req.params.id)))
  } catch (e) { res.status(500).json({ error: e.message }) }
})

router.get('/:id', (req, res) => {
  const id = Number(req.params.id)
  const row = db.get('SELECT * FROM clients WHERE id = ?', [id])
  if (!row) return res.status(404).json({ error: 'Not found' })

  const transactions = db.all('SELECT * FROM transactions WHERE client_id = ? ORDER BY updated_at DESC', [id])
  const showings = db.all('SELECT * FROM showings WHERE client_id = ? ORDER BY showing_date DESC', [id])
  const tasks = db.all("SELECT * FROM tasks WHERE related_type = 'client' AND related_id = ? ORDER BY due_date ASC", [id])
  const noteRecords = db.all("SELECT * FROM notes WHERE related_type = 'client' AND related_id = ? ORDER BY created_at DESC", [id])

  // NOTE: the notes-table rows must NOT shadow the clients.notes text column — the
  // profile's Notes card (and the master-file sync notes) read the string column.
  // Spreading the array over it made every column note invisible on the profile.
  res.json({ ...row, transactions, showings, tasks, notes: row.notes || null, note_records: noteRecords })
})

router.post('/', (req, res) => {
  const b = req.body
  const result = db.run(`INSERT INTO clients (first_name, last_name, email, phone, type, status,
    source, agent_assigned, address, city, budget_min, budget_max, preapproval_amount,
    preapproval_lender, notes) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    [b.first_name, b.last_name, n(b.email), n(b.phone), b.type, b.status || 'active', n(b.source),
      n(b.agent_assigned), n(b.address), n(b.city), n(b.budget_min), n(b.budget_max), n(b.preapproval_amount),
      n(b.preapproval_lender), n(b.notes)])

  logActivity('created', 'client', result.lastInsertRowid, `New ${b.type}: ${b.first_name} ${b.last_name}`)
  // A brand-new lead with a phone claims any unknown call/text history from that number.
  if (b.phone) { try { import('./inbox.js').then(m => m.claimUnknownCommsForClient(result.lastInsertRowid)).catch(() => {}) } catch {} }
  // A HAND-ADDED LEAD NEVER AUTO-ENROLLS IN AI (John, 2026-10-02).
  //
  // Holly Stock was added here and got an AI intro text 8 minutes later, while a real
  // human message about her mother's condo went out 22 seconds after it. The status check
  // did not save her: this route defaults a lead to 'active', but the fresh-lane hook runs
  // the instant the row exists, and anything typed in as New - or left New for the seconds
  // before the status is set - is eligible.
  //
  // So the exclusion is recorded on the record itself rather than inferred from status. It
  // is the SAME durable flag an agent sets from the profile, which means "unless turned on"
  // already works: POST /api/ai/lead/:id/enable does not consult it, so switching AI on by
  // hand still does exactly what it says.
  try {
    ensureState(result.lastInsertRowid)
    db.run(`UPDATE ai_lead_state SET auto_enroll_excluded=1, auto_enroll_excluded_by=?,
            auto_enroll_excluded_at=?, auto_enroll_excluded_reason=? WHERE client_id=?`,
      [req.user?.email || 'hub', new Date().toISOString(),
       'added by hand in the Hub — turn AI on deliberately if this lead should have it',
       result.lastInsertRowid])
  } catch (e) { console.error('[clients] manual-add AI exclusion failed:', e.message) }

  // The hook still runs, so the decision is EVALUATED and logged rather than skipped in
  // silence. It will record MANUAL_EXCLUDE, which is the audit trail for why nothing fired.
  try { import('../ai-enrollment.js').then(m => m.maybeAutoEnrollFresh(result.lastInsertRowid)).catch(() => {}) } catch {}
  res.status(201).json({ id: result.lastInsertRowid })
})

// ---- FACEBOOK LISTING-AD LEAD INTAKE (Zapier → Hub, instant speed-to-lead) ----
// Public endpoint guarded by a shared key (?key=...). Zapier's "Facebook Lead Ads"
// trigger posts the form fields here the moment someone submits — the lead is in
// the Hub within seconds, tagged to the listing/campaign, and the AI fresh lane
// texts them minutes later. Dedupes against existing leads by phone, then email.
// ?dry=1 validates + parses without writing anything.
router.post('/fb-webhook', async (req, res) => {
  const expected = db.getSetting('fb_lead_webhook_key', '')
  if (!expected || String(req.query.key || req.body?.key || '') !== expected) return res.status(403).json({ error: 'bad key' })
  const b = req.body || {}
  const pick = (...keys) => { for (const k of keys) { const v = b[k]; if (v != null && String(v).trim()) return String(v).trim() } return '' }
  const full = pick('full_name', 'name')
  let first = pick('first_name'), last = pick('last_name')
  if (!first && full) { const parts = full.split(/\s+/); first = parts[0]; last = parts.slice(1).join(' ') }
  const email = (pick('email') || null)
  const d10 = pick('phone_number', 'phone').replace(/\D/g, '').slice(-10)
  const phone = d10.length === 10 ? `(${d10.slice(0, 3)}) ${d10.slice(3, 6)}-${d10.slice(6)}` : null
  const timeline = pick('timeline', 'when_are_you_looking_to_move?', 'when_are_you_looking_to_move', 'custom_question')
  const listing = pick('listing', 'campaign_name', 'adset_name', 'form_name')
  // dedupe: phone (last-10) first, then email
  let existing = null
  if (d10.length === 10) {
    existing = db.all("SELECT id, first_name, last_name, phone, alt_phones, email, tags FROM clients WHERE merged_into IS NULL AND (phone LIKE ? OR alt_phones LIKE ?)", ['%' + d10.slice(-4), '%' + d10.slice(-4) + '%'])
      .find(c => [c.phone, ...String(c.alt_phones || '').split(',')].some(p => String(p || '').replace(/\D/g, '').slice(-10) === d10))
  }
  if (!existing && email) existing = db.get('SELECT id, first_name, last_name, email, tags FROM clients WHERE lower(email)=lower(?) AND merged_into IS NULL', [email])
  if (String(req.query.dry || '') === '1') return res.json({ dry_run: true, would: existing ? `update existing #${existing.id}` : 'create new lead', parsed: { first_name: first, last_name: last, email, phone, timeline, listing } })
  const { ingestFbLead } = await import('../lead-intake.js')
  const r2 = ingestFbLead({ first, last, email, phone, timeline, listing })
  res.json({ success: true, client_id: r2.client_id, matched_existing: r2.matched_existing })
})
router.put('/:id', async (req, res) => {
  // Body keys become column names below, so only allowlisted ones get through (P0-6).
  // Imported here rather than at the top so this fix stays inside the PUT handler.
  const { pickWritable, setClause, rejectUnknownFields } = await import('../writable-fields.js')
  const { fields, rejected } = pickWritable('clients', req.body)
  if (rejected.length) return rejectUnknownFields(res, 'PUT /api/clients/:id', rejected)
  // Clearing a STOP opt-out re-opens texting to that person, which is an A2P/TCPA decision,
  // so it needs settings.edit (owner/admin). Setting the flag stays open to everyone, and a
  // replaced phone number still clears it automatically below. (Security review F3, 2026-12-03.)
  if ('hub_text_opt_out' in fields && !Number(fields.hub_text_opt_out)) {
    const { can } = await import('../auth/rbac.js')
    if (!req.user || !can(req.user.role, 'settings.edit')) {
      return res.status(403).json({ error: 'Only an admin can clear a text opt-out.' })
    }
  }
  // A full address pasted into the Address field auto-splits into city/state/zip
  // (only filling those when the request didn't set them itself) and fixes casing.
  if (typeof fields.address === 'string' && fields.address.trim()) {
    const parsed = smartParseAddress(fields.address)
    if (parsed) {
      fields.address = parsed.address
      for (const k of ['city', 'state', 'zip']) if (parsed[k] && !(k in fields)) fields[k] = parsed[k]
    }
  }
  // A city set on its own never passes through the address parser above, so it kept
  // whatever case it arrived in ("CEDAR RAPIDS" on 147 records, John 2026-11-03).
  if (typeof fields.city === 'string' && fields.city.trim()) fields.city = tidyPlace(fields.city)
  // One stored format for the off market date, whoever sends it (John, 2026-12-07).
  if (typeof fields.off_market_date === 'string') fields.off_market_date = toOffMarketDay(fields.off_market_date)
  if (typeof fields.closed_date === 'string') fields.closed_date = toOffMarketDay(fields.closed_date)
  // Every note carries a date, whoever wrote it. The UI stamps what it adds, but it is
  // not the only writer, and a note that arrives undated here would be undated forever -
  // there is no way to recover a date after the fact (John, 2026-10-05).
  if (typeof fields.notes === 'string') fields.notes = ensureStamped(fields.notes)
  // Keep the normalised address key in step, or the condo-owner smart list goes stale
  // the moment someone corrects an address.
  if (typeof fields.address === 'string') {
    try { fields.address_key = addressKeyOf(fields.address) } catch {}
  }
  // State typed directly always stores ALL CAPS (ia/Ia -> IA).
  if (typeof fields.state === 'string' && /^[A-Za-z]{2}$/.test(fields.state.trim())) fields.state = fields.state.trim().toUpperCase()
  // STOP belongs to the NUMBER, not the person. A wrong-number STOP must not
  // follow the lead once the real number is saved, so capture the pre-edit
  // state and clear the block below when the phone is actually replaced.
  const before = db.get('SELECT phone, email, address, city, state, zip, cleared_fields, hub_text_opt_out, status FROM clients WHERE id = ?', [Number(req.params.id)])
  // Emptying a contact field is a decision, and the Sierra backfill cannot read one: it
  // fills every blank contact field from Sierra's copy, so a cleared address was back
  // within the hour (Amy Oberfoell #118, John 2026-11-03). Remember which fields were
  // emptied on purpose; the sync then leaves those alone. Typing a real value in again
  // takes the field off the list, because that is no longer a deletion.
  if (before) {
    const was = new Set((() => { try { return JSON.parse(before.cleared_fields || '[]') } catch { return [] } })())
    const size = was.size
    for (const f of BACKFILLED_FIELDS) {
      if (!(f in fields)) continue
      const now = String(fields[f] ?? '').trim()
      if (!now && String(before[f] ?? '').trim()) was.add(f)
      else if (now) was.delete(f)
    }
    if (was.size !== size) fields.cleared_fields = was.size ? JSON.stringify([...was]) : null
  }
  // Manual Realist Score entry: normalize to digits and derive the A-F grade
  // whenever lead_score is set (or cleared) so the badge stays consistent.
  if (Object.prototype.hasOwnProperty.call(fields, 'lead_score')) {
    const digits = String(fields.lead_score ?? '').replace(/[^0-9]/g, '')
    fields.lead_score = digits || null
    fields.lead_grade = fields.lead_score ? gradeFromRealistScore(fields.lead_score) : null
  }
  // A Hub-side phone edit must SURVIVE the Sierra incremental sync. Remember the
  // number we replaced ('' when there was none) in phone_sierra_shadow: while
  // Sierra still reports that stale number, processLead keeps the Hub's phone.
  // A genuinely NEW number in Sierra later wins and clears the shadow.
  // (Found 2026-09-11: 39 of 61 Forewarn phone updates were silently reverted by
  // the next sync pass before this guard existed.)
  if ('phone' in fields && before) {
    const d10 = (p) => String(p || '').replace(/\D/g, '').slice(-10)
    if (d10(fields.phone) !== d10(before.phone)) fields.phone_sierra_shadow = before.phone || ''
  }
  fields.updated_at = new Date().toISOString()
  const keys = Object.keys(fields)
  const sets = setClause('clients', keys)
  const values = [...keys.map(k => n(fields[k])), Number(req.params.id)]

  db.run(`UPDATE clients SET ${sets} WHERE id = ?`, values)
  logActivity('updated', 'client', Number(req.params.id), 'Updated client')

  {
    const cid = Number(req.params.id)
    const d10 = (p) => String(p || '').replace(/\D/g, '').slice(-10)
    const newPhone = 'phone' in fields && d10(fields.phone) && before && d10(fields.phone) !== d10(before.phone)
    const phoneReplaced = newPhone && before.hub_text_opt_out
    const explicitClear = 'hub_text_opt_out' in fields && !Number(fields.hub_text_opt_out)
    if (phoneReplaced || explicitClear) {
      const now = new Date().toISOString()
      if (phoneReplaced) db.run('UPDATE clients SET hub_text_opt_out = 0, updated_at = ? WHERE id = ?', [now, cid])
      // Keep the AI-policy prefs in step so autopilot unblocks with the manual side.
      db.run(`UPDATE communication_preferences SET sms_status = 'eligible', sms_opt_in_timestamp = ?, updated_at = ? WHERE client_id = ?`, [now, now, cid])
      if (phoneReplaced) logActivity('updated', 'client', cid, `Text opt-out cleared - phone number replaced (STOP came from the old number)`)
    }
    // A REPLACED number also sheds the OLD number's line verdict: the landline /
    // undeliverable flag and the cached line-type check belong to the number, not
    // the person. Clearing sms_line_checked_at makes the AI pre-send screen run a
    // fresh Twilio Lookup on the new number before any automated text.
    if (newPhone) {
      const row = db.get('SELECT sms_undeliverable, sms_line_checked_at FROM clients WHERE id = ?', [cid])
      if (row && (row.sms_undeliverable || row.sms_line_checked_at)) {
        db.run(`UPDATE clients SET sms_undeliverable = 0, sms_undeliverable_reason = NULL, sms_undeliverable_at = NULL,
                sms_line_type = NULL, sms_line_checked_at = NULL, updated_at = ? WHERE id = ?`, [new Date().toISOString(), cid])
        if (row.sms_undeliverable) logActivity('updated', 'client', cid, 'Landline/undeliverable block cleared - phone number replaced (old verdict belonged to the old number; new number will be line-checked fresh)')
      }
    }
    // ...and the THIRD verdict that belongs to the number: the AI's own state. A
    // wrong-number reply auto-pauses the lead into HUMAN_TAKEOVER and canSendSms
    // then refuses every AI channel, so correcting the phone used to leave the lead
    // permanently un-AI-able even though WE NEVER HEARD FROM THEM. Same rule, same
    // guard as the two blocks above; releaseWrongNumberBlock owns the decision so
    // the sweep in routes/admin.js cannot drift from it.
    if (newPhone) {
      try {
        const r = releaseWrongNumberBlock(cid)
        if (r.cleared) logActivity('updated', 'client', cid, `AI block cleared (was ${r.from_state}) - phone number replaced; nobody on a current number has ever replied`)
      } catch {}
    }
    // The EMAIL side of the same rule. A bounce stamps email_status='WrongAddress',
    // emailHardBlock refuses the lead, and drips are email-only — so a lead whose
    // address went stale stayed permanently un-drippable even after someone typed
    // the correct address in. "Wrong address" is a verdict on the ADDRESS, and the
    // old one is gone. Only the deliverability verdict clears: ReportedAsSpam and
    // OptedOut are a PERSON saying stop, so those stay put and stay John's call.
    // (Doug Riniker #26281, John 2026-11-03.)
    const em = (e) => String(e || '').trim().toLowerCase()
    if ('email' in fields && em(fields.email) && before && em(fields.email) !== em(before.email)) {
      const row = db.get('SELECT email_status FROM clients WHERE id = ?', [cid])
      if (row && row.email_status === 'WrongAddress') {
        // 'Unknown', not blank (John, 2026-12-08): the new address is simply not proven yet, and a
        // blank status fell out of every Email Status filter and out of Home Value enrollment.
        db.run("UPDATE clients SET email_status = 'Unknown', updated_at = ? WHERE id = ?", [new Date().toISOString(), cid])
        logActivity('updated', 'client', cid, 'Bad-address block cleared - email replaced (the bounce belonged to the old address; the new one will be proven by its own first send)')
      }
    }
  }

  // Moving a lead to a stop status (Junk) pulls it out of every active drip
  // + automation so no further emails/texts fire.
  if (fields.status && isStopStatus(fields.status)) {
    const r = stopSequencesForClient(Number(req.params.id), `lead marked ${fields.status}`)
    if (r.drips || r.automations) {
      logActivity('sequences_stopped', 'client', Number(req.params.id),
        `Removed from ${r.drips} drip(s) + ${r.automations} automation(s) — status ${fields.status}`)
    }
  }
  // NOT IN MARKET transition — centralized cleanup (stop drips/AI/scheduled sales
  // outreach, close sales tasks, create the annual recheck). Fires on ENTERING the
  // status only; repeat saves are no-ops beyond the idempotent service itself.
  let nimSummary = null
  if (fields.status === 'not_in_market' && before && before.status !== 'not_in_market') {
    try { const m = await import('../not-in-market.js'); nimSummary = m.executeNotInMarketTransition(Number(req.params.id), { actor: req.user?.name || 'user' }) }
    catch (e) { console.error('[not-in-market]', e.message); logActivity('error', 'client', Number(req.params.id), 'Not in Market cleanup FAILED: ' + e.message) }
  } else if (before && before.status === 'not_in_market' && fields.status && fields.status !== 'not_in_market') {
    try { const m = await import('../not-in-market.js'); m.exitNotInMarket(Number(req.params.id), fields.status) }
    catch (e) { console.error('[not-in-market-exit]', e.message) }
  }
  // A number added/changed on the profile AUTO-CLAIMS any unknown call/text/voicemail
  // history from that number ("I talked to (319) 432-9939, then saved it on the
  // profile" → the earlier call record appears on the profile automatically).
  if ('phone' in fields || 'alt_phones' in fields) {
    import('./inbox.js').then(m => {
      const n = m.claimUnknownCommsForClient(Number(req.params.id))
      if (n) logActivity('updated', 'client', Number(req.params.id), `Linked ${n} earlier call/text record(s) from this number to the profile`)
    }).catch(() => {})
  }
  // Follow-up coverage refreshes on status / agent / contactability changes.
  if ('status' in fields || 'agent_assigned' in fields || 'phone' in fields || 'email' in fields || 'type' in fields) {
    import('../followup-coverage.js').then(m => m.recalcCoverage(Number(req.params.id), { actorType: 'client_update' })).catch(() => {})
  }
  res.json({ success: true, ...(nimSummary ? { not_in_market: nimSummary } : {}) })
})

// ── Profile notes ────────────────────────────────────────────────────────────────────
// clients.notes is one text field, newest first, one note per line. These routes are the
// only ones that should edit a note in place: the index is the line's position in the RAW
// field, and `expect` is the line the caller believed it was editing. Without that check,
// editing note 3 of a filtered list would rewrite note 3 of the file, and two people
// editing at once would silently clobber each other (John, 2026-10-05).

const noteGuard = (req, res) => {
  const c = db.get('SELECT id, notes FROM clients WHERE id = ?', [Number(req.params.id)])
  if (!c) { res.status(404).json({ error: 'client not found' }); return null }
  return c
}

router.get('/:id/notes', (req, res) => {
  const c = noteGuard(req, res); if (!c) return
  res.json(splitNotes(c.notes))
})

router.post('/:id/notes', (req, res) => {
  const c = noteGuard(req, res); if (!c) return
  const text = String(req.body?.text || '').trim()
  if (!text) return res.status(400).json({ error: 'a note needs text' })
  const notes = prependNote(c.notes, text, { by: req.user?.name || req.user?.email || '' })
  db.run('UPDATE clients SET notes = ?, updated_at = ? WHERE id = ?', [notes, new Date().toISOString(), c.id])
  logActivity('updated', 'client', c.id, 'Note added')
  res.json({ success: true, notes, items: splitNotes(notes) })
})

// A note can span several lines, so both routes resolve it through splitNotes and compare
// `expect` against the WHOLE note. Comparing one line would let an edit through whenever
// only a pasted block's tail had changed.
const findNote = (notes, index) => splitNotes(notes).find(n => n.index === Number(index)) || null

router.put('/:id/notes/:index', (req, res) => {
  const c = noteGuard(req, res); if (!c) return
  const i = Number(req.params.index)
  const note = findNote(c.notes, i)
  if (!note) return res.status(404).json({ error: 'note not found' })
  // the caller must have been looking at the note it is replacing
  if (typeof req.body?.expect === 'string' && req.body.expect !== note.raw) {
    return res.status(409).json({ error: 'this note changed since you opened it — reload and try again', current: note.raw })
  }
  try {
    const notes = replaceNote(c.notes, i, req.body?.text, { by: req.user?.name || req.user?.email || '' })
    db.run('UPDATE clients SET notes = ?, updated_at = ? WHERE id = ?', [notes, new Date().toISOString(), c.id])
    logActivity('updated', 'client', c.id, 'Note edited')
    res.json({ success: true, notes, items: splitNotes(notes) })
  } catch (e) { res.status(400).json({ error: e.message }) }
})

router.delete('/:id/notes/:index', (req, res) => {
  const c = noteGuard(req, res); if (!c) return
  const i = Number(req.params.index)
  const note = findNote(c.notes, i)
  if (!note) return res.status(404).json({ error: 'note not found' })
  if (typeof req.body?.expect === 'string' && req.body.expect !== note.raw) {
    return res.status(409).json({ error: 'this note changed since you opened it — reload and try again', current: note.raw })
  }
  try {
    const notes = removeNote(c.notes, i)
    db.run('UPDATE clients SET notes = ?, updated_at = ? WHERE id = ?', [notes, new Date().toISOString(), c.id])
    // the text goes into the activity log, so a deleted note is still recoverable
    logActivity('updated', 'client', c.id, 'Note deleted: ' + note.raw.slice(0, 300))
    res.json({ success: true, notes, items: splitNotes(notes) })
  } catch (e) { res.status(400).json({ error: e.message }) }
})

// Active plans (drips + automations) currently running for this lead — powers
// the "Active Plans" section on the lead profile.
router.get('/:id/sequences', (req, res) => {
  res.json(activeSequencesForClient(Number(req.params.id)))
})

// FREE social enrichment (no paid API, no scraping). Two sources:
//   1) Follow Up Boss — most leads are FUB-linked and FUB carries a `socialData`
//      array (LinkedIn/Facebook/etc.) plus a profile `picture`. This is the best
//      free source we have.
//   2) Gravatar fallback — hash the email, pull any public profile/avatar/linked
//      accounts for whatever FUB didn't provide.
// Only fills blank fields; always stamps that we checked. Pass ?debug=1 to see
// the raw FUB socialData/picture payload.
const pickSocial = (found, c, type, val) => {
  if (!val || typeof val !== 'string') return
  const t = String(type || '').toLowerCase()
  if (!c.linkedin_url && !found.linkedin_url && (t.includes('linkedin') || /linkedin\.com/i.test(val))) found.linkedin_url = val.trim()
  if (!c.facebook_url && !found.facebook_url && (t.includes('facebook') || /facebook\.com/i.test(val))) found.facebook_url = val.trim()
}

// Pull social profiles + picture + job/company from a client's linked FUB person.
// FUB's `socialData` is a flat object: { linkedIn, facebook, twitter, company,
// title, bio, ... }. Returns a `found` object of only the blank fields we filled.
async function fubEnrich(c, debug) {
  const found = {}
  if (!c.fub_person_id || !fubConfigured()) return found
  const person = await fubGet(`/people/${c.fub_person_id}`, { fields: 'name,picture,socialData' })
  if (debug) { debug.fub_socialData = person.socialData; debug.fub_picture = person.picture }
  const sd = person.socialData
  const entries = Array.isArray(sd)
    ? sd
    : (sd && typeof sd === 'object' ? Object.entries(sd).map(([k, v]) => ({ type: k, value: v })) : [])
  for (const e of entries) {
    if (typeof e === 'string') { pickSocial(found, c, '', e); continue }
    pickSocial(found, c, e.type || e.label || e.name || e.network, e.value || e.url || e.link)
  }
  // Rich fields FUB gives for free (only fill blanks).
  const sdo = (sd && typeof sd === 'object' && !Array.isArray(sd)) ? sd : {}
  if (!c.job_title && sdo.title && typeof sdo.title === 'string') found.job_title = sdo.title.trim()
  if (!c.employer && sdo.company && typeof sdo.company === 'string') found.employer = sdo.company.trim()
  const p = person.picture
  const pic = typeof p === 'string' ? p : (p && (p.original || p.large || p.url || p.small)) || null
  if (pic && !c.avatar_url && !found.avatar_url) found.avatar_url = pic
  return found
}

function saveEnrichment(id, found, sources) {
  found.enriched_at = new Date().toISOString()
  found.enrichment_source = sources.length ? sources.join('+') : 'none'
  const keys = Object.keys(found)
  db.run(`UPDATE clients SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map(k => found[k]), id])
}

router.post('/:id/enrich-free', async (req, res) => {
  const id = Number(req.params.id)
  const c = db.get('SELECT * FROM clients WHERE id = ?', [id])
  if (!c) return res.status(404).json({ error: 'Client not found' })
  let found = {}
  const sources = []
  const debug = {}

  // 1) Follow Up Boss (best free source)
  try {
    found = await fubEnrich(c, debug)
    if (Object.keys(found).length) sources.push('fub')
  } catch (e) { debug.fub_error = String(e.message || e) }

  // 2) Gravatar fallback for social/avatar still missing
  if (c.email && (!(c.linkedin_url || found.linkedin_url) || !(c.facebook_url || found.facebook_url) || !(c.avatar_url || found.avatar_url))) {
    const hash = crypto.createHash('md5').update(String(c.email).trim().toLowerCase()).digest('hex')
    let gp = null
    try {
      const r = await fetch(`https://www.gravatar.com/${hash}.json`, { headers: { 'User-Agent': 'MattSmithTeamHub/1.0 (+https://mattsmithteam.com)' } })
      if (r.ok) { const j = await r.json(); gp = (j && j.entry && j.entry[0]) || null }
    } catch { /* no match */ }
    if (gp) {
      const avatar = gp.thumbnailUrl || (gp.photos && gp.photos[0] && gp.photos[0].value) || null
      if (avatar && !c.avatar_url && !found.avatar_url) found.avatar_url = avatar
      for (const a of (Array.isArray(gp.accounts) ? gp.accounts : [])) pickSocial(found, c, a.domain || a.shortname, a.url)
      if (found.linkedin_url || found.facebook_url || found.avatar_url) sources.push('gravatar')
    }
  }

  const foundAny = !!(found.linkedin_url || found.facebook_url || found.avatar_url || found.job_title || found.employer)
  saveEnrichment(id, found, sources)
  const out = { found_any: foundAny, sources, ...found }
  if (req.query.debug) out._debug = debug
  res.json(out)
})

// Inspect the raw FUB person record (all fields) — used to see what data is
// available to pull. Read-only.
router.get('/:id/fub-raw', async (req, res) => {
  const c = db.get('SELECT fub_person_id FROM clients WHERE id = ?', [Number(req.params.id)])
  if (!c || !c.fub_person_id) return res.status(404).json({ error: 'client not linked to FUB' })
  if (!fubConfigured()) return res.status(400).json({ error: 'FUB not configured' })
  try {
    const person = await fubGet(`/people/${c.fub_person_id}`, { fields: 'allFields' })
    res.json(person)
  } catch (e) { res.status(500).json({ error: String(e.message || e) }) }
})

// FUB "At a Glance" price point: fetch this lead's FUB events and average the
// price of the homes they actually viewed (rounded to the nearest $10k). This is
// the number the agent sees in FUB's At-a-Glance widget, and it works for cold
// leads whose old views aren't in our local fub_activity table.
async function fubAvgViewedPrice(personId) {
  if (!personId || !fubConfigured()) return ''
  const nums = []
  try {
    // Page a few levels deep so a cold lead's older property views (which sit
    // beneath their newer non-property events) are still captured. Stop early
    // once we have enough priced views.
    for (let offset = 0; offset < 500; offset += 100) {
      const data = await fubGet('/events', { personId, limit: 100, offset, sort: '-created' })
      const events = data?.events || []
      for (const e of events) {
        const p = e && e.property && e.property.price
        const n = Number(String(p == null ? '' : p).replace(/[^0-9.]/g, ''))
        if (n > 10000 && n < 20000000) nums.push(n)
      }
      if (events.length < 100 || nums.length >= 25) break
    }
  } catch { /* partial is fine */ }
  if (!nums.length) return ''
  const avg = nums.reduce((a, b) => a + b, 0) / nums.length
  return '$' + (Math.round(avg / 10000) * 10000).toLocaleString()
}

// On-demand single-lead price-point pull.
router.post('/:id/enrich-price', async (req, res) => {
  const c = db.get('SELECT id, fub_person_id FROM clients WHERE id = ?', [Number(req.params.id)])
  if (!c) return res.status(404).json({ error: 'Client not found' })
  const { price_point: pp } = await fubPersonInfo(c.fub_person_id)
  db.run('UPDATE clients SET fub_price_point = ?, fub_price_enriched_at = ? WHERE id = ?', [pp || null, new Date().toISOString(), c.id])
  res.json({ id: c.id, price_point: pp })
})

// Bulk price-point pull (background, resumable, rate-limited) — same pattern as
// the social pull. Fills fub_price_point for every FUB-linked lead not yet done.
let _fubPrice = { running: false, total: 0, done: 0, found: 0, started: null, finished: null, error: null }
router.get('/enrich-fub-price-bulk/status', (_req, res) => res.json(_fubPrice))
router.post('/enrich-fub-price-bulk', (req, res) => {
  if (_fubPrice.running) return res.json({ already_running: true, ..._fubPrice })
  if (!fubConfigured()) return res.status(400).json({ error: 'Follow Up Boss is not connected' })
  const redo = req.body && req.body.redo
  const rows = db.all(`SELECT id, fub_person_id FROM clients WHERE fub_person_id IS NOT NULL ${redo ? '' : 'AND fub_price_enriched_at IS NULL'} ORDER BY id`)
  _fubPrice = { running: true, total: rows.length, done: 0, found: 0, started: new Date().toISOString(), finished: null, error: null }
  res.json({ started: true, total: rows.length })
  ;(async () => {
    for (const row of rows) {
      try { const { price_point: pp } = await fubPersonInfo(row.fub_person_id); db.run('UPDATE clients SET fub_price_point = ?, fub_price_enriched_at = ? WHERE id = ?', [pp || null, new Date().toISOString(), row.id]); if (pp) _fubPrice.found++ }
      catch (e) { _fubPrice.error = String(e.message || e) }
      _fubPrice.done++
      await new Promise(r => setTimeout(r, 160))
    }
    _fubPrice.running = false; _fubPrice.finished = new Date().toISOString()
  })()
})

// Original registration date, recovered from FUB. FUB keeps the true sign-up
// time in a custom field (customRegTime, e.g. "Aug 24, 2019 02:41:55 AM") that
// predates our Sierra import; fall back to FUB's own person `created` date.
function toIsoDate(v) {
  if (!v) return null
  const t = Date.parse(String(v))
  if (isNaN(t)) return null
  return new Date(t).toISOString().slice(0, 10)
}
const fmtPrice = (v) => { const n = Number(String(v == null ? '' : v).replace(/[^0-9.]/g, '')); return (n > 10000 && n < 20000000) ? '$' + Math.round(n).toLocaleString() : '' }
// One person fetch → both the original register date AND the FUB price (their
// stated budget, else the At-a-Glance average). ~50% of engaged leads carry a price.
async function fubPersonInfo(personId) {
  if (!personId || !fubConfigured()) return { register_date: null, price_point: '' }
  try {
    const p = await fubGet(`/people/${personId}`, { fields: 'name,created,customRegTime,price,customAvePricePoint' })
    return {
      register_date: toIsoDate(p.customRegTime) || toIsoDate(p.created) || null,
      price_point: fmtPrice(p.price) || fmtPrice(p.customAvePricePoint) || '',
    }
  } catch { return { register_date: null, price_point: '' } }
}
router.post('/:id/enrich-register', async (req, res) => {
  const c = db.get('SELECT id, fub_person_id FROM clients WHERE id = ?', [Number(req.params.id)])
  if (!c) return res.status(404).json({ error: 'Client not found' })
  const info = await fubPersonInfo(c.fub_person_id)
  db.run('UPDATE clients SET register_date = ?, fub_price_point = ?, fub_price_enriched_at = ? WHERE id = ?', [info.register_date, info.price_point || null, new Date().toISOString(), c.id])
  res.json({ id: c.id, ...info })
})
let _fubReg = { running: false, total: 0, done: 0, found: 0, started: null, finished: null, error: null }
router.get('/enrich-fub-register-bulk/status', (_req, res) => res.json(_fubReg))
router.post('/enrich-fub-register-bulk', (req, res) => {
  if (_fubReg.running) return res.json({ already_running: true, ..._fubReg })
  if (!fubConfigured()) return res.status(400).json({ error: 'Follow Up Boss is not connected' })
  const redo = req.body && req.body.redo
  const rows = db.all(`SELECT id, fub_person_id FROM clients WHERE fub_person_id IS NOT NULL ${redo ? '' : 'AND register_date IS NULL'} ORDER BY id`)
  _fubReg = { running: true, total: rows.length, done: 0, found: 0, started: new Date().toISOString(), finished: null, error: null }
  res.json({ started: true, total: rows.length })
  ;(async () => {
    for (const row of rows) {
      try {
        const info = await fubPersonInfo(row.fub_person_id)
        db.run('UPDATE clients SET register_date = ?, fub_price_point = ?, fub_price_enriched_at = ? WHERE id = ?', [info.register_date || '', info.price_point || null, new Date().toISOString(), row.id])
        if (info.register_date) _fubReg.found++
      } catch (e) { _fubReg.error = String(e.message || e) }
      _fubReg.done++
      await new Promise(r => setTimeout(r, 150))
    }
    _fubReg.running = false; _fubReg.finished = new Date().toISOString()
  })()
})

// ---- Bulk FUB enrichment (free) ----
// Pulls FUB social profiles for every FUB-linked lead and saves them. FUB API
// only, rate-limited, resumable (skips already-enriched). Runs in the background.
let _fubBulk = { running: false, total: 0, done: 0, found: 0, started: null, finished: null, error: null }
router.get('/enrich-fub-bulk/status', (_req, res) => res.json(_fubBulk))
router.post('/enrich-fub-bulk', (req, res) => {
  if (_fubBulk.running) return res.json({ already_running: true, ..._fubBulk })
  if (!fubConfigured()) return res.status(400).json({ error: 'Follow Up Boss is not connected' })
  const redo = req.body && req.body.redo   // redo=true re-checks even already-enriched leads
  const rows = db.all(
    `SELECT id, fub_person_id, linkedin_url, facebook_url, avatar_url, job_title, employer
     FROM clients WHERE fub_person_id IS NOT NULL ${redo ? '' : 'AND enriched_at IS NULL'} ORDER BY id`)
  _fubBulk = { running: true, total: rows.length, done: 0, found: 0, started: new Date().toISOString(), finished: null, error: null }
  res.json({ started: true, total: rows.length })
  ;(async () => {
    for (const row of rows) {
      try {
        const found = await fubEnrich(row, null)
        if (Object.keys(found).length) { saveEnrichment(row.id, found, ['fub']); _fubBulk.found++ }
        else saveEnrichment(row.id, {}, [])   // stamp enriched_at so we skip next time
      } catch (e) { _fubBulk.error = String(e.message || e) }
      _fubBulk.done++
      await new Promise(r => setTimeout(r, 160))   // ~6/sec — well under FUB's rate limit
    }
    _fubBulk.running = false
    _fubBulk.finished = new Date().toISOString()
  })()
})

router.delete('/:id', (req, res) => {
  db.run('DELETE FROM clients WHERE id = ?', [Number(req.params.id)])
  logActivity('deleted', 'client', Number(req.params.id), 'Deleted client')
  res.json({ success: true })
})

// Bulk type update — set type for multiple clients at once
router.post('/bulk-type', (req, res) => {
  const { ids, type } = req.body || {}
  if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: 'ids array required' })
  if (!['buyer', 'seller', 'both'].includes(type)) return res.status(400).json({ error: 'type must be buyer, seller, or both' })

  const now = new Date().toISOString()
  db.beginBulk?.()
  try {
    const placeholders = ids.map(() => '?').join(',')
    db.run(`UPDATE clients SET type = ?, updated_at = ? WHERE id IN (${placeholders})`,
      [type, now, ...ids.map(Number)])
    logActivity('bulk_type', 'client', 0, `Set ${ids.length} client${ids.length === 1 ? '' : 's'} as ${type}`)
  } finally {
    db.endBulk?.()
  }
  res.json({ success: true, updated: ids.length, type })
})

// Bulk assign (or clear) the owning agent on the selected leads.
router.post('/bulk-assign-agent', (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Boolean)
  const agent = String(req.body?.agent || '').trim()
  if (!ids.length) return res.status(400).json({ error: 'ids array required' })
  const now = new Date().toISOString()
  const ph = ids.map(() => '?').join(',')
  db.run(`UPDATE clients SET agent_assigned=?, updated_at=? WHERE id IN (${ph})`, [agent || null, now, ...ids])
  logActivity('bulk_assign_agent', 'client', 0, `Assigned ${ids.length} lead${ids.length === 1 ? '' : 's'} to ${agent || '(unassigned)'}`)
  res.json({ success: true, updated: ids.length, agent })
})

// Bulk add and/or remove tags, case-insensitive, no dupes. Tags are stored as a JSON
// array string (same format doMerge() writes) — read with parseTags(), which also
// tolerates a legacy comma-joined string, and always write back valid JSON so later
// JSON.parse(tags) callers (filter-options, any tag-rename tool) never choke on this
// field. A naive `.split(',')` on an existing JSON-array string used to shred it into
// bracket/quote fragments and re-glue a trailing plain tag outside the array — found
// 2026-10-29 after a bulk "Address Confirmed" tag add left hundreds of clients with
// tags like `["a", "b"], Address Confirmed 2026-10` instead of `["a", "b", "Address
// Confirmed 2026-10"]`, which then broke a rename pass expecting valid JSON.
router.post('/bulk-tags', async (req, res) => {
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter(Boolean)
  const add = (Array.isArray(req.body?.add) ? req.body.add : []).map(s => String(s).trim()).filter(Boolean)
  const remove = (Array.isArray(req.body?.remove) ? req.body.remove : []).map(s => String(s).trim()).filter(Boolean)
  const removeLc = remove.map(s => s.toLowerCase())
  if (!ids.length) return res.status(400).json({ error: 'ids array required' })
  if (!add.length && !remove.length) return res.status(400).json({ error: 'add or remove tags required' })
  const now = new Date().toISOString()
  // dry means CHANGE NOTHING — not the Hub row, not Sierra, not FUB. It exists so a
  // bulk push can be previewed (and so the FUB half, which reads the person and
  // checks the name link before writing, can be proven without touching a real CRM
  // record). A dry run that still wrote the Hub row would be worse than no preview.
  const dry = !!req.body?.dry
  let updated = 0
  if (!dry) {
    db.beginBulk?.()
    try {
      for (const id of ids) {
        const row = db.get('SELECT tags FROM clients WHERE id=?', [id]); if (!row) continue
        let list = parseTags(row.tags)
        if (removeLc.length) list = list.filter(t => !removeLc.includes(t.toLowerCase()))
        for (const t of add) if (!list.some(x => x.toLowerCase() === t.toLowerCase())) list.push(t)
        db.run('UPDATE clients SET tags=?, updated_at=? WHERE id=?', [list.length ? JSON.stringify(list) : null, now, id])
        // A person pressed + Tag, so this date IS the day the tag was applied and can be
        // shown. A sync rewriting the same column claims nothing and stays undated.
        try { tagHistory.attributeTagChange(id, 'hub') } catch {}
        updated++
      }
      logActivity('bulk_tags', 'client', 0, `Tags on ${updated} lead${updated === 1 ? '' : 's'}: +[${add.join(', ')}] -[${remove.join(', ')}]`)
    } finally { db.endBulk?.() }
  }

  // Mirror the change into Sierra and FUB when asked. Unless this is a dry run the Hub
  // write above has already happened, and a push failure never rolls it back — the Hub
  // is master, the push is a courtesy to the people working in the other two systems.
  //
  // Capped and paced deliberately: Sierra 429s under bursts, so this is ~800ms per lead
  // and refuses a set big enough to blow the request budget rather than dying halfway
  // through with no record of where it stopped (the trap fub-status-push already hit).
  let push = null
  if (req.body?.push) {
    const { pushTagsForClient, TAG_PUSH_DELAY_MS, TAG_PUSH_MAX_INLINE } = await import('../tag-push.js')
    if (ids.length > TAG_PUSH_MAX_INLINE) {
      push = { error: `pushing ${ids.length} leads at once would trip Sierra's rate limit — the Hub tags are saved; push in batches of ${TAG_PUSH_MAX_INLINE} or fewer` }
    } else {
      const results = []
      for (const id of ids) {
        results.push(await pushTagsForClient(id, { add, remove, dry: !!req.body?.dry }))
        if (ids.length > 1 && !req.body?.dry) await new Promise(r => setTimeout(r, TAG_PUSH_DELAY_MS))
      }
      push = {
        sierra_ok: results.filter(r => r.sierra?.ok).length,
        fub_ok: results.filter(r => r.fub?.ok).length,
        problems: results.filter(r => (r.sierra && !r.sierra.ok && !r.sierra.skipped) || (r.fub && !r.fub.ok && !r.fub.skipped))
          .map(r => ({ client_id: r.client_id, name: r.name, sierra: r.sierra?.error, fub: r.fub?.error || r.fub?.skipped })),
        results,
      }
    }
  }
  res.json({ success: true, updated, added: add, removed: remove, push })
})

// Auto-enrich newly-added FUB-linked leads (socials + register date + price) that
// haven't been pulled yet. Runs on the scheduler so new leads get enriched without
// the manual button. Newest leads first; small, rate-limited batch.
export async function enrichNewFubLeads(limit = 30) {
  if (!fubConfigured()) return { done: 0, found: 0 }
  const rows = db.all(`SELECT * FROM clients WHERE fub_person_id IS NOT NULL AND (enriched_at IS NULL OR register_date IS NULL) ORDER BY id DESC LIMIT ?`, [limit])
  let done = 0, found = 0
  for (const c of rows) {
    try {
      let social = {}
      try { social = await fubEnrich(c, null) } catch {}
      saveEnrichment(c.id, social, Object.keys(social).length ? ['fub'] : [])   // stamps enriched_at
      const info = await fubPersonInfo(c.fub_person_id)
      db.run('UPDATE clients SET register_date = ?, fub_price_point = ?, fub_price_enriched_at = ? WHERE id = ?', [info.register_date || '', info.price_point || null, new Date().toISOString(), c.id])
      if (info.register_date || info.price_point || Object.keys(social).length) found++
      done++
    } catch { /* skip this lead */ }
    await new Promise(r => setTimeout(r, 200))
  }
  if (done) console.log(`[enrich] auto-enriched ${done} new FUB leads (${found} with data)`)
  return { done, found }
}

export default router
