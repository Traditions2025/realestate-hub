import { notify, confirmDialog } from '../notify'
import LoadProblem from '../lib/LoadProblem'
import { usePoller } from '../hooks/usePoller'
import { createLiveStream } from '../lib/liveStream'
import { EMAIL_MAX_FILES, EMAIL_ACCEPT, readEmailAttachments, attachPayload, FileChip, EmailAttachBar, attachmentLabel } from '../components/emailAttachments.jsx'
import DeliveryStatus from '../components/DeliveryStatus.jsx'
import Endpoints from '../components/Endpoints.jsx'
import React, { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { authFetch, isAbortError } from '../api'
import { phoneD10, phoneLabelMap } from './Clients'
import Modal from '../components/Modal'
import RichTextEditor from '../components/RichTextEditor'
import TemplatePicker from '../components/TemplatePicker'
import { stripQuotedDisplay } from './Clients'
import { statusColor, formatStatus } from '../lib/leadStatus'

const CHANNELS = [
  { key: 'email', label: 'Emails', icon: '✉', color: '#2563eb' },
  { key: 'text', label: 'Texts', icon: '💬', color: '#10b981' },
  { key: 'call', label: 'Calls', icon: '☎', color: '#8b5cf6' },
  { key: 'voicemail', label: 'Voicemails', icon: '🎙', color: '#f59e0b' },
]
const chMeta = (k) => CHANNELS.find(c => c.key === k) || CHANNELS[0]

// Results of a full-text search: one row per MESSAGE, not per conversation, because the
// question being asked is "where did we talk about Woodland", not "who did I talk to".
function DeepResults({ rows, busy, info, term, onOpen }) {
  if (busy && !rows.length) return <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>Searching every message…</div>
  if (info?.error) return <div style={{ padding: 24, textAlign: 'center', color: 'var(--danger)' }}>{info.error}</div>
  if (term.length < 2) return <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>Type a word to search every message.</div>
  if (!rows.length) return <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>No message mentions “{term}”.</div>
  // Highlight the term so the eye lands on why the row matched.
  const mark = (text) => {
    const i = String(text).toLowerCase().indexOf(term.toLowerCase())
    if (i < 0) return text
    return (<>{text.slice(0, i)}<mark style={{ background: '#fde68a', color: '#000', padding: '0 1px' }}>{text.slice(i, i + term.length)}</mark>{text.slice(i + term.length)}</>)
  }
  return (
    <>
      <div style={{ padding: '8px 14px', fontSize: 14.5, color: 'var(--text-muted)', borderBottom: '1px solid var(--border)' }}>
        {info?.count || rows.length} message{(info?.count || rows.length) === 1 ? '' : 's'} mention “{term}”
        {info?.truncated ? ' (showing the newest 200)' : ''}
        {info?.index && !info.index.ready ? ` · still indexing, ${info.index.pending} to go` : ''}
      </div>
      {rows.map(r => {
        const m = chMeta(r.channel)
        return (
          <div key={r.id} onClick={() => onOpen(r)}
            style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)', cursor: r.client_id ? 'pointer' : 'default' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span title={m.label} style={{ color: m.color, fontSize: 14.5, fontVariantEmoji: 'text' }}>{m.icon}</span>
              <span style={{ fontWeight: 600, fontSize: 15.5 }}>{r.contact_name || '(unknown)'}</span>
              <span style={{ fontSize: 14, color: 'var(--text-muted)' }}>{r.direction === 'outgoing' ? '↗ you' : '↙ them'}</span>
              <span style={{ marginLeft: 'auto', fontSize: 14.5, color: 'var(--text-muted)' }}>{fmtDate(r.occurred_at)}</span>
            </div>
            {r.subject && <div style={{ fontSize: 15, fontWeight: 600, marginTop: 2 }}>{mark(r.subject)}</div>}
            <div style={{ fontSize: 14.5, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.4 }}>{mark(r.snippet || '')}</div>
            {!r.client_id && <div style={{ fontSize: 13.5, color: 'var(--text-muted)', marginTop: 2 }}>not linked to a lead</div>}
          </div>
        )
      })}
    </>
  )
}

// ---- outgoing MMS attachments -------------------------------------------------------
// Twilio's limits, not ours: 10 media per message, and it refuses a message whose media
// totals more than 5MB. Checked here so an over-size pick is refused while it can still
// be fixed, instead of coming back as a failed send.
const MMS_MAX_FILES = 10
const MMS_MAX_BYTES = 5 * 1024 * 1024
const MMS_ACCEPT = 'image/*,video/mp4,video/3gpp,video/quicktime'
const isVideoType = (t) => /^video\//i.test(String(t || ''))
const mb = (n) => `${(n / 1048576).toFixed(1)} MB`

// Upload everything the picker returned in ONE request. Returns the accepted items, or
// [] after telling the user why nothing came back.
async function uploadMmsFiles(fileList, already = []) {
  const picked = Array.from(fileList || [])
  if (!picked.length) return []
  if (already.length + picked.length > MMS_MAX_FILES) {
    notify(`A text can carry ${MMS_MAX_FILES} attachments. You already have ${already.length}.`)
    return []
  }
  const totalNow = already.reduce((n, m) => n + (m.bytes || 0), 0)
  const totalNew = picked.reduce((n, f) => n + f.size, 0)
  if (totalNow + totalNew > MMS_MAX_BYTES) {
    notify(`Too big to send as a text: ${mb(totalNow + totalNew)} total, and the limit is 5 MB. A phone video is usually the culprit — trim it or send fewer.`)
    return []
  }
  const fd = new FormData()
  for (const f of picked) fd.append('file', f)
  const d = await authFetch('/api/inbox/upload-media', { method: 'POST', body: fd }).then(x => x.json())
  if (d.error) { notify(d.error); return [] }
  for (const why of (d.rejected || [])) notify(why)
  const got = d.files || (d.url ? [{ url: d.url, type: d.type }] : [])
  if (got.some(f => /quicktime/i.test(f.type || ''))) {
    notify('That video is a .mov. It will send, but some carriers drop .mov — if they say it never arrived, that is why.')
  }
  return got
}

// One attached-but-not-yet-sent item: a thumbnail for a photo, a real frame for a video,
// and an ✕ to drop it.
function MediaChip({ item, onRemove }) {
  const video = isVideoType(item.type)
  const tile = { width: 64, height: 64, objectFit: 'cover', borderRadius: 8, border: '1px solid var(--border)', display: 'block', background: video ? '#000' : undefined }
  return (
    <div style={{ position: 'relative' }} title={item.name || (video ? 'video' : 'photo')}>
      {video
        ? <video src={item.url} muted playsInline preload="metadata" style={tile} />
        : <img src={item.url} alt="" style={tile} />}
      {video && <span style={{ position: 'absolute', left: 4, bottom: 4, fontSize: 11, color: '#fff', background: 'rgba(0,0,0,.6)', borderRadius: 4, padding: '0 4px', pointerEvents: 'none' }}>▶</span>}
      <button onClick={onRemove} title="Remove" style={{ position: 'absolute', top: -6, right: -6, width: 20, height: 20, borderRadius: '50%', border: 'none', background: '#ef4444', color: '#fff', cursor: 'pointer', fontSize: 14.5, lineHeight: '20px', padding: 0 }}>✕</button>
    </div>
  )
}
const INTENT_COLORS = { 'Needs Response': '#2563eb', 'Question': '#0ea5e9', 'Scheduling Request': '#8b5cf6', 'Property Interest': '#10b981', 'High Intent': '#ef4444', 'Information Request': '#f59e0b', 'No Response Needed': '#64748b' }
const intentBadgeStyle = (intent) => ({ fontSize: 14.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em', color: '#fff', background: INTENT_COLORS[intent] || '#64748b', padding: '2px 6px', borderRadius: 4, whiteSpace: 'nowrap' })
const FOLDERS = [{ key: 'inbox', label: 'Inbox' }, { key: 'sent', label: 'Sent' }, { key: 'closed', label: 'Closed' }]
// True when the folder/Assigned sidebar is hidden (same breakpoint as app.css).
const sidebarHidden = () => { try { return window.matchMedia('(max-width: 768px)').matches } catch { return false } }
const DISPOSITIONS = ['Connected', 'Left voicemail', 'No answer', 'Busy', 'Wrong number', 'Appointment set', 'Interested', 'Not interested', 'Call back later', 'Do not call']

// Friendly delivery state for an outgoing text (never shows raw Twilio codes).
function deliveryText(m) {
  if (m.channel !== 'text' || m.direction !== 'outgoing') return null
  const s = String(m.delivery_status || '').toLowerCase()
  if (['queued', 'accepted', 'sending', 'scheduled'].includes(s)) return { t: 'Sending…', c: '#94a3b8' }
  if (s === 'sent') return { t: 'Sent', c: '#94a3b8' }
  if (s === 'delivered') return { t: '✓ Delivered', c: '#10b981' }
  if (['undelivered', 'failed'].includes(s)) return { t: '⚠ Failed' + (m.error_message ? ' · ' + m.error_message : ''), c: '#ef4444' }
  return null
}
const fmtDur = (s) => { s = Number(s || 0); return s ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : '' }
const recUrl = (id) => `/api/inbox/recording/${id}?token=${encodeURIComponent(localStorage.getItem('mst_token') || '')}`
const mediaUrl = (id, idx) => `/api/inbox/media/${id}/${idx}?token=${encodeURIComponent(localStorage.getItem('mst_token') || '')}`
const dlUrl = (id, idx) => `${mediaUrl(id, idx)}&download=1`

// MMS attachments. When someone sends photos the photos ARE the message, so they get real
// size and sit in a wrapping row instead of a single narrow column — four pictures used to
// stack as 110px slivers down the side of an empty bubble. Click opens full size. Video got
// nothing at all before this, just the words "attachment", so it now has a player; and
// every kind is downloadable, which is the point of someone sending it to you.
function Attachments({ m, list }) {
  if (!list.length) return null
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, marginTop: 8 }}>
      {list.map((mm, i) => {
        const t = String(mm.type || '')
        const isVideo = /video/i.test(t)
        const isImage = !isVideo && (/image/i.test(t) || !t)
        const box = { maxWidth: 300, maxHeight: 420, width: 'auto', height: 'auto', borderRadius: 10, display: 'block' }
        return (
          <div key={i} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {isImage && (
              <a href={mediaUrl(m.id, i)} target="_blank" rel="noreferrer" title="Open full size">
                <img src={mediaUrl(m.id, i)} alt="attachment" onError={e => { e.target.style.display = 'none' }}
                  style={{ ...box, border: '1px solid var(--border)' }} />
              </a>
            )}
            {isVideo && <video controls preload="metadata" src={mediaUrl(m.id, i)} style={{ ...box, width: 300, background: '#000' }} />}
            <a href={dlUrl(m.id, i)} download style={{ fontSize: 13.5, opacity: .8 }}>
              Download {isVideo ? 'video' : isImage ? 'photo' : 'file'}
            </a>
          </div>
        )
      })}
    </div>
  )
}
const stripTplHtml = (s) => String(s || '').replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\n{3,}/g, '\n\n').trim()
const firstUrl = (text) => { const m = String(text || '').match(/https?:\/\/[^\s<]+/); return m ? m[0].replace(/[.,)\]]+$/, '') : null }

// Render message text with clickable links (URLs become anchors).
function LinkifiedText({ text, light }) {
  const parts = String(text || '').split(/(https?:\/\/[^\s<]+)/g)
  return <>{parts.map((p, i) => /^https?:\/\//i.test(p)
    ? <a key={i} href={p} target="_blank" rel="noopener noreferrer" style={{ color: light ? '#dbeafe' : '#2563eb', textDecoration: 'underline', wordBreak: 'break-all' }}>{p}</a>
    : <React.Fragment key={i}>{p}</React.Fragment>)}</>
}

// Rich preview card for the first link in a message (OpenGraph via the server).
function LinkPreview({ url }) {
  const [d, setD] = React.useState(undefined)
  React.useEffect(() => {
    let ok = true
    authFetch('/api/inbox/link-preview?url=' + encodeURIComponent(url)).then(r => r.json()).then(v => { if (ok) setD(v && !v.error ? v : null) }).catch(() => ok && setD(null))
    return () => { ok = false }
  }, [url])
  if (!d) return null
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" style={{ display: 'block', marginTop: 6, border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden', textDecoration: 'none', maxWidth: 300, background: 'var(--bg-primary)' }}>
      {d.image && <img src={d.image} alt="" onError={e => { e.target.style.display = 'none' }} style={{ width: '100%', maxHeight: 150, objectFit: 'cover', display: 'block' }} />}
      <div style={{ padding: '8px 10px' }}>
        <div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '.03em', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{d.site}</div>
        <div style={{ fontSize: 15.5, fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.25, marginTop: 2 }}>{d.title}</div>
        {d.description && <div style={{ fontSize: 14.5, color: 'var(--text-secondary)', marginTop: 3, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>{d.description}</div>}
      </div>
    </a>
  )
}

// Notes + disposition editor for a call/voicemail row.
function CallDispo({ m, onSaved }) {
  const [notes, setNotes] = React.useState(m.notes || '')
  const [disp, setDisp] = React.useState(m.disposition || '')
  const [saving, setSaving] = React.useState(false)
  const [dirty, setDirty] = React.useState(false)
  const save = async (patch) => {
    setSaving(true)
    try { await authFetch(`/api/inbox/${m.id}/annotate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }); setDirty(false); onSaved && onSaved() }
    catch (e) { notify('Could not save: ' + e.message) } finally { setSaving(false) }
  }
  const pickDisp = async (v) => { setDisp(v); if (v === 'Do not call' && !await confirmDialog('Mark this contact Do Not Contact? This sets their status to Do Not Contact and removes them from every active drip + automation campaign. It does not block a deliberate 1:1 text or call.')) return; save({ disposition: v }) }
  return (
    <div style={{ marginTop: 6, display: 'flex', flexDirection: 'column', gap: 5 }}>
      <select value={disp} onChange={e => pickDisp(e.target.value)} style={{ fontSize: 14.5, padding: '3px 6px', maxWidth: 200 }}>
        <option value="">Set outcome…</option>
        {DISPOSITIONS.map(d => <option key={d} value={d}>{d}</option>)}
      </select>
      <textarea value={notes} onChange={e => { setNotes(e.target.value); setDirty(true) }} onBlur={() => dirty && save({ notes })} rows={2} placeholder="Call notes…" style={{ fontSize: 14.5, padding: '5px 7px', resize: 'vertical', width: '100%', maxWidth: 320 }} />
      {saving && <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>saving…</span>}
    </div>
  )
}

const fmtDate = (iso) => {
  if (!iso) return ''
  const d = new Date(String(iso).includes('T') ? iso : iso.replace(' ', 'T') + 'Z')
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  return sameDay ? d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })
    : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

// Open a conversation at its newest message, not its oldest (John, 2026-12-07).
// Messages run oldest to newest, so the pane jumps to the end when a conversation opens
// and when a new message arrives while the reader is at the end; once they scroll up to
// read history it leaves them there. "The end" is the bottom, or the first line of the
// newest message when that message is taller than the pane (a long email). Photos, email
// frames and link previews finish loading after the first jump, so for a few seconds
// each size change re-pins, as long as the reader has not scrolled away.
function latestTop(box) {
  const bottom = box.scrollHeight - box.clientHeight
  const last = box.lastElementChild
  if (!last) return bottom
  const start = box.scrollTop + last.getBoundingClientRect().top - box.getBoundingClientRect().top - 16
  return Math.max(0, Math.min(bottom, start))
}
function useOpenAtLatest(key, lastId) {
  const boxRef = useRef(null)
  const stick = useRef(true)
  const seenKey = useRef(null)
  const settleUntil = useRef(0)
  useLayoutEffect(() => {
    if (seenKey.current !== key) { seenKey.current = key; stick.current = true }
    const box = boxRef.current
    if (!box || !stick.current) return
    box.scrollTop = latestTop(box)
    settleUntil.current = Date.now() + 4000
  }, [key, lastId])
  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const onScroll = () => { stick.current = box.scrollTop >= latestTop(box) - 150 }
    box.addEventListener('scroll', onScroll)
    let ro = null
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => { if (stick.current && Date.now() < settleUntil.current) box.scrollTop = latestTop(box) })
      for (const el of box.children) ro.observe(el)
    }
    return () => { box.removeEventListener('scroll', onScroll); if (ro) ro.disconnect() }
  }, [key, lastId])
  return boxRef
}

export default function Inbox() {
  const navigate = useNavigate()
  // Inbox filters persist across visits (so "Texts only" stays set when you come back).
  // Folder and Assigned are only changeable in the sidebar, which is hidden on phones
  // (app.css, max-width 768px). A remembered "Sent" or "Mine" there would strand the
  // phone with no way back, so phones always open on Inbox / All (John, 2026-12-30).
  const [folder, setFolder] = useState(() => (sidebarHidden() ? 'inbox' : localStorage.getItem('inbox_folder')) || 'inbox')
  const [unreadOnly, setUnreadOnly] = useState(() => { const v = localStorage.getItem('inbox_unreadOnly'); return v === null ? true : v === '1' })
  const [channels, setChannels] = useState(() => { try { const v = JSON.parse(localStorage.getItem('inbox_channels') || 'null'); return Array.isArray(v) && v.length ? v : ['email', 'text', 'call'] } catch { return ['email', 'text', 'call'] } })
  const [filterOpen, setFilterOpen] = useState(false)
  const [agents, setAgents] = useState([])
  const [myAgent, setMyAgent] = useState(() => localStorage.getItem('mst_agent') || '')
  const [assignFilter, setAssignFilter] = useState(() => (sidebarHidden() ? 'all' : localStorage.getItem('inbox_assignFilter')) || 'all')   // all | mine | unassigned
  useEffect(() => { try { localStorage.setItem('inbox_folder', folder) } catch {} }, [folder])
  useEffect(() => { try { localStorage.setItem('inbox_unreadOnly', unreadOnly ? '1' : '0') } catch {} }, [unreadOnly])
  useEffect(() => { try { localStorage.setItem('inbox_channels', JSON.stringify(channels)) } catch {} }, [channels])
  useEffect(() => { try { localStorage.setItem('inbox_assignFilter', assignFilter) } catch {} }, [assignFilter])
  // Prospecting-context filter (John, 2026-09-22): '' all | 'cx' Cancelled/Expired | 'fsbo'.
  // A second dimension ON TOP of folder/unread/channels — never a separate inbox.
  const [prospect, setProspect] = useState(() => localStorage.getItem('inbox_prospect') || '')
  const [prospectCounts, setProspectCounts] = useState({ cx: 0, fsbo: 0 })
  useEffect(() => { try { localStorage.setItem('inbox_prospect', prospect) } catch {} }, [prospect])
  const [q, setQ] = useState('')
  // The list reloads from the server when the search changes; debounced so typing "woodland"
  // is one list request, not eight (each one is a scan of the message table).
  const [qList, setQList] = useState('')
  useEffect(() => { const t = setTimeout(() => setQList(q), 300); return () => clearTimeout(t) }, [q])
  // Deep search: every message ever, not just the threads on screen.
  //
  // The list above filters the latest 1000 rows of ONE folder on contact_name + subject +
  // preview, and preview is the first 160 characters. A word further into a message, or in
  // an older one, simply could not be found. This asks the server instead, which reads a
  // stripped copy of each message (see server/comm-search.js).
  const [deep, setDeep] = useState(false)
  const [deepRows, setDeepRows] = useState([])
  const [deepBusy, setDeepBusy] = useState(false)
  const [deepInfo, setDeepInfo] = useState(null)
  const [convos, setConvos] = useState(null)
  const [loadError, setLoadError] = useState(null)   // the Error from the last failed list load
  const [totalUnread, setTotalUnread] = useState(0)
  const [counts, setCounts] = useState({ by_channel: {} })
  const [sel, setSel] = useState(null)
  const [unknownSel, setUnknownSel] = useState(null)   // { key, phone, name } for an Unknown-queue conversation
  const [groupSel, setGroupSel] = useState(null)       // { sid, name, group_meta } for a group-MMS conversation
  const [thread, setThread] = useState([])
  const [selNums, setSelNums] = useState([])   // the selected lead's saved numbers (primary + additional)
  const [selLead, setSelLead] = useState(null) // the selected lead's record (header status pill: FSBO / Cancelled / Expired)
  const [toPhone, setToPhone] = useState('')   // which number the text reply goes to ('' = primary)
  const [compose, setCompose] = useState(false)
  // AI suggested reply + editable draft
  const [ai, setAi] = useState(null)                       // { intent, summary, suggestion, stale, has_incoming, ai_available, error }
  const [reply, setReply] = useState({ subject: '', body: '' })
  const [aiBusy, setAiBusy] = useState('')
  const [aiCtx, setAiCtx] = useState('')
  const [sending, setSending] = useState(false)
  const [replyOpen, setReplyOpen] = useState(true)   // reply composer open by default so you can type right away
  const [aiOpen, setAiOpen] = useState(false)        // AI suggested text collapsed by default; expand via the "Suggested text" button
  const [aiApproach, setAiApproach] = useState('')   // follow-up angle: '' auto | conversation | activity | checkin
  const [openMsgs, setOpenMsgs] = useState({})        // per-message expand overrides (Gmail-style thread collapse)
  const [replyMedia, setReplyMedia] = useState([])    // outgoing MMS photos: [{url,type}]
  const [replyFiles, setReplyFiles] = useState([])    // outgoing EMAIL attachments: [{filename,type,bytes,content_base64}]
  const [uploadingPhoto, setUploadingPhoto] = useState(false)
  const [replyTemplates, setReplyTemplates] = useState([])
  const [schedOpen, setSchedOpen] = useState(false)
  const [sendAt, setSendAt] = useState('')
  const fileRef = React.useRef(null)
  const emailFileRef = React.useRef(null)
  // Mobile single-pane navigation: show the list OR the open conversation, never both stacked.
  const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches)
  useEffect(() => { const mq = window.matchMedia('(max-width: 767px)'); const h = e => setIsMobile(e.matches); mq.addEventListener('change', h); return () => mq.removeEventListener('change', h) }, [])
  const hasSelection = !!(sel || unknownSel || groupSel)
  const clearSelection = () => { setSel(null); setUnknownSel(null); setGroupSel(null) }
  // On mobile, opening a conversation pushes a history entry so the device/browser Back returns
  // to the list; popstate (Back) closes the conversation without leaving the Inbox.
  const pushedRef = React.useRef(false)
  useEffect(() => {
    if (isMobile && hasSelection && !pushedRef.current) { try { window.history.pushState({ inboxThread: true }, '') } catch {} pushedRef.current = true }
    if (!hasSelection) pushedRef.current = false
  }, [isMobile, hasSelection])
  useEffect(() => {
    const onPop = () => { clearSelection(); pushedRef.current = false }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])
  const backToList = () => { if (pushedRef.current) { try { window.history.back(); return } catch {} } clearSelection() }

  // Sequence guard: list requests fire on every filter click and SSE tick, and a slow
  // older response (possibly for a different folder) can land AFTER a newer one and
  // replace the list with stale, wrongly-ordered threads. Only the latest request renders.
  // A newer load also ABORTS the one it replaces, so rapid filter clicks against a slow server
  // leave one list request open, not one per click.
  // Resolves true (loaded, or superseded/cancelled) or false (the server failed); never rejects.
  const loadSeqRef = useRef(0)
  const listCtlRef = useRef(null)
  const load = useCallback((signal) => {
    const seq = ++loadSeqRef.current
    if (listCtlRef.current) listCtlRef.current.abort()
    const ctl = listCtlRef.current = new AbortController()
    if (signal && typeof signal.addEventListener === 'function') { if (signal.aborted) ctl.abort(); else signal.addEventListener('abort', () => ctl.abort(), { once: true }) }
    const p = new URLSearchParams({ folder, unread: unreadOnly ? '1' : '0', channels: channels.join(','), q: qList })
    if (assignFilter === 'mine' && myAgent) p.set('assigned', myAgent)
    else if (assignFilter === 'unassigned') p.set('assigned', 'unassigned')
    if (prospect) p.set('prospect', prospect)
    authFetch('/api/inbox/counts', { signal: ctl.signal }).then(r => r.json()).then(setCounts).catch(() => {})
    return authFetch('/api/inbox?' + p, { signal: ctl.signal }).then(r => { if (!r.ok) throw new Error(`API error: ${r.status}`); return r.json() }).then(d => { if (seq !== loadSeqRef.current) return true; setConvos(d.conversations || []); setTotalUnread(d.total_unread || 0); setProspectCounts(d.prospect_counts || { cx: 0, fsbo: 0 }); setLoadError(null); return true })
      .catch((e) => { if (isAbortError(e)) return true; if (seq === loadSeqRef.current) { setConvos(c => c === null ? [] : c); setLoadError(e) } return false })
  }, [folder, unreadOnly, channels, qList, assignFilter, myAgent, prospect])
  useEffect(() => { load() }, [load])
  useEffect(() => () => { if (listCtlRef.current) listCtlRef.current.abort() }, [])
  useEffect(() => { authFetch('/api/inbox/agents').then(r => r.json()).then(a => setAgents(Array.isArray(a) ? a : [])).catch(() => {}) }, [])
  const chooseAgent = (a) => { setMyAgent(a); localStorage.setItem('mst_agent', a) }
  const assignThread = async (clientId, agent) => { await authFetch(`/api/inbox/thread/${clientId}/assign`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ agent }) }).catch(() => {}); load(); if (sel === clientId) authFetch(`/api/inbox/thread/${clientId}`).then(r => r.json()).then(d => { if (Array.isArray(d)) setThread(d) }).catch(() => {}) }
  // Real-time via Server-Sent Events: refresh the list + open thread the moment a
  // new message/call arrives. A slow poll stays as a backstop if SSE drops.
  const refreshNow = useCallback((signal) => {
    const list = load(signal)
    if (sel) authFetch(`/api/inbox/thread/${sel}`, { signal }).then(r => r.json()).then(d => { if (Array.isArray(d)) setThread(d) }).catch(() => {})
    return list.then(ok => { if (!ok) throw new Error('inbox refresh failed') })
  }, [load, sel])
  // Backstop every 45s (also catches delivery-status updates) through the shared poller: one
  // refresh at a time, none while hidden, backing off while the server fails. SSE events go
  // through the same poller, so a burst of them is one refresh, never a pile.
  const refreshInbox = usePoller(refreshNow, { interval: 45000, immediate: false })
  // ONE stream per visit. It used to depend on refreshNow -> load -> the search text, so every
  // keystroke closed and reopened it (each server-side connection runs its own 3-second DB
  // poll). It is closed while the tab is hidden and reconnects with backoff after errors.
  useEffect(() => {
    const s = createLiveStream({
      url: () => `/api/inbox/stream?token=${encodeURIComponent(localStorage.getItem('mst_token') || '')}`,
      events: { changed: () => refreshInbox() },
      onReopen: () => refreshInbox(),
    })
    s.start()
    return () => s.stop()
  }, [refreshInbox])

  const openConvo = (c) => { if (c.is_group) openGroup(c); else if (c.unknown) openUnknown(c); else openThread(c.client_id) }
  const openGroup = (c) => {
    setSel(null); setUnknownSel(null)
    setGroupSel({ sid: c.conversation_sid, name: c.contact_name, group_meta: c.group_meta })
    load()
  }
  const openUnknown = (c) => {
    setSel(null); setGroupSel(null); setUnknownSel({ key: c.thread_key, phone: c.phone, name: c.contact_name })
    authFetch('/api/inbox/unknown-thread/read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: c.thread_key }) }).then(() => load()).catch(() => {})
  }
  const openThread = (clientId) => {
    if (!clientId) return
    setUnknownSel(null); setGroupSel(null)
    setSel(clientId)
    setAi(null); setReply({ subject: '', body: '' }); setAiCtx(''); setReplyOpen(true); setAiOpen(false); setAiApproach(''); setOpenMsgs({}); setReplyMedia([]); setReplyFiles([])
    // Load the lead's saved numbers so the text reply can pick WHICH number to send to
    // (and keep the record for the header's FSBO / Cancelled / Expired status pill).
    setToPhone(''); setSelNums([]); setSelLead(null)
    authFetch(`/api/clients/${clientId}`).then(r => r.json()).then(c => {
      const nums = [c.phone, ...String(c.alt_phones || '').split(',')].map(p => String(p || '').trim()).filter(Boolean)
      setSelNums(nums)
      setSelLead(c)
    }).catch(() => {})
    authFetch(`/api/inbox/thread/${clientId}`).then(r => r.json()).then(d => setThread(Array.isArray(d) ? d : [])).catch(() => setThread([]))
    authFetch(`/api/inbox/thread/${clientId}/read`, { method: 'POST' }).then(() => load()).catch(() => {})
    // AI: restore a saved draft if one exists. The AI suggestion stays minimized — the user pulls
    // it in on demand via the "✨ Suggested text" button (which generates it if not cached).
    authFetch(`/api/inbox/thread/${clientId}/ai`).then(r => r.json()).then(a => {
      setAi(a)
      const hasDraft = a.draft && (a.draft.subject || a.draft.body)
      if (hasDraft) setReply({ subject: a.draft.subject || '', body: a.draft.body || '' })
    }).catch(() => {})
  }
  const closeThread = (clientId) => authFetch(`/api/inbox/thread/${clientId}/close`, { method: 'POST' }).then(() => { setSel(null); load() })
  // Deep link: /inbox?client=ID (from the "View in Inbox" button in the text-notification email)
  // opens that lead's thread on load.
  useEffect(() => {
    const cid = new URLSearchParams(window.location.search).get('client')
    if (cid && /^\d+$/.test(cid)) openThread(Number(cid))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Open the most recent conversation automatically, so the full blue/white chat shows
  // without needing a click. Runs once after the list first loads; a manual Close does
  // NOT trigger a re-open (the ref stays set).
  const autoOpenedRef = React.useRef(false)
  useEffect(() => {
    if (autoOpenedRef.current) return
    if (isMobile) { autoOpenedRef.current = true; return }   // mobile starts on the list, not a conversation
    if (sel || unknownSel) { autoOpenedRef.current = true; return }
    if (Array.isArray(convos) && convos.length) { autoOpenedRef.current = true; openConvo(convos[0]) }
  }, [convos, sel, unknownSel, isMobile]) // eslint-disable-line react-hooks/exhaustive-deps

  // Generate/regenerate the AI suggestion. force=true overwrites the editor
  // (Regenerate / first open); otherwise it only fills an empty editor.
  const generateSuggestion = async (cid, force, approach) => {
    cid = cid || sel; if (!cid) return
    const angle = approach !== undefined ? approach : aiApproach
    setAiBusy('suggest')
    try {
      const r = await authFetch(`/api/inbox/thread/${cid}/ai/suggest`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ approach: angle || '' }) })
      const d = await r.json()
      if (d.error) setAi(a => ({ ...(a || {}), error: d.error }))
      else {
        setAi(a => ({ ...(a || {}), intent: d.intent, summary: d.summary, suggestion: d.suggestion, stale: false, has_incoming: d.has_incoming !== false, error: null }))
        setReply(prev => (force || !(prev.body && prev.body.trim())) ? { subject: d.suggestion?.subject || '', body: d.suggestion?.body || '' } : prev)
      }
    } catch (e) { setAi(a => ({ ...(a || {}), error: e.message })) }
    finally { setAiBusy('') }
  }
  const adjustReply = async (instruction, context) => {
    if (!sel) return
    setAiBusy(context ? 'context' : instruction)
    try {
      const r = await authFetch(`/api/inbox/thread/${sel}/ai/adjust`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ instruction, context, current: reply }) })
      const d = await r.json()
      if (d.error) notify(d.error)
      else if (d.reply) { setReply({ subject: d.reply.subject || reply.subject, body: d.reply.body || '' }); if (context) setAiCtx('') }
    } catch (e) { notify(e.message) }
    finally { setAiBusy('') }
  }
  const useSuggested = () => { if (ai?.suggestion) setReply({ subject: ai.suggestion.subject || '', body: ai.suggestion.body || '' }) }
  // Expand the AI panel and drop the suggestion into the box. Uses the cached suggestion if we
  // already have a fresh one; otherwise generates it now (force=true fills the editor on arrival).
  const openSuggestion = () => {
    setAiOpen(true)
    if (ai?.suggestion && !ai.stale && (ai.suggestion.body || ai.suggestion.subject)) useSuggested()
    else generateSuggestion(sel, true)
  }
  // Debounced so typing "woodland" is one request, not eight.
  useEffect(() => {
    if (!deep) { setDeepRows([]); setDeepInfo(null); return }
    const term = q.trim()
    if (term.length < 2) { setDeepRows([]); setDeepInfo(null); return }
    let dead = false
    setDeepBusy(true)
    const t = setTimeout(() => {
      authFetch(`/api/inbox/search?q=${encodeURIComponent(term)}&limit=200`)
        .then(r => r.json())
        .then(d => { if (dead) return; setDeepRows(Array.isArray(d.results) ? d.results : []); setDeepInfo(d) })
        .catch(e => { if (!dead) { setDeepRows([]); setDeepInfo({ error: e.message }) } })
        .finally(() => { if (!dead) setDeepBusy(false) })
    }, 300)
    return () => { dead = true; clearTimeout(t) }
  }, [deep, q])

  const clearDraft = () => { setReply({ subject: '', body: '' }); setReplyMedia([]); setReplyFiles([]) }
  // Which channel the reply sends on: mirrors the last message VISIBLE in the thread
  // (so with the Texts filter on, a reply is a text even if the client also emailed).
  // The Inbox shows only the CURRENT email exchange per conversation: their newest
  // inbound email plus every reply we've sent after it. Older email history lives on
  // the lead profile. Texts, calls and voicemails still read as a full chat.
  const safeThread = Array.isArray(thread) ? thread : []
  const filteredThread = safeThread.filter(m => channels.includes(m.channel))
  const anchorEmailIdx = (() => {
    let lastIn = -1, lastAny = -1
    filteredThread.forEach((m, i) => { if (m.channel === 'email') { lastAny = i; if (m.direction === 'incoming') lastIn = i } })
    return lastIn >= 0 ? lastIn : lastAny
  })()
  const hiddenEmails = filteredThread.filter((m, i) => m.channel === 'email' && i < anchorEmailIdx).length
  const shownThread = filteredThread.filter((m, i) => m.channel !== 'email' || i >= anchorEmailIdx)
  const lastShown = shownThread.length ? shownThread[shownThread.length - 1] : (thread.length ? thread[thread.length - 1] : null)
  const replyChannel = lastShown && lastShown.channel === 'text' ? 'text' : 'email'
  const threadBoxRef = useOpenAtLatest(sel, shownThread.length ? shownThread[shownThread.length - 1].id : null)
  // Load templates for the reply channel when the composer is open.
  useEffect(() => {
    if (!replyOpen) return
    authFetch('/api/templates?type=' + replyChannel).then(r => r.json()).then(t => setReplyTemplates(Array.isArray(t) ? t : [])).catch(() => setReplyTemplates([]))
  }, [replyOpen, replyChannel])
  const insertTemplate = async (id) => {
    const t = replyTemplates.find(x => String(x.id) === String(id)); if (!t) return
    let text = replyChannel === 'text' ? stripTplHtml(t.body) : t.body
    let subject = t.subject || ''
    // Resolve merge fields for THIS lead at insert time (John, 2026-09-22): the
    // composer shows the actual text that will send — never raw {{tokens}}. The
    // send path still fills anything typed later, so this is preview + truth.
    try {
      const r = await authFetch('/api/templates/render', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: text, subject, client_id: sel }) })
      const d = await r.json()
      if (d && d.filled) { text = d.body || text; subject = d.subject || subject }
    } catch {}
    setReply(v => ({ subject: v.subject || (replyChannel === 'email' ? subject : ''), body: v.body ? v.body + '\n\n' + text : text }))
  }
  const scheduleReply = async () => {
    if (!sel) return
    if (!reply.body.trim() && !replyMedia.length) { notify('Write a text first.'); return }
    if (!sendAt) { notify('Pick a date and time.'); return }
    const iso = new Date(sendAt).toISOString()
    if (new Date(iso).getTime() < Date.now() + 60000) { notify('Pick a time in the future.'); return }
    setSending(true)
    try {
      const r = await authFetch('/api/inbox/schedule-text', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_id: sel, body: reply.body.trim(), media: replyMedia.map(m => m.url), send_at: iso, created_by: 'John', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }) })
      const d = await r.json()
      if (d.success) { setReply({ subject: '', body: '' }); setReplyMedia([]); setSchedOpen(false); setSendAt(''); await authFetch(`/api/inbox/thread/${sel}/draft`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subject: '', body: '' }) }).catch(() => {}); notify('Text scheduled for ' + new Date(iso).toLocaleString()) }
      else notify(d.error || 'Could not schedule')
    } catch (e) { notify(e.message) } finally { setSending(false) }
  }
  const uploadPhoto = async (fileList) => {
    if (!fileList || !fileList.length) return
    setUploadingPhoto(true)
    try {
      const got = await uploadMmsFiles(fileList, replyMedia)
      if (got.length) setReplyMedia(m => [...m, ...got])
    } catch (e) { notify('Upload failed: ' + e.message) }
    finally { setUploadingPhoto(false); if (fileRef.current) fileRef.current.value = '' }
  }
  const sendReply = async () => {
    if (!sel) return
    const hasBody = !!reply.body.trim()
    if (!hasBody && !(replyChannel === 'text' && replyMedia.length) && !(replyChannel === 'email' && replyFiles.length)) { notify('Write a reply first.'); return }
    setSending(true)
    try {
      let payload
      if (replyChannel === 'text') {
        payload = { channel: 'text', client_ids: [sel], to_phone: toPhone || undefined, body: reply.body.trim(), media: replyMedia.map(m => m.url) }
      } else {
        const subject = reply.subject.trim() || 'Re: your message'
        const html = reply.body.split(/\n{2,}/).map(p => `<div>${p.replace(/\n/g, '<br>')}</div>`).join('<div><br></div>')
        payload = { channel: 'email', client_ids: [sel], subject, body: html, attachments: attachPayload(replyFiles) }
      }
      const r = await authFetch('/api/inbox/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      const d = await r.json()
      if (d.error || !(d.sent > 0)) { notify(d.error || 'Send failed: ' + ((d.results || [])[0]?.error || 'unknown')); return }
      // clear the draft, refresh the thread + list
      await authFetch(`/api/inbox/thread/${sel}/draft`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ subject: '', body: '' }) }).catch(() => {})
      setReply({ subject: '', body: '' }); setReplyMedia([]); setReplyFiles([])
      authFetch(`/api/inbox/thread/${sel}`).then(x => x.json()).then(d => { if (Array.isArray(d)) setThread(d) }).catch(() => {})
      load()
    } catch (e) { notify(e.message) }
    finally { setSending(false) }
  }
  // persist the editor as a draft so it survives leaving/returning to the thread
  useEffect(() => {
    if (!sel) return
    const t = setTimeout(() => { authFetch(`/api/inbox/thread/${sel}/draft`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(reply) }).catch(() => {}) }, 900)
    return () => clearTimeout(t)
  }, [reply, sel])

  const toggleChannel = (k) => setChannels(cs => cs.includes(k) ? cs.filter(x => x !== k) : [...cs, k])
  const selConvo = convos && convos.find(c => c.client_id === sel)

  return (
    <div className="page inbox-page" style={{ paddingBottom: 0 }}>
      <div className="page-header">
        <div><h1>Inbox</h1></div>
        <button className="btn btn-primary" onClick={() => setCompose(true)}>✎ New Message</button>
      </div>

      <LoadProblem error={loadError} what="the inbox" stale={!!(convos && convos.length)} onRetry={() => load()} />
      <div className={'inbox-panes' + (hasSelection ? ' has-selection' : '')} style={{ display: 'flex', gap: 0, border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden', height: 'calc(100dvh - 168px)', minHeight: 460 }}>
        {/* left: folders + filters */}
        <aside className="inbox-folders" style={{ width: 210, borderRight: '1px solid var(--border)', background: 'var(--bg-secondary)', padding: 14, flexShrink: 0 }}>
          <div style={{ fontSize: 14.5, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--text-muted)', fontWeight: 700, marginBottom: 8 }}>My Inbox</div>
          {FOLDERS.map(f => (
            <button key={f.key} onClick={() => { setFolder(f.key); setSel(null) }} style={folderBtn(folder === f.key)}>
              <span>{f.label}</span>
              {f.key === 'inbox' && totalUnread > 0 && <span style={badge}>{totalUnread}</span>}
            </button>
          ))}
          <div style={{ borderTop: '1px solid var(--border)', margin: '14px 0 10px' }} />
          <div style={{ fontSize: 14.5, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--text-muted)', fontWeight: 700, marginBottom: 8 }}>Channels</div>
          {CHANNELS.map(c => (
            <label key={c.key} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 8, padding: '5px 0', cursor: 'pointer', fontSize: 15.5, fontWeight: 400 }}>
              <input type="checkbox" checked={channels.includes(c.key)} onChange={() => toggleChannel(c.key)} />
              <span style={{ color: c.color, fontVariantEmoji: 'text' }}>{c.icon}</span> {c.label}
              {(counts.by_channel?.[c.key] || 0) > 0 && <span style={{ ...badge, marginLeft: 'auto' }}>{counts.by_channel[c.key]}</span>}
            </label>
          ))}
          <div style={{ borderTop: '1px solid var(--border)', margin: '14px 0 10px' }} />
          <div style={{ fontSize: 14.5, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--text-muted)', fontWeight: 700, marginBottom: 8 }}>Assigned</div>
          {[['all', 'All'], ['mine', 'Mine'], ['unassigned', 'Unassigned']].map(([k, l]) => (
            <button key={k} onClick={() => setAssignFilter(k)} style={folderBtn(assignFilter === k)}>{l}</button>
          ))}
          <div style={{ marginTop: 10, fontSize: 14.5, color: 'var(--text-muted)' }}>I am</div>
          <select value={myAgent} onChange={e => chooseAgent(e.target.value)} style={{ width: '100%', marginTop: 4, padding: '6px 8px', fontSize: 14.5, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-primary)', color: 'var(--text-primary)' }}>
            <option value="">(choose)</option>
            {agents.map(a => <option key={a} value={a}>{a}</option>)}
          </select>
        </aside>

        {/* middle: conversation list */}
        <div className="inbox-list" style={{ width: 380, borderRight: '1px solid var(--border)', display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
          <div style={{ padding: 10, borderBottom: '1px solid var(--border)', display: 'flex', gap: 8, alignItems: 'center' }}>
            <div style={{ display: 'flex', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
              <button onClick={() => setUnreadOnly(false)} style={toggleBtn(!unreadOnly)}>All</button>
              <button onClick={() => setUnreadOnly(true)} style={toggleBtn(unreadOnly)}>Unread</button>
            </div>
            <input value={q} onChange={e => setQ(e.target.value)} placeholder={deep ? 'Search every message for a word…' : 'Search name, address, MLS #…'} style={{ flex: 1, padding: '7px 9px', border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: 15.5 }} />
            <button className={`btn btn-sm ${deep ? 'btn-primary' : 'btn-secondary'}`} onClick={() => setDeep(v => !v)}
              title="Search the full text of every message ever sent or received, both directions, every channel">
              {deep ? '🔎 All messages' : '🔎 All messages'}
            </button>
          </div>
          {/* Prospecting filter: a second dimension on top of All/Unread — Cancelled/Expired
              and FSBO conversations stay in the ONE unified inbox, this just isolates them. */}
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '6px 10px', borderBottom: '1px solid var(--border)', overflowX: 'auto' }}>
            {(() => {
              const chip = (active, color) => ({ flex: '0 0 auto', padding: '3px 10px', borderRadius: 14, border: '1px solid ' + (active ? (color || 'var(--primary, #2563eb)') : 'var(--border)'), fontSize: 14.5, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap', background: active ? (color || 'var(--primary, #2563eb)') : 'var(--bg-secondary)', color: active ? '#fff' : 'var(--text-primary)' })
              return (<>
                <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '.04em', flex: '0 0 auto' }}>Prospecting</span>
                <button onClick={() => setProspect('')} style={chip(!prospect)}>All</button>
                <button onClick={() => setProspect('cx')} style={chip(prospect === 'cx', '#d97706')}>Cancelled/Expired{prospectCounts.cx ? ` ${prospectCounts.cx}` : ''}</button>
                <button onClick={() => setProspect('fsbo')} style={chip(prospect === 'fsbo', '#059669')}>FSBO{prospectCounts.fsbo ? ` ${prospectCounts.fsbo}` : ''}</button>
              </>)
            })()}
          </div>
          {/* Mobile: channel selector (the desktop folder sidebar is hidden on mobile). Tap one to
              view Texts / Calls / Emails / Voicemails separately, or All. */}
          {isMobile && (
            <div style={{ display: 'flex', gap: 6, padding: '8px 10px', borderBottom: '1px solid var(--border)', overflowX: 'auto' }}>
              {(() => {
                const chip = (active) => ({ flex: '0 0 auto', padding: '6px 12px', borderRadius: 16, border: '1px solid var(--border)', fontSize: 14.5, fontWeight: 600, cursor: 'pointer', whiteSpace: 'nowrap', background: active ? 'var(--primary, #2563eb)' : 'var(--bg-secondary)', color: active ? '#fff' : 'var(--text-primary)' })
                const same = (a) => a.length === channels.length && a.every(x => channels.includes(x))
                // Calls = calls + voicemails combined into one filter.
                const opts = [['All', ['email', 'text', 'call', 'voicemail']], ['✉ Emails', ['email']], ['💬 Texts', ['text']], ['☎ Calls', ['call', 'voicemail']]]
                return opts.map(([label, keys]) => (
                  <button key={label} onClick={() => setChannels(keys)} style={chip(same(keys))}><span style={{ fontVariantEmoji: 'text' }}>{label}</span></button>
                ))
              })()}
            </div>
          )}
          <div className="inbox-list-scroll" style={{ flex: 1, minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}>
            {convos === null ? (
              Array.from({ length: 7 }).map((_, i) => (
                <div key={i} style={{ display: 'flex', gap: 10, alignItems: 'center', padding: '12px 14px', borderBottom: '1px solid var(--border)' }}>
                  <span className="skeleton" style={{ width: 36, height: 36, borderRadius: '50%', flexShrink: 0 }} />
                  <span style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 6 }}>
                    <span className="skeleton" style={{ width: `${45 + (i % 3) * 15}%`, height: 12 }} />
                    <span className="skeleton" style={{ width: '70%', height: 10 }} />
                  </span>
                </div>
              ))
            )
              : convos.length === 0 ? (
                <div style={{ padding: 28, textAlign: 'center', color: 'var(--text-muted)' }}>
                  <div style={{ fontSize: 33 }}>📭</div>
                  <div style={{ fontWeight: 600, marginTop: 8, color: 'var(--text-primary)' }}>
                    {prospect === 'cx' ? (unreadOnly ? 'No unread Cancelled/Expired conversations' : 'No Cancelled/Expired conversations')
                      : prospect === 'fsbo' ? (unreadOnly ? 'No unread FSBO conversations' : 'No FSBO conversations')
                      : unreadOnly ? 'No unread messages' : 'No messages yet'}
                  </div>
                  <div style={{ fontSize: 15.5, marginTop: 6 }}>Incoming client texts, calls, and emails will show up here once texting is connected. Only messages from a matched client appear.</div>
                </div>
              ) : deep ? (
                <DeepResults rows={deepRows} busy={deepBusy} info={deepInfo} term={q.trim()}
                  onOpen={r => { if (r.client_id) openConvo({ client_id: r.client_id, contact_name: r.contact_name }) }} />
              ) : convos.map(c => {
                const m = chMeta(c.last?.channel)
                const isSelected = c.unknown ? unknownSel?.key === c.thread_key : sel === c.client_id
                return (
                  <div key={c.client_id || c.thread_key || c.last?.id} onClick={() => openConvo(c)}
                    style={{ display: 'flex', gap: 10, padding: '12px 14px', borderBottom: '1px solid var(--border)', cursor: 'pointer', background: isSelected ? 'var(--bg-secondary)' : 'transparent' }}>
                    <div style={{ width: 8, display: 'flex', alignItems: 'flex-start', paddingTop: 5 }}>
                      {c.unread_count > 0 && <span style={{ width: 8, height: 8, borderRadius: '50%', background: '#2563eb', display: 'inline-block' }} />}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontWeight: c.unread_count ? 700 : 600, fontSize: 15.5 }}>{c.contact_name}</span>
                        {c.unknown && <span style={{ fontSize: 14.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em', color: '#fff', background: '#f59e0b', padding: '1px 6px', borderRadius: 4 }}>Unknown</span>}
                        {c.assigned_to && <span title={`Assigned to ${c.assigned_to}`} style={{ fontSize: 14.5, fontWeight: 700, color: '#0369a1', background: 'rgba(3,105,161,.12)', padding: '1px 6px', borderRadius: 4 }}>{c.assigned_to}</span>}
                        {c.msg_count > 1 && <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>{c.msg_count}</span>}
                        {c.ai_intent && c.ai_intent !== 'No Response Needed' && <span style={intentBadgeStyle(c.ai_intent)}>{c.ai_intent}</span>}
                        <span style={{ marginLeft: 'auto', fontSize: 14.5, color: 'var(--text-muted)' }}>{fmtDate(c.last?.occurred_at)}</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}>
                        <span title={m.label} style={{ color: m.color, fontSize: 14.5, fontVariantEmoji: 'text' }}>{m.icon}</span>
                        <span style={{ fontSize: 15.5, fontWeight: c.unread_count ? 600 : 400, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{c.last?.subject || c.last?.preview || '(no subject)'}</span>
                        {c.last?.has_attachment ? <span style={{ marginLeft: 'auto' }}>📎</span> : null}
                      </div>
                      {c.last?.subject && <div style={{ fontSize: 14.5, color: 'var(--text-muted)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', marginTop: 2 }}>{c.last?.preview}</div>}
                      {/* Prospecting context: which property this conversation is about, without
                          opening the profile. Cancelled/Expired: status + address + MLS # (omitted
                          when unknown). FSBO: status + DOM + address. */}
                      {c.prospect && (
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 3, minWidth: 0 }}>
                          <span style={{ flex: '0 0 auto', fontSize: 11.5, fontWeight: 800, letterSpacing: '.03em', padding: '1px 7px', borderRadius: 4, textTransform: 'uppercase', color: '#fff', background: c.prospect.kind === 'fsbo' ? '#059669' : '#d97706' }}>
                            {c.prospect.kind === 'fsbo' ? `FSBO · ${c.prospect.label}${c.prospect.fsbo_dom != null ? ` · DOM ${c.prospect.fsbo_dom}` : ''}` : c.prospect.label}
                          </span>
                          {c.prospect.price ? <span style={{ flex: '0 0 auto', fontSize: 14.5, fontWeight: 700, color: 'var(--text-primary)' }}>${Number(c.prospect.price).toLocaleString()}</span> : null}
                          {c.prospect.address && <span style={{ fontSize: 14.5, color: 'var(--text-secondary)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>{c.prospect.address}</span>}
                          {c.prospect.mls_number && <span style={{ flex: '0 0 auto', fontSize: 12.5, color: 'var(--text-muted)' }}>MLS #{c.prospect.mls_number}</span>}
                        </div>
                      )}
                    </div>
                  </div>
                )
              })}
          </div>
        </div>

        {/* right: reading pane */}
        <div className="inbox-reading" style={{ flex: 1, minWidth: 0, overflowX: 'hidden', display: 'flex', flexDirection: 'column' }}>
          {groupSel ? (
            <GroupPane sel={groupSel} onClose={() => setGroupSel(null)} />
          ) : unknownSel ? (
            <UnknownPane sel={unknownSel} onClose={() => setUnknownSel(null)}
              onLinked={(cid) => { setUnknownSel(null); load(); if (cid) openThread(cid) }} />
          ) : !sel ? (
            <div style={{ margin: 'auto', textAlign: 'center', color: 'var(--text-muted)', padding: 30 }}>
              <div style={{ fontSize: 37.5 }}>💬</div>
              <div style={{ marginTop: 8 }}>Select a conversation to read it.</div>
            </div>
          ) : (
            <>
              {/* Mobile-only back bar: return to the conversation list (device Back also works). */}
              <button className="inbox-mobile-back" onClick={backToList}
                style={{ display: 'none', alignItems: 'center', gap: 6, width: '100%', padding: '11px 14px', border: 'none', borderBottom: '1px solid var(--border)', background: 'var(--bg-secondary)', color: 'var(--primary, #2563eb)', fontWeight: 700, fontSize: 15.5, cursor: 'pointer', textAlign: 'left' }}>
                ← Inbox
              </button>
              <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <div style={{ fontWeight: 700, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: '0 1 auto' }}>{selConvo?.contact_name || 'Conversation'}</div>
                <a href={'/clients/' + sel} className="btn btn-sm btn-secondary" style={{ textDecoration: 'none' }} title="Open the full-screen profile (right-click or Ctrl/Cmd-click to open in a new tab)" onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button === 1) return; e.preventDefault(); navigate('/clients/' + sel) }}>◉ View profile</a>
                {/* The lead's actual Sierra status (John, 2026-09-24). Same colours as the
                    Clients tabs, so Watch / Junk / Prime read identically in both places.
                    Sits before the listing pill: who they are, then what they're listing. */}
                {(() => {
                  const c = selLead
                  if (!c || Number(c.id) !== Number(sel) || !c.status) return null
                  const color = statusColor(c.status)
                  return (
                    <span title={`Lead status: ${formatStatus(c.status)}`}
                      style={{ fontSize: 14.5, fontWeight: 800, letterSpacing: '.04em', padding: '3px 10px', borderRadius: 999, background: color + '1f', color, border: `1px solid ${color}40`, whiteSpace: 'nowrap', textTransform: 'uppercase' }}>
                      {formatStatus(c.status)}
                    </span>
                  )
                })()}
                {(() => {
                  // Seller-context pill: what kind of listing lead is texting us —
                  // Cancelled / Expired / Withdrawn (MLS status), or FSBO + its
                  // current status. Former FSBOs (history kept, off the file) show
                  // FSBO Off Market so the context never disappears mid-conversation.
                  const c = selLead
                  if (!c || Number(c.id) !== Number(sel)) return null
                  let label = null, color = null
                  if (c.fsbo_status) { label = `FSBO ${c.fsbo_status}`; color = c.fsbo_status === 'Available' ? '#059669' : '#d97706' }
                  else if (c.fsbo_listings && c.fsbo_listings !== '[]') { label = 'FSBO Off Market'; color = '#d97706' }
                  else if (c.mls_status && !/sold/i.test(c.mls_status)) { label = c.mls_status; color = /cancel/i.test(c.mls_status) ? '#d97706' : '#dc2626' }
                  else if (c.mls_status) { label = c.mls_status; color = '#059669' }
                  if (!label) return null
                  // Compact property context next to the pill: address, MLS # (only when known),
                  // and Off Market date / DOM. Clicking it opens the profile — no separate listing UI.
                  const isFsbo = !!(c.fsbo_status || (c.fsbo_listings && c.fsbo_listings !== '[]'))
                  const bits = []
                  if (c.address) bits.push(c.address)
                  const price = Number(isFsbo ? c.fsbo_price : c.mls_list_price) || null
                  if (price) bits.push('$' + price.toLocaleString())
                  if (!isFsbo && c.mls_number) bits.push(`MLS #${c.mls_number}`)
                  if (!isFsbo && c.off_market_date) bits.push(`Off Market: ${String(c.off_market_date).slice(0, 10)}`)
                  if (isFsbo && c.fsbo_dom != null && c.fsbo_dom !== '') bits.push(`DOM ${c.fsbo_dom}`)
                  return (<>
                    <span title="Listing context from the master files" style={{ fontSize: 14.5, fontWeight: 800, letterSpacing: '.04em', padding: '3px 10px', borderRadius: 999, background: color + '1f', color, whiteSpace: 'nowrap', textTransform: 'uppercase' }}>{label}</span>
                    {bits.length > 0 && (
                      <span onClick={() => navigate('/clients/' + sel)} title="Open the lead profile"
                        style={{ fontSize: 14.5, color: 'var(--text-secondary)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer', flex: '0 1 auto' }}>
                        {bits.join(' · ')}
                      </span>
                    )}
                  </>)
                })()}
                <select value={selConvo?.assigned_to || ''} onChange={e => assignThread(sel, e.target.value)} title="Assign this conversation"
                  style={{ marginLeft: 'auto', padding: '5px 8px', fontSize: 14.5, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)' }}>
                  <option value="">Unassigned</option>
                  {agents.map(a => <option key={a} value={a}>{a}</option>)}
                </select>
                <button className="btn btn-sm btn-secondary" onClick={() => closeThread(sel)}>Close</button>
              </div>
              <div ref={threadBoxRef} style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', minWidth: 0, padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
                {hiddenEmails > 0 && (
                  <a href={'/clients/' + sel} onClick={(e) => { if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button === 1) return; e.preventDefault(); navigate('/clients/' + sel) }}
                    style={{ alignSelf: 'center', fontSize: 14.5, color: 'var(--text-muted)', textDecoration: 'none', border: '1px dashed var(--border)', borderRadius: 999, padding: '4px 14px' }}>
                    {hiddenEmails} earlier email{hiddenEmails === 1 ? '' : 's'} — view on the lead profile →
                  </a>
                )}
                {shownThread.length === 0 ? <div style={{ color: 'var(--text-muted)' }}>No messages.</div> : shownThread.map((m, idx) => {
                  const meta = chMeta(m.channel)
                  const out = m.direction === 'outgoing'
                  const total = shownThread.length
                  // Text/call/voicemail threads read like a chat, so show EVERY message in full
                  // by default (no click-to-expand). Emails keep the Gmail-style collapse (only
                  // the latest + any unread incoming expanded) since they can be long. Toggle still works.
                  const expanded = (m.id in openMsgs) ? openMsgs[m.id]
                    : (m.channel === 'email' ? (idx === total - 1 || (m.status === 'unread' && m.direction === 'incoming')) : true)
                  const toggle = () => setOpenMsgs(o => ({ ...o, [m.id]: !expanded }))
                  if (!expanded) {
                    return (
                      <div key={m.id} onClick={toggle} title="Click to expand" style={{ border: '1px solid var(--border)', borderRadius: 10, padding: '9px 12px', cursor: 'pointer', background: 'var(--bg-secondary)', display: 'flex', gap: 8, alignItems: 'baseline' }}>
                        <span style={{ fontWeight: 600, fontSize: 15.5, whiteSpace: 'nowrap', color: 'var(--text-primary)' }}>{out ? 'You' : (m.contact_name || 'Them')}</span>
                        <span style={{ fontSize: 15.5, color: 'var(--text-secondary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }}>{m.subject ? m.subject + ' — ' : ''}{m.preview || ''}</span>
                        <span style={{ fontSize: 14.5, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{fmtDate(m.occurred_at)}</span>
                      </div>
                    )
                  }
                  // Emails: render the HTML in a sandboxed frame (like a real mail client).
                  if (m.channel === 'email') {
                    // Inbound replies show ONLY the new message — the quoted history is
                    // stripped (each earlier email is its own item in the thread/profile).
                    const html = m.direction === 'incoming' ? stripQuotedDisplay(m.body || '') : (m.body || '')
                    const isHtml = /<[a-z!][\s\S]*>/i.test(html)
                    // Force the email to fit the frame width — many marketing/listing
                    // emails (e.g. Sierra) use a fixed ~600px table that would otherwise
                    // overflow the reading pane on smaller windows and create a
                    // horizontal scrollbar. This caps everything to the frame width.
                    const frameHtml = isHtml ? EMAIL_FIT_CSS + html : html
                    return (
                      // flexShrink 0: with overflow hidden this card could be squeezed to a
                      // thin line under a long text history (John, 2026-12-07).
                      <div key={m.id} style={{ border: '1px solid var(--border)', borderRadius: 10, overflow: 'hidden', flexShrink: 0 }}>
                        <div onClick={total > 1 ? toggle : undefined} title={total > 1 ? 'Click to collapse' : undefined} style={{ padding: '8px 12px', background: 'var(--bg-secondary)', borderBottom: '1px solid var(--border)', fontSize: 14.5, color: 'var(--text-muted)', cursor: total > 1 ? 'pointer' : 'default' }}>
                          <span style={{ color: meta.color, fontVariantEmoji: 'text' }}>{meta.icon}</span> {out ? `You → ${m.contact_name}` : `${m.contact_name} → You`} · {fmtDate(m.occurred_at)}
                          {m.subject && <span style={{ fontWeight: 700, color: 'var(--text-primary)', marginLeft: 8 }}>{m.subject}</span>}
                          {/* What rode along with it. The filenames are on the row; the file
                              itself was never stored, so this names it rather than linking it. */}
                          {m.has_attachment ? (
                            <span style={{ marginLeft: 8, color: 'var(--text-secondary)' }}>📎 {attachmentLabel(m)}</span>
                          ) : null}
                        </div>
                        {isHtml
                          ? <iframe title={`email-${m.id}`} srcDoc={frameHtml} sandbox="allow-same-origin" onLoad={autoSizeFrame} style={{ width: '100%', maxWidth: '100%', border: 0, background: '#fff', minHeight: 220, display: 'block' }} />
                          : <div style={{ padding: 14, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 15.5, background: '#fff', color: '#0f172a' }}>{html || m.preview}</div>}
                      </div>
                    )
                  }
                  // Texts / calls / voicemails: chat bubble.
                  const dstat = deliveryText(m)
                  const isVoicemail = m.channel === 'voicemail'
                  const isCall = m.channel === 'call'
                  const isText = m.channel === 'text'
                  const missed = isCall && String(m.delivery_status || '').toLowerCase() === 'missed'
                  const mediaList = (() => { try { return JSON.parse(m.media_url || '[]') } catch { return [] } })()
                  const textBody = m.body || m.preview
                  const link0 = isText ? firstUrl(textBody) : null
                  return (
                    <div key={m.id} style={{ alignSelf: out ? 'flex-end' : 'flex-start', maxWidth: '80%' }}>
                      <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 3, textAlign: out ? 'right' : 'left' }}>
                        <span style={{ color: meta.color, fontVariantEmoji: 'text' }}>{meta.icon}</span> {meta.label.replace(/s$/, '')} · {out ? (m.sent_by_type === 'ai' ? 'HUB AI' : 'You') : m.contact_name} · {fmtDate(m.occurred_at)}
                        {m.sent_by_type === 'ai' && <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: '#fff', background: '#2563eb', padding: '1px 5px', borderRadius: 3, letterSpacing: '.03em' }}>AI</span>}
                        {m.duration_sec ? ` · ${fmtDur(m.duration_sec)}` : ''}
                        {/* which number it came from, beside the name and the time */}
                        <Endpoints m={m} /><DeliveryStatus m={m} />
                      </div>
                      <div style={{ padding: '10px 13px', borderRadius: 12, background: missed ? 'rgba(239,68,68,.12)' : out ? '#2563eb' : 'var(--bg-secondary)', color: out && !missed ? '#fff' : 'var(--text-primary)', border: (out && !missed) ? 'none' : '1px solid var(--border)' }}>
                        {isCall || isVoicemail
                          ? <div style={{ fontSize: 15.5, fontWeight: missed ? 700 : 500, color: missed ? '#ef4444' : undefined }}>{missed ? '⚠ Missed call' : (m.preview || (isVoicemail ? 'Voicemail' : 'Call'))}</div>
                          : (textBody ? <div style={{ fontSize: 15.5, whiteSpace: 'pre-wrap' }}><LinkifiedText text={textBody} light={out && !missed} /></div> : null)}
                        {/* Inline MMS photos and video (streamed through the auth'd media proxy) */}
                        <Attachments m={m} list={mediaList} />
                        {isVoicemail && m.recording_url && <audio controls src={recUrl(m.id)} style={{ marginTop: 8, width: 240, maxWidth: '100%' }} />}
                        {isVoicemail && m.transcript && <div style={{ fontSize: 14.5, marginTop: 6, fontStyle: 'italic', opacity: .9 }}>“{m.transcript}”</div>}
                        {isCall && m.recording_url && <audio controls src={recUrl(m.id)} style={{ marginTop: 8, width: 240, maxWidth: '100%' }} />}
                        {m.call_summary && (
        <details style={{ fontSize: 14.5, marginTop: 6, border: '1px solid var(--border)', borderRadius: 8, padding: '6px 10px', background: 'var(--bg-secondary)' }}>
          <summary style={{ cursor: 'pointer', fontWeight: 700 }}>📋 AI Call Summary</summary>
          <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 14.5, lineHeight: 1.5, margin: '6px 0 0', maxHeight: 320, overflowY: 'auto' }}>{m.call_summary}</pre>
        </details>
      )}
                        {m.call_summary && m.transcript && (
        <details style={{ fontSize: 14.5, marginTop: 6, border: '1px solid var(--border)', borderRadius: 8, padding: '6px 10px', background: 'var(--bg-secondary)' }}>
          <summary style={{ cursor: 'pointer', fontWeight: 700 }}>💬 Transcript</summary>
          <pre style={{ whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: 14.5, lineHeight: 1.5, margin: '6px 0 0', maxHeight: 320, overflowY: 'auto' }}>{m.transcript}</pre>
        </details>
      )}

                      </div>
                      {link0 && <LinkPreview url={link0} />}
                      {dstat && <div style={{ fontSize: 14.5, color: dstat.c, textAlign: 'right', marginTop: 2 }}>{dstat.t}</div>}
                      {/* Tracked email engagement chips (SendGrid events) — subtle, opens are a soft signal */}
                      {m.channel === 'email' && out && m.eng && (
                        <div style={{ display: 'flex', gap: 5, justifyContent: 'flex-end', marginTop: 3, flexWrap: 'wrap' }}>
                          {['bounce', 'dropped', 'spamreport'].includes(m.eng.status)
                            ? <span style={{ fontSize: 14.5, fontWeight: 700, color: '#ef4444' }}>⚠ {m.eng.status}</span>
                            : (m.eng.delivered_at || m.eng.status === 'delivered') && <span style={{ fontSize: 14.5, fontWeight: 700, color: '#059669' }}>Delivered</span>}
                          {m.eng.opens > 0 && <span style={{ fontSize: 14.5, fontWeight: 700, color: '#2563eb' }}>Opened {m.eng.opens}×</span>}
                          {m.eng.clicks > 0 && <span style={{ fontSize: 14.5, fontWeight: 700, color: '#7c3aed' }}>Clicked {m.eng.clicks}×</span>}
                        </div>
                      )}
                      {(isCall || isVoicemail) && <CallDispo m={m} onSaved={() => openThread(sel)} />}
                    </div>
                  )
                })}
              </div>
              {/* ===== Reply + AI Suggested Response (minimized by default to keep the email view large) ===== */}
              {!replyOpen ? (
                <div style={{ borderTop: '1px solid var(--border)', padding: '10px 12px', display: 'flex', alignItems: 'center', gap: 10, background: 'var(--bg-primary)' }}>
                  <button className="btn btn-primary btn-sm" onClick={() => setReplyOpen(true)}>✍ Reply</button>
                  {ai && ai.intent && <span style={intentBadgeStyle(ai.intent)}>{ai.intent}</span>}
                  {ai && ai.summary && <span style={{ fontSize: 14.5, color: 'var(--text-secondary)', fontStyle: 'italic', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }}>{ai.summary}</span>}
                  {aiBusy === 'suggest' && <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Reading…</span>}
                </div>
              ) : (
                <div style={{ borderTop: '1px solid var(--border)', padding: 12, display: 'flex', flexDirection: 'column', gap: 8, background: 'var(--bg-primary)' }}>
                  {!aiOpen ? (
                    /* Collapsed by default: one button to pull in the AI-suggested text. */
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <button className="btn btn-sm" disabled={!!aiBusy} onClick={openSuggestion} title="Show the AI-suggested reply and drop it into the box">{aiBusy === 'suggest' ? '✨ Thinking…' : `✨ Suggested ${replyChannel === 'text' ? 'text' : 'reply'}`}</button>
                      {ai && ai.intent && <span style={intentBadgeStyle(ai.intent)}>{ai.intent}</span>}
                      {ai && ai.summary && <span style={{ fontSize: 14.5, color: 'var(--text-secondary)', fontStyle: 'italic', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 0 }}>{ai.summary}</span>}
                      <button className="btn btn-sm btn-secondary" style={{ marginLeft: 'auto' }} onClick={() => setReplyOpen(false)} title="Minimize the reply box">▾ Minimize</button>
                    </div>
                  ) : (
                    <>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 14.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.05em', color: '#a78bfa' }}>🤖 {replyChannel === 'text' ? 'Suggested Text' : 'Suggested Response'}</span>
                        {ai && ai.intent && <span style={intentBadgeStyle(ai.intent)}>{ai.intent}</span>}
                        {ai && ai.stale && <span style={{ fontSize: 14.5, color: 'var(--warning, #f59e0b)' }}>● new email since last suggestion</span>}
                        <button className="btn btn-sm" style={{ marginLeft: 'auto' }} disabled={!!aiBusy} onClick={() => generateSuggestion(sel, true)}>{aiBusy === 'suggest' ? '…' : '↻ Regenerate'}</button>
                        <button className="btn btn-sm btn-secondary" onClick={() => setAiOpen(false)} title="Hide the suggestion">▾ Hide</button>
                      </div>
                      {/* Follow-up angle picker: choose WHAT the suggestion anchors on instead of letting
                          the AI guess. Every angle stays natural and zero-pressure by doctrine. */}
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                        <span style={{ fontSize: 14.5, fontWeight: 700, letterSpacing: '.04em', color: 'var(--text-muted)' }}>ANGLE</span>
                        {[['', 'Auto'], ['conversation', '💬 Continue conversation'], ['activity', '🌐 Website activity'], ['checkin', '👋 Soft check-in']].map(([k, l]) => (
                          <button key={k || 'auto'} className="btn btn-sm" disabled={!!aiBusy}
                            style={aiApproach === k ? { background: '#7c3aed', color: '#fff', borderColor: '#7c3aed' } : {}}
                            title={k === 'conversation' ? 'Pick up naturally from what they last said or left open' : k === 'activity' ? 'Anchor on what they recently viewed on the website' : k === 'checkin' ? 'Warm, no-ask presence message: we are here when you are ready' : 'Let the AI pick the best angle'}
                            onClick={() => { setAiApproach(k); generateSuggestion(sel, true, k) }}>{l}</button>
                        ))}
                      </div>
                      {ai && ai.ai_available === false && <div style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>AI is not configured on the server.</div>}
                      {ai && ai.error && <div style={{ fontSize: 14.5, color: 'var(--danger)' }}>{ai.error}</div>}
                      {ai && ai.summary && <div style={{ fontSize: 14.5, color: 'var(--text-secondary)', fontStyle: 'italic', borderLeft: '2px solid rgba(124,58,237,0.4)', paddingLeft: 8 }}>{ai.summary}</div>}
                      {aiBusy === 'suggest' && !(ai && ai.summary) && <div style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Reading the conversation…</div>}
                    </>
                  )}

                  {/* Template + photo toolbar */}
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <TemplatePicker templates={replyTemplates} onPick={t => insertTemplate(t.id)} />
                    {replyChannel === 'text' && <>
                      <input ref={fileRef} type="file" accept={MMS_ACCEPT} multiple style={{ display: 'none' }} onChange={e => uploadPhoto(e.target.files)} />
                      <button className="btn btn-sm btn-secondary" disabled={uploadingPhoto || replyMedia.length >= MMS_MAX_FILES} onClick={() => fileRef.current?.click()} title="Pick several at once. Up to 10, 5 MB in total.">{uploadingPhoto ? 'Uploading…' : '📎 Attach photos / video'}</button>
                      {/* Inserts the full URL AND attaches the branded card image as MMS. iPhones only
                          auto-load link previews from saved contacts, but MMS media always displays. */}
                      <button className="btn btn-sm btn-secondary" title="Insert the website link + branded preview image (the image always shows, even when their phone won't auto-load link previews)"
                        onClick={() => {
                          setReply(v => ({ ...v, body: (v.body && v.body.trim() ? v.body.replace(/\s+$/, '') + '\n' : '') + 'https://mattsmithteam.com/' }))
                          const cardUrl = window.location.origin + '/website-card.jpg'
                          setReplyMedia(list => list.some(m => m.url === cardUrl) ? list : [...list, { url: cardUrl, type: 'image/jpeg' }])
                        }}>🌐 Insert website</button>
                    </>}
                    {replyChannel === 'email' && <>
                      <input ref={emailFileRef} type="file" accept={EMAIL_ACCEPT} multiple style={{ display: 'none' }}
                        onChange={async e => { const got = await readEmailAttachments(e.target.files, replyFiles); if (got.length) setReplyFiles(f => [...f, ...got]); e.target.value = '' }} />
                      <button className="btn btn-sm btn-secondary" disabled={replyFiles.length >= EMAIL_MAX_FILES}
                        onClick={() => emailFileRef.current?.click()}
                        title="Attach a PDF or document. Up to 5 files, 10 MB in total.">📎 Attach file</button>
                    </>}
                  </div>
                  {replyFiles.length > 0 && (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      {replyFiles.map((f, i) => (
                        <FileChip key={i} item={f} onRemove={() => setReplyFiles(list => list.filter((_, j) => j !== i))} />
                      ))}
                      <span style={{ fontSize: 14, color: 'var(--text-muted)' }}>
                        {replyFiles.length}/{EMAIL_MAX_FILES} · {mb(replyFiles.reduce((n, f) => n + (f.bytes || 0), 0))} of 10 MB
                      </span>
                    </div>
                  )}
                  {replyMedia.length > 0 && (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      {replyMedia.map((mm, i) => (
                        <MediaChip key={i} item={mm} onRemove={() => setReplyMedia(list => list.filter((_, j) => j !== i))} />
                      ))}
                      <span style={{ fontSize: 14, color: 'var(--text-muted)' }}>
                        {replyMedia.length}/{MMS_MAX_FILES}
                        {replyMedia.some(m => m.bytes) ? ` · ${mb(replyMedia.reduce((n, m) => n + (m.bytes || 0), 0))} of 5 MB` : ''}
                      </span>
                    </div>
                  )}

                  {replyChannel === 'email' && <input value={reply.subject} onChange={e => setReply(v => ({ ...v, subject: e.target.value }))} placeholder="Subject" style={{ padding: '7px 9px', fontSize: 15.5, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-primary)' }} />}
                  <textarea value={reply.body} onChange={e => setReply(v => ({ ...v, body: e.target.value }))} rows={replyChannel === 'text' ? 3 : 5} placeholder={replyChannel === 'text' ? 'Write your text…' : 'Write your reply…'} style={{ padding: '8px 10px', fontSize: 15.5, lineHeight: 1.5, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-primary)', resize: 'vertical' }} />

                  {aiOpen && (
                    <div style={{ display: 'flex', gap: 6 }}>
                      <input value={aiCtx} onChange={e => setAiCtx(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && aiCtx.trim() && !aiBusy) adjustReply(null, aiCtx.trim()) }} placeholder="Add context for the AI (e.g. tell them we can meet Saturday)…" style={{ flex: 1, minWidth: 0, padding: '7px 9px', fontSize: 14.5, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-primary)' }} />
                      <button className="btn btn-sm" disabled={!!aiBusy || !aiCtx.trim()} onClick={() => adjustReply(null, aiCtx.trim())}>{aiBusy === 'context' ? '…' : 'Apply'}</button>
                    </div>
                  )}

                  {schedOpen && replyChannel === 'text' && (
                    <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Send at:</span>
                      <input type="datetime-local" value={sendAt} onChange={e => setSendAt(e.target.value)} style={{ padding: '6px 8px', fontSize: 14.5, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-primary)' }} />
                      <button className="btn btn-primary btn-sm" disabled={sending || !sendAt || (!reply.body.trim() && !replyMedia.length)} onClick={scheduleReply}>{sending ? '…' : 'Schedule send'}</button>
                      <button className="btn btn-sm" onClick={() => setSchedOpen(false)}>Cancel</button>
                    </div>
                  )}
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                    {aiOpen && ai && ai.suggestion && <button className="btn btn-sm" disabled={!!aiBusy} onClick={useSuggested}>Use suggested</button>}
                    {aiOpen && [['shorter', 'Shorter'], ['casual', 'More casual'], ['direct', 'More direct'], ['warmer', 'Warmer']].map(([k, l]) => (
                      <button key={k} className="btn btn-sm" disabled={!!aiBusy || !reply.body.trim()} onClick={() => adjustReply(k)}>{aiBusy === k ? '…' : l}</button>
                    ))}
                    <button className="btn btn-sm" disabled={!reply.body.trim() && !replyMedia.length} onClick={clearDraft}>Clear</button>
                    {replyChannel === 'text' && !schedOpen && <button className="btn btn-sm" disabled={!reply.body.trim() && !replyMedia.length} onClick={() => setSchedOpen(true)} title="Schedule for later">🕑 Schedule</button>}
                    {replyChannel === 'text' && selNums.length > 1 && (
                      <select value={toPhone || selNums[0]} onChange={e => setToPhone(e.target.value)} title="Which of this lead's numbers to text"
                        style={{ fontSize: 14.5, padding: '3px 6px', border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-primary)', color: 'var(--text-primary)' }}>
                        {selNums.map((p, i) => <option key={p} value={p}>to {p} ({(selLead && phoneLabelMap(selLead)[phoneD10(p)]) || (i === 0 ? 'main' : 'additional')})</option>)}
                      </select>
                    )}
                    <button className="btn btn-primary btn-sm" style={{ marginLeft: 'auto' }} disabled={sending || (!reply.body.trim() && !(replyChannel === 'text' && replyMedia.length) && !(replyChannel === 'email' && replyFiles.length))} onClick={sendReply}>{sending ? 'Sending…' : replyChannel === 'text' ? '💬 Send text' : '✉ Send reply'}</button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {compose && <Composer onClose={() => setCompose(false)} onSent={() => { setCompose(false); load() }} />}
    </div>
  )
}

function Composer({ onClose, onSent }) {
  const [channel, setChannel] = useState('email')
  const [recips, setRecips] = useState([])
  const [q, setQ] = useState('')
  const [results, setResults] = useState([])
  const [subject, setSubject] = useState('')
  const [body, setBody] = useState('')
  const [sending, setSending] = useState(false)
  // Photos for an MMS. The send route already forwards `media` to Twilio for CRM leads and
  // raw numbers alike, so attaching a photo to an inspector or a contractor needed only the
  // picker the reply box already had (John, 2026-10-21).
  const [media, setMedia] = useState([])
  const [files, setFiles] = useState([])      // EMAIL attachments (see readEmailAttachments)
  const emailFileRef = useRef(null)
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef(null)

  const uploadPhoto = async (fileList) => {
    if (!fileList || !fileList.length) return
    setUploading(true)
    try {
      const got = await uploadMmsFiles(fileList, media)
      if (got.length) setMedia(m => [...m, ...got])
    } catch (e) { notify('Upload failed: ' + e.message) }
    finally { setUploading(false); if (fileRef.current) fileRef.current.value = '' }
  }

  useEffect(() => {
    if (q.trim().length < 2) { setResults([]); return }
    const t = setTimeout(() => authFetch('/api/inbox/contacts?q=' + encodeURIComponent(q.trim())).then(r => r.json()).then(d => setResults(Array.isArray(d) ? d : [])).catch(() => {}), 200)
    return () => clearTimeout(t)
  }, [q])

  // Twilio group MMS holds 10 participants INCLUDING our own sending number.
  const GROUP_MAX = 9
  const add = (c) => { if (!recips.find(r => r.id === c.id)) setRecips([...recips, c]); setQ(''); setResults([]) }
  const remove = (id) => setRecips(recips.filter(r => r.id !== id))

  // TEXTING SOMEONE WHO IS NOT A CLIENT (John, 2026-10-21).
  //
  // The people you most need to text mid-transaction are the ones who will never be leads:
  // the inspector, the lender, the other agent, a contractor. The composer only searched the
  // CRM, so typing their number found nothing and there was no way forward. The API has
  // accepted raw `phones` all along; only the UI had no way to offer them.
  //
  // A typed 10 or 11 digit number becomes a recipient in its own right, carrying a negative
  // id so it never collides with a client id and is easy to separate at send time.
  const typedDigits = q.replace(/\D/g, '')
  const typedPhone = channel === 'text' && (typedDigits.length === 10 || (typedDigits.length === 11 && typedDigits[0] === '1'))
    ? '+1' + typedDigits.slice(-10) : null
  const alreadyAdded = typedPhone && recips.some(r => String(r.phone || '').replace(/\D/g, '').slice(-10) === typedPhone.slice(-10))
  const addTypedPhone = () => {
    if (!typedPhone || alreadyAdded) return
    setRecips([...recips, { id: -Date.now(), phone: typedPhone, raw: true, first_name: typedPhone }])
    setQ(''); setResults([])
  }

  // MULTIPLE PEOPLE ON A TEXT = ONE GROUP TEXT (John, 2026-11-13).
  //
  // Picking two people here used to send two separate 1:1 texts: neither person saw the
  // other, and replies came back as two unrelated threads. John asked for the opposite -
  // one conversation everybody is in - which is what /api/inbox/group-text already does for
  // the group button, so this routes to it rather than growing a second implementation.
  //
  // Two cases deliberately stay on the 1:1 path, because the group path cannot carry them:
  //
  //   PHOTOS. The Conversations API send takes a body and nothing else, so attaching a
  //   photo to a group would drop it silently. Sending individually at least delivers the
  //   photo, and the banner says so before you hit send.
  //
  //   MORE THAN 9 PEOPLE. Twilio's group MMS holds 10 participants including our own
  //   number. Past that Twilio rejects the group, and a 20-person group text is not what
  //   anyone wants anyway - everyone would see every number and every reply-all.
  //
  // Whatever it is about to do, the banner above the recipients says it in plain words
  // first. A send that quietly shows nine strangers each other's numbers is not something
  // to discover afterwards.
  const textRecips = channel === 'text' ? recips : []
  const asGroup = channel === 'text' && textRecips.length >= 2
    && textRecips.length <= GROUP_MAX && media.length === 0

  const send = async () => {
    if (!recips.length) { notify('Add at least one recipient.'); return }
    if (channel === 'email' && (!subject.trim() || !body.trim())) { notify('Add a subject and a message.'); return }
    // A photo on its own is a perfectly good text, so only demand words when there is no
    // photo. The send route applies the same rule.
    if (channel === 'text' && !body.trim() && !media.length) { notify('Add a message or a photo.'); return }
    if (channel === 'email' && !body.trim() && !files.length) { notify('Add a message or a file.'); return }
    if (asGroup && !body.trim()) { notify('A group text needs a message.'); return }
    setSending(true)

    if (asGroup) {
      const r = await authFetch('/api/inbox/group-text', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
        body,
        recipients: recips.map(x => x.raw
          ? { phone: x.phone, name: x.name || null }
          : { client_id: x.id, phone: x.phone || null, name: `${x.first_name || ''} ${x.last_name || ''}`.trim() || null }),
      }) }).then(x => x.json()).catch(e => ({ error: e.message }))
      setSending(false)
      if (r.error) { notify(r.error + ((r.blocked || []).length ? ` (${r.blocked.map(b => `${b.name || b.phone}: ${b.reason}`).join(', ')})` : '')); return }
      const bits = [`Group text sent to ${r.sent_to} people.`]
      if ((r.blocked || []).length) bits.push(`${r.blocked.length} left out (${r.blocked.map(b => `${b.name || b.phone}: ${b.reason}`).join(', ')}).`)
      if ((r.copies || []).length) bits.push(`${r.copies.length} got a 1:1 copy instead.`)
      notify(bits.join(' '))
      onSent()
      return
    }

    const r = await authFetch('/api/inbox/send', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      channel,
      client_ids: recips.filter(x => !x.raw).map(x => x.id),
      phones: recips.filter(x => x.raw).map(x => ({ phone: x.phone, name: x.name || null })),
      subject, body,
      media: channel === 'text' ? media.map(m => m.url) : [],
      attachments: channel === 'email' ? attachPayload(files) : [],
    }) }).then(x => x.json()).catch(e => ({ error: e.message }))
    setSending(false)
    if (r.error) { notify(r.error); return }
    const failed = (r.results || []).filter(x => !x.ok)
    notify(`Sent to ${r.sent} recipient(s).` + (failed.length ? ` ${failed.length} skipped (${failed.map(f => f.error).join(', ')}).` : ''))
    onSent()
  }
  const fld = { width: '100%', padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: 15.5 }

  return (
    <Modal open onClose={onClose} title="New Message" wide>
      <div style={{ display: 'grid', gap: 12 }}>
        {/* channel toggle */}
        <div style={{ display: 'flex', gap: 6 }}>
          {[{ k: 'email', label: '✉ Email' }, { k: 'text', label: '💬 Text' }].map(c => (
            <button key={c.k} onClick={() => setChannel(c.k)} className={`btn btn-sm ${channel === c.k ? 'btn-primary' : 'btn-secondary'}`}>{c.label}</button>
          ))}
          {channel === 'text' && <span style={{ fontSize: 14.5, color: 'var(--text-muted)', alignSelf: 'center', marginLeft: 6 }}>Type any phone number to text someone who is not a contact.</span>}
        </div>

        {/* recipients */}
        <div>
          <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 4 }}>To ({channel === 'email' ? 'client emails' : 'client phones'})</div>
          {/* Say what the send is about to be, before it happens. */}
          {channel === 'text' && recips.length >= 2 && (
            <div style={{ fontSize: 14.5, borderRadius: 8, padding: '7px 10px', marginBottom: 7,
              border: '1px solid var(--border)',
              background: asGroup ? 'rgba(37,99,235,.10)' : 'rgba(217,119,6,.10)' }}>
              {asGroup
                ? <><strong>One group text.</strong> All {recips.length} people are in the same conversation — they will see each other&rsquo;s numbers and every reply.</>
                : media.length
                  ? <><strong>{recips.length} separate texts.</strong> A group text can&rsquo;t carry a photo, so each person gets their own copy. Remove the photo to send it as one group.</>
                  : <><strong>{recips.length} separate texts.</strong> A group holds at most {GROUP_MAX} people, so these go out one by one — nobody sees anyone else.</>}
            </div>
          )}
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
            {recips.map(r => (
              <span key={r.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 6, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 14, padding: '3px 10px', fontSize: 14.5 }}>
                {r.raw ? fmtPhoneDisp(r.phone) : (`${r.first_name || ''} ${r.last_name || ''}`.trim() || r.email)}
                {r.raw && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>not a contact</span>}
                <button onClick={() => remove(r.id)} style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'var(--text-muted)' }}>✕</button>
              </span>
            ))}
          </div>
          <div style={{ position: 'relative' }}>
            <input
              value={q}
              onChange={e => setQ(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter' && typedPhone && !alreadyAdded) { e.preventDefault(); addTypedPhone() } }}
              placeholder={channel === 'text' ? 'Search a client, or type any phone number…' : 'Search a client by name, email, or phone…'}
              style={fld}
            />
            {(results.length > 0 || typedPhone) && (
              <div style={{ position: 'absolute', zIndex: 5, top: '100%', left: 0, right: 0, background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 8, marginTop: 4, maxHeight: 220, overflowY: 'auto', boxShadow: '0 8px 24px rgba(0,0,0,0.25)' }}>
                {typedPhone && !alreadyAdded && (
                  <div onClick={addTypedPhone} style={{ padding: '8px 12px', cursor: 'pointer', borderBottom: '1px solid var(--border)', fontSize: 15.5 }}>
                    <div style={{ fontWeight: 600 }}>💬 Text {typedPhone}</div>
                    <div style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Not in your contacts. Sends as a normal text.</div>
                  </div>
                )}
                {results.map(c => (
                  <div key={c.id} onClick={() => add(c)} style={{ padding: '8px 12px', cursor: 'pointer', borderBottom: '1px solid var(--border)', fontSize: 15.5 }}>
                    <div style={{ fontWeight: 600 }}>{`${c.first_name || ''} ${c.last_name || ''}`.trim() || '(no name)'}</div>
                    <div style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>{channel === 'email' ? (c.email || 'no email') : (c.phone || 'no phone')}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {channel === 'email' && <input value={subject} onChange={e => setSubject(e.target.value)} placeholder="Subject" style={fld} />}
        <div>
          <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 4 }}>Message</div>
          {channel === 'email'
            ? <RichTextEditor value={body} onChange={setBody} minHeight={200} />
            : <textarea value={body} onChange={e => setBody(e.target.value)} rows={5} style={{ ...fld, resize: 'vertical' }} placeholder="Message" />}
        </div>

        {/* EMAIL attachments. A different path from MMS: no upload, the file rides with the send. */}
        {channel === 'email' && (
          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <input ref={emailFileRef} type="file" accept={EMAIL_ACCEPT} multiple style={{ display: 'none' }}
                onChange={async e => { const got = await readEmailAttachments(e.target.files, files); if (got.length) setFiles(f => [...f, ...got]); e.target.value = '' }} />
              <button className="btn btn-sm" disabled={files.length >= EMAIL_MAX_FILES} onClick={() => emailFileRef.current?.click()}>📎 Attach file</button>
              <span style={{ fontSize: 14, color: 'var(--text-muted)' }}>
                {files.length
                  ? `${files.length}/${EMAIL_MAX_FILES} attached · ${mb(files.reduce((n, f) => n + (f.bytes || 0), 0))} of 10 MB`
                  : 'PDF or document. Up to 5 files, 10 MB in total.'}
              </span>
            </div>
            {files.length > 0 && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {files.map((f, i) => <FileChip key={i} item={f} onRemove={() => setFiles(list => list.filter((_, j) => j !== i))} />)}
              </div>
            )}
          </div>
        )}

        {/* MMS photos. Text only: SendGrid takes attachments a different way. */}
        {channel === 'text' && (
          <div style={{ display: 'grid', gap: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <input ref={fileRef} type="file" accept={MMS_ACCEPT} multiple style={{ display: 'none' }} onChange={e => uploadPhoto(e.target.files)} />
              <button className="btn btn-sm" disabled={uploading || media.length >= MMS_MAX_FILES} onClick={() => fileRef.current?.click()}>
                {uploading ? 'Uploading…' : '📎 Attach photos / video'}
              </button>
              <span style={{ fontSize: 14, color: 'var(--text-muted)' }}>
                {media.length
                  ? `${media.length}/${MMS_MAX_FILES} attached${media.some(m => m.bytes) ? ` · ${mb(media.reduce((n, m) => n + (m.bytes || 0), 0))} of 5 MB` : ''}`
                  : 'Sends as an MMS. Up to 10, 5 MB in total.'}
              </span>
            </div>
            {media.length > 0 && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {media.map((mm, i) => (
                  <MediaChip key={i} item={mm} onRemove={() => setMedia(list => list.filter((_, j) => j !== i))} />
                ))}
              </div>
            )}
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button className="btn btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={send} disabled={sending || !recips.length}>{sending ? 'Sending…' : `${channel === 'text' ? '💬 Text' : '✉ Send to'} ${recips.length || ''}`.trim()}</button>
        </div>
      </div>
    </Modal>
  )
}

const fmtPhoneDisp = (p) => { const d = String(p || '').replace(/\D/g, '').slice(-10); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : (p || 'Unknown') }

// Reading pane for an UNKNOWN-queue conversation (inbound text/call from a number
// not yet in the CRM). Shows the messages and a Create-lead / Link-to-existing bar.
// Replying is unlocked once the conversation is turned into a real lead.
// Reading pane for a GROUP-MMS conversation (Twilio Conversations). One shared thread:
// the group send + every reply, and a reply box that posts back into the group.
function GroupPane({ sel, onClose }) {
  const [rows, setRows] = React.useState([])
  const [reply, setReply] = React.useState('')
  const [sending, setSending] = React.useState(false)
  // Every 20s via the shared poller (single-flight, paused while hidden, backs off on failure);
  // refresh() also runs it at once when the conversation changes and after a send.
  const load = React.useCallback((signal) => authFetch('/api/inbox/group-thread?sid=' + encodeURIComponent(sel.sid), { signal }).then(r => r.json()).then(d => setRows(Array.isArray(d) ? d : [])), [sel.sid])
  const refresh = usePoller(load, { interval: 20000, immediate: false })
  React.useEffect(() => { refresh() }, [load, refresh])
  const boxRef = useOpenAtLatest(sel.sid, rows.length ? rows[rows.length - 1].id : null)
  const send = async () => {
    if (!reply.trim()) return; setSending(true)
    try { const d = await authFetch('/api/inbox/group-reply', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ conversation_sid: sel.sid, body: reply.trim() }) }).then(r => r.json()); if (d.success) { setReply(''); refresh() } else notify(d.error || 'Reply failed') }
    catch (e) { notify('Reply failed: ' + e.message) } finally { setSending(false) }
  }
  let participants = []
  try { participants = (JSON.parse(sel.group_meta || '{}').participants || []).map(p => p.name || p.phone) } catch {}
  // Per-message sender resolution: match the message's from number against the
  // participant list so replies show WHO + WHICH NUMBER ("Dave Deutsch (Liz) ·
  // (319) 504-6694") — two numbers on one lead otherwise look identical.
  let partByPhone = {}
  try { for (const p of (JSON.parse(sel.group_meta || '{}').participants || [])) partByPhone[phoneD10(p.phone)] = p } catch {}
  const prettyPhone = (p) => { const d = phoneD10(p); return d.length === 10 ? `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}` : (p || '') }
  const senderLine = (m) => {
    const p = partByPhone[phoneD10(m.from_addr)]
    const nm = (p && p.name) || m.contact_name || 'Reply'
    return m.from_addr ? `${nm} · ${prettyPhone(m.from_addr)}` : nm
  }
  return (
    <>
      <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ fontWeight: 700 }}>👥 {sel.name || 'Group text'}</div>
        <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={onClose}>Close</button>
      </div>
      {participants.length > 0 && <div style={{ padding: '6px 16px', fontSize: 14.5, color: 'var(--text-muted)', borderBottom: '1px solid var(--border)' }}>Recipients: {participants.join(', ')}</div>}
      <div ref={boxRef} style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 8 }}>
        {rows.map(m => {
          const out = m.direction === 'outgoing'
          return (
            <div key={m.id} style={{ alignSelf: out ? 'flex-end' : 'flex-start', maxWidth: '82%' }}>
              <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 3, textAlign: out ? 'right' : 'left' }}>{out ? (m.sent_by_type === 'ai' ? 'HUB AI' : 'You') : senderLine(m)} · {fmtDate(m.occurred_at)}<Endpoints m={m} /><DeliveryStatus m={m} /></div>
              <div style={{ padding: '10px 13px', borderRadius: 12, background: out ? '#2563eb' : 'var(--bg-secondary)', color: out ? '#fff' : 'var(--text-primary)', border: out ? 'none' : '1px solid var(--border)' }}>
                <div style={{ fontSize: 15.5, whiteSpace: 'pre-wrap' }}>{m.body || m.preview}</div>
              </div>
            </div>
          )
        })}
        {rows.length === 0 && <div style={{ color: 'var(--text-muted)', margin: 'auto' }}>No messages yet.</div>}
      </div>
      {/* A group reply used to be a single-line <input>, so a long message scrolled out of
          sight and could not be read back before sending (John, 2026-10-07). It is a
          textarea now, like the 1-to-1 pane, and it grows with the message up to 40% of
          the window before it starts scrolling. Enter still sends, so the shortcut people
          already use keeps working; Shift+Enter is a new line. */}
      <div style={{ borderTop: '1px solid var(--border)', padding: '10px 12px', display: 'flex', gap: 8, alignItems: 'flex-end' }}>
        <textarea
          value={reply}
          rows={3}
          onChange={e => setReply(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }}
          ref={el => { if (!el) return; el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.4) + 'px' }}
          placeholder="Reply to the group…  (Enter sends, Shift+Enter for a new line)"
          // resize is off because the box sizes itself: a manual drag would be undone by
          // the next keystroke, which is worse than not offering the handle at all
          style={{ flex: 1, padding: '9px 11px', border: '1px solid var(--border)', borderRadius: 8,
            background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: 15.5,
            lineHeight: 1.5, resize: 'none', overflowY: 'auto', fontFamily: 'inherit' }} />
        <button className="btn btn-primary" onClick={send} disabled={sending || !reply.trim()}>{sending ? '…' : 'Send'}</button>
      </div>
    </>
  )
}

function UnknownPane({ sel, onClose, onLinked }) {
  const [rows, setRows] = React.useState([])
  const [mode, setMode] = React.useState(null)   // null | 'create' | 'link'
  const [fn, setFn] = React.useState(''); const [ln, setLn] = React.useState('')
  const [q, setQ] = React.useState(''); const [results, setResults] = React.useState([])
  const [busy, setBusy] = React.useState(false)
  const [reply, setReply] = React.useState(''); const [sending, setSending] = React.useState(false)
  // Every 15s via the shared poller (single-flight, paused while hidden, backs off on failure);
  // refresh() also runs it at once when the conversation changes and after a send.
  const fetchRows = React.useCallback((signal) => authFetch('/api/inbox/unknown-thread?key=' + encodeURIComponent(sel.key), { signal }).then(r => r.json()).then(d => setRows(Array.isArray(d) ? d : [])), [sel.key])
  const load = usePoller(fetchRows, { interval: 15000, immediate: false })
  React.useEffect(() => { load() }, [fetchRows, load])
  const boxRef = useOpenAtLatest(sel.key, rows.length ? rows[rows.length - 1].id : null)
  React.useEffect(() => {
    if (q.trim().length < 2) { setResults([]); return }
    const t = setTimeout(() => authFetch('/api/inbox/contacts?q=' + encodeURIComponent(q.trim())).then(r => r.json()).then(d => setResults(Array.isArray(d) ? d : [])).catch(() => {}), 200)
    return () => clearTimeout(t)
  }, [q])
  // /send resolves the number against the CRM before it does anything, so a STOP or an
  // undeliverable verdict on a record we happen to hold still blocks the send — typing a
  // number by hand is not a way around someone's opt-out. A genuine stranger just gets
  // the text. The send is filed under this same u_<phone10> thread, so it appears above
  // on the next poll without the conversation having to become a lead first.
  const sendReply = async () => {
    const text = reply.trim()
    if (!text || sending) return
    setSending(true)
    try {
      const d = await authFetch('/api/inbox/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ channel: 'text', phones: [{ phone: sel.phone }], body: text }),
      }).then(r => r.json())
      // The first text to a number with no profile creates one in Junk (server, 2026-12-07):
      // open that profile's conversation, as "+ Create lead" does, so View profile works.
      if (d.sent) { setReply(''); const cid = d.results?.[0]?.client_id; if (cid) onLinked(cid); else load() }
      else notify(d.results?.[0]?.error || d.error || 'Text failed')
    } catch (e) { notify('Text failed: ' + e.message) } finally { setSending(false) }
  }
  const createLead = async () => {
    setBusy(true)
    try { const r = await authFetch('/api/inbox/unknown/create-lead', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: sel.key, phone: sel.phone, first_name: fn, last_name: ln }) }); const d = await r.json(); if (d.client_id) onLinked(d.client_id); else notify(d.error || 'Could not create lead') }
    catch (e) { notify(e.message) } finally { setBusy(false) }
  }
  const linkTo = async (cid) => {
    setBusy(true)
    try { const r = await authFetch('/api/inbox/unknown/link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: sel.key, client_id: cid }) }); const d = await r.json(); if (d.client_id) onLinked(d.client_id); else notify(d.error || 'Could not link') }
    catch (e) { notify(e.message) } finally { setBusy(false) }
  }
  const inp = { padding: '7px 9px', fontSize: 15.5, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-primary)' }
  return (
    <>
      <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', display: 'flex', alignItems: 'center', gap: 10 }}>
        <div style={{ fontWeight: 700 }}>{fmtPhoneDisp(sel.phone)}</div>
        <span style={{ fontSize: 14.5, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '.03em', color: '#fff', background: '#f59e0b', padding: '1px 6px', borderRadius: 4 }}>Unknown</span>
        <button className="btn btn-sm btn-secondary" style={{ marginLeft: 'auto' }} onClick={onClose}>Close</button>
      </div>
      <div ref={boxRef} style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {rows.length === 0 ? <div style={{ color: 'var(--text-muted)' }}>No messages.</div> : rows.map(m => {
          const meta = chMeta(m.channel)
          const out = m.direction === 'outgoing'
          const isCall = m.channel === 'call', isVoicemail = m.channel === 'voicemail'
          const missed = isCall && String(m.delivery_status || '').toLowerCase() === 'missed'
          const mediaList = (() => { try { return JSON.parse(m.media_url || '[]') } catch { return [] } })()
          const textBody = m.body || m.preview
          const dstat = deliveryText(m)
          const link0 = m.channel === 'text' ? firstUrl(textBody) : null
          return (
            <div key={m.id} style={{ alignSelf: out ? 'flex-end' : 'flex-start', maxWidth: '80%' }}>
              <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 3, textAlign: out ? 'right' : 'left' }}>
                <span style={{ color: meta.color, fontVariantEmoji: 'text' }}>{meta.icon}</span> {meta.label.replace(/s$/, '')} · {out ? 'You' : (m.contact_name || 'Them')} · {fmtDate(m.occurred_at)}{m.duration_sec ? ` · ${fmtDur(m.duration_sec)}` : ''}
                <Endpoints m={m} /><DeliveryStatus m={m} />
              </div>
              <div style={{ padding: '10px 13px', borderRadius: 12, background: missed ? 'rgba(239,68,68,.12)' : out ? '#2563eb' : 'var(--bg-secondary)', color: out && !missed ? '#fff' : 'var(--text-primary)', border: (out && !missed) ? 'none' : '1px solid var(--border)' }}>
                {isCall || isVoicemail
                  ? <div style={{ fontSize: 15.5, fontWeight: missed ? 700 : 500, color: missed ? '#ef4444' : undefined }}>{missed ? '⚠ Missed call' : (m.preview || (isVoicemail ? 'Voicemail' : 'Call'))}</div>
                  : (textBody ? <div style={{ fontSize: 15.5, whiteSpace: 'pre-wrap' }}><LinkifiedText text={textBody} light={out && !missed} /></div> : null)}
                <Attachments m={m} list={mediaList} />
                {(isVoicemail || isCall) && m.recording_url && <audio controls src={recUrl(m.id)} style={{ marginTop: 8, width: 240, maxWidth: '100%' }} />}
                {isVoicemail && m.transcript && <div style={{ fontSize: 14.5, marginTop: 6, fontStyle: 'italic', opacity: .9 }}>“{m.transcript}”</div>}
              </div>
              {link0 && <LinkPreview url={link0} />}
              {dstat && <div style={{ fontSize: 14.5, color: dstat.c, textAlign: 'right', marginTop: 2 }}>{dstat.t}</div>}
            </div>
          )
        })}
      </div>
      {/* REPLY FIRST. Being a CRM record was never a requirement for answering a text —
          Twilio does not care, and the server has always accepted a raw phone recipient
          (`phones: [...]` on /send) and filed the send under the same u_<phone10> thread
          key the inbound arrived on. Only this pane insisted, so a message like "Thanks
          John, I sent this on to Katie, Liberty's manager" sat unanswerable until someone
          invented a lead for a number that may never be one (John, 2026-11-03).
          Creating or linking is still here, just no longer the toll gate. */}
      <div style={{ borderTop: '1px solid var(--border)', padding: '10px 12px', display: 'flex', gap: 8, alignItems: 'flex-end', background: 'var(--bg-primary)' }}>
        <textarea
          value={reply}
          rows={2}
          onChange={e => setReply(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendReply() } }}
          ref={el => { if (!el) return; el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, window.innerHeight * 0.4) + 'px' }}
          placeholder={`Reply to ${fmtPhoneDisp(sel.phone)}…  (Enter sends, Shift+Enter for a new line)`}
          style={{ flex: 1, padding: '9px 11px', border: '1px solid var(--border)', borderRadius: 8,
            background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: 15.5,
            lineHeight: 1.5, resize: 'none', overflowY: 'auto', fontFamily: 'inherit' }} />
        <button className="btn btn-primary" onClick={sendReply} disabled={sending || !reply.trim()}>{sending ? '…' : 'Send'}</button>
      </div>
      <div style={{ borderTop: '1px solid var(--border)', padding: 12, background: 'var(--bg-primary)' }}>
        {mode === null && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 14.5, color: 'var(--text-secondary)' }}>Not a contact yet — replies still go through. Add them to keep the history on a lead.</span>
            <button className="btn btn-primary btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setMode('create')}>+ Create lead</button>
            <button className="btn btn-sm" onClick={() => setMode('link')}>Link to existing</button>
          </div>
        )}
        {mode === 'create' && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <input value={fn} onChange={e => setFn(e.target.value)} placeholder="First name" style={inp} />
            <input value={ln} onChange={e => setLn(e.target.value)} placeholder="Last name" style={inp} />
            <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>{fmtPhoneDisp(sel.phone)}</span>
            <button className="btn btn-sm" onClick={() => setMode(null)}>Cancel</button>
            <button className="btn btn-primary btn-sm" disabled={busy} onClick={createLead} style={{ marginLeft: 'auto' }}>{busy ? 'Creating…' : 'Create lead'}</button>
          </div>
        )}
        {mode === 'link' && (
          <div style={{ position: 'relative' }}>
            <div style={{ display: 'flex', gap: 8 }}>
              <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search a client by name, email, or phone…" style={{ ...inp, flex: 1 }} autoFocus />
              <button className="btn btn-sm" onClick={() => { setMode(null); setQ('') }}>Cancel</button>
            </div>
            {results.length > 0 && (
              <div style={{ position: 'absolute', bottom: '100%', left: 0, right: 0, background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 8, marginBottom: 4, maxHeight: 220, overflowY: 'auto', boxShadow: '0 8px 24px rgba(0,0,0,0.25)' }}>
                {results.map(c => (
                  <div key={c.id} onClick={() => linkTo(c.id)} style={{ padding: '8px 12px', cursor: 'pointer', borderBottom: '1px solid var(--border)', fontSize: 15.5 }}>
                    <div style={{ fontWeight: 600 }}>{`${c.first_name || ''} ${c.last_name || ''}`.trim() || '(no name)'}</div>
                    <div style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>{c.phone || c.email || ''}</div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </>
  )
}

// Injected into every HTML email so it fits the reading pane width instead of
// forcing a horizontal scrollbar. Caps images/tables/elements to 100% width.
const EMAIL_FIT_CSS = `<style>
  html,body{margin:0;padding:10px;box-sizing:border-box;overflow-x:hidden;}
  body{word-wrap:break-word;overflow-wrap:anywhere;}
  img{max-width:100%!important;height:auto!important;}
  table{max-width:100%!important;}
  *{max-width:100%!important;box-sizing:border-box;}
</style>`

// size an email iframe to its rendered content (sandbox allow-same-origin lets us
// read the height; scripts inside the email still don't run). Also belt-and-
// suspenders: kill any residual horizontal scroll inside the frame.
function autoSizeFrame(e) {
  try {
    const doc = e.target.contentDocument
    if (doc) {
      if (doc.documentElement) doc.documentElement.style.overflowX = 'hidden'
      if (doc.body) {
        doc.body.style.overflowX = 'hidden'
        e.target.style.height = Math.min(doc.body.scrollHeight + 28, 900) + 'px'
      }
    }
  } catch { e.target.style.height = '400px' }
}

const folderBtn = (active) => ({ display: 'flex', alignItems: 'center', width: '100%', padding: '8px 10px', border: 'none', borderRadius: 6, cursor: 'pointer', fontSize: 15.5, marginBottom: 2, background: active ? 'var(--accent, #2563eb)' : 'transparent', color: active ? '#fff' : 'var(--text-primary)' })
const toggleBtn = (active) => ({ padding: '6px 12px', border: 'none', cursor: 'pointer', fontSize: 14.5, background: active ? 'var(--accent, #2563eb)' : 'var(--bg-secondary)', color: active ? '#fff' : 'var(--text-primary)' })
const badge = { fontSize: 14.5, fontWeight: 700, background: '#2563eb', color: '#fff', borderRadius: 10, padding: '1px 7px', marginLeft: 'auto' }
const pad = { padding: 20, color: 'var(--text-muted)' }
