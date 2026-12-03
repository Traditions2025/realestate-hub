// Synthetic, production-SHAPED data for the Clients list tests and benchmarks.
// NOT a test file (no .test. in the name): imported by clients-list-equivalence.test.mjs and
// by the benchmark scripts. Every record is synthetic ("Test Account" style names, example.com
// emails, 555 phones). It never reads or copies a real database.
//
// Why a dedicated seeder: the Clients list's cost and correctness both depend on value SHAPES
// that a crude fixture does not have - ties on the sort keys (NULL sierra_update_date, bulk-
// stamped updated_at, visits = 0), a skewed number of messages per lead (most have none, a
// few have hundreds), mixed timestamp formats, merged records, and enough rows in every side
// table that each smart list and recency filter actually selects something.
//
// Deterministic: the same options always produce the same database (seeded PRNG), relative
// to the `now` passed in, so "-30 days" windows always contain rows.
import Database from 'better-sqlite3'

function mulberry32(a) {
  return function () {
    a |= 0; a = a + 0x6D2B79F5 | 0
    let t = Math.imul(a ^ a >>> 15, 1 | a)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
}

const STATUS_W = [['new', 630], ['watch', 210], ['qualify', 30], ['closed', 25], ['junk', 22], ['donotcontact', 12],
  ['archived', 9], ['not_in_market', 6], ['active', 4], ['prime', 3], ['pending', 2], ['', 4], ['nurture', 2]]
const TYPE_W = [['buyer', 62], ['seller', 28], ['both', 10]]   // type and status are NOT NULL in the schema
const SOURCE_W = [['Zillow', 18], ['Realtor.com', 10], ['Sierra', 20], ['Facebook', 12], ['FSBO', 3], ['Expired/Cancelled MLS', 4],
  ['Import', 10], ['Open House', 4], ['Referral', 5], ['Website', 9], [null, 5]]
const AGENT_W = [['Matt Smith', 30], ['John', 20], ['Hunter', 15], ['Cherryl', 10], ['Leo', 5], [null, 15], ['', 5]]
const EMAIL_STATUS_W = [['Valid', 70], ['OptedOut', 5], ['Bounced', 4], ['WrongAddress', 2], ['ReportedAsSpam', 1], [null, 18]]
const FIRST = ['Test', 'Alex', 'Jordan', 'Taylor', 'Casey', 'Morgan', 'Riley', 'Jamie', 'Avery', 'Quinn', 'Drew', 'Parker', 'Rowan',
  'Sage', 'Reese', 'Emerson', 'Hayden', 'Kendall', 'Logan', 'Peyton', 'Sam', 'Blake', 'Cameron', 'Dakota', 'Elliot', 'Finley',
  'Harper', 'Jesse', 'Kai', 'Lane', 'Micah', 'Noel', 'Oakley', 'Phoenix', 'River', 'Shawn', 'Tatum', 'Val', 'Wren', 'Zion']
const LAST = Array.from({ length: 60 }, (_, i) => 'Account' + String.fromCharCode(65 + (i % 26)) + (i >= 26 ? String.fromCharCode(65 + (i % 7)) : ''))
const TOWNS = [['Cedar Rapids', '52402'], ['Cedar Rapids', '52403'], ['Cedar Rapids', '52404'], ['Cedar Rapids', '52405'],
  ['Marion', '52302'], ['Hiawatha', '52233'], ['Robins', '52328'], ['Ely', '52227'], ['Fairfax', '52228'], ['Mount Vernon', '52314'],
  ['Lisbon', '52253'], ['Center Point', '52213'], ['Palo', '52324'], ['Walford', '52351'], ['Springville', '52336'],
  ['Alburnett', '52202'], ['Central City', '52214'], ['Coggon', '52218'], ['Prairieburg', '52219'], ['Toddville', '52341']]
const TAG_POOL = [['Buyer', 0.3], ['Seller', 0.15], ['NO_TEXT', 0.1], ['NO_MARKETING', 0.08], ['past client', 0.03], ['Past Client', 0.01],
  ['E-Alerts unsubscribed', 0.01], ['Sierra: Cancelled', 0.025], ['Sierra: Expired', 0.02], ['MLS: Cancelled', 0.01], ['MLS: Expired', 0.01],
  ['FSBO', 0.02], ['Blast Ready 2026-10-09', 0.002], ['HV: Exclude - internal test', 0.001],
  ['cedarrapidsmetroareahomevalue.sierrasellersites.com', 0.01], ['iowa-dpa', 0.004], ['Open House', 0.03]]

export function seedClientsScale(dbPath, opts = {}) {
  const N = opts.clients ?? 46000
  const M = opts.comms ?? 151000
  const bodyScale = opts.bodyScale ?? 1          // 1 = realistic email sizes; 0.02 = tiny (unit tests)
  const now = opts.now ?? Date.now()
  const r = mulberry32(opts.seed ?? 20261202)
  const pick = (w) => { const tot = w.reduce((a, x) => a + x[1], 0); let x = r() * tot; for (const [v, k] of w) { if ((x -= k) < 0) return v } return w[w.length - 1][0] }
  const ri = (a, b) => a + Math.floor(r() * (b - a + 1))
  const DAY = 86400000
  // Recent-skewed timestamp within the last `days` days.
  const recent = (days, skew = 2) => now - Math.pow(r(), skew) * days * DAY
  const iso = (t) => new Date(t).toISOString()
  const sqlTs = (t) => new Date(t).toISOString().slice(0, 19).replace('T', ' ')
  const mixed = (t) => r() < 0.7 ? iso(t) : sqlTs(t)          // the Hub stores both shapes
  const pad = 'Lorem ipsum dolor sit amet, synthetic body text for a Test Account. '.repeat(4000)  // ~280 KB
  const body = (n) => { n = Math.max(1, Math.floor(n)); const o = Math.floor(r() * (pad.length - n - 1)); return pad.slice(o, o + n) }

  const raw = new Database(dbPath)
  raw.pragma('journal_mode = DELETE')
  raw.pragma('synchronous = OFF')        // seeding only; the app's own connection keeps FULL
  const tx = (fn) => raw.transaction(fn)()

  // ---- clients ----
  const bulkStamps = Array.from({ length: 20 }, () => mixed(recent(900)))
  const bulkCreated = ['2026-05-11 14:02:11', '2025-09-30 09:00:00', '2024-03-02 12:00:00', '2026-08-14 08:15:00', '2023-11-20 17:45:00']
  const bulkUpdated = Array.from({ length: 6 }, () => sqlTs(recent(120)))
  const cols = ['id', 'first_name', 'last_name', 'email', 'phone', 'type', 'status', 'source', 'agent_assigned', 'address', 'city', 'state', 'zip',
    'lead_score', 'visits', 'email_status', 'sierra_update_date', 'sierra_creation_date', 'marketing_email_opt_out', 'tags', 'notes',
    'search_price_min', 'search_price_max', 'search_beds_min', 'search_baths_min', 'search_sqft_min', 'search_regions', 'search_property_types',
    'has_saved_search', 'realist_market_value', 'realist_year_built', 'realist_owner_occupied', 'realist_sell_score', 'realist_last_sale_price',
    'realist_property_id', 'created_at', 'updated_at', 'off_market_date', 'mls_status', 'fsbo_price', 'mls_list_price', 'snooze_until',
    'not_in_market_at', 'address_key', 'last_email_opened_at', 'last_email_clicked_at', 'email_open_count', 'email_click_count',
    'hub_text_opt_out', 'sms_undeliverable', 'fsbo_status', 'fsbo_dom', 'merged_into', 'last_fub_activity_at', 'fub_viewed_cities', 'register_date']
  const ins = raw.prepare(`INSERT INTO clients (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`)
  const ids = []
  const info = new Map()                      // id -> { status, fsbo, cx, nim, merged, hasFub }
  let id = 0
  tx(() => {
    for (let i = 0; i < N; i++) {
      id += 1 + (r() < 0.04 ? ri(1, 3) : 0)
      ids.push(id)
      const status = pick(STATUS_W)
      const [city, zip] = TOWNS[ri(0, TOWNS.length - 1)]
      const tags = TAG_POOL.filter(([, p]) => r() < p).map(([t]) => t)
      const fsbo = r() < 0.03
      const cx = !fsbo && (r() < 0.04 || tags.some(t => /Cancelled|Expired/.test(t)))
      if (fsbo && !tags.includes('FSBO')) tags.push('FSBO')
      const upd = r() < 0.85 ? (r() < 0.06 ? bulkStamps[ri(0, 19)] : mixed(recent(1500))) : null
      const created = r() < 0.3 ? bulkCreated[ri(0, 4)] : sqlTs(recent(1800, 1.3))
      const hasSearch = r() < 0.2
      const hasRealist = r() < 0.3
      const merged = i > 50 && r() < 0.02 ? ids[ri(0, i - 1)] : null
      const hasFub = r() < 0.35
      const addr = r() < 0.75 ? `${ri(100, 9999)} ${['Oak', 'Deer Valley', 'Silver Oak', 'Ranmar', 'Elm', 'Main'][ri(0, 5)]} ${['Dr', 'St', 'Ave', 'Trl', 'Ln'][ri(0, 4)]}${r() < 0.2 ? ' NE' : ''}` : (r() < 0.5 ? '' : null)
      const opened = r() < 0.2 ? sqlTs(recent(200)) : null
      const nlen = r() < 0.55 ? 0 : (r() < 0.67 ? ri(100, 1500) : ri(2000, 12000))
      ins.run(
        id, pick(FIRST.map(f => [f, 1])), LAST[ri(0, LAST.length - 1)],
        r() < 0.85 ? `test.account.${id}@example.com` : (r() < 0.5 ? '' : null),
        r() < 0.8 ? `(319) 555-${String(ri(0, 9999)).padStart(4, '0')}` : null,
        pick(TYPE_W), status, fsbo ? 'FSBO' : cx ? 'Expired/Cancelled MLS' : pick(SOURCE_W), pick(AGENT_W),
        addr, city, 'IA', r() < 0.95 ? zip : '',
        r() < 0.3 ? null : String(ri(0, 100)), r() < 0.5 ? 0 : Math.floor(Math.pow(r(), 3) * 400),
        pick(EMAIL_STATUS_W), upd, r() < 0.8 ? mixed(recent(1800, 1.3)) : null, r() < 0.04 ? 1 : (r() < 0.5 ? 0 : null),
        JSON.stringify(tags), nlen ? body(nlen) : null,
        hasSearch && r() < 0.7 ? ri(100, 300) * 1000 : null, hasSearch ? ri(200, 900) * 1000 : null, hasSearch ? ri(1, 5) : null,
        hasSearch ? ri(1, 4) : null, hasSearch && r() < 0.5 ? ri(8, 40) * 100 : null,
        hasSearch ? JSON.stringify([TOWNS[ri(0, 19)][0]]) : null, hasSearch ? JSON.stringify([['Residential', 'Condo', 'Land'][ri(0, 2)]]) : null,
        hasSearch ? 1 : 0,
        hasRealist ? ri(80, 900) * 1000 : null, hasRealist ? ri(1900, 2025) : null, hasRealist ? ri(0, 1) : null,
        hasRealist ? ri(1, 100) : null, hasRealist && r() < 0.7 ? ri(50, 800) * 1000 : null, hasRealist ? 'RP' + id : null,
        created, r() < 0.4 ? bulkUpdated[ri(0, 5)] : sqlTs(recent(400)),
        cx ? (r() < 0.5 ? new Date(recent(400)).toISOString().slice(0, 10) : iso(recent(400))) : null,
        cx ? ['Expired', 'Cancelled'][ri(0, 1)] : null,
        fsbo ? (r() < 0.5 ? '$' + (ri(100, 600) * 1000).toLocaleString('en-US') : String(ri(100, 600) * 1000)) : null,
        cx ? (r() < 0.1 ? '0' : String(ri(100, 700) * 1000)) : null,
        r() < 0.02 ? sqlTs(now + (r() - 0.3) * 30 * DAY) : null,
        status === 'not_in_market' ? sqlTs(recent(90, 1)) : null,
        addr ? addr.toLowerCase().replace(/\b(dr|st|ave|trl|ln|ne)\b/g, '').replace(/\s+/g, ' ').trim() : null,
        opened, opened && r() < 0.3 ? sqlTs(recent(30)) : null, opened ? ri(1, 30) : (r() < 0.5 ? 0 : null), opened && r() < 0.3 ? ri(1, 5) : null,
        r() < 0.03 ? 1 : (r() < 0.5 ? 0 : null), r() < 0.02 ? 1 : 0,
        fsbo ? (r() < 0.6 ? 'Available' : 'Off Market') : (r() < 0.01 ? '' : null),
        fsbo ? (r() < 0.1 ? '' : String(ri(0, 200))) : null,
        merged,
        hasFub ? mixed(recent(700)) : null,
        hasFub && r() < 0.7 ? [TOWNS[ri(0, 19)][0], TOWNS[ri(0, 19)][0]].join(',') : null,
        r() < 0.5 ? new Date(recent(1500, 1.3)).toISOString().slice(0, 10) : null)
      info.set(id, { status, fsbo, cx, merged, hasFub, addr })
    }
  })

  // ---- communications: skewed per lead, inserted in time order (as production accrues) ----
  const weights = ids.map(() => (r() < 0.45 ? 0 : 1 / Math.pow(1 - r() * 0.999, 1 / 1.3)))
  const wsum = weights.reduce((a, b) => a + b, 0)
  const comm = []
  for (let i = 0; i < ids.length; i++) {
    const n = Math.round(weights[i] / wsum * M * 0.97)
    for (let k = 0; k < n; k++) comm.push([ids[i], recent(1100, 1.6)])
  }
  while (comm.length < M) comm.push([r() < 0.5 ? null : ids[ri(0, ids.length - 1)], recent(1100, 1.6)])
  comm.length = Math.min(comm.length, M)
  comm.sort((a, b) => a[1] - b[1])
  const insC = raw.prepare(`INSERT INTO communications (channel, direction, client_id, contact_name, from_addr, to_addr, subject, preview, body,
    status, occurred_at, created_at, sent_by_type) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  tx(() => {
    for (const [cid, t] of comm) {
      const channel = pick([['email', 45], ['text', 45], ['call', 10]])
      const out = r() < (channel === 'email' ? 0.7 : channel === 'text' ? 0.55 : 0.8)
      const size = channel === 'email'
        ? (r() < 0.6 ? ri(1000, 4000) : r() < 0.75 ? ri(5000, 20000) : ri(30000, 120000)) * bodyScale
        : channel === 'text' ? ri(40, 300) : ri(0, 6000) * bodyScale
      const at = mixed(t)
      insC.run(channel, out ? 'outgoing' : 'incoming', cid, 'Test Account', 'a@example.com', 'b@example.com',
        channel === 'email' ? 'Subject ' + ri(1, 999) : null, body(60), body(size), 'delivered', at, at,
        out ? (r() < 0.06 ? (r() < 0.8 ? 'ai' : 'fsbo_ai') : 'human') : null)
    }
  })

  // ---- side tables that the filters, sorts and smart lists read ----
  const live = ids.filter(i => !info.get(i).merged)
  const some = (arr, p) => arr.filter(() => r() < p)
  tx(() => {
    const fc = raw.prepare(`INSERT INTO followup_coverage (client_id, coverage_status, relationship_level, last_meaningful_contact_at,
      next_action_at, next_action_type, days_since_contact, overdue_by_days, intent_score, risk_flags, evaluated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    for (const c of some(live, 0.34)) {
      fc.run(c, pick([['protected', 40], ['at_risk', 20], ['unprotected', 25], ['snoozed', 5], ['excluded', 10]]),
        pick([['never_connected', 50], ['connected', 25], ['qualified', 10], ['active_opportunity', 5], ['client', 10]]),
        r() < 0.6 ? sqlTs(recent(400)) : null, r() < 0.5 ? sqlTs(now + r() * 60 * DAY) : null, r() < 0.5 ? ['text', 'call', 'email', 'task'][ri(0, 3)] : null,
        r() < 0.8 ? ri(0, 400) : null, r() < 0.3 ? ri(1, 60) : 0, r() < 0.6 ? ri(0, 100) : null,
        r() < 0.3 ? JSON.stringify(some(['seller_going_cold', 'buyer_going_cold', 'high_intent_no_human_contact'], 0.4)) : null, sqlTs(now))
    }
    const fa = raw.prepare('INSERT INTO fub_activity (fub_event_id, client_id, type, prop_mls, prop_price, prop_city, occurred_at, marion_condo_band) VALUES (?,?,?,?,?,?,?,?)')
    const fubLeads = ids.filter(i => info.get(i).hasFub)
    for (let k = 0; k < 38000; k++) {
      const c = fubLeads[Math.floor(Math.pow(r(), 2) * fubLeads.length)]
      fa.run('ev' + k, c, r() < 0.7 ? 'Viewed Property' : 'Visited Website', r() < 0.85 ? 'MLS' + ri(1, 3000) : '',
        r() < 0.5 ? '$' + (ri(100, 500) * 1000).toLocaleString('en-US') : String(ri(100, 500) * 1000), TOWNS[ri(0, 19)][0],
        mixed(recent(400, 2.5)), r() < 0.03 ? 1 : 0)
    }
    const la = raw.prepare('INSERT INTO lead_activity (client_id, event_type, page_url, created_at) VALUES (?,?,?,?)')
    for (let k = 0; k < 20000; k++) la.run(ids[ri(0, ids.length - 1)], 'page_view', '/listing/' + ri(1, 999), sqlTs(recent(120, 2.5)))
    const al = raw.prepare('INSERT INTO activity_log (action, entity_type, entity_id, details, created_at) VALUES (?,?,?,?,?)')
    for (const c of some(ids, 0.007)) al.run('home_value_submission', 'client', c, 'synthetic', sqlTs(recent(300)))
    for (let k = 0; k < 20000; k++) al.run(['client_update', 'note', 'status_change'][ri(0, 2)], 'client', ids[ri(0, ids.length - 1)], 'synthetic', sqlTs(recent(300)))
    const cp = raw.prepare('INSERT INTO condo_properties (mls_number, address, address_key, city) VALUES (?,?,?,?)')
    const withAddr = ids.filter(i => info.get(i).addr)
    for (let k = 0; k < 600; k++) {
      const own = k < 150 ? info.get(withAddr[ri(0, withAddr.length - 1)]).addr : `${ri(100, 9999)} Condo Ct`
      cp.run('C' + k, own, own.toLowerCase().replace(/\b(dr|st|ave|trl|ln|ne)\b/g, '').replace(/\s+/g, ' ').trim(), r() < 0.8 ? 'Marion' : 'Cedar Rapids')
    }
    const ff = raw.prepare('INSERT OR IGNORE INTO fsbo_followups (client_id, status, replied, enrolled_at) VALUES (?,?,?,?)')
    for (const c of some(ids.filter(i => info.get(i).fsbo), 0.6)) ff.run(c, pick([['active', 50], ['responded', 20], ['stopped', 30]]), r() < 0.2 ? 1 : 0, sqlTs(recent(100)))
    const cx = raw.prepare('INSERT OR IGNORE INTO cx_campaign (client_id, status, enrolled_at) VALUES (?,?,?)')
    for (const c of some(ids.filter(i => info.get(i).cx), 0.3)) cx.run(c, 'active', sqlTs(recent(100)))
    const ai = raw.prepare('INSERT OR IGNORE INTO ai_lead_state (client_id, ai_state, ai_enabled, ai_managed, auto_enroll_excluded) VALUES (?,?,?,?,?)')
    for (const c of some(ids, 0.033)) ai.run(c, 'active', r() < 0.6 ? 1 : 0, r() < 0.5 ? 1 : 0, r() < 0.1 ? 1 : 0)
    const el = raw.prepare('INSERT INTO ai_enrollment_log (client_id, decision, reason_code, enrolled, enrolled_at, first_seen_at, last_seen_at) VALUES (?,?,?,?,?,?,?)')
    for (const c of some(ids, 0.017)) { const en = r() < 0.3; el.run(c, en ? 'enroll' : 'defer', 'synthetic', en ? 1 : 0, en ? sqlTs(r() < 0.2 ? now - 3600000 : recent(30)) : null, sqlTs(recent(30)), sqlTs(recent(30))) }
    const tk = raw.prepare("INSERT INTO tasks (title, priority, status, due_date, related_type, related_id) VALUES (?, 'medium', ?, ?, 'client', ?)")
    const nim = ids.filter(i => info.get(i).status === 'not_in_market')
    for (const c of some(nim, 0.6)) tk.run('Annual Not in Market Recheck', r() < 0.8 ? 'pending' : 'done', new Date(now + (r() - 0.3) * 120 * DAY).toISOString().slice(0, 10), c)
    for (let k = 0; k < 3000; k++) tk.run('Call back', ['pending', 'done', 'completed'][ri(0, 2)], new Date(recent(60)).toISOString().slice(0, 10), ids[ri(0, ids.length - 1)])
    const sa = raw.prepare('INSERT INTO ai_scheduled_actions (client_id, action_type, state, execute_at, dedup_key) VALUES (?,?,?,?,?)')
    let dk = 0
    for (const c of some(ids, 0.017)) sa.run(c, 'text', r() < 0.5 ? 'pending' : 'done', sqlTs(now + r() * 10 * DAY), 'd' + (dk++))
    const de = raw.prepare('INSERT INTO drip_enrollments (drip_id, client_id, status, entered_at) VALUES (?,?,?,?)')
    for (const c of some(ids, 0.09)) de.run(ri(1, 20), c, r() < 0.6 ? 'active' : 'completed', sqlTs(recent(200)))
  })
  const counts = Object.fromEntries(['clients', 'communications', 'followup_coverage', 'fub_activity'].map(t => [t, raw.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n]))
  raw.close()
  return counts
}
