// Background scheduler - auto-syncs data without user clicks
import db, { withTransaction } from './database.js'
import { processLeadPage, sierraGet } from './sierra-helper.js'
import { fetchWithTimeout } from './outbound-fetch.js'
import { sendDigest, chicagoDateKey } from './transaction-digest.js'
import { runDailyBackup } from './backup.js'
import { isUsHoliday } from './holidays.js'
import { automatedTextsOff } from './send-switch.js'
import { hvResponsePaused } from './home-value-intake.js'

const n = (v) => v === undefined || v === '' ? null : v

// Home Value response pause. The switch itself lives with the intake, because that is
// the choke point every door goes through - gating it here only covered the two clocks
// below and let gmail-inbox.js past (John, 2026-11-05). Kept on the sweep as well so a
// paused response does no work rather than deciding not to send, once per step.

// Convert SQLite "YYYY-MM-DD HH:MM:SS" (UTC) or any ISO string to Sierra-friendly UTC ISO with Z
function toSierraDate(input) {
  if (!input) return null
  let d
  if (input instanceof Date) d = input
  else if (typeof input === 'string') {
    // SQLite datetime('now') returns "YYYY-MM-DD HH:MM:SS" in UTC but lacks the Z marker.
    // Adding " UTC" makes JS parse it correctly without local-tz drift.
    d = input.includes('T') ? new Date(input) : new Date(input + ' UTC')
  } else {
    d = new Date(input)
  }
  if (isNaN(d.getTime())) return null
  // Sierra accepts ISO 8601 with Z timezone marker — drop milliseconds for cleanliness
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

// Sierra's leadCreationDateFrom filter rejects ISO and requires MM/dd/yyyy
// (verified by the 400 response: "Invalid parameter - leadCreationDateFrom.
// Please specify date in MM/dd/yyyy format."). Same UTC instant, different
// format. We use UTC parts so the date is consistent regardless of server tz.
function toSierraDateMMDDYYYY(input) {
  if (!input) return null
  let d
  if (input instanceof Date) d = input
  else if (typeof input === 'string') {
    d = input.includes('T') ? new Date(input) : new Date(input + ' UTC')
  } else {
    d = new Date(input)
  }
  if (isNaN(d.getTime())) return null
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(d.getUTCDate()).padStart(2, '0')
  const yyyy = d.getUTCFullYear()
  return `${mm}/${dd}/${yyyy}`
}

// SQLite datetime('now') format, UTC: "YYYY-MM-DD HH:MM:SS".
const sqliteUtc = (d) => d.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '')

// Incremental Sierra sync - only leads updated since last sync
async function syncSierraIncremental() {
  // The "since" pointer this run will record is when it STARTED, not when it finished:
  // a lead Sierra updates while the pages are being read must still be inside the next
  // run's window. (It used to be the finish time, minus a 2-minute overlap.)
  const startedAt = sqliteUtc(new Date())
  try {
    const last = db.get("SELECT synced_at FROM sierra_sync_log WHERE sync_type = 'incremental' AND (errors IS NULL OR errors = '') ORDER BY synced_at DESC LIMIT 1")
    // Determine "since" — last successful incremental, or last full sync, or 1 day ago
    let sinceRaw
    if (last) sinceRaw = last.synced_at
    else {
      const lastFull = db.get("SELECT synced_at FROM sierra_sync_log WHERE sync_type NOT IN ('incremental','incremental_error','sync_error') AND (errors IS NULL OR errors = '') ORDER BY synced_at DESC LIMIT 1")
      sinceRaw = lastFull ? lastFull.synced_at : new Date(Date.now() - 24 * 60 * 60 * 1000)
    }
    let sinceDate = toSierraDate(sinceRaw)
    // Cap "since" to 7 days max — Sierra may reject very old dates and there's no point pulling > 7d incrementally
    const sevenDaysAgo = toSierraDate(new Date(Date.now() - 7 * 24 * 60 * 60 * 1000))
    if (sinceDate && sinceDate < sevenDaysAgo) sinceDate = sevenDaysAgo
    if (!sinceDate) sinceDate = sevenDaysAgo
    // Subtract a 2-min overlap window. Without this, any lead whose updateDate
    // lands in the same second as our last synced_at can be missed (Sierra's
    // boundary handling on leadUpdateDateFrom is inclusive-or-exclusive
    // depending on the second). Re-processing the same lead is a no-op UPDATE.
    if (sinceDate) {
      const overlapped = new Date(new Date(sinceDate).getTime() - 2 * 60 * 1000)
      sinceDate = toSierraDate(overlapped)
    }
    const sinceFormatted = sinceDate

    let added = 0, updated = 0, total = 0, skipped = 0

    // Two passes: by updateDate (catches edits) AND by creationDate (catches
    // imports/new leads where Sierra preserved the source data's old updateDate).
    // processLead is idempotent — a lead seen in both passes just UPDATEs once.
    // NOTE: Sierra uses DIFFERENT date formats per filter — ISO 8601 for
    // leadUpdateDateFrom, MM/dd/yyyy for leadCreationDateFrom. Pass-2 was
    // returning 400 errors every 10 min for ~24h+ until this was fixed.
    const sinceFormattedDateOnly = toSierraDateMMDDYYYY(sinceDate)
    const passes = [
      { name: 'updated', filter: 'leadUpdateDateFrom',   value: sinceFormatted },
      { name: 'created', filter: 'leadCreationDateFrom', value: sinceFormattedDateOnly },
    ]

    // ---- ONE SHORT TRANSACTION PER PAGE (2026-12-02, P0-1) ----
    // This used to wrap the WHOLE sync (up to 2 x 50 awaited API pages) in one
    // beginBulk() transaction on the single shared connection. Every unrelated write
    // made during those awaits - inbound texts and emails included - joined it, and an
    // instance kill mid-sync rolled all of them back. (The comment here called that
    // "safe now that saveDb() is atomic"; saveDb() is a no-op, so it was not.)
    // Now: fetch a page with no transaction open, write that page in one transaction,
    // commit, then fetch the next. A crash loses at most the page being fetched, and
    // nothing else. processLead() is idempotent, so a partial sync simply re-runs: the
    // "since" pointer below is only written once every page has been committed.
    for (const pass of passes) {
      let page = 1
      let hasMore = true
      while (hasMore) {
        const result = await sierraGet('/leads/find', {
          [pass.filter]: pass.value,
          includeSavedSearches: 'true',
          includeTags: 'true',
          pageSize: 100,
          pageNumber: page,
        })

        const responseData = result.data || result
        const leads = responseData.leads || []
        if (!Array.isArray(leads)) throw new Error('Sierra /leads/find returned no leads array')
        if (!leads.length) break

        // One transaction for the page, one savepoint per lead: a lead the database
        // refuses is skipped and recorded, it does not stop the sync (processLeadPage).
        const p = processLeadPage(leads)
        added += p.added; updated += p.updated; total += p.total; skipped += p.skipped.length

        const totalPages = responseData.totalPages || 1
        if (page >= totalPages) hasMore = false
        else page++
        if (page > 50) break
      }
    }

    // Advance the "since" pointer - only now that every page it covers is committed.
    db.run('INSERT INTO sierra_sync_log (sync_type, leads_synced, leads_added, leads_updated, synced_at) VALUES (?,?,?,?,?)',
      ['incremental', total, added, updated, startedAt])

    if (total > 0) {
      console.log(`[scheduler] Sierra incremental: ${total} leads (${added} new, ${updated} updated${skipped ? `, ${skipped} skipped - see failed_jobs` : ''})`)
    }

    // FSBO master-file refresh — throttled to ~hourly, fully isolated so a sheet/network
    // hiccup can never affect the Sierra sync above.
    try {
      const last = db.getSetting?.('fsbo_master_last_sync')
      const stale = !last || (Date.now() - new Date(last).getTime()) > 60 * 60 * 1000
      if (stale) {
        const { syncFsboMaster, ensureFsboListIncludesMaster } = await import('./fsbo-master.js')
        const rep = await syncFsboMaster()
        ensureFsboListIncludesMaster()
        console.log(`[scheduler] FSBO master: ${rep.matched}/${rep.sheet_rows} matched, ${rep.updated} updated, ${rep.unmatched.length} unmatched`)
      }
    } catch (e) { console.error('[scheduler] FSBO master sync error (non-fatal):', e.message) }

    // Expired/Cancelled master-file refresh — same ~hourly throttle + isolation as FSBO above.
    // Writes off_market_date/mls_number/listing_agent onto matched leads and junks any that
    // went back on the market. Verified against the brief's numbers before scheduling.
    try {
      const last = db.getSetting?.('expired_master_last_sync')
      const stale = !last || (Date.now() - new Date(last).getTime()) > 60 * 60 * 1000
      if (stale) {
        const { syncExpiredMaster } = await import('./expired-master.js')
        const rep = await syncExpiredMaster()
        console.log(`[scheduler] Expired master: ${rep.matched}/${rep.sheet_rows} matched, ${rep.wrote} written, ${rep.junked} junked, ${rep.unmatched} unmatched, ${rep.created} created, ${rep.skipped_our_screen.length} skipped (our own screen)`)
      }
    } catch (e) { console.error('[scheduler] Expired master sync error (non-fatal):', e.message) }

    // Every tick (not hourly): MLS Expired/Cancelled tag + status New → Watch. Cheap single
    // query; catches tags added by hand in the UI between master syncs.
    try {
      const { enforceWatchForMlsTagged } = await import('./expired-master.js')
      await enforceWatchForMlsTagged()
    } catch (e) { console.error('[scheduler] MLS watch rule error (non-fatal):', e.message) }

    // Every tick: newly added leads with no agent get assigned to Matt Smith.
    try {
      const { enforceDefaultAgentAssignment } = await import('./agent-assignment.js')
      enforceDefaultAgentAssignment()
    } catch (e) { console.error('[scheduler] agent assignment rule error (non-fatal):', e.message) }

    // Every tick: FB-ad leads release from general AI once their Day-0
    // opener/email are done — dedicated FB campaigns own all follow-up.
    try {
      const { releaseFbAdLeadsFromGeneralAi } = await import('./ai-enrollment.js')
      releaseFbAdLeadsFromGeneralAi()
    } catch (e) { console.error('[scheduler] FB release rule error (non-fatal):', e.message) }

    return { success: true, total, added, updated, skipped, since: sinceFormatted }
  } catch (err) {
    console.error('[scheduler] Sierra sync error:', err.message)
    db.run('INSERT INTO sierra_sync_log (sync_type, errors) VALUES (?,?)', ['incremental_error', err.message])
    return { success: false, error: err.message }
  }
}

// =============================================================
// CALENDAR (iCal feeds)
// =============================================================

function parseICal(ics) {
  const events = []
  const lines = ics.replace(/\r\n[ \t]/g, '').split(/\r?\n/)
  let current = null
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') current = {}
    else if (line === 'END:VEVENT') {
      if (current) events.push(current)
      current = null
    } else if (current) {
      const colonIdx = line.indexOf(':')
      if (colonIdx === -1) continue
      const keyPart = line.substring(0, colonIdx)
      const value = line.substring(colonIdx + 1).replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\n/g, '\n').replace(/\\\\/g, '\\')
      const key = keyPart.split(';')[0].toUpperCase()
      if (key === 'SUMMARY') current.summary = value
      else if (key === 'DESCRIPTION') current.description = value
      else if (key === 'LOCATION') current.location = value
      else if (key === 'UID') current.uid = value
      else if (key === 'DTSTART') current.start = value
      else if (key === 'DTEND') current.end = value
      else if (key === 'STATUS') current.status = value
    }
  }
  return events
}

// The import is DELIBERATELY unfiltered: every event on Matt's calendar comes through with
// its own title, so the Hub mirrors what he actually sees. A title-matching allow-list was
// built and then removed, because the only thing separating "podiatrist" from "Showing
// Confirmed" is a guess at the wording, and Google carries no reliable personal flag -
// visibility=private is set on 18 of the real showings and on almost none of the personal
// items, so it sorts them backwards. Rather than mislabel, the Hub shows the calendar as it
// is. Matt's calendar is the master; the Hub only reflects it (John, 2026-10-20).

// Google emits timed events as UTC with a trailing Z (DTSTART:20261022T140000Z). The first
// version matched only the digits and threw the Z away, so every imported event was stored
// 5 hours late in summer and 6 in winter, and anything after 7pm Central rolled onto the
// next day. Three cases, kept deliberately apart (John, 2026-10-20):
//
//   ...Z      real UTC    -> convert to Central
//   no Z      floating or TZID local time, already Central -> leave alone
//   date only all-day     -> no time at all
//
// The conversion goes through the America/Chicago ZONE, never a fixed -5/-6, so it follows
// the DST switch by itself. Everything the Hub stores is Central, year round.
function parseICalDate(s) {
  if (!s) return null
  const m = s.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?/)
  if (!m) return null
  if (!m[4]) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: null }
  if (!m[7]) return { date: `${m[1]}-${m[2]}-${m[3]}`, time: `${m[4]}:${m[5]}` }
  const utc = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]))
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(utc)
  const get = (t) => parts.find((p) => p.type === t).value
  return { date: `${get('year')}-${get('month')}-${get('day')}`, time: `${get('hour')}:${get('minute')}` }
}

function guessEventType(title) {
  const t = (title || '').toLowerCase()
  if (t.includes('showing') || t.includes('show home') || t.includes('appointment with')) return 'Showing'
  if (t.includes('closing') && !t.includes('next steps')) return 'Closing'
  if (t.includes('inspection')) return 'Inspection'
  if (t.includes('walkthrough')) return 'Walkthrough'
  if (t.includes('open house')) return 'Open House'
  if (t.includes('appraisal')) return 'Appraisal'
  if (t.includes('listing appointment')) return 'Listing Appointment'
  if (t.includes('training') || t.includes('summit') || t.includes('webinar')) return 'Training'
  if (t.includes('meeting') || t.includes('huddle')) return 'Team Meeting'
  if (t.includes('marketing') || t.includes('promotion')) return 'Marketing'
  return 'Other'
}

function colorForEventType(type) {
  return {
    'Showing': 'blue', 'Closing': 'green', 'Inspection': 'red',
    'Walkthrough': 'purple', 'Open House': 'amber', 'Appraisal': 'amber',
    'Listing Appointment': 'green', 'Training': 'blue',
    'Team Meeting': 'teal', 'Marketing': 'pink', 'Personal': 'teal',
    'Other': 'blue',
  }[type] || 'blue'
}

async function syncOneCalendar(url, label) {
  try {
    const resp = await fetchWithTimeout(url)   // bounded: a hung feed can't stall the 5-min tick forever
    if (!resp.ok) throw new Error(`iCal fetch ${resp.status}`)
    const ics = await resp.text()
    const events = parseICal(ics)

    let added = 0, updated = 0
    const today = new Date()
    const oneMonthAgo = new Date(today.getFullYear(), today.getMonth() - 1, 1)
    const oneYearAhead = new Date(today.getFullYear(), today.getMonth() + 12, 1)

    for (const ev of events) {
      if (!ev.summary || !ev.start) continue
      // A cancelled event stays in the feed carrying STATUS:CANCELLED. Importing it puts a
      // meeting on the team calendar that is not happening (John, 2026-10-20).
      if (/^cancelled$/i.test(String(ev.status || '').trim())) continue
      const startInfo = parseICalDate(ev.start)
      if (!startInfo) continue
      const startDate = new Date(startInfo.date)
      if (startDate < oneMonthAgo || startDate > oneYearAhead) continue

      const endInfo = parseICalDate(ev.end)
      const eventType = guessEventType(ev.summary)
      const color = colorForEventType(eventType)
      const uniqueId = ev.uid ? `${label}:${ev.uid}` : null

      // AN APPOINTMENT OF OURS COMING BACK FROM GOOGLE IS THE SAME APPOINTMENT.
      //
      // The Hub emails an ICS invite with UID hubappt-<row id>@mattsmithteam.com. When Matt
      // accepts it, the event lands on his Google Calendar still carrying that UID, the feed
      // hands it straight back, and - because the Hub's own row has no google_event_id -
      // this importer filed it as a brand new event. Every Hub appointment Matt accepted
      // became TWO rows: ours, typed and linked to the client, and Google's copy, typed by
      // keyword and linked to nobody. That is why the file holds both 'walkthrough' (ours)
      // and 'Walkthrough' (Google's), and it would have made every appointment count double.
      //
      // Claim our own row by the id in the UID instead. After this the ordinary
      // google_event_id path matches it, so this only ever runs once per appointment.
      const mine = String(ev.uid || '').match(/^hubappt-(\d+)@/)
      if (mine && uniqueId) {
        const own = db.get('SELECT id FROM calendar_events WHERE id = ? AND google_event_id IS NULL', [Number(mine[1])])
        if (own) {
          // Google owns WHEN it happens, because Matt may have dragged it. The Hub owns what
          // it IS - type, client, appointment status - so none of that is touched here.
          db.run(`UPDATE calendar_events SET event_date=?, start_time=?, end_time=COALESCE(?, end_time),
            google_event_id=?, updated_at=datetime('now') WHERE id=?`,
            [startInfo.date, startInfo.time, endInfo?.time || null, uniqueId, own.id])
          updated++
          continue
        }
      }

      const existing = uniqueId ? db.get('SELECT id, is_sales_appointment FROM calendar_events WHERE google_event_id = ?', [uniqueId]) : null

      if (existing) {
        // Same reasoning as above: on a real appointment the feed may move the time, but it
        // must never re-type it from its summary text or recolour it. guessEventType would
        // turn a Listing Appointment back into whatever its title happens to read like.
        if (existing.is_sales_appointment) {
          db.run(`UPDATE calendar_events SET event_date=?, start_time=?, end_time=COALESCE(?, end_time),
            location=COALESCE(?, location), updated_at=datetime('now') WHERE id=?`,
            [startInfo.date, startInfo.time, endInfo?.time || null, ev.location || null, existing.id])
          updated++
          continue
        }
        db.run(`UPDATE calendar_events SET title=?, event_type=?, event_date=?, start_time=?,
          end_time=?, location=?, description=?, color=?, updated_at=datetime('now') WHERE id=?`,
          [ev.summary, eventType, startInfo.date, startInfo.time, endInfo?.time || null,
            ev.location || null, ev.description || null, color, existing.id])
        updated++
      } else {
        db.run(`INSERT INTO calendar_events (title, event_type, event_date, start_time,
          end_time, location, description, color, google_event_id) VALUES (?,?,?,?,?,?,?,?,?)`,
          [ev.summary, eventType, startInfo.date, startInfo.time, endInfo?.time || null,
            ev.location || null, ev.description || null, color, uniqueId])
        added++
      }
    }

    if (added + updated > 0) {
      console.log(`[scheduler] Calendar ${label}: ${added} added, ${updated} updated`)
    }
    return { added, updated }
  } catch (err) {
    console.error(`[scheduler] Calendar ${label} sync error:`, err.message)
    return { added: 0, updated: 0, error: err.message }
  }
}

async function syncGoogleCalendar() {
  const urls = (process.env.GOOGLE_CALENDAR_ICAL_URL || '').split(',').map(s => s.trim()).filter(Boolean)
  if (urls.length === 0) return
  for (let i = 0; i < urls.length; i++) {
    const label = `cal${i + 1}`
    await syncOneCalendar(urls[i], label)
  }
}

// Export the incremental sync function so a manual endpoint can trigger it on demand
async function runIncrementalNow() {
  return await syncSierraIncremental()
}

// =============================================================
// Daily TC digest scheduling — fires at 9 AM and 1 PM America/Chicago.
// Idempotent via digest_log unique(digest_date, period). Cheap minute-tick
// so DST changes are picked up automatically (no need to recompute UTC).
// =============================================================

const DIGEST_TIMES = [
  { period: 'morning',   hour: 9,  minute: 0 },
  { period: 'afternoon', hour: 13, minute: 0 },
]

function chicagoNow() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date())
  const get = (t) => Number(parts.find(p => p.type === t).value)
  const date = `${get('year')}-${String(get('month')).padStart(2,'0')}-${String(get('day')).padStart(2,'0')}`
  return {
    date,
    hour: get('hour') === 24 ? 0 : get('hour'),  // some locales emit '24:00'
    minute: get('minute'),
    // Day of week for that CHICAGO calendar date, 0=Sunday. Read at noon UTC so a DST
    // boundary cannot roll the date backwards or forwards by one.
    weekday: new Date(`${date}T12:00:00Z`).getUTCDay(),
  }
}

// Daily full Watch-status sweep. The hourly incremental sync pulls by update/creation
// date with a 7-day look-back, so a lead added with a BACKDATED Sierra date (common for
// expired/cancelled uploads, whose date is the MLS expiration) can be missed entirely.
// This pages ALL Watch leads from Sierra once a day and upserts them, guaranteeing new
// expired/cancelled / FSBO Watch leads land in the Hub. Watch is ~800 leads → cheap.
async function watchStatusSweep() {
  let page = 1, hasMore = true, added = 0, updated = 0, total = 0
  // One short transaction per page, never one held across the awaited fetches (P0-1).
  while (hasMore) {
    const result = await sierraGet('/leads/find', { leadStatus: 'Watch', includeSavedSearches: 'true', includeTags: 'true', pageSize: 100, pageNumber: page })
    const rd = result.data || result
    const leads = rd.leads || rd.data || []
    if (!Array.isArray(leads)) throw new Error('Sierra /leads/find returned no leads array')
    if (!leads.length) break
    const p = processLeadPage(leads, 'Watch')   // per-lead savepoints: a bad lead is skipped + recorded
    added += p.added; updated += p.updated; total += p.total
    const totalPages = rd.totalPages || 1
    if (page >= totalPages) hasMore = false; else page++
    if (page > 60) break
  }
  db.run('INSERT INTO sierra_sync_log (sync_type, leads_synced, leads_added, leads_updated) VALUES (?,?,?,?)', ['watch_sweep', total, added, updated])
  console.log(`[scheduler] Watch sweep: ${total} leads (${added} new, ${updated} updated)`)
  return { total, added, updated }
}

// FSBO daily maintenance at 9:30 AM CT: refresh the master file + move off-market FSBOs
// (pending / listed / sold) to Junk. Idempotent via app_settings date key.
async function checkFsboDailyTick() {
  try {
    const now = chicagoNow()
    if (now.hour !== 9 || now.minute < 30 || now.minute > 35) return
    if (db.getSetting?.('last_fsbo_daily_date') === now.date) return
    db.setSetting?.('last_fsbo_daily_date', now.date)
    const { fsboDailyMaintenance } = await import('./fsbo-followup.js')
    const rep = await fsboDailyMaintenance()
    console.log(`[scheduler] FSBO daily: ${rep.junked.length} off-market -> Junk`)
  } catch (e) { console.error('[scheduler] FSBO daily error (non-fatal):', e.message) }
}

// Home Value enrollment, once each WEEKDAY morning.
//
// The engine existed but nothing ever called it, so switching enrollment "on" did nothing
// at all — the only way anyone got enrolled was a manual POST to /home-value/run. This is
// what makes `home_value_enroll_enabled` mean something.
//
// 9 AM deliberately: a day's batch is scheduled across the 9-5 send window, so 200 leads
// trickle out over eight hours. Enrolling late in the day would compress the same volume
// into the last hour, which is the wrong shape for a cold list.
//
// Weekdays only — this is prospecting, and a Saturday send earns nothing.
const HOME_VALUE_ENROLL_HOUR = 9
async function checkHomeValueEnrollTick() {
  try {
    const now = chicagoNow()
    if (now.weekday === 0 || now.weekday === 6) return
    const minutesPast = (now.hour - HOME_VALUE_ENROLL_HOUR) * 60 + now.minute
    if (minutesPast < 0 || minutesPast > 5) return
    if (db.getSetting?.('last_home_value_enroll_date') === now.date) return
    db.setSetting?.('last_home_value_enroll_date', now.date)   // claim the slot before running
    const { homeValueEnrollTick } = await import('./home-value-enroll.js')
    const rep = await homeValueEnrollTick()
    if (rep?.skipped) console.log(`[scheduler] Home Value enrollment: ${rep.skipped}`)
    else console.log(`[scheduler] Home Value enrollment: ${rep?.enrolled ?? 0} enrolled`)
  } catch (e) { console.error('[scheduler] Home Value enrollment error (non-fatal):', e.message) }
}

// Fire the Watch sweep once daily at 6 AM CT (idempotent via app_settings date key).
const WATCH_SWEEP_HOUR = 6
// Hourly: push Hub leads FUB does not know about (John, 2026-10-01, "when someone is
// added in HUB make sure they are also pushed in FUB").
//
// Hourly rather than per-insert: leads are created from eight different places in this
// codebase, and a sweep catches every one of them without eight hooks to keep in step.
// Small batches, because each lead costs up to two FUB searches and the pacing is 260ms.
// It is forward-only - pushNewLeads stamps its cutoff on the first run, so this never
// wakes up and backfills the ~14,000 older unlinked leads.
async function checkFubNewLeadsTick() {
  try {
    if (db.getSetting?.('fub_push_new_enabled', '0') !== '1') return
    const { pushNewLeads } = await import('./fub-status-push.js')
    const r = await pushNewLeads({ limit: 25 })
    if (r.created || r.linked)
      console.log(`[scheduler] FUB new leads: ${r.created} created, ${r.linked} linked, ${r.failed} failed`)
  } catch (e) { console.error('[scheduler] FUB new-lead push error (non-fatal):', e.message) }
}

async function checkWatchSweepTick() {
  try {
    const now = chicagoNow()
    const minutesPast = (now.hour - WATCH_SWEEP_HOUR) * 60 + now.minute
    if (minutesPast < 0 || minutesPast > 5) return
    if (db.getSetting?.('last_watch_sweep_date') === now.date) return
    db.setSetting?.('last_watch_sweep_date', now.date)   // claim the slot first so a slow run can't double-fire
    await watchStatusSweep()
  } catch (e) { console.error('[scheduler] Watch sweep error (non-fatal):', e.message) }
}

// Daily 10 AM CT Slack deadline alert — posts every buy/list transaction whose
// deadlines are due today or in exactly 3 days to #transaction-tasks-deadlines.
// Idempotent via digest_log period='slack_deadline' (reuses the same table +
// UNIQUE(digest_date, period) guard as the email digest).
const SLACK_DEADLINE_HOUR = 10
async function checkSlackDeadlineTick() {
  try {
    const now = chicagoNow()
    const minutesPast = (now.hour - SLACK_DEADLINE_HOUR) * 60 + now.minute
    if (minutesPast < 0 || minutesPast > 5) return
    const already = db.get(
      "SELECT id FROM digest_log WHERE digest_date = ? AND period = 'slack_deadline' AND success = 1",
      [now.date])
    if (already) return
    console.log(`[slack] firing deadline alert for ${now.date}`)
    const { runDeadlineAlert } = await import('./slack.js')
    const r = await runDeadlineAlert()
    console.log('[slack] deadline alert:', JSON.stringify(r))
    // success=1 means "done for today, don't retry": true when we posted OR when
    // there was simply nothing due. A real post failure (items existed but the
    // webhook errored) logs success=0 so the next minute-tick retries.
    const loggedSuccess = r.posted ? 1 : (r.itemCount === 0 ? 1 : 0)
    try {
      db.run(
        `INSERT INTO digest_log (digest_date, period, recipients, transaction_count, action_count, success, error)
         VALUES (?, 'slack_deadline', '#transaction-tasks-deadlines', ?, ?, ?, ?)`,
        [now.date, r.txCount || 0, r.itemCount || 0, loggedSuccess, r.posted ? null : (r.reason || 'post failed')])
    } catch { /* UNIQUE clash = already logged this date, fine */ }
  } catch (err) {
    console.error('[slack] deadline tick error:', err.message)
  }
}

// Final-walkthrough reminder — fires at 5 PM CT on any deal's walkthrough day.
// Idempotent via digest_log period='slack_walkthrough'.
const WALKTHROUGH_HOUR = 17
async function checkWalkthroughReminderTick() {
  try {
    const now = chicagoNow()
    const minutesPast = (now.hour - WALKTHROUGH_HOUR) * 60 + now.minute
    if (minutesPast < 0 || minutesPast > 5) return
    const already = db.get(
      "SELECT id FROM digest_log WHERE digest_date = ? AND period = 'slack_walkthrough' AND success = 1",
      [now.date])
    if (already) return
    const { runFinalWalkthroughReminder } = await import('./slack.js')
    const r = await runFinalWalkthroughReminder()
    console.log('[slack] walkthrough reminder:', JSON.stringify(r))
    const loggedSuccess = r.posted ? 1 : (r.count === 0 ? 1 : 0)
    try {
      db.run(
        `INSERT INTO digest_log (digest_date, period, recipients, transaction_count, success)
         VALUES (?, 'slack_walkthrough', '#transaction-tasks-deadlines', ?, ?)`,
        [now.date, r.count || 0, loggedSuccess])
    } catch { /* UNIQUE clash = already logged, fine */ }
  } catch (err) {
    console.error('[slack] walkthrough tick error:', err.message)
  }
}

async function checkDigestTick() {
  try {
    const now = chicagoNow()
    for (const slot of DIGEST_TIMES) {
      // Fire when at-or-just-past the scheduled minute (within 5 min, in case the
      // server tick was busy). digest_log uniqueness prevents double-send.
      const minutesPast = (now.hour - slot.hour) * 60 + (now.minute - slot.minute)
      if (minutesPast < 0 || minutesPast > 5) continue
      const already = db.get(
        'SELECT id FROM digest_log WHERE digest_date = ? AND period = ? AND success = 1',
        [now.date, slot.period])
      if (already) continue
      console.log(`[digest] firing ${slot.period} digest for ${now.date} (${now.hour}:${String(now.minute).padStart(2,'0')} CT)`)
      const r = await sendDigest(slot.period)
      console.log('[digest] result:', r.skipped ? `skipped (${r.reason})` : (r.success ? `sent ${r.transactionCount} tx, ${r.actionCount} actions` : `FAILED: ${r.error}`))

      // Morning slot also triggers per-person daily task reminders.
      // Separate idempotency table (daily_reminder_log) so they can fire
      // independently if the digest succeeded but reminders failed (or vice versa).
      if (slot.period === 'morning') {
        try {
          const { sendDailyReminders } = await import('./daily-reminders.js')
          const rr = await sendDailyReminders()
          console.log('[reminders] result:', JSON.stringify(rr.results))
        } catch (rErr) {
          console.error('[reminders] failed:', rErr.message)
        }
      }
    }
  } catch (err) {
    console.error('[digest] tick error:', err.message)
  }
}

async function runDigestNow(period = 'morning', force = true) {
  return await sendDigest(period, { force })
}

async function runDailyRemindersNow(force = true) {
  const { sendDailyReminders } = await import('./daily-reminders.js')
  return await sendDailyReminders({ force })
}

// =============================================================
// Daily backup — fires once a day at 2:00 AM America/Chicago.
// Same minute-tick + done-flag pattern as the digest, idempotent.
// =============================================================
const BACKUP_HOUR = 2
const BACKUP_MINUTE = 0
let lastBackupDate = null

async function checkBackupTick() {
  try {
    const now = chicagoNow()
    const minutesPast = (now.hour - BACKUP_HOUR) * 60 + (now.minute - BACKUP_MINUTE)
    if (minutesPast < 0 || minutesPast > 10) return
    if (lastBackupDate === now.date) return  // already ran today
    lastBackupDate = now.date
    console.log(`[backup] firing daily backup for ${now.date}`)
    await runDailyBackup()
  } catch (err) {
    console.error('[backup] tick error:', err.message)
  }
}

// parseICalDate is exported only so the timezone conversion can be tested directly; the
// 5-hour drift it fixes was invisible until the imported times were compared to Google.
export { syncGoogleCalendar, runIncrementalNow, runDigestNow, runDailyRemindersNow, watchStatusSweep, parseICalDate }

// ---------------------------------------------------------------------------
// FUB web-activity incremental sync — keeps each client's "Last Visit" fresh.
// We poll FUB's global /events feed newest-first, stop at the last event id we
// already processed (cursor in app_settings), and for any web event whose
// personId maps to a linked client we advance that client's last_fub_activity.
// Only the LAST-VISIT SUMMARY is stored (never the full 300k-event history), so
// this is memory-safe on the 512MB instance. Full timelines are lazy-loaded
// live via GET /api/fub/activity/live when a client is opened.
// ---------------------------------------------------------------------------
const isFubWebEvent = (e) => !!(e.pageUrl || e.property || e.propertySearch) || /website|visit|view|propert|search|registration|inquir/i.test(e.type || '')

// CHECKPOINTS (P0-1, 2026-12-02; reworked after review 2026-12-03).
//
// Each page is written in its own short transaction, never one transaction held across
// the awaited fetches. The feed is newest-first, so the cursor (fub_last_event_id: every
// event at or below it is done) may only move once a scan has come all the way down to
// it; moving it after a partial scan would skip the unread pages below it forever.
//
// A scan that stops early (error, restart, request cap) leaves `fub_activity_scan` = a
// list of DONE SEGMENTS, newest first: [{ high, low, resume }]. Every event id in
// [low, high] is committed, and `resume` is the link of the last page read for that
// segment, a page that holds `low` or events above it. Each segment is written in the
// SAME transaction as the page it covers. The next run reads new events from the top
// until it reaches the first segment, then jumps to that segment's `resume` link instead
// of re-reading pages it has done, and so on down to the cursor. So:
//   - every request is new work (plus the top page and one overlapping page per jump),
//     and a run makes at most FUB_ACTIVITY_MAX_REQUESTS requests;
//   - a backlog of any size is worked through FUB_ACTIVITY_MAX_REQUESTS pages per run,
//     and more than that many pages of new events on top just becomes a new segment;
//   - a segment without a usable resume link (or in the old {high, low} format) is
//     dropped, not trusted: its events are simply processed again, which is harmless.
//
// A STORED LINK IS NOT TRUSTED (2026-12-03 review: F2a-F2c). FUB's real link format is
// not known here: a cursor token can expire, an offset shifts when events are deleted
// above it or can run past FUB's cap. So the page a jump lands on must reach back to the
// segment's `low` (hold an event >= low): then nothing between `low` and that page can
// have been skipped. If instead it is empty, lands below `low`, or FUB answers the link
// with a 4xx, the segment is dropped and the span is re-read in order from the page the
// scan was on. An empty page is the end of the feed only for the first (top) request;
// anywhere else it stops the run without moving the cursor.
//
// OVERFLOW. If more than FUB_ACTIVITY_MAX_SEGMENTS segments pile up (new events arrive
// faster than ~60 pages an hour, so runs never get back down to older segments), the
// oldest are dropped (their events will be re-processed, nothing is skipped) and a
// 'sync' failure 'fub_activity_overflow' is recorded for the team. The cursor never
// jumps over unread events.
//
// STALL. A run that does not reach the cursor is a stalled run unless it read further
// down the feed than the run before it (`fub_activity_reached` = lowest event id read)
// or it spent its whole request budget with no error and no dropped link (busy catching
// up; if new events outpace it, OVERFLOW reports that). New events read at the top do
// not count. After FUB_ACTIVITY_STALL_LIMIT stalled runs in a row a 'sync' failure
// 'fub_activity' is recorded (admin failures panel).
const FUB_ACTIVITY_MAX_REQUESTS = 60
const FUB_ACTIVITY_MAX_SEGMENTS = 5
const FUB_ACTIVITY_STALL_LIMIT = 3
const FUB_EVENTS_LINK = /^(https:\/\/api\.followupboss\.com\/v1)?\/events\?/
const FUB_EVENTS_TOP = '/events?limit=100&sort=-created'
// FUB refusing a stored link (expired token, bad offset). 401/403/408/429 are about the
// key or the rate, not the link: those stop the run like any other error.
const isDeadFubLink = (status) => status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status)

// Exported for test/sync-transaction-durability.test.mjs.
export async function syncFubActivityIncremental() {
  try {
    const { fubGet, fubConfigured } = await import('./fub-helper.js')
    const { getSetting, setSetting } = await import('./database.js')
    const { recordFailure } = await import('./failures.js')
    if (!fubConfigured()) return
    const cursor = Number(getSetting('fub_last_event_id', 0)) || 0
    const baseline = !cursor   // first run ever: just set the baseline, backfill handles history

    let segs = []
    try {
      const raw = JSON.parse(getSetting('fub_activity_scan', '') || '[]')
      segs = (Array.isArray(raw) ? raw : [])
        .map(s => ({ high: Number(s?.high), low: Number(s?.low), resume: s?.resume }))
        .filter(s => s.low > cursor && s.high >= s.low && typeof s.resume === 'string' && FUB_EVENTS_LINK.test(s.resume))
        .sort((a, b) => b.high - a.high)
        .filter((s, i, all) => i === 0 || s.high < all[i - 1].low)   // drop overlaps
    } catch {}
    if (baseline) segs = []

    let link = FUB_EVENTS_TOP
    let check = null           // set when `link` is not the next link of the page just read: { anchor, jump?, back? }
    let cur = null             // the done range this run is building, contiguous from where it started
    let maxSeen = cursor, minRead = null, processed = 0, updated = 0, stored = 0, requests = 0, droppedLinks = 0
    let complete = false, failure = null
    const seenClient = new Set()
    try {
      while (link && requests < FUB_ACTIVITY_MAX_REQUESTS) {
        requests++
        const thisLink = link, thisCheck = check
        check = null
        const path = link.startsWith('http') ? link.replace('https://api.followupboss.com/v1', '') : link
        let data = null, dead = null
        try {
          data = await fubGet(path)                     // network: no transaction is open
        } catch (err) {
          if (!(thisCheck?.jump && isDeadFubLink(err.status))) throw err
          dead = err                                    // FUB refuses the stored link
        }
        const events = data ? (data.events || []) : []
        if (!Array.isArray(events)) throw new Error('FUB /events returned no events array')
        const pageNext = data?._metadata?.nextLink || data?._metadata?.next || null
        if (thisCheck) {
          // A stored (or re-fetched) link must land on a page that reaches back to `anchor`;
          // an empty page, a 4xx or a page wholly below it may have skipped events.
          const top = events.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0)
          if (dead || top < thisCheck.anchor) {
            const why = dead ? dead.message : (events.length ? `landed on event ${top}, below ${thisCheck.anchor}` : 'empty page')
            if (!thisCheck.jump) throw new Error(`FUB /events re-read no longer reaches event ${thisCheck.anchor} (${why}); stopping so nothing is skipped`)
            // Drop the segment and re-read its span in order, from the page the scan was on.
            const { back } = thisCheck
            droppedLinks++
            cur = back.cur
            if (!baseline) withTransaction(() => setSetting('fub_activity_scan', JSON.stringify(cur && FUB_EVENTS_LINK.test(back.link) ? [{ ...cur, resume: back.link }, ...segs] : segs)))
            console.warn(`[scheduler] FUB activity: stored resume link unusable (${why}); re-reading that range in order`)
            link = back.link
            check = cur ? { anchor: cur.low } : null
            continue
          }
        }
        if (!events.length) {
          // FUB gave a link to this page, so an empty page is not the end of the feed.
          if (thisLink === FUB_EVENTS_TOP || baseline) { complete = true; break }
          throw new Error('FUB /events returned an empty page for a next link; not treating it as the end of the feed')
        }
        // BURST (second review, 2026-12-03). Below the top page every event must be older than
        // what this run has already read. A page holding events NEWER than cur.high means more
        // than a page of new events arrived between requests and shifted the feed: counting
        // them into the done range would mark the unread events between as done and later move
        // the cursor past them. Stop before writing this page; the checkpoint stays as of the
        // previous page and the next run starts from the top again (re-reads are harmless).
        if (thisLink !== FUB_EVENTS_TOP && cur) {
          const newest = events.reduce((m, e) => Math.max(m, Number(e.id) || 0), 0)
          if (newest > cur.high) throw new Error(`FUB /events shifted under the scan (event ${newest} above ${cur.high} on a later page: new events arrived mid-run); stopping so nothing is skipped`)
        }
        let crossed = false, jumpTo = null, back = null
        withTransaction(() => {
          const prunePending = new Set()
          for (const e of events) {
            const eid = Number(e.id) || 0
            if (eid > maxSeen) maxSeen = eid
            if (cursor && eid <= cursor) { crossed = true; break }  // reached already-processed territory
            if (minRead == null || eid < minRead) minRead = eid
            if (cur && eid >= cur.low && eid <= cur.high) continue  // overlap after a jump: already done
            // Passed a done segment entirely inside this page: its range joins ours.
            while (segs.length && eid < segs[0].low) { const s = segs.shift(); cur = { high: Math.max(cur?.high ?? s.high, s.high), low: Math.min(cur?.low ?? s.low, s.low) } }
            // Reached a done segment: merge it, and jump past it instead of re-reading it.
            if (segs.length && eid <= segs[0].high) {
              const s = segs.shift()
              back = { cur, link: thisLink }        // where to re-read from if the jump fails
              cur = { high: Math.max(cur?.high ?? s.high, s.high), low: Math.min(cur?.low ?? s.low, s.low) }
              jumpTo = s.resume
              break
            }
            cur = { high: Math.max(cur?.high ?? eid, eid), low: Math.min(cur?.low ?? eid, eid) }
            if (!isFubWebEvent(e)) continue
            const pid = e.personId || e.person?.id
            if (!pid) continue
            const client = db.get('SELECT id, last_fub_activity_at FROM clients WHERE fub_person_id = ?', [pid])
            if (!client) continue
            processed++
            const occurred = e.occurred || e.created

            // Cache property-view events in the Hub so Homes They Viewed / the detail
            // panel read them locally instead of hitting FUB live. Dedup by event id.
            const prop = e.property
            if (prop && prop.mlsNumber) {
              const exists = db.get('SELECT id FROM fub_activity WHERE fub_event_id = ?', [e.id])
              if (!exists) {
                db.run(`INSERT INTO fub_activity (fub_event_id, client_id, fub_person_id, type, page_title, page_url, prop_street, prop_city, prop_state, prop_zip, prop_mls, prop_price, occurred_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                  [e.id, client.id, pid, e.type || null, e.pageTitle || null, e.pageUrl || null, prop.street || null, prop.city || null, prop.state || null, prop.code || null, prop.mlsNumber || null, (prop.price != null ? String(prop.price) : null), occurred])
                prunePending.add(client.id)
                stored++
              }
            }

            // newest-first: first time we touch a client this run is their latest visit
            if (seenClient.has(client.id)) continue
            seenClient.add(client.id)
            if (client.last_fub_activity_at && String(client.last_fub_activity_at) >= String(occurred)) continue
            const detail = prop?.street ? (prop.street + (prop.city ? `, ${prop.city}` : '')) : (e.pageTitle || null)
            db.run('UPDATE clients SET last_fub_activity_at = ?, last_fub_activity_type = ?, last_fub_activity_detail = ? WHERE id = ?',
              [occurred, e.type || null, detail, client.id])
            updated++
          }

          // Keep fub_activity lean: retain only the newest 40 rows per client we touched.
          for (const cid of prunePending) {
            db.run('DELETE FROM fub_activity WHERE client_id = ? AND id NOT IN (SELECT id FROM fub_activity WHERE client_id = ? ORDER BY occurred_at DESC, id DESC LIMIT 40)', [cid, cid])
          }

          // Checkpoint, in the same transaction as the writes it vouches for.
          // `resume` is this page's own link (it holds cur.low or events above it), or after
          // reaching a segment that segment's link, so a later jump can be checked.
          link = crossed ? null : (jumpTo || pageNext)
          const resume = jumpTo || thisLink
          if (!baseline && cur && link && FUB_EVENTS_LINK.test(resume)) {
            let list = [{ ...cur, resume }, ...segs]
            if (list.length > FUB_ACTIVITY_MAX_SEGMENTS) {
              const dropped = list.slice(FUB_ACTIVITY_MAX_SEGMENTS)
              list = list.slice(0, FUB_ACTIVITY_MAX_SEGMENTS)
              recordFailure('sync', { ref: 'fub_activity_overflow', summary: 'FUB activity sync is falling behind: new website events arrive faster than it can read them',
                error: `dropped ${dropped.length} done segment(s) down to event ${dropped[dropped.length - 1].low}; they will be re-read, nothing is skipped` })
            }
            setSetting('fub_activity_scan', JSON.stringify(list))
          }
        })
        if (jumpTo) check = { anchor: cur.low, jump: true, back }
        if (crossed) { complete = true; break }
        if (!link) complete = true
      }
    } catch (e) { failure = e }

    // Advance the cursor only when the scan reached it (or the end of the feed), so
    // everything it now covers is committed. First run (no cursor): baseline.
    if (complete || (baseline && !failure)) {
      const top = Math.max(maxSeen, cur ? cur.high : 0)
      withTransaction(() => {
        if (top > cursor) setSetting('fub_last_event_id', String(top))
        setSetting('fub_activity_scan', '')
        setSetting('fub_activity_stalled_runs', '0')
        setSetting('fub_activity_reached', '')
      })
    } else {
      // See STALL above: new events on top do not count, getting further down does.
      const reachedBefore = Number(getSetting('fub_activity_reached', '')) || 0
      const deeper = minRead != null && (!reachedBefore || minRead < reachedBefore)
      const busy = !failure && !droppedLinks && requests >= FUB_ACTIVITY_MAX_REQUESTS
      const stalled = (deeper || busy) ? 0 : (Number(getSetting('fub_activity_stalled_runs', 0)) || 0) + 1
      withTransaction(() => {
        setSetting('fub_activity_stalled_runs', String(stalled))
        // Keep the deepest point ever reached: a shallower run must not make the next one look deeper.
        if (minRead != null) setSetting('fub_activity_reached', String(reachedBefore ? Math.min(reachedBefore, minRead) : minRead))
      })
      if (stalled >= FUB_ACTIVITY_STALL_LIMIT) {
        recordFailure('sync', { ref: 'fub_activity', summary: `FUB activity sync has not got closer to its cursor for ${stalled} runs in a row`,
          error: failure || (droppedLinks ? `dropped ${droppedLinks} unusable resume link(s); the range cannot be re-read down to the cursor in one run` : 'no progress toward the cursor') })
      }
      console.warn(`[scheduler] FUB activity: stopped after ${requests} requests without reaching the cursor${failure ? ` (${failure.message})` : ''}; resuming from the checkpoint next run${stalled ? ` (no progress, ${stalled} run(s) in a row)` : ''}`)
    }
    if (failure) throw failure
    if (updated || stored) console.log(`[scheduler] FUB activity: ${updated} last-visit updated, ${stored} property views cached (${requests} requests)`)
  } catch (e) {
    console.error('[scheduler] FUB activity sync error:', e.message)
  }
}

// ---------------------------------------------------------------------------
// FUB "Realist Sell Score" sync — pulls the customRealistSellScore custom field
// (0-1000) for all FUB people and backfills it into the Hub's Realist Score
// (clients.lead_score + A-F grade). Runs weekly; the score only refreshes on
// Realist's cadence. BACKFILL ONLY (lead_score IS NULL/'') so Sierra-sourced
// scores stay authoritative and Sierra's hourly sync doesn't thrash against it.
// The scan reads every page into memory first; the writes then go in one short
// transaction with no network inside it.
// ---------------------------------------------------------------------------

// The two heavy weekly FUB scans (realist score, budget range) only stamp their
// SUCCESS, at the very end. A run that failed - a 429 three seconds in - left no trace,
// so with the instance restarting every 15-30 minutes the ~2,600-page budget scan
// started again ~200 s into EVERY boot (three consecutive boots in the 2026-12-02
// production log). Each run now stamps its ATTEMPT before it starts, and after a failed
// (or interrupted) attempt waits this long before trying again.
const FUB_SCAN_FAILURE_BACKOFF_MS = 12 * 60 * 60 * 1000
export function fubScanBackingOff(attemptStamp, successStamp, now = Date.now()) {
  return attemptStamp > successStamp && now - attemptStamp < FUB_SCAN_FAILURE_BACKOFF_MS
}

function realistGrade(s) {
  if (s >= 800) return 'A+'
  if (s >= 700) return 'A'
  if (s >= 650) return 'B'
  if (s >= 600) return 'C'
  if (s >= 500) return 'D'
  return 'F'
}
async function syncFubRealistScores() {
  try {
    const { fubGet, fubConfigured } = await import('./fub-helper.js')
    if (!fubConfigured()) return
    // Cadence guard: heavy ~600-page FUB /people scan. Skip if it ran in the last
    // 6 days so frequent reboots don't hammer FUB's rate limit.
    const lastRun = Number(db.getSetting?.('fub_realist_last_run', 0)) || 0
    if (lastRun && Date.now() - lastRun < 6 * 24 * 60 * 60 * 1000) { console.log('[scheduler] FUB realist-score sync skipped (ran recently)'); return }
    if (fubScanBackingOff(Number(db.getSetting?.('fub_realist_last_attempt', 0)) || 0, lastRun)) { console.log('[scheduler] FUB realist-score sync skipped (backing off after a failed attempt)'); return }
    db.setSetting?.('fub_realist_last_attempt', String(Date.now()))
    // Match by EMAIL, not fub_person_id — FUB has duplicate person records and the
    // Realist score often sits on a different duplicate than the one a client is
    // linked to. Email is the dup-proof join. Build email -> client_id for the
    // clients that still need a score (empty, non-junk).
    const lc = (s) => String(s || '').trim().toLowerCase()
    const emailToClient = new Map()
    for (const c of db.all("SELECT id, email FROM clients WHERE (lead_score IS NULL OR lead_score = '') AND email IS NOT NULL AND email != '' AND (status IS NULL OR status NOT IN ('junk','donotcontact','blocked'))")) {
      const e = lc(c.email); if (e && !emailToClient.has(e)) emailToClient.set(e, c.id)
    }
    if (!emailToClient.size) { console.log('[scheduler] FUB realist-score sync: no empty-score clients'); return }

    let next = '/people?limit=100&sort=created&fields=id,emails,customRealistSellScore', pages = 0
    const toSet = new Map()  // client_id -> score
    while (next && pages < 1200) {
      pages++
      const path = next.startsWith('http') ? next.replace('https://api.followupboss.com/v1', '') : next
      const data = await fubGet(path)
      const arr = data?.people || []
      if (!arr.length) break
      for (const p of arr) {
        const s = p.customRealistSellScore
        if (s === undefined || s === null || s === '') continue
        const score = Math.round(Number(s)); if (Number.isNaN(score)) continue
        for (const em of (p.emails || [])) {
          const cid = emailToClient.get(lc(em.value || em.email))
          if (cid && (!toSet.has(cid) || toSet.get(cid) < score)) toSet.set(cid, score)
        }
      }
      next = data?._metadata?.nextLink || data?._metadata?.next || null
      await new Promise(r => setTimeout(r, 80))
    }
    let updated = 0
    withTransaction(() => {
      for (const [cid, score] of toSet) {
        const info = db.run(
          "UPDATE clients SET lead_score = ?, lead_grade = ? WHERE id = ? AND (lead_score IS NULL OR lead_score = '')",
          [String(score), realistGrade(score), cid])
        updated += info?.changes || 0
      }
      db.setSetting?.('fub_realist_last_run', String(Date.now()))
    })
    console.log(`[scheduler] FUB realist-score sync: ${emailToClient.size} empty clients, ${updated} backfilled by email`)
  } catch (e) {
    console.error('[scheduler] FUB realist-score sync error:', e.message)
  }
}

// ---------------------------------------------------------------------------
// FUB budget range — derives each lead's price range from the LIST PRICES of the
// properties they've actually viewed (more accurate than Sierra's preset budget).
// Uses a trimmed range (10th-90th percentile) so one stray browse doesn't skew it.
// Overwrites clients.budget_min/max for linked clients with viewed-property data.
// Runs weekly via a global events scan (memory-safe: only prices per linked person).
// ---------------------------------------------------------------------------
function trimmedRange(prices) {
  const p = prices.filter(v => v > 10000 && v < 10000000).sort((a, b) => a - b)
  if (!p.length) return null
  const round5 = (v) => Math.round(v / 5000) * 5000
  if (p.length < 5) return { lo: round5(p[0]), hi: round5(p[p.length - 1]) }
  const q = (t) => p[Math.min(p.length - 1, Math.max(0, Math.round(t * (p.length - 1))))]
  let lo = round5(q(0.10)), hi = round5(q(0.90))
  if (hi <= lo) hi = round5(p[p.length - 1])
  return { lo, hi: hi <= lo ? lo + 5000 : hi }
}

export async function syncFubBudgetRanges() {   // exported for test/sync-transaction-guards.test.mjs
  try {
    const { fubGet, fubConfigured } = await import('./fub-helper.js')
    if (!fubConfigured()) return
    // Cadence guard: this is a heavy ~2,600-page FUB scan. Skip if it ran in the
    // last 6 days so frequent reboots don't hammer FUB's rate limit.
    const last = Number(db.getSetting?.('fub_budget_last_run', 0)) || 0
    if (last && Date.now() - last < 6 * 24 * 60 * 60 * 1000) { console.log('[scheduler] FUB budget-range sync skipped (ran recently)'); return }
    if (fubScanBackingOff(Number(db.getSetting?.('fub_budget_last_attempt', 0)) || 0, last)) { console.log('[scheduler] FUB budget-range sync skipped (backing off after a failed attempt)'); return }
    db.setSetting?.('fub_budget_last_attempt', String(Date.now()))
    // Map linked person -> client (indexed; in-memory to avoid per-event queries).
    const personToClient = new Map()
    for (const c of db.all('SELECT id, fub_person_id FROM clients WHERE fub_person_id IS NOT NULL')) personToClient.set(c.fub_person_id, c.id)
    if (!personToClient.size) return

    const perPerson = new Map()      // personId -> [prices] (cap 300)
    const perPersonCity = new Map()  // personId -> { city: count }
    let next = '/events?limit=100&sort=-created', pages = 0
    while (next && pages < 2600) {
      pages++
      const path = next.startsWith('http') ? next.replace('https://api.followupboss.com/v1', '') : next
      const data = await fubGet(path)
      const events = data?.events || []
      if (!events.length) break
      for (const e of events) {
        const prop = e.property
        if (!prop) continue
        const pid = e.personId || e.person?.id
        if (!pid || !personToClient.has(pid)) continue
        if (prop.price != null) {
          const arr = perPerson.get(pid) || []
          if (arr.length < 300) { arr.push(Number(prop.price)); perPerson.set(pid, arr) }
        }
        const city = (prop.city || '').trim()
        if (city) { const m = perPersonCity.get(pid) || {}; m[city] = (m[city] || 0) + 1; perPersonCity.set(pid, m) }
      }
      next = data?._metadata?.nextLink || data?._metadata?.next || null
      await new Promise(r => setTimeout(r, 70))
    }
    // Freq-ordered, normalized + de-duped city list per person (cap 12).
    // FUB city values sometimes carry trailing commas / casing variants, so fold them.
    const cityList = (m) => {
      const norm = {}
      for (const [raw, ct] of Object.entries(m)) {
        const c = String(raw).replace(/^[,\s]+|[,\s]+$/g, '').trim()
        if (!c) continue
        const key = c.toLowerCase()
        if (!norm[key]) norm[key] = { name: c, count: 0 }
        norm[key].count += ct
      }
      return Object.values(norm).sort((a, b) => b.count - a.count).slice(0, 12).map(x => x.name).join(', ')
    }
    let updated = 0, citiesSet = 0
    withTransaction(() => {
      for (const [pid, prices] of perPerson) {
        const range = trimmedRange(prices)
        if (!range) continue
        const info = db.run('UPDATE clients SET budget_min = ?, budget_max = ? WHERE fub_person_id = ?', [range.lo, range.hi, pid])
        updated += info?.changes || 0
      }
      for (const [pid, cities] of perPersonCity) {
        const list = cityList(cities)
        if (!list) continue
        const info = db.run('UPDATE clients SET fub_viewed_cities = ? WHERE fub_person_id = ?', [list, pid])
        citiesSet += info?.changes || 0
      }
      db.setSetting?.('fub_budget_last_run', String(Date.now()))
    })
    console.log(`[scheduler] FUB budget-range sync: ${perPerson.size} leads priced (${updated} budgets), ${perPersonCity.size} with cities (${citiesSet} set)`)
  } catch (e) {
    console.error('[scheduler] FUB budget-range sync error:', e.message)
  }
}

export function startScheduler() {
  console.log('[scheduler] Starting auto-sync schedule...')

  // Seed the heavy-scan cadence stamps on first boot (data was already backfilled),
  // so the ~2,600-page budget scan + ~600-page realist scan don't re-run on every
  // reboot and burn FUB's rate limit. They'll next run ~6 days out.
  try {
    if (!Number(db.getSetting?.('fub_budget_last_run', 0))) db.setSetting?.('fub_budget_last_run', String(Date.now()))
    if (!Number(db.getSetting?.('fub_realist_last_run', 0))) db.setSetting?.('fub_realist_last_run', String(Date.now()))
  } catch {}

  setTimeout(() => {
    console.log('[scheduler] Initial boot sync...')
    syncSierraIncremental()
    syncGoogleCalendar()
    // Google Sheet auto-sync DISABLED - hub is source of truth for transactions
  }, 30000)

  // Sierra incremental - backup polling in case webhooks miss anything.
  // Was 10 min, bumped to 60 min on 2026-05-21 because each sync freezes
  // the event loop for 14-23s during the per-lead saveDb() storm. Hourly
  // cadence drops the user-facing slowness probability ~6x. Sierra's own
  // email/SMS notifications and webhook (if configured) still arrive
  // instantly for new leads — this loop only catches what webhooks miss.
  // Real cure is still the atomic-save + bulk-mode refactor (Bug B).
  setInterval(syncSierraIncremental, 60 * 60 * 1000)

  // Google Calendar - every 5 min
  setInterval(syncGoogleCalendar, 5 * 60 * 1000)

  // Scheduled one-to-one texts - check every minute, send any that are due
  // (compliance is re-checked at send time inside the runner).
  setInterval(() => { import('./scheduled-texts.js').then(m => m.runDueScheduledTexts()).catch(() => {}) }, 60 * 1000)
  // Group-thread safety net: heal any inbound group message whose webhook write was
  // lost (deploy swap, transient error) from Twilio's own record — every 10 minutes.
  setInterval(() => { import('./routes/inbox.js').then(m => m.resyncRecentGroupThreads()).catch(() => {}) }, 10 * 60 * 1000)
  // Group delivery receipts: the Conversations API fires no status webhook, so an outgoing
  // group text has no delivery_status until someone asks Twilio for it. The send schedules
  // its own check 25 seconds out; this is the backstop for the ones that missed, including
  // anything sent while the Hub was restarting.
  setInterval(() => { import('./twilio-conversations.js').then(m => m.reconcileGroupReceipts({ limit: 40 })).catch(() => {}) }, 10 * 60 * 1000)
  // Follow-Up Coverage: 10-min incremental sweep (recalc leads whose tasks/comms/AI/
  // drips/transactions just changed + expire due snoozes); hourly call to the daily
  // audit, which self-throttles to one full-database pass per day.
  setInterval(() => { import('./followup-coverage.js').then(m => m.runCoverageSweep()).catch(() => {}) }, 10 * 60 * 1000)
  setInterval(() => { import('./followup-coverage.js').then(m => m.runCoverageAudit()).catch(() => {}) }, 60 * 60 * 1000)
  setTimeout(() => { import('./followup-coverage.js').then(m => m.runCoverageAudit()).catch(() => {}) }, 3 * 60 * 1000)

  // Twilio balance watch. Twilio does not fail loudly when the money runs out: texts
  // stop sending and calls stop connecting, and the first sign is a lead who never heard
  // back. Hourly is soon enough to catch a drop long before that, and the alert itself
  // sends at most once a day while low (John, 2026-10-14).
  setInterval(() => { import('./twilio-balance-alert.js').then(m => m.checkTwilioBalance()).catch(() => {}) }, 60 * 60 * 1000)
  setTimeout(() => { import('./twilio-balance-alert.js').then(m => m.checkTwilioBalance()).catch(() => {}) }, 4 * 60 * 1000)

  // HUB AI ISA — drain due AI actions every minute; run enqueue sweeps periodically.
  // All are cheap no-ops when the AI feature flags are off.
  setInterval(() => { import('./ai-followup/scheduler.js').then(m => m.runDueAiActions()).catch(() => {}) }, 60 * 1000)
  setInterval(() => { import('./ai-followup/scheduler.js').then(m => m.newLeadSweep()).catch(() => {}) }, 5 * 60 * 1000)
  // behavioralSweep is async now (it consults ownership before interrupting a lane), so an
  // unhandled rejection here would surface as a process-level warning rather than a log.
  setInterval(() => { import('./ai-followup/scheduler.js').then(async m => { m.reengagementSweep(); await m.behavioralSweep() }).catch(() => {}) }, 60 * 60 * 1000)
  // Re-derive communication ownership for leads whose situation could have changed since
  // the last pass — a campaign completing, a conversation going quiet, a reactivation
  // hold lapsing. Cheaper and far more reliable than hooking every call site.
  setInterval(() => { import('./buyer-lifecycle.js').then(m => m.reconcileOwners({ dryRun: false })).catch(() => {}) }, 60 * 60 * 1000)

  // AI auto-enrollment engine (server/ai-enrollment.js) — self-gates on
  // ai_auto_enroll_mode ('off' default = cheap no-op). Fresh lane safety sweep every
  // 10 min (event hooks handle the instant path); reactivation lane hourly (self-gates
  // to weekdays 9AM-4PM CT + the daily cap).
  setInterval(() => { import('./ai-enrollment.js').then(m => m.freshEnrollSweep()).catch(() => {}) }, 10 * 60 * 1000)

  // Pin any never-contact registration onto the lead itself once that lead exists, so the
  // exclusion survives a later email correction and shows on the profile. The email list is
  // already the guard; this is what keeps it from going quiet if the address changes.
  setInterval(() => { import('./ai-never-contact.js').then(m => m.backfillAiNeverContact()).catch(() => {}) }, 10 * 60 * 1000)

  // Home Value 45-day SMS follow-up - every 15 min, self-gating: it checks the weekday
  // 9-to-5 window itself and is a cheap no-op outside it.
  setInterval(() => {
    if (hvResponsePaused()) return
    import('./home-value-sms.js').then(m => m.runHvSmsSweep()).catch(() => {})
    // FSBO Connect - Off Market. The sweep returns immediately while
    // fsbo_offmarket_enabled is off, which is the default, so wiring it here sends
    // nothing until somebody deliberately turns the campaign on.
    if (!isUsHoliday() && !automatedTextsOff()) import('./fsbo-offmarket.js').then(m => m.runSweep({ limit: 25 })).catch(() => {})
  }, 15 * 60 * 1000)

  // FUB → Hub Facebook-ad lead watcher: every 2 min pull ONLY new Facebook lead-ad
  // events from FUB's event stream (never the people database) so ad leads reach
  // the Hub with a notification + instant AI first touch. Gated by
  // fub_lead_watch_enabled (default OFF); cheap no-op otherwise.
  setInterval(() => { import('./fub-leads.js').then(m => m.pollFubAdLeads()).catch(() => {}) }, 2 * 60 * 1000)
  setInterval(() => { import('./ai-enrollment.js').then(m => m.reactivationTick()).catch(() => {}) }, 60 * 60 * 1000)
  // ...and once shortly after boot. The interval above is anchored to start-up, so
  // a day of deploys (each restart resets it) can starve the reactivation lane
  // completely: 2026-09-23 shipped six deploys under an hour apart and the lane
  // enrolled 0 all morning while the cap sat at 50 (John asked why). Re-running at
  // boot is safe and self-limiting — the tick already gates on weekdays 9AM-4PM CT,
  // the per-day cap, and a per-tick batch of cap/7, so extra restarts can never
  // push the day's total past the cap.
  setTimeout(() => { import('./ai-enrollment.js').then(m => m.reactivationTick()).catch(() => {}) }, 4 * 60 * 1000)

  // TC daily digest - check every minute, fires at 9 AM + 1 PM CT (idempotent)
  setInterval(checkDigestTick, 60 * 1000)

  // Daily Watch-status sweep - check every minute, fires at 6 AM CT (idempotent).
  // Catches backdated expired/cancelled + FSBO Watch leads the incremental sync misses.
  setInterval(checkWatchSweepTick, 60 * 1000)
  setInterval(checkFubNewLeadsTick, 60 * 60 * 1000)   // ships OFF; fub_push_new_enabled

  // Home Value enrollment — weekday mornings, gated by home_value_enroll_enabled.
  setInterval(checkHomeValueEnrollTick, 60 * 1000)

  // Home Value form submissions. The poller existed and nothing ever called it, so a
  // request sat unanswered until somebody triggered it by hand (Nicole Morris, 2026-09-29:
  // submitted at 5 PM, no follow-up, no alert). Every 10 minutes is soon enough to feel
  // prompt without hammering IMAP.
  setInterval(() => {
    import('./home-value-intake.js')
      // recordOnly while the response is paused: the submission is still parsed, the lead
      // still created and tagged, the visit still counted. Only the outbound half stops.
      .then(m => m.pollHomeValueSubmissions({ sinceDays: 2, max: 25, recordOnly: hvResponsePaused() }))
      .then(r => { if (r?.processed) console.log(`[scheduler] Home Value intake: ${r.processed} submission(s)`) })
      .catch(e => console.error('[scheduler] Home Value intake error (non-fatal):', e.message))
  }, 10 * 60 * 1000)

  // FSBO daily maintenance - check every minute, fires at 9:30 AM CT (idempotent).
  setInterval(checkFsboDailyTick, 60 * 1000)

  // FSBO smart follow-up sequence - every 15 min (self-gates to weekdays 9AM-4PM CT).
  setInterval(() => { if (isUsHoliday() || automatedTextsOff()) return; import('./fsbo-followup.js').then(m => m.runFsboFollowups()).catch(() => {}) }, 15 * 60 * 1000)

  // FB listing-lead 30-day follow-up - every 15 min (self-gates: master switch,
  // window, response-stops-first, property-status check before every send).
  setInterval(() => { import('./fb-listing-campaign.js').then(m => m.runFbListingCampaign()).catch(() => {}) }, 15 * 60 * 1000)

  // Appointment reminders (24h/2h before, SMS+email, dedup + claim-first) - every 5 min.
  setInterval(() => { import('./scheduling.js').then(m => m.runAppointmentReminders()).catch(() => {}) }, 5 * 60 * 1000)

  // Meta seller campaign (Fix It or Skip It) contextual sequence - every 5 min
  // (Day 0 goes promptly; response stops first; policy gates per send).
  setInterval(() => { import('./seller-campaign.js').then(m => m.runSellerFollowups()).catch(() => {}) }, 5 * 60 * 1000)

  // Call intelligence: collect finished Twilio transcripts + write Claude
  // summaries onto the call rows - every 2 min.
  setInterval(() => { import('./call-intelligence.js').then(m => m.pollCallIntelligence()).catch(() => {}) }, 2 * 60 * 1000)

  // Facebook Ads tracking (Marketing tab): refresh campaign metrics from the
  // Graph API every 6 hours (self-gates on the token; one boot-time pull too).
  setInterval(() => { import('./fb-ads.js').then(m => m.syncFbAds()).catch(() => {}) }, 6 * 60 * 60 * 1000)
  setTimeout(() => { import('./fb-ads.js').then(m => m.syncFbAds()).catch(() => {}) }, 90 * 1000)

  // Cancelled/Expired Connection Campaign - every 15 min (self-gates: master switch,
  // weekdays 9AM-4PM CT window, per-send eligibility re-verification).
  setInterval(() => { if (isUsHoliday() || automatedTextsOff()) return; import('./cx-connect.js').then(m => m.runCxSweep()).catch(() => {}) }, 15 * 60 * 1000)

  // Slack deadline alert - check every minute, fires at 10 AM CT (idempotent)
  setInterval(checkSlackDeadlineTick, 60 * 1000)
  setTimeout(checkSlackDeadlineTick, 50 * 1000)  // also shortly after boot in case we deployed past 10 AM

  // Final-walkthrough reminder - every minute, fires at 5 PM CT on walkthrough day
  setInterval(checkWalkthroughReminderTick, 60 * 1000)

  // Timed task reminders - every minute, fires Slack 30 min + 5 min before a
  // task's due date+time (idempotent via reminder_30_sent / reminder_5_sent).
  setInterval(async () => {
    try {
      const { checkTaskReminders } = await import('./task-reminders.js')
      await checkTaskReminders()
    } catch (e) { console.error('[scheduler] task-reminders error:', e.message) }
  }, 60 * 1000)

  // Transaction deadline tasks - hourly (+ shortly after boot). Surfaces each
  // deadline as a task only once it's within 3 days, so the list stays uncluttered.
  const runDeadlineTaskSync = async () => {
    try {
      const { syncAllActiveTransactionDeadlineTasks } = await import('./routes/transactions.js')
      const n = syncAllActiveTransactionDeadlineTasks()
      console.log(`[scheduler] deadline-task sync ran over ${n} active transactions`)
    } catch (e) { console.error('[scheduler] deadline-task sync error:', e.message) }
  }
  setInterval(runDeadlineTaskSync, 60 * 60 * 1000)
  setTimeout(runDeadlineTaskSync, 55 * 1000)
  // Also run once shortly after boot in case we just deployed past the scheduled time
  setTimeout(checkDigestTick, 45 * 1000)

  // Daily backup tick (2:00 AM CT) — disk rotation + gzipped email attachment
  setInterval(checkBackupTick, 60 * 1000)

  // User-built automations — check every minute; each schedule_daily automation
  // fires once/day at its run_time (Chicago), idempotent via last_run_at.
  setInterval(async () => {
    try { const { runDueAutomations } = await import('./routes/automations.js'); await runDueAutomations() }
    catch (e) { console.error('[scheduler] automations tick error:', e.message) }
    try { const { dripTick } = await import('./routes/drips.js'); await dripTick() }
    catch (e) { console.error('[scheduler] drip tick error:', e.message) }
  }, 60 * 1000)

  // Gmail Inbox poll — every 60s, inert unless an App Password is connected.
  setInterval(async () => {
    try { const { pollGmail } = await import('./gmail-inbox.js'); await pollGmail() }
    catch (e) { console.error('[scheduler] gmail poll error:', e.message) }
  }, 60 * 1000)
  setTimeout(async () => { try { const { pollGmail } = await import('./gmail-inbox.js'); await pollGmail() } catch {} }, 25 * 1000)

  // FUB web-activity incremental sync — hourly (+ shortly after boot). Keeps the
  // "Last Visit" column fresh for all linked clients without storing full history.
  setInterval(syncFubActivityIncremental, 60 * 60 * 1000)
  setTimeout(syncFubActivityIncremental, 90 * 1000)

  // Auto-enrich NEW FUB-linked leads (socials + original register date + price) so
  // leads added after the big backfill get pulled without the manual button.
  const fubEnrichTick = async () => { try { const { enrichNewFubLeads } = await import('./routes/clients.js'); await enrichNewFubLeads(30) } catch (e) { console.error('[scheduler] fub enrich tick error:', e.message) } }
  setInterval(fubEnrichTick, 20 * 60 * 1000)
  setTimeout(fubEnrichTick, 150 * 1000)

  // FUB Realist Score backfill sync — weekly (+ once ~2 min after boot).
  setInterval(syncFubRealistScores, 7 * 24 * 60 * 60 * 1000)
  setTimeout(syncFubRealistScores, 120 * 1000)

  // FUB budget-range sync (price range from viewed properties) — weekly.
  setInterval(syncFubBudgetRanges, 7 * 24 * 60 * 60 * 1000)
  setTimeout(syncFubBudgetRanges, 200 * 1000)
}
