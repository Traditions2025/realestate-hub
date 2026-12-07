// Expired/Cancelled master-file sync. Reads the team's Expired/Cancelled Master File (published
// as CSV), matches each row to an existing Hub client by ADDRESS + CITY (never address alone),
// confirms the sheet's Name 1 against the client, then writes off_market_date / mls_number /
// listing_agent and junks anything that has gone back on the market. Mirrors fsbo-master.js.
//
// SCOPE: this only updates EXISTING clients. Creating leads from the sheet is deliberately out
// of scope (a Hub-only lead never reaches FUB / Sierra drips) — see HUB-SYNC-BRIEF.md.
import db from './database.js'
import { parseCsv } from './fsbo-master.js'
import { toOffMarketDay } from './off-market-date.js'
import { stopSequencesForClient, isStopStatus } from './lead-sequences.js'

const nowIso = () => new Date().toISOString()

const DEFAULT_SHEET_ID = '1Xwsz0S2gBVTDizUweHxcO22C1xQZIHMrKlScor5N0xY'
export function expiredMasterCsvUrl() {
  const stored = db.getSetting?.('expired_master_sheet_url')
  if (stored) {
    const m = String(stored).match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/)
    if (m) return `https://docs.google.com/spreadsheets/d/${m[1]}/export?format=csv`
    return stored
  }
  return `https://docs.google.com/spreadsheets/d/${DEFAULT_SHEET_ID}/export?format=csv`
}

// --- address / name normalization -------------------------------------------------
// Expand long street/quadrant forms as WHOLE WORDS before stripping spaces, so
// "4960 Lucore Rd" and "4960 Lucore Road" collapse to the same key.
const ADDR_WORDS = {
  ROAD: 'RD', STREET: 'ST', AVENUE: 'AVE', DRIVE: 'DR', COURT: 'CT', LANE: 'LN', CIRCLE: 'CIR',
  TRAIL: 'TRL', BOULEVARD: 'BLVD', PARKWAY: 'PKWY', TERRACE: 'TER', PLACE: 'PL',
  NORTHEAST: 'NE', NORTHWEST: 'NW', SOUTHEAST: 'SE', SOUTHWEST: 'SW',
}
function normAddr(a) {
  let s = String(a || '').toUpperCase().trim()
  s = s.replace(/\b(ROAD|STREET|AVENUE|DRIVE|COURT|LANE|CIRCLE|TRAIL|BOULEVARD|PARKWAY|TERRACE|PLACE|NORTHEAST|NORTHWEST|SOUTHEAST|SOUTHWEST)\b/g, m => ADDR_WORDS[m])
  return s.replace(/[^A-Z0-9]/g, '')
}
const normCity = (c) => String(c || '').toLowerCase().replace(/[^a-z0-9]/g, '')
const addrCityKey = (addr, city) => { const a = normAddr(addr), c = normCity(city); return a ? `${a}|${c}` : null }

// Same party? Order-insensitive (handles "Karr, Kurt" vs "Kurt Karr"). Guards against writing a
// status onto a previous owner living at the same address.
function sameName(sheetName, c) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean)
  const a = norm(sheetName), b = norm(`${c.first_name || ''} ${c.last_name || ''}`)
  if (!a.length || !b.length) return false
  const setB = new Set(b)
  if (a.filter(t => setB.has(t)).length >= 2) return true            // share both first + last (any order)
  const lastA = a[a.length - 1], lastB = b[b.length - 1]
  if (lastA === lastB && a[0][0] === b[0][0]) return true            // same surname + first initial (Bob/Robert)
  return false
}

// Pull a date out of a free-text cell (Notes carries "As of <date>:"). Returns a Date or null.
function extractDate(s) {
  s = String(s || '')
  let m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/)
  if (m) { let yr = Number(m[3]); if (yr < 100) yr += 2000; const d = new Date(yr, Number(m[1]) - 1, Number(m[2])); return isNaN(d.getTime()) ? null : d }
  m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (m) { const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])); return isNaN(d.getTime()) ? null : d }
  return null
}
const monthsAgo = (d, n) => { const c = new Date(); c.setMonth(c.getMonth() - n); return d >= c }

// Team rule: no LLC / corporate owners on the prospecting list (flag by name). Trusts and
// estates are a person's holding, NOT an entity, so they're allowed.
function isCompanyName(name) {
  const s = String(name || '').toLowerCase()
  if (/\b(trust|estate|revocable|irrevocable)\b/.test(s)) return false
  return /\b(llc|l\.l\.c|inc\b|incorporated|corp|corporation|ltd|llp|company|rentals?|properties|property|appraisal|realty|homes\b|group|enterprises?|investments?|holdings?|management|partners|associates)\b/.test(s)
}

// Split "First Last", "Last, First", or a company into first/last (never blank first).
function splitName(name) {
  const s = String(name || '').trim()
  if (!s) return { first: '(unknown)', last: '' }
  if (s.includes(',')) { const [last, first] = s.split(',').map(x => x.trim()); return first ? { first, last } : { first: last, last: '' } }
  const parts = s.split(/\s+/)
  return parts.length === 1 ? { first: parts[0], last: '' } : { first: parts[0], last: parts.slice(1).join(' ') }
}
// Tags for a created lead: whatever's in the sheet's Tags column, guaranteed to carry the
// MLS: Cancelled/Expired tag the Cancelled/Expired list filters on. Stored JSON-array style so
// buildClientFilter's `tags LIKE '%"Tag"%'` matches.
function tagsJson(row, cls, mlsStatus) {
  const set = new Set(String(row.tags || '').split(',').map(t => t.trim()).filter(Boolean))
  const s = String(mlsStatus || '').trim().toLowerCase()
  if (s === 'cancelled' || s === 'canceled') set.add('MLS: Cancelled')
  else if (s === 'expired') set.add('MLS: Expired')
  else if (s === 'withdrawn') set.add('MLS: Cancelled')   // withdrawn works like cancelled for the list
  return JSON.stringify([...set])
}

// LAST MARKET PRICE for a Cancelled/Expired lead (John, 2026-09-22). The master
// file has no price column; the daily MLS pull writes it into the Notes blob in
// one of two shapes:
//   "$199,900; DOM 34; Recent: 09/21/2026 : CANCL : A->C; …"   (leading field)
//   "…Cancelled 09/21/2026 P->C (MLS 2605830) at $199,900; …"  (export phrasing)
// Deliberately CONSERVATIVE: notes also carry SALE prices ("Sold $125,000 on …",
// "a sale on 04/08/2024 for $171,000, which is how the owner bought it") — those
// are not list prices, so anything not matching the two structured shapes returns
// null and the UI simply omits the price rather than showing a wrong number.
export function parseMlsListPrice(notes) {
  const s = String(notes || '')
  if (!s) return null
  const num = (t) => { const n = Number(String(t).replace(/[^0-9]/g, '')); return n >= 10000 && n <= 20000000 ? n : null }
  let m = s.match(/\$([\d,]{4,})\s*;\s*DOM\b/i)
  if (m) return num(m[1])
  m = s.match(/\bat\s+\$([\d,]{4,})/i)
  if (m) return num(m[1])
  return null
}

// Classify column P. Anything unexpected (incl. empty) is 'unknown' — never junk on unknown.
function classifyMlsStatus(p) {
  const s = String(p || '').trim().toLowerCase()
  if (!s) return 'unknown'
  if (['cancelled', 'canceled', 'expired', 'withdrawn'].includes(s)) return 'off_market'
  if (s === 'active' || s === 'pending' || s === 'active contingent' || s === 'backup' || s.startsWith('active contingent') || s.startsWith('backup')) return 'back_on_market'
  if (s === 'sold') return 'sold'
  return 'unknown'
}

// --- read the sheet ----------------------------------------------------------------
export async function fetchExpiredMasterRows() {
  const resp = await fetch(expiredMasterCsvUrl(), { headers: { 'User-Agent': 'MattSmithHub/1.0' } })
  if (!resp.ok) throw new Error(`Expired sheet fetch ${resp.status} ${resp.statusText}`)
  const rows = parseCsv(await resp.text())
  if (!rows.length) return []
  const header = rows[0].map(h => String(h || '').trim())
  const idx = (name) => header.findIndex(h => h.toLowerCase() === name.toLowerCase())
  const iName = idx('Name 1'), iPhone = idx('Phone 1'), iEmail = idx('Email 1'), iAddr = idx('Street Address'), iCity = idx('City'), iState = idx('State'), iZip = idx('Zipcode')
  // 'Status' now holds the derived Watch/Junk workflow label (added 2026-09-10); the raw MLS
  // status word (Cancelled/Active/Pending/Sold) this sync actually keys its logic on moved to
  // 'MLS Status'. Read that one under the mls_status field name below so nothing else here
  // has to change.
  const iTags = idx('Tags'), iStatus = idx('MLS Status'), iNotes = idx('Notes'), iMls = idx('MLS #'), iOff = idx('Off Market Date'), iAgent = idx('Listing Agent')
  // Real columns since 2026-10-19; the pipeline used to fold DOM into Notes as "DOM 31"
  // with no colon, which is why nothing downstream could find it.
  const iDom = idx('DOM'), iListDate = idx('List Date')
  const cell = (row, i) => i >= 0 ? String(row[i] || '').trim() : ''
  const out = []
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r]
    out.push({
      name: cell(row, iName), phone: cell(row, iPhone), email: cell(row, iEmail),
      address: cell(row, iAddr), city: cell(row, iCity), state: cell(row, iState), zip: cell(row, iZip),
      tags: cell(row, iTags), mls_status: cell(row, iStatus), notes: cell(row, iNotes),
      // The sheet writes MM/DD/YYYY; the Hub stores one format, YYYY-MM-DD (John, 2026-12-07).
      mls_number: cell(row, iMls), off_market_date: toOffMarketDay(cell(row, iOff)), listing_agent: cell(row, iAgent),
      mls_dom: cell(row, iDom), mls_list_date: cell(row, iListDate),
    })
  }
  return out
}

// --- the sync ----------------------------------------------------------------------
export async function syncExpiredMaster({ dryRun = false } = {}) {
  const rows = await fetchExpiredMasterRows()
  const now = nowIso()
  const report = {
    dry: !!dryRun, sheet_rows: rows.length,
    counts: { off_market: 0, back_on_market: 0, sold: 0, unknown: 0 },
    matched: 0, unmatched: 0, name_mismatch: 0, wrote: 0,
    junked: 0, already_junk: 0, created: 0,
    unmatched_addresses: [], name_mismatches: [], would_junk: [], junk_new: [], junk_skipped_sold_old: [], would_create: [], skipped_company: [], skipped_our_screen: [],
  }

  // Address+City index of live Hub clients (multiple people can share an address → keep a list).
  const index = new Map()
  for (const c of db.all("SELECT id, first_name, last_name, address, city, status, phone FROM clients WHERE address IS NOT NULL AND address != '' AND merged_into IS NULL")) {
    const k = addrCityKey(c.address, c.city); if (!k) continue
    if (!index.has(k)) index.set(k, [])
    index.get(k).push(c)
  }

  // Snapshot diff — see fsbo-master.js: log rows newly added to the master file even
  // when the owner already exists in the Hub. First run records the baseline only.
  let prevKeys = null
  const seenKeys = new Set()
  try { const s = db.getSetting?.('expired_master_seen_keys', null); if (s) prevKeys = new Set(JSON.parse(s)) } catch {}
  for (const row of rows) {
    const cls = classifyMlsStatus(row.mls_status)
    report.counts[cls] = (report.counts[cls] || 0) + 1
    const key = addrCityKey(row.address, row.city)
    if (key) seenKeys.add(key)
    const isNewOnFile = !!(key && prevKeys && !prevKeys.has(key))
    const candidates = key ? (index.get(key) || []) : []
    // Name-confirm against a candidate already at that address (never write onto a stranger).
    const match = candidates.length ? candidates.find(c => sameName(row.name, c)) : null

    // NO confirmed match → the sheet's owner isn't in the Hub yet. For a workable OFF-MARKET row
    // with a real name + address, CREATE a Hub-native lead so it lands on the Cancelled/Expired
    // list without a Sierra import. Back-on-market / Sold / unknown / nameless rows are not created.
    if (!match) {
      if (candidates.length) { report.name_mismatch++; if (report.name_mismatches.length < 60) report.name_mismatches.push(`${row.name} @ ${row.address}, ${row.city} (Hub has: ${candidates.map(c => `${c.first_name || ''} ${c.last_name || ''}`.trim()).join(' / ')})`) }
      else { report.unmatched++; if (report.unmatched_addresses.length < 60) report.unmatched_addresses.push(`${row.address}, ${row.city} [${row.mls_status || '?'}]`) }
      const hasName = row.name && !/^\(unknown\)$/.test(row.name)
      if (cls === 'off_market' && key && hasName && isCompanyName(row.name)) {
        report.skipped_company.push(`${row.name} — ${row.address}, ${row.city}`)
        continue
      }
      // The master file keeps EVERY surfaced listing for the record, skips and all — a
      // short-lived listing, an agent-owned one, an LLC (company-name check above already
      // covers that one) all still show up here with Cancelled/Expired in the status
      // column; the daily pull's own screening verdict ("Skipped, ...") is the FIRST thing
      // written into the Notes blob (see build-master-file.js), so it's readable right off
      // row.notes. Known gap since 2026-09-08 (Maurice Burt, Bernard Hughes), recurred
      // 2026-10-01 (Joseph Saidi, Jaymee Glenn-Burns both short-lived/quick-pend, auto-
      // created as real Hub leads anyway) before this check existed.
      if (cls === 'off_market' && key && hasName && /^skipped\b/i.test(row.notes || '')) {
        report.skipped_our_screen.push(`${row.name} — ${row.address}, ${row.city} (${row.notes.split(';')[0]})`)
        continue
      }
      const createable = cls === 'off_market' && key && hasName
      if (createable) {
        report.would_create.push(`${row.name} — ${row.address}, ${row.city} [${row.mls_status}]`)
        if (!dryRun) {
          const { first, last } = splitName(row.name)
          const email = (row.email && !/notvalidemail/i.test(row.email)) ? row.email : null
          const info = db.run(
            `INSERT INTO clients (first_name, last_name, phone, email, type, status, source, agent_assigned, address, city, state, zip, tags, off_market_date, mls_number, listing_agent, mls_status, mls_list_price, mls_dom, mls_list_date, register_date, mls_extract_attempted_at, created_at, updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [first, last, row.phone || null, email, 'seller', 'new', 'Expired/Cancelled Mls', 'Matt Smith', row.address || null, row.city || null, row.state || null, row.zip || null,
             tagsJson(row, cls, row.mls_status), row.off_market_date || null, row.mls_number || null, row.listing_agent || null, row.mls_status || null, parseMlsListPrice(row.notes), (parseInt(String(row.mls_dom || '').replace(/[^0-9]/g, ''), 10) || null), row.mls_list_date || null,
             // A prospecting lead never registers on our website, so "Registered"
             // is the day it entered the Hub — a real, sortable, VISIBLE date
             // instead of a blank column (John, 2026-09-23).
             now.slice(0, 10), now, now, now])
          // index the new lead so a duplicate row in this same run won't create it twice
          index.set(key, [...candidates, { id: info.lastInsertRowid, first_name: first, last_name: last, address: row.address, city: row.city, status: 'new' }])
          const { logMasterUpdate } = await import('./master-file-log.js')
          logMasterUpdate(info.lastInsertRowid, 'expired', 'new_lead', `New ${row.mls_status || 'off-market'} — ${row.address || ''}${row.city ? ', ' + row.city : ''}`,
            { label: 'New', address: `${row.address || ''}${row.city ? ', ' + row.city : ''}`.trim() || null, sub: ['Cancelled', 'Expired', 'Withdrawn'].includes(row.mls_status) ? row.mls_status : null })
          report.created++
        }
      }
      continue
    }
    report.matched++

    // Decide junk. Sold only counts when the sale is recent (≤24 months) — an old Sold is
    // usually when the owner BOUGHT, and those leads are still workable.
    let doJunk = false, reason = ''
    if (cls === 'back_on_market') { doJunk = true; reason = `back on market (${row.mls_status})` }
    else if (cls === 'sold') {
      const d = extractDate(row.notes) || extractDate(row.off_market_date)
      if (d && monthsAgo(d, 24)) { doJunk = true; reason = `sold ${d.toISOString().slice(0, 10)} (recent)` }
      else { report.junk_skipped_sold_old.push(`${row.name} @ ${row.address} (sold ${d ? d.toISOString().slice(0, 10) : 'date unknown'})`) }
    }
    // 'off_market' and 'unknown' never junk.

    const label = `${match.first_name || ''} ${match.last_name || ''}`.trim()
    if (doJunk) {
      report.would_junk.push(`${label} — ${reason}`)
      if (isStopStatus(match.status)) report.already_junk++
      else report.junk_new.push(`${label} — ${reason}`)
    }

    if (!dryRun) {
      // Detect a RELIST: the sheet's MLS status flipping to back-on-market. The junk
      // branch below covers leads still live; this also surfaces relists on leads
      // that were ALREADY junk (previously silent) so the daily report shows them.
      const prevMls = db.get('SELECT mls_status FROM clients WHERE id=?', [match.id])?.mls_status || null
      const becameRelisted = cls === 'back_on_market' && prevMls && classifyMlsStatus(prevMls) !== 'back_on_market'
      const sets = ['mls_extract_attempted_at=?'], vals = [now]
      if (row.off_market_date) { sets.push('off_market_date=?'); vals.push(row.off_market_date) }
      if (row.mls_number) { sets.push('mls_number=?'); vals.push(row.mls_number) }
      if (row.listing_agent) { sets.push('listing_agent=?'); vals.push(row.listing_agent) }
      if (row.mls_status) { sets.push('mls_status=?'); vals.push(row.mls_status) }
      // Last market price from the Notes blob — refreshed each run so a price
      // correction in the MLS flows through (never blanked when absent).
      const listPrice = parseMlsListPrice(row.notes)
      if (listPrice) { sets.push('mls_list_price=?'); vals.push(listPrice) }
      // Days on market and list date. Only written when the sheet actually has them:
      // 115 of 257 rows are populated (everything the daily logs cover), and blanking a
      // known DOM because an older row arrived empty would lose the one field the
      // Cancelled/Expired hold depends on.
      const domNum = parseInt(String(row.mls_dom || '').replace(/[^0-9]/g, ''), 10)
      if (Number.isFinite(domNum)) { sets.push('mls_dom=?'); vals.push(domNum) }
      if (row.mls_list_date) { sets.push('mls_list_date=?'); vals.push(row.mls_list_date) }
      // Fill a BLANK phone from the sheet, never overwrite one that's already there — phone
      // stays Hub-owned. Without this, a lead created before the sheet row had a phone (a
      // timing race between the daily pull and the Forewarn lookup) never got one, because
      // no later sync ever revisited it (Tamara Johnson, 1395 Applewood Dr, 2026-09-28).
      if (!match.phone && row.phone) { sets.push('phone=?'); vals.push(row.phone) }
      // Tag matched EXISTING leads the same way new creates are tagged: the
      // MLS: Cancelled/Expired tag is what the C/E list, the Watch rule, AND the
      // CX auto-enroll all key on. Without it, a pre-existing contact (old import)
      // matched by address stayed invisible to all three — no Watch move and no
      // auto text (Robert Bunting, 2026-09-21).
      if (cls === 'off_market' && row.mls_status) {
        const s = String(row.mls_status).trim().toLowerCase()
        const mlsTag = (s === 'cancelled' || s === 'canceled' || s === 'withdrawn') ? 'MLS: Cancelled' : s === 'expired' ? 'MLS: Expired' : null
        if (mlsTag) {
          let tags = []
          try { const a = JSON.parse(db.get('SELECT tags FROM clients WHERE id=?', [match.id])?.tags || '[]'); if (Array.isArray(a)) tags = a } catch {}
          if (!tags.includes(mlsTag)) { tags.push(mlsTag); sets.push('tags=?'); vals.push(JSON.stringify(tags)) }
        }
      }
      if (doJunk && !isStopStatus(match.status)) {
        sets.push('status=?'); vals.push('junk')
      }
      db.run(`UPDATE clients SET ${sets.join(', ')}, updated_at=? WHERE id=?`, [...vals, now, match.id])
      report.wrote++
      if (doJunk && !isStopStatus(match.status)) {
        try { stopSequencesForClient(match.id, `expired master: ${reason}`) } catch {}
        const { logMasterUpdate } = await import('./master-file-log.js')
        const relist = /back on market/i.test(reason)
        const exAddr = `${row.address || ''}${row.city ? ', ' + row.city : ''}`.trim() || null
        const wasKind = ['Cancelled', 'Expired', 'Withdrawn'].includes(prevMls) ? prevMls : null
        logMasterUpdate(match.id, 'expired', 'junked', `${relist ? 'Relisted' : 'Sold'} — status changed to Junk (${reason})${exAddr ? ' — ' + exAddr : ''}`,
          { label: relist ? 'Relisted' : 'Sold', address: exAddr, sub: wasKind })
        report.junked++
      } else if (becameRelisted) {
        const { logMasterUpdate } = await import('./master-file-log.js')
        const exAddr = `${row.address || ''}${row.city ? ', ' + row.city : ''}`.trim() || null
        const wasKind = ['Cancelled', 'Expired', 'Withdrawn'].includes(prevMls) ? prevMls : null
        logMasterUpdate(match.id, 'expired', 'relisted', `Relisted — back on market as ${row.mls_status}${exAddr ? ' — ' + exAddr : ''}`, { label: 'Relisted', address: exAddr, sub: wasKind })
      } else if (isNewOnFile) {
        const { logMasterUpdate } = await import('./master-file-log.js')
        const exAddr = `${row.address || ''}${row.city ? ', ' + row.city : ''}`.trim() || null
        logMasterUpdate(match.id, 'expired', 'added_to_file', `New ${row.mls_status || 'off-market'}${exAddr ? ' — ' + exAddr : ''}`, { label: 'New', address: exAddr, sub: ['Cancelled', 'Expired', 'Withdrawn'].includes(row.mls_status) ? row.mls_status : null })
      }
    }
  }
  report.match_rate_pct = report.sheet_rows ? Math.round((report.matched / report.sheet_rows) * 100) : 0
  if (!dryRun) {
    try { db.setSetting?.('expired_master_seen_keys', JSON.stringify([...seenKeys])) } catch {}
    db.setSetting?.('expired_master_last_sync', now)
    try { report.moved_to_watch = (await enforceWatchForMlsTagged()).moved } catch (e) { console.error('[expired-master] watch sweep error:', e.message) }
  }
  return report
}

// John's rule (2026-09-18): any lead carrying an MLS: Expired / MLS: Cancelled tag belongs in
// Watch, not New — New is for inbound leads awaiting triage; these are proactive C/E prospects.
// Only status 'new' is touched: junk, qualify, closed and everything else is someone's
// deliberate call and stays put. Runs after every master sync AND on every scheduler tick, so
// a tag added by hand in the UI flips within ~10 minutes. The C/E list filter and the CX
// auto-enroll both include 'watch', so neither is affected by the move.
export async function enforceWatchForMlsTagged() {
  const rows = db.all(`SELECT id, first_name, last_name, mls_status FROM clients
    WHERE merged_into IS NULL AND lower(status) = 'new'
      AND (tags LIKE '%"MLS: Expired"%' OR tags LIKE '%"MLS: Cancelled"%')`)
  if (!rows.length) return { moved: 0, ids: [] }
  const now = nowIso()
  const { logMasterUpdate } = await import('./master-file-log.js')
  for (const r of rows) {
    db.run("UPDATE clients SET status = 'watch', updated_at = ? WHERE id = ? AND lower(status) = 'new'", [now, r.id])
    try {
      logMasterUpdate(r.id, 'expired', 'watched', 'Moved New → Watch (MLS Expired/Cancelled tag rule)',
        { label: 'Watch', sub: ['Cancelled', 'Expired', 'Withdrawn'].includes(r.mls_status) ? r.mls_status : null })
    } catch {}
  }
  console.log(`[expired-master] watch rule: moved ${rows.length} New lead(s) with MLS tags to Watch`)
  return { moved: rows.length, ids: rows.map(r => r.id) }
}

// The Cancelled/Expired list (id 1) is a DYNAMIC filter on status (new/qualify/watch) + the
// MLS: Cancelled/Expired tags. Junking a lead drops it out automatically, so list membership
// stays honest with no repointing needed. This just reports the list for parity with FSBO.
export function ensureExpiredListIncludesMaster() {
  const list = db.get("SELECT id, name FROM client_lists WHERE lower(name) LIKE 'cancelled%' OR lower(name) LIKE '%expired%' ORDER BY id LIMIT 1")
  return list
    ? { ok: true, list_id: list.id, name: list.name, note: 'dynamic status+tag filter; junk removes leads automatically' }
    : { ok: false, reason: 'no Cancelled/Expired list found' }
}
