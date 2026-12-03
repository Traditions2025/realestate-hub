import React, { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import { api, authFetch, isAbortError } from '../api'
import { usePoller } from '../hooks/usePoller'
import LoadProblem from '../lib/LoadProblem'

// ============================================================================
// DASHBOARD — the daily operating command center. Answers, within seconds:
// what needs attention, who to contact, what's happening today, what's coming,
// what's heating up, is AI waiting on me, are transactions + the Hub healthy.
// Deep analysis lives in Reporting; every number here clicks through to the
// underlying records (Inbox, Clients smart lists, AI Opportunities, Tasks, …).
// ============================================================================

const DASHBOARD_CACHE_KEY = 'mst_dashboard_cache'

const timeAgo = (iso) => {
  if (!iso) return ''
  const m = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  if (isNaN(m)) return ''
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  if (h < 24) return `${h}h ago`
  return `${Math.round(h / 24)}d ago`
}
const fmtMoney = (n) => n ? `$${Number(n).toLocaleString()}` : '$0'
const fmtTime = (t) => {
  if (!t) return ''
  const [h, mm] = String(t).split(':').map(Number)
  if (isNaN(h)) return t
  const ap = h >= 12 ? 'PM' : 'AM'
  return `${((h + 11) % 12) + 1}:${String(mm || 0).padStart(2, '0')} ${ap}`
}
const fmtDay = (ymd) => {
  if (!ymd) return ''
  const d = new Date(ymd + 'T12:00:00')
  return isNaN(d) ? ymd : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

// Section shell: consistent title + optional "View →" link, compact body.
function Section({ title, link, linkLabel, children, accent }) {
  return (
    <div className="card" style={{ padding: '14px 16px', borderTop: accent ? `3px solid ${accent}` : undefined }}>
      <div style={{ display: 'flex', alignItems: 'center', marginBottom: 10 }}>
        <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 800, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--text-secondary)' }}>{title}</h3>
        {link && <Link to={link} style={{ marginLeft: 'auto', fontSize: 14.5, fontWeight: 600 }}>{linkLabel || 'View →'}</Link>}
      </div>
      {children}
    </div>
  )
}
const Empty = ({ children }) => <div style={{ fontSize: 15.5, color: 'var(--text-muted)', padding: '4px 0' }}>{children}</div>

// A clickable count chip (pipeline / prospecting rows).
function Chip({ to, label, value, tone }) {
  const colors = { red: '#ef4444', amber: '#d97706', green: '#059669', purple: '#7c3aed', blue: '#2563eb' }
  const inner = (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px', borderRadius: 14, border: '1px solid var(--border)', background: 'var(--bg-secondary)', fontSize: 14.5, cursor: to ? 'pointer' : 'default' }}>
      <span style={{ color: 'var(--text-secondary)' }}>{label}</span>
      <strong style={{ color: tone ? colors[tone] : 'var(--text-primary)', fontVariantNumeric: 'tabular-nums' }}>{Number(value || 0).toLocaleString()}</strong>
    </span>
  )
  return to ? <Link to={to} style={{ textDecoration: 'none' }}>{inner}</Link> : inner
}

// ============================================================================
// APPOINTMENTS BOARD (John, 2026-11-10)
// ----------------------------------------------------------------------------
// Answers one question on sight: are we going to hit the number this week, and if not,
// how far behind are we RIGHT NOW. Every value is served by /api/scheduling/scoreboard
// (carried on the dashboard payload) - the page does no arithmetic of its own, so the
// board, the client profile and Reporting cannot drift apart.
//
// With no target set, the card shows the count and says there is no target. It does NOT
// invent one, because an invented target produces an invented deficit and the team learns
// within a week to ignore the whole board.
// ============================================================================
const TONE = { red: '#dc2626', amber: '#d97706', green: '#059669', muted: 'var(--text-muted)' }

function PeriodCard({ p, prevSet, prevLabel, onSetTarget }) {
  if (!p) return null
  const hasTarget = p.target != null
  const met = hasTarget && p.remaining === 0
  // One status line, and it is the headline of the card.
  const status = !hasTarget ? { text: 'No target set', tone: 'muted' }
    : met ? { text: `Target met — ${p.set} of ${p.target}`, tone: 'green' }
    : p.behind > 0 ? { text: `Behind by ${p.behind}`, tone: 'red' }
    : p.ahead > 0 ? { text: `Ahead by ${p.ahead}`, tone: 'green' }
    : { text: 'On pace', tone: 'green' }

  return (
    <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '12px 14px', background: 'var(--bg-secondary)' }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, marginBottom: 6 }}>
        <span style={{ fontSize: 13, fontWeight: 700, letterSpacing: '.06em', textTransform: 'uppercase', color: 'var(--text-secondary)' }}>{p.label}</span>
        <span style={{ marginLeft: 'auto', fontSize: 13, color: 'var(--text-muted)' }}>{fmtDay(p.from)} – {fmtDay(p.to)}</span>
      </div>

      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8 }}>
        <span style={{ fontSize: 38, fontWeight: 800, lineHeight: 1, fontVariantNumeric: 'tabular-nums' }}>{p.set}</span>
        <span style={{ fontSize: 15.5, color: 'var(--text-secondary)', paddingBottom: 4 }}>
          {hasTarget ? `set of ${p.target}` : 'set'}
        </span>
        <span style={{ marginLeft: 'auto', paddingBottom: 4, fontSize: 15, fontWeight: 700, color: TONE[status.tone] }}>{status.text}</span>
      </div>

      {/* Progress against the target. No bar at all when there is no target to measure. */}
      {hasTarget && (
        <div style={{ height: 7, borderRadius: 4, background: 'var(--border)', margin: '9px 0 8px', overflow: 'hidden' }}>
          <div style={{ width: `${p.pct}%`, height: '100%', borderRadius: 4, background: met ? TONE.green : p.behind > 0 ? TONE.amber : TONE.green, transition: 'width .3s' }} />
        </div>
      )}

      <div style={{ fontSize: 14.5, color: 'var(--text-secondary)', display: 'flex', flexWrap: 'wrap', gap: '2px 10px' }}>
        {hasTarget ? (
          met
            ? <span>Nothing left to set this {p.days === 7 ? 'week' : 'month'}.</span>
            : <>
                <span><strong style={{ color: 'var(--text-primary)' }}>{p.remaining}</strong> remaining</span>
                {p.days_left > 0 && <span>· {p.per_day_needed}/day over {p.days_left} {p.days_left === 1 ? 'day' : 'days'} left</span>}
                {p.days_left === 0 && <span>· period is over</span>}
              </>
        ) : (
          <button onClick={onSetTarget} style={{ background: 'none', border: 'none', padding: 0, color: 'var(--accent, #2563eb)', cursor: 'pointer', fontSize: 14.5, fontWeight: 600 }}>
            Set a target →
          </button>
        )}
        {prevSet != null && <span style={{ color: 'var(--text-muted)' }}>· {prevLabel}: {prevSet}</span>}
      </div>
    </div>
  )
}

function AppointmentBoard({ board, onChanged }) {
  const [editing, setEditing] = useState(false)
  const [wk, setWk] = useState('')
  const [mo, setMo] = useState('')
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [outcomeBusy, setOutcomeBusy] = useState(null)

  if (!board) return null
  const openEdit = () => { setWk(board.targets?.week ?? ''); setMo(board.targets?.month ?? ''); setErr(''); setEditing(true) }
  const save = async () => {
    setBusy(true); setErr('')
    try {
      const r = await authFetch('/api/scheduling/targets', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ week: wk === '' ? null : Number(wk), month: mo === '' ? null : Number(mo) }),
      })
      const d = await r.json()
      if (!r.ok) throw new Error(d.error || 'could not save')
      setEditing(false); onChanged()
    } catch (e) { setErr(e.message) } finally { setBusy(false) }
  }
  // Recording an outcome from here is what keeps "held" honest: without it the board
  // reports appointments set and nothing about whether they happened.
  const record = async (id, outcome) => {
    setOutcomeBusy(id)
    try {
      const r = await authFetch(`/api/scheduling/appointments/${id}/outcome`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ outcome }),
      })
      if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || 'could not record') }
      onChanged()
    } catch (e) { setErr(e.message) } finally { setOutcomeBusy(null) }
  }

  const awaiting = board.awaiting_outcome || []
  const m = board.month || {}

  return (
    <Section title="Appointments" link="/calendar" linkLabel="Calendar →" accent="#0d9488">
      {editing ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10, marginBottom: 12, padding: '10px 12px', border: '1px solid var(--border)', borderRadius: 8 }}>
          <label style={{ fontSize: 14.5 }}>Per week <input type="number" min="0" max="1000" value={wk} onChange={e => setWk(e.target.value)} style={{ width: 70, marginLeft: 6 }} /></label>
          <label style={{ fontSize: 14.5 }}>Per month <input type="number" min="0" max="1000" value={mo} onChange={e => setMo(e.target.value)} style={{ width: 70, marginLeft: 6 }} /></label>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
          <button className="btn btn-sm" onClick={() => setEditing(false)}>Cancel</button>
          <span style={{ fontSize: 13.5, color: 'var(--text-muted)' }}>Blank or 0 = no target.</span>
          {err && <span style={{ fontSize: 13.5, color: TONE.red }}>{err}</span>}
        </div>
      ) : (
        <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: -6, marginBottom: 6 }}>
          <button onClick={openEdit} style={{ background: 'none', border: 'none', padding: 0, color: 'var(--text-muted)', cursor: 'pointer', fontSize: 13.5 }}>Edit targets</button>
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(290px, 1fr))', gap: 12 }}>
        <PeriodCard p={board.week} prevSet={board.prev_week_set} prevLabel="last week" onSetTarget={openEdit} />
        <PeriodCard p={board.month} prevSet={board.prev_month_set} prevLabel="last month" onSetTarget={openEdit} />
      </div>

      {/* What happened to them, and what is still on the books. Month to date. */}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 12 }}>
        <Chip to="/calendar" label="Upcoming" value={board.upcoming} tone="blue" />
        <Chip label="Held this month" value={m.held} tone="green" />
        <Chip label="No-shows" value={m.no_show} tone={m.no_show ? 'red' : undefined} />
        <Chip label="Cancelled" value={m.cancelled} />
        {board.needs_confirming > 0 && <Chip to="/calendar" label="To confirm" value={board.needs_confirming} tone="amber" />}
      </div>

      {/* The honesty check. While this list has rows, "held" is incomplete and says so. */}
      {awaiting.length > 0 && (
        <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
          <div style={{ fontSize: 14.5, fontWeight: 700, color: TONE.amber, marginBottom: 6 }}>
            {awaiting.length} {awaiting.length === 1 ? 'appointment has' : 'appointments have'} passed with no outcome recorded
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {awaiting.slice(0, 5).map(a => (
              <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 14.5 }}>
                <span style={{ color: 'var(--text-muted)', minWidth: 54, fontVariantNumeric: 'tabular-nums' }}>{fmtDay(a.event_date)}</span>
                {a.client_id
                  ? <Link to={`/clients/${a.client_id}`} style={{ fontWeight: 600 }}>{a.title}</Link>
                  : <span style={{ fontWeight: 600 }}>{a.title}</span>}
                <span style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
                  <button className="btn btn-sm" disabled={outcomeBusy === a.id} onClick={() => record(a.id, 'held')}>Held</button>
                  <button className="btn btn-sm" disabled={outcomeBusy === a.id} onClick={() => record(a.id, 'no_show')}>No-show</button>
                </span>
              </div>
            ))}
          </div>
          {awaiting.length > 5 && <div style={{ fontSize: 13.5, color: 'var(--text-muted)', marginTop: 6 }}>+{awaiting.length - 5} more on the Calendar.</div>}
          {err && <div style={{ fontSize: 13.5, color: TONE.red, marginTop: 6 }}>{err}</div>}
        </div>
      )}
    </Section>
  )
}

const ATTN_META = {
  handoff: { badge: '🤖 AI HANDOFF', color: '#ef4444' },
  need_response: { badge: '💬 NEEDS REPLY', color: '#d97706' },
  missed_call: { badge: '📞 MISSED CALL', color: '#ef4444' },
  coverage: { badge: '🕳 NO FOLLOW-UP', color: '#dc2626' },
}

export default function Dashboard() {
  const [data, setData] = useState(() => { try { const raw = localStorage.getItem(DASHBOARD_CACHE_KEY); return raw ? JSON.parse(raw) : null } catch { return null } })
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(null)   // the Error from the last failed refresh
  const [refreshing, setRefreshing] = useState(false)
  const [me, setMe] = useState(null)
  const [schedOpen, setSchedOpen] = useState(false)  // Today's Schedule lives minimized at the bottom
  const [attnOpen, setAttnOpen] = useState(false)    // Needs Attention shows 3 by default, expandable
  useEffect(() => { authFetch('/api/auth/me').then(r => r.json()).then(d => setMe(d?.user || null)).catch(() => {}) }, [])
  // Greet by name ONLY when the signed-in account tells us who it is (per-user login).
  // A shared-team session gets a plain greeting — never a "who is this?" prompt.
  const firstName = (me && !me.team && me.name) ? me.name.split(' ')[0] : ''

  // /api/dashboard is the heaviest endpoint in the app. It refreshes every 60s through the shared
  // poller: never a second request while one is running, nothing while the tab is hidden, and a
  // growing gap (to 5 min) while the server is failing. It used to be a bare setInterval that
  // kept firing on forgotten tabs straight through server restarts.
  const load = (signal) => {
    setRefreshing(true)
    return api.dashboard({ signal }).then(d => {
      setData(d); setLoading(false); setRefreshing(false); setLoadError(null)
      try { localStorage.setItem(DASHBOARD_CACHE_KEY, JSON.stringify(d)) } catch {}
    }, (e) => {
      if (isAbortError(e)) return            // unmounted: nothing to show
      setLoading(false); setRefreshing(false); setLoadError(e)
      throw e                                // tells the poller to back off
    })
  }
  // Communication/attention data refreshes every 60s; heavier blocks ride along (single endpoint).
  const refresh = usePoller(load, { interval: 60_000 })

  // ALL hooks must live above the early returns — two useState calls used to sit
  // below them, so the first data render had more hooks than the loading render
  // (React #310, "Something went wrong" on any Dashboard open without cached data).
  const [mfBusy, setMfBusy] = useState(false)
  const [mfResult, setMfResult] = useState(null)

  if (!data && loading) return <div className="page-loading">Loading dashboard...</div>
  if (!data) return <div className="page"><LoadProblem error={loadError || new Error('no data')} what="the dashboard" onRetry={refresh} /></div>

  const cards = data.cards || {}
  const attention = data.attention || []
  const schedule = data.schedule || []
  const pipeline = data.pipeline || {}
  const prospecting = data.prospecting || {}
  const tx = data.tx || {}
  const radar = data.radar || { examples: {} }
  const ai = data.ai || {}
  const comm = data.comm_today || {}
  const coverage = data.coverage || null
  const masterUpdates = data.master_updates || { items: [] }
  const homeValueRequests = data.home_value_requests || []
  const health = data.health || { ok: true, issues: [] }
  const business = data.business || null
  const apptBoard = data.appointments || null

  // Central-time greeting + date line.
  const ctNow = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Chicago' }))
  const greeting = ctNow.getHours() < 12 ? 'Good morning' : ctNow.getHours() < 17 ? 'Good afternoon' : 'Good evening'
  const dateLine = ctNow.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })

  const row = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(330px, 1fr))', gap: 14, marginBottom: 14 }

  // "✓ Done" on an attention card: record the dismissal (item-keyed — new activity resurfaces)
  // and remove it optimistically; counts adjust without waiting for the next refresh.
  // "Check Master Files" — runs the FSBO + Cancelled/Expired syncs on demand.
  const syncMasterFiles = async () => {
    setMfBusy(true); setMfResult(null)
    try {
      const r = await authFetch('/api/lists/master-sync', { method: 'POST' })
      const d = await r.json()
      setMfResult(d.ok
        ? `✓ FSBO: ${d.fsbo?.sheet_rows ?? '?'} rows, ${d.fsbo?.created ?? 0} new, ${d.fsbo?.junked_pending ?? 0} junked · Expired: ${d.expired?.sheet_rows ?? '?'} rows, ${d.expired?.created ?? 0} new, ${d.expired?.junked ?? 0} junked`
        : `⚠ ${d.fsbo?.error || d.expired?.error || 'sync failed'}`)
      refresh()
    } catch (e) { setMfResult('⚠ ' + e.message) } finally { setMfBusy(false) }
  }
  const dismissAttention = async (a) => {
    try { await authFetch('/api/dashboard/attention/dismiss', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: a.type, client_id: a.client_id, ref: a.ref }) }) } catch {}
    setData(d => ({
      ...d,
      attention: (d.attention || []).filter(x => x !== a),
      cards: {
        ...d.cards,
        need_response: a.type === 'need_response' ? Math.max(0, (d.cards?.need_response || 0) - 1) : d.cards?.need_response,
        ai_handoffs: a.type === 'handoff' ? Math.max(0, (d.cards?.ai_handoffs || 0) - 1) : d.cards?.ai_handoffs,
      },
    }))
  }

  const actionCards = [
    { n: cards.priority_leads, label: 'Priority Leads', to: '#attention', cls: 'stat-rose' },
    { n: cards.need_response, label: 'Need Response', to: '/inbox', cls: 'stat-amber' },
    { n: cards.ai_handoffs, label: 'AI Handoffs', to: '/ai-opportunities', cls: 'stat-purple' },
    { n: cards.followups_due, label: 'Follow-Ups Due', to: '/tasks', cls: 'stat-blue' },
    { n: cards.appointments_today, label: 'Appointments Today', to: '/calendar', cls: 'stat-teal' },
    { n: cards.overdue_tasks, label: 'Overdue Tasks', to: '/tasks', cls: 'stat-rose' },
    // Deep-links into the Clients smart list of the same name (?smart= is read there), so
    // the number on the tile and the rows behind it come from one definition.
    { n: cards.home_value_requested, label: 'Home Value Requests', to: '/clients?smart=home_value_requested', cls: 'stat-teal' },
  ]

  return (
    <div className="page">
      {/* ── Header ─────────────────────────────────────────────── */}
      <LoadProblem error={loadError} what="the dashboard" stale onRetry={refresh} />
      <div className="page-header" style={{ marginBottom: 10 }}>
        <div>
          <h1 style={{ marginBottom: 2 }}>{greeting}{firstName ? `, ${firstName}` : ''} {refreshing && <span style={{ fontSize: 14.5, color: 'var(--text-muted)', fontWeight: 400 }}>· refreshing…</span>}</h1>
          <p className="page-subtitle">{dateLine}</p>
        </div>
      </div>

      {/* ── Row 1: action cards (every card opens its work queue) ── */}
      <div className="stats-grid" style={{ marginBottom: 14 }}>
        {actionCards.map(c => (
          c.to === '#attention'
            ? <a key={c.label} href="#attention" style={{ textDecoration: 'none' }} onClick={e => { e.preventDefault(); document.getElementById('attention')?.scrollIntoView({ behavior: 'smooth' }) }}>
                <div className={`stat-card ${c.cls}`} style={{ cursor: 'pointer' }}><div className="stat-number">{c.n ?? 0}</div><div className="stat-label">{c.label}</div></div>
              </a>
            : <Link key={c.label} to={c.to} style={{ textDecoration: 'none' }}>
                <div className={`stat-card ${c.cls}`} style={{ cursor: 'pointer' }}><div className="stat-number">{c.n ?? 0}</div><div className="stat-label">{c.label}</div></div>
              </Link>
        ))}
      </div>

      {/* ── Appointments board: set vs target, week and month ─── */}
      {apptBoard && <div style={{ marginBottom: 14 }}><AppointmentBoard board={apptBoard} onChanged={load} /></div>}

      {/* ── Row 2: Needs Attention + Today's Schedule ─────────────── */}
      <div style={{ ...row, gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))' }}>
        <div id="attention">
          <Section title={`Needs Your Attention${attention.length ? ` (${attention.length})` : ''}`} accent="#ef4444">
            {attention.length === 0 ? <Empty>Nothing waiting on you right now. 🎉</Empty> : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {(attnOpen ? attention : attention.slice(0, 3)).map((a, i) => {
                  const meta = ATTN_META[a.type] || { badge: a.type, color: 'var(--text-muted)' }
                  return (
                    <div key={i} style={{ border: '1px solid var(--border)', borderLeft: `3px solid ${meta.color}`, borderRadius: 8, padding: '8px 10px' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 15.5 }}>{a.client_id ? <Link to={`/clients/${a.client_id}`} style={{ color: 'inherit' }}>{a.name}</Link> : a.name}</strong>
                        <span style={{ fontSize: 14.5, fontWeight: 800, color: meta.color, letterSpacing: '.04em' }}>{meta.badge}</span>
                        {a.intent != null && <span style={{ fontSize: 14.5, fontWeight: 700, background: 'rgba(37,99,235,.12)', color: '#2563eb', borderRadius: 10, padding: '1px 7px' }}>Intent {a.intent}</span>}
                        <span style={{ marginLeft: 'auto', fontSize: 14.5, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{timeAgo(a.at)}</span>
                      </div>
                      <div style={{ fontSize: 14.5, color: 'var(--text-secondary)', marginTop: 2 }}>{a.reason}{a.agent ? ` · ${a.agent}` : ''}</div>
                      {a.detail && <div style={{ fontSize: 14.5, marginTop: 3, fontStyle: 'italic' }}>“{a.detail}”</div>}
                      <div style={{ display: 'flex', gap: 6, marginTop: 6 }}>
                        {a.client_id && <Link className="btn btn-sm btn-primary" to={`/inbox?client=${a.client_id}`}>Reply</Link>}
                        {a.client_id && <Link className="btn btn-sm" to={`/clients/${a.client_id}`}>Open</Link>}
                        {a.type === 'handoff' && <Link className="btn btn-sm" to="/ai-opportunities">Handoff queue</Link>}
                        <button className="btn btn-sm" style={{ marginLeft: 'auto', color: '#059669', borderColor: 'rgba(5,150,105,.4)' }}
                          title="Mark as addressed — removes this item (a new reply or call from them will bring them back)"
                          onClick={() => dismissAttention(a)}>✓ Done</button>
                      </div>
                    </div>
                  )
                })}
                {attention.length > 3 && (
                  <button className="btn btn-sm" style={{ alignSelf: 'flex-start' }} onClick={() => setAttnOpen(o => !o)}>
                    {attnOpen ? '▴ Show less' : `▾ Show all ${attention.length}`}
                  </button>
                )}
              </div>
            )}
          </Section>
        </div>
        <Section title="Cancelled/Expired/FSBO Updates" accent="#2563eb"
          link="/clients?list=fsbo" linkLabel="Open lists →">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
            <button className="btn btn-sm btn-primary" disabled={mfBusy} onClick={syncMasterFiles}>
              {mfBusy ? 'Checking master files…' : '🔄 Check Master Files Now'}
            </button>
            <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>
              Auto-checks hourly · Last: {timeAgo(masterUpdates.expired_last_sync || masterUpdates.fsbo_last_sync) || '—'}
            </span>
          </div>
          {mfResult && <div style={{ fontSize: 14.5, marginBottom: 8, color: mfResult.startsWith('✓') ? '#059669' : '#dc2626' }}>{mfResult}</div>}
          <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--text-muted)', letterSpacing: '.04em', marginBottom: 6 }}>
            {masterUpdates.showing === 'recent' ? 'NO CHANGES YET TODAY — MOST RECENT:' : `TODAY: ${masterUpdates.today_count} CHANGE${masterUpdates.today_count === 1 ? '' : 'S'}`}
          </div>
          {(masterUpdates.items || []).length === 0
            ? <Empty>No master-file changes recorded yet. Changes (new sheet rows, status flips, relists junked, new leads) will appear here with a note on each lead.</Empty>
            : <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 340, overflowY: 'auto' }}>
              {masterUpdates.items.map(u => {
                const meta = { status_change: ['↔', '#d97706'], junked: ['✗', '#ef4444'], new_lead: ['＋', '#059669'], added_to_file: ['＋', '#2563eb'], price_change: ['$', '#d97706'], relisted: ['↻', '#ef4444'], removed: ['−', 'var(--text-muted)'] }[u.change] || ['•', 'var(--text-muted)']
                const label = u.label || ({ new_lead: 'New', added_to_file: 'New', relisted: 'Relisted', junked: 'Junked', removed: 'Removed', status_change: 'Status Change', price_change: 'Price Change' }[u.change] || u.change)
                return (
                  <div key={u.id} style={{ display: 'flex', gap: 8, alignItems: 'baseline', padding: '4px 2px', borderBottom: '1px solid var(--border)' }}>
                    <span style={{ color: meta[1], fontWeight: 800 }}>{meta[0]}</span>
                    <span style={{ fontSize: 14.5, flex: 1 }}>
                      <Link to={u.client_id ? `/clients/${u.client_id}` : '/clients'} style={{ color: 'inherit', textDecoration: 'none' }}><strong>{u.client_name}</strong></Link>
                      <span style={{ fontSize: 14.5, fontWeight: 800, marginLeft: 6, color: meta[1] }}>{label}</span>
                      <span style={{ fontSize: 14.5, fontWeight: 700, marginLeft: 6, color: u.list === 'fsbo' ? '#7c3aed' : '#2563eb' }}>{u.list === 'fsbo' ? 'FSBO' : (u.sub || 'Cancelled/Expired').toUpperCase()}</span>
                      <div style={{ color: 'var(--text-secondary)', fontSize: 14.5, display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'baseline' }}>
                        <span>{u.address || u.detail}</span>
                        {u.dom != null && u.dom !== '' && <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>DOM {u.dom}</span>}
                        {u.url && <a href={u.url} target="_blank" rel="noreferrer" onClick={e => e.stopPropagation()} style={{ fontSize: 14.5, whiteSpace: 'nowrap' }}>View listing →</a>}
                      </div>
                      {u.address && /price/i.test(label) && <div style={{ color: 'var(--text-muted)', fontSize: 14.5 }}>{u.detail.split(' — ')[0]}</div>}
                    </span>
                    <span style={{ fontSize: 14.5, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{timeAgo(u.created_at)}</span>
                  </div>
                )
              })}
            </div>}
        </Section>
      </div>

      {/* ── Home Value Requests — the list, under Cancelled/Expired (John, 2026-10-28).
          The tile above gives the count; this says WHO, newest request first, because the
          one that came in this morning is the one worth acting on. ── */}
      <div style={{ ...row, marginBottom: 14 }}>
        <Section title={`Home Value Requests${homeValueRequests.length ? ` (${cards.home_value_requested ?? homeValueRequests.length})` : ''}`}
          accent="#14b8a6" link="/clients?smart=home_value_requested" linkLabel="Open list →">
          {homeValueRequests.length === 0
            ? <Empty>Nobody has asked for a home value yet.</Empty>
            : <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {homeValueRequests.slice(0, 8).map(h => {
                const name = `${h.first_name || ''} ${h.last_name || ''}`.trim() || h.email || `#${h.id}`
                return (
                  <div key={h.id} style={{ display: 'flex', alignItems: 'baseline', gap: 8, padding: '5px 0', borderBottom: '1px solid var(--border-subtle, rgba(255,255,255,.06))' }}>
                    <Link to={`/clients/${h.id}`} style={{ fontWeight: 700, fontSize: 15.5, color: 'inherit', textDecoration: 'none' }}>{name}</Link>
                    {h.visits > 1 && (
                      <span title={`${h.visits} separate requests`} style={{ fontSize: 13, fontWeight: 800, color: '#14b8a6', border: '1px solid #14b8a6', borderRadius: 3, padding: '0 5px' }}>
                        {h.visits}×
                      </span>
                    )}
                    <span style={{ fontSize: 14.5, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {h.phone || h.email || ''}
                    </span>
                    <span style={{ marginLeft: 'auto', fontSize: 14.5, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>
                      {h.requested_at ? timeAgo(h.requested_at) : (h.status || '')}
                    </span>
                  </div>
                )
              })}
              {homeValueRequests.length > 8 && (
                <Link to="/clients?smart=home_value_requested" style={{ fontSize: 14.5, fontWeight: 600, paddingTop: 2 }}>
                  Show all {cards.home_value_requested ?? homeValueRequests.length} →
                </Link>
              )}
            </div>}
        </Section>
      </div>

      {/* ── Row 3: Pipeline + Transactions ────────────────────────── */}
      <div style={row}>
        <Section title="Lead Pipeline" link="/clients" linkLabel="Open Clients →">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
            <Chip to="/clients?tab=prime" label="Prime" value={pipeline.prime} />
            <Chip to="/clients?tab=active" label="Active" value={pipeline.active} />
            <Chip to="/clients?tab=qualify" label="Qualify" value={pipeline.qualify} />
            <Chip to="/clients?tab=watch" label="Watch" value={pipeline.watch} />
            <Chip to="/clients?tab=pending" label="Pending" value={pipeline.pending} />
            <Chip to="/clients?tab=new" label="New" value={pipeline.new} />
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <Chip to="/clients?sort=highest_score" label="High Intent" value={pipeline.high_intent} tone="red" />
            <Chip to="/inbox" label="Need Response" value={pipeline.need_response} tone="amber" />
            <Chip to="/clients?smart=viewed_24h" label="Viewed 24h" value={pipeline.viewed_24h} tone="green" />
            <Chip to="/clients" label="AI Managed" value={pipeline.ai_managed} tone="purple" />
          </div>
        </Section>
        <Section title="Transactions" link="/transactions" accent="#2563eb">
          <div style={{ display: 'flex', gap: 14, marginBottom: 8 }}>
            <div><div style={{ fontSize: 24, fontWeight: 800 }}>{tx.open ?? 0}</div><div style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Open / Pending</div></div>
            <div><div style={{ fontSize: 24, fontWeight: 800, color: tx.deadlines_today ? '#d97706' : 'var(--text-primary)' }}>{tx.deadlines_today ?? 0}</div><div style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Deadlines Today</div></div>
          </div>
          {(tx.closings_7d || []).length === 0 ? <Empty>No closings in the next 7 days.</Empty> : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
              {tx.closings_7d.map((c, i) => (
                <Link key={i} to="/transactions" style={{ display: 'flex', gap: 8, fontSize: 14.5, textDecoration: 'none', color: 'inherit' }}>
                  <strong style={{ minWidth: 52, color: '#2563eb' }}>{fmtDay(c.date)}</strong>
                  <span>Closing · {c.address}</span>
                </Link>
              ))}
            </div>
          )}
          {(tx.deadline_items || []).length > 0 && (
            <div style={{ marginTop: 8, fontSize: 14.5, color: '#d97706' }}>
              {tx.deadline_items.map((d, i) => <div key={i}>⚠ {d.label} · {d.address}</div>)}
            </div>
          )}
        </Section>
      </div>

      {/* ── Row 4: Opportunity Radar + HUB AI ─────────────────────── */}
      <div style={row}>
        <Section title="Opportunity Radar" link="/clients?smart=returned_past_client" linkLabel="View Opportunities →" accent="#059669">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
            <Chip label="Re-engaged (7d)" value={radar.reengaged} tone="green" />
            <Chip label="Repeat Viewers" value={radar.repeat_viewers} tone="green" />
            <Chip label="Past Clients Active" value={radar.past_clients_active} tone="green" />
          </div>
          {[...(radar.examples?.repeat || []).map(r => ({ ...r, note: `viewed ${r.prop} ×${r.n} this week` })),
            ...(radar.examples?.reengaged || []).map(r => ({ ...r, note: 'back after a long quiet stretch' })),
            ...(radar.examples?.past_clients || []).map(r => ({ ...r, note: 'past client browsing again' }))].slice(0, 5).map((r, i) => (
              <div key={i} style={{ fontSize: 14.5, padding: '2px 0' }}>
                <Link to={`/clients/${r.id}`} style={{ fontWeight: 600 }}>{r.name}</Link>
                <span style={{ color: 'var(--text-secondary)' }}> — {r.note}</span>
              </div>
            ))}
          {!radar.reengaged && !radar.repeat_viewers && !radar.past_clients_active && <Empty>No new heat this week yet.</Empty>}
        </Section>
        <Section title="HUB AI" link="/ai-opportunities" accent="#7c3aed">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
            <Chip label="AI-Managed" value={ai.managed} tone="purple" />
            <Chip to="/ai-opportunities" label="Waiting for Human" value={ai.handoffs_open} tone={ai.handoffs_open ? 'red' : 'purple'} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(110px, 1fr))', gap: 8, fontSize: 14.5 }}>
            <div><strong style={{ fontSize: 20 }}>{ai.sent_today ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>AI texts today</div></div>
            <div><strong style={{ fontSize: 20 }}>{ai.responses_today ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>Responses</div></div>
            <div><strong style={{ fontSize: 20 }}>{ai.intent_up_today ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>Intent increases</div></div>
            <div><strong style={{ fontSize: 20, color: ai.failed_today ? '#ef4444' : 'inherit' }}>{ai.failed_today ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>Failed actions</div></div>
          </div>
        </Section>
      </div>

      {/* ── Row 5: Prospecting + Communication Health ─────────────── */}
      <div style={row}>
        <Section title="Prospecting" link="/clients?list=FSBO" linkLabel="Open lists →">
          <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 4 }}>FSBO</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
            <Chip to="/clients?list=FSBO" label="Available" value={prospecting.fsbo_available} />
            <Chip to="/clients?list=FSBO" label="Aging 30+" value={prospecting.fsbo_aging_30} tone="amber" />
            <Chip to="/clients?smart=fsbo_dom14_no_text_2w" label="Follow-Up Due" value={prospecting.fsbo_followup_due} tone="red" />
          </div>
          <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 4 }}>CANCELLED / EXPIRED</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <Chip to="/clients?list=Cancelled" label="On List" value={prospecting.cx_total} />
            <Chip to="/clients?smart=cx_no_response" label="No Response Yet" value={prospecting.cx_no_response} tone="amber" />
          </div>
        </Section>
        <Section title="Communication Health" link="/inbox" linkLabel="Open Inbox →">
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(100px, 1fr))', gap: 8, fontSize: 14.5, marginBottom: 8 }}>
            <div><strong style={{ fontSize: 20 }}>{comm.texts_sent ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>Texts sent</div></div>
            <div><strong style={{ fontSize: 20 }}>{comm.texts_received ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>Texts received</div></div>
            <div><strong style={{ fontSize: 20 }}>{comm.calls ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>Calls</div></div>
            <div><strong style={{ fontSize: 20 }}>{comm.emails_sent ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>Emails sent</div></div>
            <div><strong style={{ fontSize: 20 }}>{comm.emails_month ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>Emails this month</div></div>
            <div><strong style={{ fontSize: 20 }}>{comm.texts_month ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>Texts this month</div></div>
            <div><strong style={{ fontSize: 20 }}>{comm.drip_enrolled ?? 0}</strong><div style={{ color: 'var(--text-muted)' }}>In drip campaigns</div></div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            <Chip to="/inbox" label="Need Response" value={comm.need_response} tone="amber" />
            <Chip to="/inbox" label="Missed Calls" value={comm.missed_calls} tone={comm.missed_calls ? 'red' : undefined} />
            <Chip to="/inbox" label="Failed Messages" value={comm.failed_messages} tone={comm.failed_messages ? 'red' : undefined} />
          </div>
        </Section>
      </div>

      {/* ── Follow-Up Coverage: nobody falls through the cracks. KPI target = 0 ── */}
      {coverage && (
        <div style={{ ...row, gridTemplateColumns: '1fr' }}>
          <Section title="Follow-Up Coverage" accent={coverage.kpi_unprotected_connected ? '#dc2626' : '#059669'} link="/clients?smart=falling_through_cracks" linkLabel="Open list →">
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 10, flexWrap: 'wrap' }}>
              <div style={{ fontSize: 28.5, fontWeight: 800, color: coverage.kpi_unprotected_connected ? '#dc2626' : '#059669' }}>
                {coverage.kpi_unprotected_connected}
              </div>
              <div style={{ fontSize: 15.5 }}>
                <div style={{ fontWeight: 700 }}>Connected leads without future coverage</div>
                <div style={{ color: 'var(--text-muted)', fontSize: 14.5 }}>Team target: 0 — every connected lead should have a next touch scheduled somewhere.</div>
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              <Chip to="/clients?smart=falling_through_cracks" label="⚠ Unprotected" value={coverage.kpi_unprotected_connected} tone={coverage.kpi_unprotected_connected ? 'red' : undefined} />
              <Chip to="/clients?smart=followup_overdue" label="⏰ Follow-Ups Overdue" value={coverage.overdue} tone={coverage.overdue ? 'amber' : undefined} />
              <Chip to="/clients?smart=connected_sellers_going_cold" label="🏠 Sellers Going Cold" value={coverage.sellers_going_cold} tone={coverage.sellers_going_cold ? 'amber' : undefined} />
              <Chip to="/clients?smart=connected_buyers_going_cold" label="Buyers Going Cold" value={coverage.buyers_going_cold} tone={coverage.buyers_going_cold ? 'amber' : undefined} />
              <Chip to="/clients?smart=high_intent_no_human" label="🔥 High Intent, No Human Touch" value={coverage.high_intent_no_human} tone={coverage.high_intent_no_human ? 'red' : undefined} />
              <Chip to="/clients?smart=snooze_waking" label="Snoozes Due" value={coverage.snoozes_due_today} />
              <Chip to="/clients?smart=ownerless_meaningful" label="No Owner" value={coverage.ownerless} tone={coverage.ownerless ? 'amber' : undefined} />
            </div>
          </Section>
        </div>
      )}

      {/* ── Row 6: Business performance (owner/admin only — backend gated) ── */}
      {business && (
        <div style={{ ...row, gridTemplateColumns: 'minmax(330px, 640px)' }}>
          <Section title="Business Performance" link="/reporting" linkLabel="Reporting →">
            <table style={{ width: '100%', fontSize: 15.5, borderCollapse: 'collapse' }}>
              <thead><tr style={{ color: 'var(--text-muted)', fontSize: 14.5, textAlign: 'right' }}><th style={{ textAlign: 'left', fontWeight: 600 }}></th><th style={{ fontWeight: 700 }}>MTD</th><th style={{ fontWeight: 700 }}>YTD</th></tr></thead>
              <tbody style={{ fontVariantNumeric: 'tabular-nums' }}>
                <tr><td style={{ padding: '4px 0' }}>New Leads</td><td style={{ textAlign: 'right' }}>{(business.mtd?.new_leads ?? 0).toLocaleString()}</td><td style={{ textAlign: 'right' }}>{(business.ytd?.new_leads ?? 0).toLocaleString()}</td></tr>
                <tr><td style={{ padding: '4px 0' }}>Closed</td><td style={{ textAlign: 'right' }}>{business.mtd?.closed ?? 0}</td><td style={{ textAlign: 'right' }}>{business.ytd?.closed ?? 0}</td></tr>
                <tr><td style={{ padding: '4px 0' }}>Volume</td><td style={{ textAlign: 'right' }}>{fmtMoney(business.mtd?.volume)}</td><td style={{ textAlign: 'right' }}>{fmtMoney(business.ytd?.volume)}</td></tr>
              </tbody>
            </table>
          </Section>
        </div>
      )}

      {/* ── Row 7: System health ──────────────────────────────────── */}
      <div style={{ marginBottom: 14 }}>
        {health.ok ? (
          <div className="card" style={{ padding: '10px 16px', display: 'flex', alignItems: 'center', gap: 8, fontSize: 15.5 }}>
            <span style={{ color: '#059669', fontWeight: 700 }}>✓ System Healthy</span>
            <span style={{ color: 'var(--text-muted)', fontSize: 14.5 }}>
              Sierra {timeAgo(health.sierra_last) || '—'} · Backup {timeAgo(health.backup_last) || '—'} · FSBO sync {timeAgo(health.fsbo_sync_last) || '—'} · Expired sync {timeAgo(health.expired_sync_last) || '—'}
            </span>
          </div>
        ) : (
          <div className="card" style={{ padding: '10px 16px', borderLeft: '3px solid #ef4444', fontSize: 15.5 }}>
            <strong style={{ color: '#ef4444' }}>⚠ System issues</strong>
            {health.issues.map((s, i) => <div key={i} style={{ marginTop: 2 }}>⚠ {s}</div>)}
            <Link to="/updates" style={{ fontSize: 14.5 }}>Open diagnostics →</Link>
          </div>
        )}
      </div>

      {/* ── Today's Schedule — minimized at the very bottom (click to expand) ── */}
      <div style={{ marginBottom: 14 }}>
        <div className="card" style={{ padding: '10px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', cursor: 'pointer', userSelect: 'none' }} onClick={() => setSchedOpen(o => !o)}>
            <span style={{ fontSize: 14.5, color: 'var(--text-muted)', marginRight: 8 }}>{schedOpen ? '▾' : '▸'}</span>
            <h3 style={{ margin: 0, fontSize: 15.5, fontWeight: 800, letterSpacing: '.05em', textTransform: 'uppercase', color: 'var(--text-secondary)' }}>
              Today's Schedule{schedule.length ? ` (${schedule.length})` : ''}
            </h3>
            {!schedOpen && schedule.length > 0 && (
              <span style={{ marginLeft: 10, fontSize: 14.5, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {fmtTime(schedule[0].time) || ''} {schedule[0].title}
              </span>
            )}
            <Link to="/calendar" onClick={e => e.stopPropagation()} style={{ marginLeft: 'auto', fontSize: 14.5, fontWeight: 600, whiteSpace: 'nowrap' }}>View Calendar →</Link>
          </div>
          {schedOpen && (schedule.length === 0 ? <Empty>No appointments scheduled today.</Empty> : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
              {schedule.map((e, i) => (
                <Link key={i} to={e.link || '/calendar'} style={{ display: 'flex', gap: 10, alignItems: 'baseline', textDecoration: 'none', color: 'inherit', padding: '4px 2px', borderBottom: i < schedule.length - 1 ? '1px solid var(--border)' : 'none' }}>
                  <span style={{ fontSize: 14.5, fontWeight: 700, minWidth: 66, color: '#2563eb', fontVariantNumeric: 'tabular-nums' }}>{fmtTime(e.time) || '—'}</span>
                  <span style={{ fontSize: 15.5, fontWeight: 600 }}>{e.title}</span>
                  <span style={{ fontSize: 14.5, color: 'var(--text-muted)', marginLeft: 'auto', textAlign: 'right' }}>{e.location}</span>
                </Link>
              ))}
            </div>
          ))}
        </div>
      </div>

    </div>
  )
}
