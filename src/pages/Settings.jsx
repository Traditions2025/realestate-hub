import { notify, confirmDialog } from '../notify'
import SchedulingSettings from '../components/SchedulingSettings'
import React, { useState, useEffect, useRef } from 'react'
import { authFetch } from '../api'
import RichTextEditor from '../components/RichTextEditor'
import VoiceRecorder from '../components/VoiceRecorder'

const EMPTY_ACCOUNT = { name: '', title: '', phone: '', email: '', brokerage: '' }

// one labeled input for the Business Registration grid
function bfield(label, key, business, bf, fld, span) {
  return (
    <label key={key} style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)', ...(span ? { gridColumn: span } : {}) }}>{label}
      <input style={fld} value={business[key] || ''} onChange={e => bf(key, e.target.value)} />
    </label>
  )
}

// Prefill from the Twilio A2P Business Information screen (editable, first-load only).
// NOTE: the source screen showed phone "(131) 943-1585" — (131) is not a valid US
// area code; prefilled as (319), Cedar Rapids. Verify before submitting to Twilio.
const DEFAULT_BUSINESS = {
  business_name: 'Traditions Real Estate Inc', business_type: 'Corporation', website: 'http://mattsmithteam.com',
  address1: '5235 Buffalo Ridge Dr', address2: '', city: 'Cedar Rapids', state: 'IA', zip: '52411', country: 'United States',
  company_status: '', ein: '20-3977636',
  poc_name: 'Matt Smith', poc_title: 'Broker Associate', poc_job_position: 'Other',
  poc_email: 'mattsmithremax@gmail.com', poc_phone: '(319) 943-1585',
}

// Twilio (live) + Claude/AI (estimated from logs) balances, so you can recheck in one place.
function ServiceBalances() {
  const [data, setData] = useState(null)
  const [busy, setBusy] = useState(false)
  const [edit, setEdit] = useState(false)
  const [balInput, setBalInput] = useState('')
  const [savingBal, setSavingBal] = useState(false)
  const load = () => { setBusy(true); authFetch('/api/inbox/service-balances').then(r => r.json()).then(d => setData(d || {})).catch(() => setData({ error: 'Could not load' })).finally(() => setBusy(false)) }
  const saveBal = async () => {
    const n = Number(balInput)
    if (!isFinite(n)) { notify('Enter a number like 19.75'); return }
    setSavingBal(true)
    try { await authFetch('/api/inbox/claude-balance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ balance: n }) }); setEdit(false); load() }
    catch (e) { notify('Save failed: ' + e.message) } finally { setSavingBal(false) }
  }
  useEffect(() => { load() }, [])
  const tw = data?.twilio || {}, cl = data?.claude || {}
  const money = (n, cur) => (n == null ? '—' : `${cur === 'USD' || !cur ? '$' : ''}${Number(n).toFixed(2)}${cur && cur !== 'USD' ? ' ' + cur : ''}`)
  const lowTwilio = tw.balance != null && tw.balance < 10
  const card = { border: '1px solid var(--border)', borderRadius: 10, padding: 16, display: 'grid', gap: 6, background: 'var(--surface, #fff)' }
  const big = (color) => ({ fontSize: 28.5, fontWeight: 700, color: color || 'var(--text)', fontVariantNumeric: 'tabular-nums' })
  const lbl = { fontSize: 14.5, letterSpacing: '.04em', textTransform: 'uppercase', color: 'var(--text-muted)' }
  const link = { fontSize: 14.5, color: 'var(--primary, #2563eb)', textDecoration: 'none' }
  return (
    <section className="detail-section">
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <h4 style={{ margin: 0 }}>Service Balances</h4>
        <button className="btn btn-sm" onClick={load} disabled={busy}>{busy ? 'Refreshing…' : '↻ Refresh'}</button>
      </div>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '4px 0 12px' }}>
        What the texting + AI run on. Twilio is live; Claude/AI is estimated from the Hub's own usage logs.
      </p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(260px,100%),1fr))', gap: 12 }}>
        {/* Twilio */}
        <div style={card}>
          <span style={lbl}>Twilio (texts + calls)</span>
          {tw.error ? <span style={{ color: 'var(--danger,#dc2626)', fontSize: 15.5 }}>{tw.error}</span> : (
            <>
              <span style={big(lowTwilio ? 'var(--danger,#dc2626)' : (tw.balance < 0 ? 'var(--danger,#dc2626)' : undefined))}>{money(tw.balance, tw.currency)}</span>
              <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>
                Account: <b style={{ color: tw.account_status === 'active' ? 'var(--success,#16a34a)' : 'var(--danger,#dc2626)' }}>{tw.account_status || 'unknown'}</b>
              </span>
              {lowTwilio && <span style={{ fontSize: 14.5, color: 'var(--danger,#dc2626)' }}>⚠ Low balance — top up before running texts.</span>}
              {tw.top_up_url && <a href={tw.top_up_url} target="_blank" rel="noreferrer" style={link}>Add funds / manage billing →</a>}
            </>
          )}
        </div>
        {/* Claude / AI */}
        <div style={card}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span style={lbl}>Claude / AI (texting brain)</span>
            {!edit && <button className="btn btn-sm" style={{ padding: '2px 8px', fontSize: 14.5 }} onClick={() => { setBalInput(cl.saved_balance != null ? String(cl.saved_balance) : ''); setEdit(true) }}>Update</button>}
          </div>
          {cl.error ? <span style={{ color: 'var(--danger,#dc2626)', fontSize: 15.5 }}>{cl.error}</span> : edit ? (
            <div style={{ display: 'grid', gap: 6 }}>
              <label style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Remaining balance from console.anthropic.com</label>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <span style={{ fontSize: 20, color: 'var(--text-muted)' }}>$</span>
                <input value={balInput} onChange={e => setBalInput(e.target.value)} placeholder="19.75" inputMode="decimal"
                  style={{ width: 100, padding: '6px 8px', fontSize: 17.5, border: '1px solid var(--border)', borderRadius: 6 }} />
                <button className="btn btn-primary btn-sm" onClick={saveBal} disabled={savingBal}>{savingBal ? 'Saving…' : 'Save'}</button>
                <button className="btn btn-sm" onClick={() => setEdit(false)}>Cancel</button>
              </div>
            </div>
          ) : (
            <>
              <span style={big()}>{cl.saved_balance != null ? money(cl.saved_balance) : '—'}</span>
              <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>
                remaining balance{cl.saved_balance_at ? ` · you entered this ${new Date(cl.saved_balance_at).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric' })}` : ' · not set — tap Update'}
              </span>
              <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Est. Hub usage: {money(cl.est_spend_30d)} / 30 days · {cl.ai_actions_30d ?? 0} actions · {cl.model}</span>
              <span style={{ fontSize: 14.5, color: 'var(--text-muted)', lineHeight: 1.4 }}>{cl.note}</span>
              {cl.billing_url && <a href={cl.billing_url} target="_blank" rel="noreferrer" style={link}>Open Anthropic billing to check / top up →</a>}
            </>
          )}
        </div>
      </div>
      {data?.checked_at && <span style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 8, display: 'block' }}>Checked {new Date(data.checked_at).toLocaleString('en-US', { timeZone: 'America/Chicago' })} CT</span>}
    </section>
  )
}

export default function Settings() {
  const [signature, setSignature] = useState('')
  const [account, setAccount] = useState(EMPTY_ACCOUNT)
  const [fromName, setFromName] = useState('')
  const [business, setBusiness] = useState(DEFAULT_BUSINESS)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)
  const [mailboxes, setMailboxes] = useState([])
  const [mbUser, setMbUser] = useState('')
  const [mbPw, setMbPw] = useState('')
  const [mbHost, setMbHost] = useState('imap.gmail.com')
  const [mbAdvanced, setMbAdvanced] = useState(false)
  const [mbBusy, setMbBusy] = useState(false)
  // Twilio texting
  const [tw, setTw] = useState({ account_sid: '', auth_token_set: false, auth_token_last4: '', from_number: '', messaging_service_sid: '', enabled: false, inbound_webhook: '' })
  const [twToken, setTwToken] = useState('')
  const [twBusy, setTwBusy] = useState(false)
  const [twStatus, setTwStatus] = useState(null)
  const loadTwilio = () => authFetch('/api/settings/twilio').then(r => r.json()).then(d => setTw(d || {})).catch(() => {})
  const saveTwilio = async () => {
    setTwBusy(true); setTwStatus(null)
    try {
      const payload = { account_sid: tw.account_sid, from_number: tw.from_number, messaging_service_sid: tw.messaging_service_sid, enabled: tw.enabled }
      if (twToken.trim()) payload.auth_token = twToken.trim()
      await authFetch('/api/settings/twilio', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
      setTwToken(''); await loadTwilio()
      // auto-test after saving
      const d = await authFetch('/api/settings/twilio/verify', { method: 'POST' }).then(r => r.json()); setTwStatus(d)
    } catch (e) { notify('Save failed: ' + e.message) } finally { setTwBusy(false) }
  }
  const testTwilio = async () => {
    setTwBusy(true); setTwStatus(null)
    try { setTwStatus(await authFetch('/api/settings/twilio/verify', { method: 'POST' }).then(r => r.json())) }
    catch (e) { setTwStatus({ ok: false, error: e.message }) } finally { setTwBusy(false) }
  }

  const loadMailboxes = () => authFetch('/api/settings/mailboxes').then(r => r.json()).then(d => setMailboxes(Array.isArray(d) ? d : [])).catch(() => {})
  useEffect(() => {
    authFetch('/api/settings/profile').then(r => r.json()).then(d => {
      setSignature(d.signature || '')
      setAccount({ ...EMPTY_ACCOUNT, ...(d.account || {}) })
      setFromName(d.from_name || '')
      const b = d.business || {}
      setBusiness(Object.keys(b).length ? { ...DEFAULT_BUSINESS, ...b } : DEFAULT_BUSINESS)
    }).catch(() => {}).finally(() => setLoading(false))
    loadMailboxes()
    loadTwilio()
  }, [])

  const addMailbox = async () => {
    if (!mbUser.trim() || !mbPw.trim()) { notify('Enter the email address and the 16-character App Password.'); return }
    setMbBusy(true)
    try {
      const r = await authFetch('/api/settings/mailboxes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ user: mbUser.trim(), app_password: mbPw, host: (mbHost.trim() || 'imap.gmail.com') }) }).then(x => x.json())
      setMbPw(''); setMbUser('')
      if (r.connected) notify('✓ Connected. New client emails from this inbox will appear within a minute.')
      else notify('Saved, but connection failed: ' + (r.last_error || r.error || 'unknown') + '\n\nCheck: App Password (not the normal password), 2-Step Verification on, and (for a non-Gmail address) the IMAP host under Advanced.')
      loadMailboxes()
    } catch (e) { notify('Failed: ' + e.message) } finally { setMbBusy(false) }
  }
  const testMb = async (id) => { setMbBusy(true); try { await authFetch(`/api/settings/mailboxes/${id}/test`, { method: 'POST' }) } finally { setMbBusy(false); loadMailboxes() } }
  const removeMb = async (id, user) => { if (!await confirmDialog(`Disconnect ${user}? Incoming emails from it will stop syncing to the Inbox.`)) return; await authFetch(`/api/settings/mailboxes/${id}`, { method: 'DELETE' }); loadMailboxes() }

  const save = async () => {
    setSaving(true); setSaved(false)
    try {
      await authFetch('/api/settings/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signature, account, business, from_name: fromName }),
      })
      setSaved(true); setTimeout(() => setSaved(false), 2500)
    } catch (e) { notify('Save failed: ' + e.message) }
    finally { setSaving(false) }
  }
  const bf = (k, v) => setBusiness(b => ({ ...b, [k]: v }))

  const buildFromAccount = () => {
    const a = account
    const line = (t) => t ? `<div>${t}</div>` : ''
    setSignature(
      `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#0f172a;line-height:1.5;">` +
      (a.name ? `<div style="font-weight:bold;">${a.name}</div>` : '') +
      line(a.title) + line(a.brokerage) +
      (a.phone ? `<div>📞 ${a.phone}</div>` : '') +
      (a.email ? `<div>✉ <a href="mailto:${a.email}" style="color:#2563eb;">${a.email}</a></div>` : '') +
      `</div>`
    )
  }

  const fld = { padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: 15.5, width: '100%' }
  const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))', gap: 12 }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Settings</h1>
          <p className="page-subtitle">Your email signature + account info — the signature appears on the emails you send.</p>
        </div>
        <button className="btn btn-primary" onClick={save} disabled={saving || loading}>
          {saving ? 'Saving…' : saved ? '✓ Saved' : 'Save Changes'}
        </button>
      </div>

      {loading ? <p style={{ color: 'var(--text-muted)' }}>Loading…</p> : (
        <>
        <div className="settings-cols">
          <div className="settings-col">
            <SettingsGroup id="sending" title="Sending" desc="Turn every automated text or email off, and back on, in one place." defaultOpen>
          <SendingSwitches />
            </SettingsGroup>
            <SettingsGroup id="general" title="General" desc="Account identity and the email signature used across the Hub." defaultOpen>
          {/* Account info */}
          <section className="detail-section">
            <h4>Account Info</h4>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(220px, 100%), 1fr))', gap: 12, marginTop: 8 }}>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>Name
                <input style={fld} value={account.name} onChange={e => setAccount(a => ({ ...a, name: e.target.value }))} placeholder="Matt Smith" />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>Title
                <input style={fld} value={account.title} onChange={e => setAccount(a => ({ ...a, title: e.target.value }))} placeholder="Realtor / Team Lead" />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>Phone
                <input style={fld} value={account.phone} onChange={e => setAccount(a => ({ ...a, phone: e.target.value }))} placeholder="(319) 555-0100" />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>Email
                <input style={fld} value={account.email} onChange={e => setAccount(a => ({ ...a, email: e.target.value }))} placeholder="matt@mattsmithteam.com" />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>Brokerage
                <input style={fld} value={account.brokerage} onChange={e => setAccount(a => ({ ...a, brokerage: e.target.value }))} placeholder="RE/MAX Real Estate Concepts" />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>Email “From” name
                <input style={fld} value={fromName} onChange={e => setFromName(e.target.value)} placeholder="Matt Smith" />
                <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>The sender name recipients see (e.g. “Matt Smith”). From address stays matt@mattsmithteam.com.</span>
              </label>
            </div>
          </section>
          {/* Email signature */}
          <section className="detail-section">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <h4 style={{ margin: 0 }}>Email Signature</h4>
              <button className="btn btn-sm btn-secondary" onClick={buildFromAccount} title="Generate a signature from the account info above">✨ Build from Account Info</button>
            </div>
            <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 10px' }}>This is added to the bottom of emails you compose and generate (e.g. “Homes They Viewed”).</p>
            <RichTextEditor value={signature} onChange={setSignature} minHeight={160} />
          </section>
            </SettingsGroup>
            <SettingsGroup id="appearance" title="Appearance" desc="Accent theme — Matt Smith Gold by default; per-user override available.">
          <AppearanceSettings />
            </SettingsGroup>
            <SettingsGroup id="ai" title="AI Follow-Up" desc="HUB AI ISA, Autopilot flags, follow-up coverage standards, regression eval.">
          <AiFollowUpSettings />
          <AiEnrollmentSettings />
          <CxCampaignSettings />
          <FsboCampaignSettings />
          <CoverageSettings />
          <AiEvalPanel />
            </SettingsGroup>
            <SettingsGroup id="comms" title="Communications" desc="Twilio texting, call routing and business hours, A2P business registration.">
          <section className="detail-section">
            <h4 style={{ margin: 0 }}>Text Messaging (Twilio)</h4>
            <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 12px' }}>
              Connect Twilio to text clients from the Hub and get their replies in the Inbox. Your <strong>Account SID</strong> + <strong>Auth Token</strong> come from the Twilio Console; the <strong>From number</strong> is your Twilio phone number (or set a Messaging Service SID instead). Credentials are stored securely here, never in code.
            </p>
            <div style={grid}>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>Account SID
                <input style={fld} value={tw.account_sid || ''} onChange={e => setTw(t => ({ ...t, account_sid: e.target.value }))} placeholder="AC…" />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>Auth Token
                <input style={fld} type="password" value={twToken} onChange={e => setTwToken(e.target.value)} placeholder={tw.auth_token_set ? `•••• saved (…${tw.auth_token_last4})` : 'your 32-char auth token'} />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>From number
                <input style={fld} value={tw.from_number || ''} onChange={e => setTw(t => ({ ...t, from_number: e.target.value }))} placeholder="+13194088407" />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>Messaging Service SID (optional)
                <input style={fld} value={tw.messaging_service_sid || ''} onChange={e => setTw(t => ({ ...t, messaging_service_sid: e.target.value }))} placeholder="MG… (use instead of From)" />
              </label>
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12, fontSize: 15.5, color: 'var(--text-primary)' }}>
              <input type="checkbox" checked={!!tw.enabled} onChange={e => setTw(t => ({ ...t, enabled: e.target.checked }))} />
              Texting enabled
            </label>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12, flexWrap: 'wrap' }}>
              <button className="btn btn-sm btn-primary" onClick={saveTwilio} disabled={twBusy}>{twBusy ? 'Saving…' : 'Save & Test'}</button>
              <button className="btn btn-sm btn-secondary" onClick={testTwilio} disabled={twBusy}>Test connection</button>
              {twStatus && (twStatus.ok
                ? <span style={{ fontSize: 14.5, fontWeight: 700, color: '#10b981' }}>● Connected ({twStatus.status}){twStatus.name ? ' · ' + twStatus.name : ''}</span>
                : <span style={{ fontSize: 14.5, fontWeight: 700, color: '#ef4444' }}>⚠ {twStatus.error || ('code ' + twStatus.code)}</span>)}
            </div>
            <div style={{ marginTop: 14, fontSize: 14.5, color: 'var(--text-muted)' }}>
              <div><strong>Inbound webhook</strong> — in Twilio, open your number → Messaging → “A message comes in” → set to <em>Webhook (HTTP POST)</em> and paste:</div>
              <code style={{ display: 'inline-block', marginTop: 4, padding: '5px 9px', background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 6, wordBreak: 'break-all', color: 'var(--text-primary)' }}>{tw.inbound_webhook}</code>
              <div style={{ marginTop: 6 }}>That routes replies (and STOP/START opt-outs) into the Inbox automatically.</div>
            </div>
          </section>
          <VoiceRouting />
          {/* Business Registration (Twilio A2P) */}
          <section className="detail-section">
            <h4 style={{ margin: 0 }}>Business Registration</h4>
            <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 12px' }}>
              Required by major cell carriers and Twilio (our dialer/texting provider) to verify the business and keep text messages deliverable. This is stored here so it's ready when we turn on texting.
            </p>
            <div style={{ fontSize: 14.5, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--text-muted)', margin: '4px 0 8px', fontWeight: 700 }}>General</div>
            <div style={grid}>
              {bfield('Business Name', 'business_name', business, bf, fld)}
              {bfield('Business Type', 'business_type', business, bf, fld)}
              {bfield('Website', 'website', business, bf, fld, '1 / -1')}
            </div>
            <div style={{ fontSize: 14.5, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--text-muted)', margin: '14px 0 8px', fontWeight: 700 }}>Physical Address</div>
            <div style={grid}>
              {bfield('Address Line 1', 'address1', business, bf, fld, '1 / -1')}
              {bfield('Address Line 2', 'address2', business, bf, fld, '1 / -1')}
              {bfield('City', 'city', business, bf, fld)}
              {bfield('State', 'state', business, bf, fld)}
              {bfield('Zip Code', 'zip', business, bf, fld)}
              {bfield('Country', 'country', business, bf, fld)}
            </div>
            <div style={{ fontSize: 14.5, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--text-muted)', margin: '14px 0 8px', fontWeight: 700 }}>Registration & Status</div>
            <div style={grid}>
              {bfield('Company Status', 'company_status', business, bf, fld)}
              {bfield('Business Registration # (EIN)', 'ein', business, bf, fld)}
            </div>
            <div style={{ fontSize: 14.5, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--text-muted)', margin: '14px 0 8px', fontWeight: 700 }}>Points of Contact</div>
            <div style={grid}>
              {bfield('Name', 'poc_name', business, bf, fld)}
              {bfield('Email', 'poc_email', business, bf, fld)}
              {bfield('Title', 'poc_title', business, bf, fld)}
              {bfield('Phone Number', 'poc_phone', business, bf, fld)}
              {bfield('Job Position', 'poc_job_position', business, bf, fld)}
            </div>
          </section>
            </SettingsGroup>
            <SettingsGroup id="email" title="Email & Inbox" desc="Connected mailboxes feeding the Inbox tab.">
          {/* Inbox email connections (multiple mailboxes) */}
          <section className="detail-section">
            <h4 style={{ margin: 0 }}>Inbox Email Connections</h4>
            <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 12px' }}>
              Connect one or more inboxes so incoming client emails appear in the Inbox tab (checked every minute, no DNS). Each inbox is read <strong>directly</strong> — no forwarding — and <strong>only client-matched emails</strong> are shown, so promotional mail never clutters the Hub. Uses a Google <strong>App Password</strong> (Security → 2-Step Verification → App passwords → “Mail”), not the real password.
            </p>

            {mailboxes.length > 0 && (
              <div style={{ display: 'grid', gap: 8, marginBottom: 14 }}>
                {mailboxes.map(mb => (
                  <div key={mb.id} style={{ display: 'flex', alignItems: 'center', gap: 10, border: '1px solid var(--border)', borderRadius: 8, padding: '10px 12px' }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontWeight: 600, fontSize: 15.5 }}>{mb.user}</div>
                      <div style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>
                        {mb.host !== 'imap.gmail.com' ? `${mb.host} · ` : ''}
                        {mb.connected ? `last checked ${mb.last_poll ? new Date(mb.last_poll).toLocaleTimeString() : '—'} · ${mb.imported} imported` : (mb.last_error ? `Error: ${mb.last_error}` : 'not checked yet')}
                      </div>
                    </div>
                    {mb.connected
                      ? <span style={{ fontSize: 14.5, fontWeight: 700, color: '#10b981', background: 'rgba(16,185,129,0.15)', padding: '2px 8px', borderRadius: 10 }}>● Connected</span>
                      : <span style={{ fontSize: 14.5, fontWeight: 700, color: '#ef4444', background: 'rgba(239,68,68,0.15)', padding: '2px 8px', borderRadius: 10 }}>⚠ Error</span>}
                    <button className="btn btn-sm btn-secondary" onClick={() => testMb(mb.id)} disabled={mbBusy}>Test</button>
                    <button className="btn btn-sm btn-danger" onClick={() => removeMb(mb.id, mb.user)}>Remove</button>
                  </div>
                ))}
              </div>
            )}

            <div style={{ fontSize: 14.5, textTransform: 'uppercase', letterSpacing: 1, color: 'var(--text-muted)', fontWeight: 700, margin: '4px 0 8px' }}>Add a mailbox</div>
            <div style={grid}>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>Email address
                <input style={fld} value={mbUser} onChange={e => setMbUser(e.target.value)} placeholder="matt@mattsmithteam.com" />
              </label>
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)' }}>App Password
                <input style={fld} type="password" value={mbPw} onChange={e => setMbPw(e.target.value)} placeholder="xxxx xxxx xxxx xxxx" />
              </label>
            </div>
            {mbAdvanced && (
              <label style={{ display: 'grid', gap: 4, fontSize: 14.5, color: 'var(--text-muted)', marginTop: 10 }}>IMAP host (only if not Gmail/Workspace)
                <input style={fld} value={mbHost} onChange={e => setMbHost(e.target.value)} placeholder="imap.gmail.com" />
              </label>
            )}
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10 }}>
              <button className="btn btn-sm btn-primary" onClick={addMailbox} disabled={mbBusy}>{mbBusy ? 'Connecting…' : '+ Connect mailbox'}</button>
              <button className="btn btn-sm btn-secondary" onClick={() => setMbAdvanced(a => !a)}>{mbAdvanced ? 'Hide advanced' : 'Advanced'}</button>
            </div>
          </section>
            </SettingsGroup>
          </div>
          <div className="settings-col">
            <SettingsGroup id="scheduling" title="Calendar / Scheduling" desc="Team availability, blocked dates, and public booking pages (appointment types).">
              <SchedulingSettings />
            </SettingsGroup>
            <SettingsGroup id="team" title="Team & Users" desc="Agents available for assignment and call routing.">
          <TeamAgents />
            </SettingsGroup>
            <SettingsGroup id="data" title="Data / Imports" desc="Sierra full sync, master-file checks, and data imports.">
          <SierraSyncSettings />
          <MasterFileSettings />
          <RealistImportSettings />
            </SettingsGroup>
            <SettingsGroup id="system" title="System / Diagnostics" desc="Service balances and communications diagnostics.">
          <ServiceBalances />
          <CommsDiagnostics />
            </SettingsGroup>
          </div>
        </div>
        <div style={{ marginTop: 16 }}>
          <button className="btn btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : saved ? '✓ Saved' : 'Save Changes'}</button>
        </div>
        </>
      )}
    </div>
  )
}

// --- Communications diagnostics + admin toggles (health check, signature, recording) ---
// HUB AI ISA — feature flags, cadence config, and live diagnostics. Everything is
// OFF until turned on here. The master switch gates all autonomous behavior.
// Search-with-suggestions chip picker. Type to filter real options, click/Enter to
// add a chip. Free text is allowed too (for source substrings). Stored as a comma string.
function ChipPicker({ value, options, onChange, placeholder }) {
  const [q, setQ] = React.useState('')
  const [open, setOpen] = React.useState(false)
  const arr = (value || '').split(',').map(s => s.trim()).filter(Boolean)
  const add = (v) => { v = String(v).trim(); if (v && !arr.some(x => x.toLowerCase() === v.toLowerCase())) onChange([...arr, v].join(',')); setQ(''); setOpen(false) }
  const remove = (v) => onChange(arr.filter(x => x !== v).join(','))
  const sugg = q.trim() ? (options || []).filter(o => o.toLowerCase().includes(q.trim().toLowerCase()) && !arr.some(x => x.toLowerCase() === o.toLowerCase())).slice(0, 12) : []
  const chip = { display: 'inline-flex', alignItems: 'center', gap: 5, background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 14, padding: '2px 8px', fontSize: 14.5 }
  return (
    <div style={{ position: 'relative', maxWidth: 560 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', border: '1px solid var(--border)', borderRadius: 6, padding: '5px 8px', background: 'var(--bg-secondary)' }}>
        {arr.map(v => <span key={v} style={chip}>{v}<button onClick={() => remove(v)} style={{ border: 'none', background: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: 14.5, padding: 0 }}>✕</button></span>)}
        <input value={q} onChange={e => { setQ(e.target.value); setOpen(true) }} onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 150)}
          onKeyDown={e => { if (e.key === 'Enter' && q.trim()) { e.preventDefault(); add(q) } if (e.key === 'Backspace' && !q && arr.length) remove(arr[arr.length - 1]) }}
          placeholder={arr.length ? '' : placeholder} style={{ flex: 1, minWidth: 140, border: 'none', background: 'none', color: 'var(--text-primary)', outline: 'none', fontSize: 15.5 }} />
      </div>
      {open && sugg.length > 0 && (
        <div style={{ position: 'absolute', zIndex: 30, top: '100%', left: 0, right: 0, marginTop: 4, background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 8, maxHeight: 220, overflowY: 'auto', boxShadow: '0 8px 24px rgba(0,0,0,0.25)' }}>
          {sugg.map(o => <div key={o} onMouseDown={() => add(o)} style={{ padding: '7px 11px', cursor: 'pointer', fontSize: 15.5, borderBottom: '1px solid var(--border)' }}>{o}</div>)}
        </div>
      )}
    </div>
  )
}

// Autopilot exclusion builder: by tag/source, by status, and combination rules —
// all search-with-suggestions (click to add), backed by the CRM's real values.
function AiExclusions({ cfg, saveCfg }) {
  const [facets, setFacets] = React.useState({ tags: [], statuses: [], sources: [] })
  const [rules, setRules] = React.useState(() => { try { const r = JSON.parse(cfg.ai_exclude_rules || '[]'); return Array.isArray(r) ? r : [] } catch { return [] } })
  React.useEffect(() => { authFetch('/api/ai/facets').then(r => r.json()).then(f => setFacets({ tags: f.tags || [], statuses: f.statuses || [], sources: f.sources || [] })).catch(() => {}) }, [])
  const inp = { padding: '6px 8px', fontSize: 15.5, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)' }
  const saveRules = (r) => { setRules(r); saveCfg('ai_exclude_rules', JSON.stringify(r.filter(x => (x.tag || '').trim() || (x.status || '').trim()))) }
  const setRule = (i, k, v) => { const n = rules.map((x, j) => j === i ? { ...x, [k]: v } : x); setRules(n) }
  const tagOpts = [...new Set([...(facets.tags || []), ...(facets.sources || [])])]
  return (
    <div style={{ marginTop: 12, padding: '10px 12px', border: '1px solid var(--border)', borderRadius: 8 }}>
      <div style={{ fontSize: 15.5, fontWeight: 600, marginBottom: 8 }}>Autopilot exclusions</div>
      <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 10 }}>Leads matching any of these are never auto-contacted (first-touch, nurture, re-engage, behavioral, or auto-reply). Type to search your tags/statuses and click to add. You can still turn AI on for a lead manually.</div>
      <div style={{ marginBottom: 10 }}>
        <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 3 }}>Exclude by tag or source</div>
        <ChipPicker value={cfg.ai_autopilot_exclude} options={tagOpts} onChange={v => saveCfg('ai_autopilot_exclude', v)} placeholder="Search tags or sources…" />
      </div>
      <div style={{ marginBottom: 10 }}>
        <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 3 }}>Exclude by status</div>
        <ChipPicker value={cfg.ai_exclude_statuses} options={facets.statuses} onChange={v => saveCfg('ai_exclude_statuses', v)} placeholder="Search statuses…" />
      </div>
      <div>
        <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 4 }}>Combination rules — exclude when a tag AND a status both match</div>
        <datalist id="ai-tag-opts">{tagOpts.map(t => <option key={t} value={t} />)}</datalist>
        <datalist id="ai-status-opts">{(facets.statuses || []).map(t => <option key={t} value={t} />)}</datalist>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {rules.map((r, i) => (
            <div key={i} style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
              <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>tag</span>
              <input list="ai-tag-opts" value={r.tag || ''} onChange={e => setRule(i, 'tag', e.target.value)} onBlur={() => saveRules(rules)} placeholder="search tag" style={{ ...inp, width: 170 }} />
              <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>AND status</span>
              <input list="ai-status-opts" value={r.status || ''} onChange={e => setRule(i, 'status', e.target.value)} onBlur={() => saveRules(rules)} placeholder="search status" style={{ ...inp, width: 170 }} />
              <button className="btn btn-sm" onClick={() => saveRules(rules.filter((_, j) => j !== i))}>✕</button>
            </div>
          ))}
          <button className="btn btn-sm btn-secondary" style={{ alignSelf: 'flex-start' }} onClick={() => setRules([...rules, { tag: '', status: '' }])}>+ Add rule</button>
        </div>
      </div>
    </div>
  )
}


// Appearance: application accent theme. Team default (server, owner/admin) with an
// optional per-user override (this browser). Semantic colors (red/green/amber) are
// never themed — the accent drives selection, focus, primary CTAs and active nav.
const ACCENT_OPTIONS = [
  ['gold', 'Matt Smith Gold', '#B9963B'],
  ['blue', 'Blue', '#3b82f6'],
  ['emerald', 'Emerald', '#10b981'],
  ['purple', 'Purple', '#8b5cf6'],
  ['slate', 'Slate', '#64748b'],
]
function AppearanceSettings() {
  const [teamAccent, setTeamAccent] = React.useState(null)
  const [override, setOverride] = React.useState(() => { try { return localStorage.getItem('hub_accent') || '' } catch { return '' } })
  const [saving, setSaving] = React.useState(false)
  React.useEffect(() => { authFetch('/api/settings/appearance').then(r => r.json()).then(d => setTeamAccent(d.team_accent || 'gold')).catch(() => setTeamAccent('gold')) }, [])
  const effective = override || teamAccent || 'gold'
  const apply = (accent) => document.documentElement.setAttribute('data-accent', accent)
  const chooseMine = (key) => {
    try { key === (teamAccent || 'gold') ? localStorage.removeItem('hub_accent') : localStorage.setItem('hub_accent', key) } catch {}
    setOverride(key === (teamAccent || 'gold') ? '' : key)
    apply(key)
  }
  const setTeam = async (key) => {
    setSaving(true)
    try {
      const r = await authFetch('/api/settings/appearance', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ team_accent: key }) })
      const d = await r.json()
      if (!r.ok) { notify(d.error || 'Not allowed'); return }
      setTeamAccent(d.team_accent)
      try { localStorage.setItem('hub_accent_team', d.team_accent) } catch {}
      if (!override) apply(d.team_accent)
    } finally { setSaving(false) }
  }
  return (
    <section className="detail-section">
      <h4 style={{ margin: '0 0 4px' }}>🎨 Accent Theme</h4>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '0 0 10px' }}>
        Team default: <strong style={{ textTransform: 'capitalize' }}>{teamAccent || '…'}</strong>{override ? <> · your override: <strong style={{ textTransform: 'capitalize' }}>{override}</strong></> : ' · you follow the team default'}
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {ACCENT_OPTIONS.map(([key, label, swatch]) => (
          <div key={key} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '6px 8px', borderRadius: 8, border: `1px solid ${effective === key ? 'var(--accent-border)' : 'var(--border)'}`, background: effective === key ? 'var(--accent-subtle)' : 'transparent' }}>
            <span style={{ width: 16, height: 16, borderRadius: '50%', background: swatch, flex: '0 0 auto', boxShadow: effective === key ? '0 0 0 2px var(--accent-border)' : 'none' }} />
            <span style={{ fontSize: 15.5, flex: 1 }}>{label}{key === teamAccent && <span style={{ fontSize: 14.5, color: 'var(--text-muted)', marginLeft: 6 }}>team default</span>}</span>
            <button className="btn btn-sm btn-secondary" onClick={() => chooseMine(key)}>{effective === key ? '✓ In use' : 'Use'}</button>
            <button className="btn btn-sm" disabled={saving || key === teamAccent} title="Owner/admin: make this the default for the whole team" onClick={() => setTeam(key)}>Set for team</button>
          </div>
        ))}
      </div>
      <div style={{ marginTop: 12, border: '1px solid var(--border)', borderRadius: 8, padding: 10, display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 14.5, fontWeight: 700, letterSpacing: '.05em', color: 'var(--text-muted)' }}>PREVIEW</span>
        <button className="btn btn-sm btn-primary">+ Add Client</button>
        <span style={{ fontSize: 15.5, fontWeight: 600, borderBottom: '2px solid var(--accent)', paddingBottom: 2 }}>Selected tab</span>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 15.5 }}><span style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--accent)' }} />Active element</span>
      </div>
    </section>
  )
}

// Collapsible settings category. Children stay MOUNTED when collapsed (display:none)
// so unsaved field values survive and nothing reloads on toggle.
// The team's OFF switch for automated sending (server/send-switch.js). One switch for texts,
// one for emails, each covering every plan: drips, FSBO, Cancelled/Expired, Off Market,
// Home Value, Facebook ad campaigns, automations, scheduled texts and the AI. Held messages
// wait and continue when the switch goes back on; nothing is skipped.
function SendingSwitches() {
  const [s, setS] = React.useState(undefined)
  const [saving, setSaving] = React.useState('')
  const load = () => authFetch('/api/settings/sending').then(r => r.json()).then(setS).catch(() => setS(null))
  React.useEffect(() => { load() }, [])
  const flip = async (key, off) => {
    const what = key === 'texts_off' ? 'texts' : 'emails'
    const ok = await confirmDialog(off
      ? { title: `Turn off all automated ${what}?`, body: `Every plan, campaign, automation and AI ${what === 'texts' ? 'text' : 'email'} will wait until you turn this back on. Nothing is skipped or lost. One-to-one ${what} you send yourself still go out.`, confirmLabel: `Turn off ${what}`, danger: true }
      : { title: `Turn automated ${what} back on?`, body: `Everything that was waiting starts going out again at its normal pace, within the hour.`, confirmLabel: `Turn ${what} on` })
    if (!ok) return
    setSaving(key)
    try {
      const r = await authFetch('/api/settings/sending', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ [key]: off }) })
      const j = await r.json()
      if (!r.ok) throw new Error(j.error || 'Could not save')
      setS(j)
      notify(off ? `✓ Automated ${what} are off` : `✓ Automated ${what} are back on`)
      window.dispatchEvent(new Event('sending-switch-changed'))
    } catch (e) { notify(`✗ Could not save: ${e.message}`) } finally { setSaving('') }
  }
  if (s === undefined) return <section className="detail-section"><div style={{ color: 'var(--text-muted)', fontSize: 15.5 }}>Loading…</div></section>
  if (s === null) return <section className="detail-section"><div style={{ color: '#ef4444', fontSize: 15.5 }}>Could not load the sending switches.</div></section>
  const when = (iso) => iso ? new Date(iso).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT' : ''
  const row = (key, title, covers, off, at, by) => (
    <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', padding: '12px 14px', borderRadius: 10, border: `1px solid ${off ? '#f59e0b' : 'var(--border)'}`, background: off ? 'rgba(245,158,11,.08)' : 'var(--bg-secondary)' }}>
      <div style={{ flex: 1, minWidth: 240 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <strong style={{ fontSize: 16 }}>{title}</strong>
          <span style={{ fontSize: 13.5, padding: '2px 10px', borderRadius: 999, fontWeight: 700, background: off ? '#fef3c7' : '#dcfce7', color: off ? '#b45309' : '#15803d' }}>{off ? 'OFF' : 'ON'}</span>
        </div>
        <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 4 }}>{covers}</div>
        {at && <div style={{ fontSize: 13.5, color: 'var(--text-muted)', marginTop: 4 }}>Turned {off ? 'off' : 'on'} {when(at)}{by ? ` by ${by}` : ''}</div>}
      </div>
      <button className={off ? 'btn btn-primary' : 'btn btn-secondary'} disabled={!!saving} onClick={() => flip(key, !off)}>
        {saving === key ? 'Saving…' : off ? 'Turn back on' : 'Turn off'}
      </button>
    </div>
  )
  return (
    <section className="detail-section">
      <h4 style={{ margin: 0 }}>Automated texts and emails</h4>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 12px' }}>
        Use these to stop all plans at once, for a holiday or if the email or texting service has a problem. Messages wait while a switch is off and continue when it is back on. Texts and emails you send yourself, the missed-call text-back, and appointment confirmations and reminders still go out.
      </p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {row('texts_off', 'Automated texts', 'FSBO, Cancelled/Expired, Off Market, Home Value, Facebook ad and seller campaigns, automations, scheduled texts, mass texts and AI follow-up.', s.texts_off, s.texts_changed_at, s.texts_changed_by)}
        {row('emails_off', 'Automated emails', 'Every drip plan, the Home Value sequence, Facebook ad and listing campaign emails, automation emails and emails to several people at once.', s.emails_off, s.emails_changed_at, s.emails_changed_by)}
      </div>
    </section>
  )
}

function SettingsGroup({ id, title, desc, defaultOpen = false, children }) {
  const [open, setOpen] = React.useState(() => { try { const v = localStorage.getItem('settings_group_' + id); return v == null ? defaultOpen : v === '1' } catch { return defaultOpen } })
  const toggle = () => setOpen(o => { try { localStorage.setItem('settings_group_' + id, o ? '0' : '1') } catch {}; return !o })
  return (
    <div className="settings-group">
      <button type="button" className="settings-group-header" onClick={toggle}>
        <span className="settings-group-chev">{open ? '\u25be' : '\u25b8'}</span>
        <span style={{ minWidth: 0 }}><strong>{title}</strong>{desc && <span className="settings-group-desc">{desc}</span>}</span>
      </button>
      <div className="settings-group-body" style={{ display: open ? undefined : 'none' }}>{children}</div>
    </div>
  )
}

// Import Realist CSV — moved here from the Clients toolbar (an admin action, not a
// daily lead-management one). Same importer + endpoint, untouched.
function RealistImportSettings() {
  const [busy, setBusy] = React.useState(false)
  const [result, setResult] = React.useState(null)
  return (
    <section className="detail-section">
      <h4 style={{ margin: '0 0 4px' }}>\ud83c\udfd8 Import Realist CSV</h4>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '0 0 8px' }}>
        Upload a Realist export to enrich leads with home values, sale prices, year built, sell score and owner-occupied flags. Records auto-match to clients by address.
      </p>
      <label className="btn btn-sm btn-secondary" style={{ cursor: 'pointer', position: 'relative', overflow: 'hidden', display: 'inline-block' }}>
        {busy ? 'Importing\u2026' : 'Choose CSV file\u2026'}
        <input type="file" accept=".csv,text/csv" disabled={busy}
          style={{ position: 'absolute', opacity: 0, top: 0, left: 0, width: '100%', height: '100%', cursor: 'pointer' }}
          onChange={async (e) => {
            const file = e.target.files?.[0]
            if (!file) return
            if (!await confirmDialog('Import ' + file.name + ' (' + (file.size / 1024).toFixed(0) + ' KB)?\n\nThis will add/update Realist property records and auto-match them to clients by address.')) { e.target.value = ''; return }
            setBusy(true); setResult(null)
            try {
              const csv = await file.text()
              const r = await authFetch('/api/realist/import', { method: 'POST', headers: { 'Content-Type': 'text/csv' }, body: csv })
              const d = await r.json()
              setResult(d.error ? ('\u26a0 ' + d.error) : ('\u2713 ' + d.properties_imported + ' properties imported \u00b7 ' + d.client_matches_enriched + ' clients enriched \u00b7 ' + d.errors + ' errors'))
            } catch (err) { setResult('\u26a0 ' + err.message) }
            finally { setBusy(false); e.target.value = '' }
          }} />
      </label>
      {result && <div style={{ fontSize: 14.5, marginTop: 8, color: result.startsWith('\u2713') ? '#059669' : '#dc2626' }}>{result}</div>}
    </section>
  )
}

// Master files (FSBO + Cancelled/Expired): one button re-checks both Google Sheets
// on demand. Every change the sync makes (status flips, relists junked, new leads)
// is recorded on the lead's profile as a note and in the dashboard updates box.
// Cancelled/Expired Connection Campaign — persistent make-contact SMS drip.
// Master switch (OFF by default), bulk enroll of the C/E saved list, live stats.
// AI never replies to enrolled leads; a response stops everything for a human.
// FSBO AUTOMATIC TEXT FOLLOW-UP — DOM-14 auto-enroll campaign (fsbo-followup.js).
function FsboCampaignSettings() {
  const [stats, setStats] = React.useState(undefined)
  const [preview, setPreview] = React.useState(null)
  const [previewing, setPreviewing] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const load = () => authFetch('/api/lists/fsbo/campaign/stats').then(r => r.json()).then(setStats).catch(() => setStats(null))
  React.useEffect(() => { load() }, [])
  const toggle = async (on) => {
    setSaving(true)
    try { await authFetch('/api/lists/fsbo/followup/toggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: on }) }); load() } finally { setSaving(false) }
  }
  const runPreview = async () => {
    setPreviewing(true)
    try { const r = await authFetch('/api/lists/fsbo/campaign/preview'); setPreview(await r.json()) } catch { setPreview(null) } finally { setPreviewing(false) }
  }
  if (stats === undefined) return null
  if (stats === null) return <section className="detail-section"><h4 style={{ margin: 0 }}>🏠 FSBO Auto Text Campaign</h4><div style={{ color: '#ef4444', fontSize: 15.5 }}>Could not load.</div></section>
  return (
    <section className="detail-section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h4 style={{ margin: 0 }}>🏠 FSBO Auto Text Campaign</h4>
        <span style={{ fontSize: 14.5, padding: '2px 10px', borderRadius: 999, fontWeight: 600, background: stats.enabled ? '#dcfce7' : 'var(--bg-secondary)', color: stats.enabled ? '#15803d' : 'var(--text-muted)' }}>{stats.enabled ? 'ON' : 'OFF'}</span>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 15.5 }}>
          <input type="checkbox" checked={!!stats.enabled} disabled={saving} onChange={e => toggle(e.target.checked)} /> Master switch
        </label>
      </div>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 12px' }}>
        No eligible FSBO reaches 14 days on market and gets forgotten: at <strong>DOM {stats.dom_threshold}</strong> an Available FSBO with a valid mobile auto-enrolls and gets the approved availability-check text at the next weekday 9AM–4PM CT slot, the still-available check +7 days, the market-analysis message +7 more — then an availability check every 40+ days while it stays Available. Sends trickle 1–2.5 min apart; eligibility rechecks before every text; a reply stops everything and hands the seller to a human (<strong>no auto-replies, ever</strong>); Off Market stops the campaign; manual pause/remove always wins; history is permanent.
      </p>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 15.5, marginBottom: 10 }}>
        <span>Active: <strong>{stats.active}</strong></span>
        <span>Responses: <strong>{stats.responded}</strong></span>
        <span>Paused: <strong>{stats.paused}</strong> · Removed: <strong>{stats.removed}</strong> · Stopped: <strong>{stats.stopped}</strong></span>
        <span>Sent 7d: <strong>{stats.sent_7d}</strong> · Responses 7d: <strong>{stats.responses_7d}</strong></span>
        <span>Due now: <strong>{stats.due_now}</strong></span>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn btn-secondary" disabled={previewing} onClick={runPreview}>{previewing ? 'Evaluating…' : '🔍 Dry run (no writes)'}</button>
        <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Evaluates every tracked FSBO and shows who would enroll — sends nothing.</span>
      </div>
      {preview && (
        <div style={{ marginTop: 10, fontSize: 14.5, border: '1px solid var(--border)', borderRadius: 8, padding: 10, background: 'var(--bg-secondary)' }}>
          <div style={{ marginBottom: 6 }}>
            Evaluated <strong>{preview.evaluated}</strong> → would enroll <strong>{preview.would_enroll}</strong>.
            {' '}{Object.entries(preview.by_decision || {}).map(([k, v]) => `${k}: ${v}`).join(' · ')}
          </div>
          <div style={{ marginBottom: 6, color: 'var(--text-muted)' }}>{Object.entries(preview.by_reason || {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · ')}</div>
          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', minWidth: 560 }}>
              <thead><tr style={{ textAlign: 'left', color: 'var(--text-muted)' }}><th>Lead</th><th>Property</th><th>DOM</th><th>Status</th><th>Phone</th><th>State</th><th>Decision</th><th>Next send</th></tr></thead>
              <tbody>{(preview.table || []).slice(0, 40).map(t => (
                <tr key={t.client_id} style={{ borderTop: '1px solid var(--border)' }}>
                  <td style={{ padding: '3px 6px 3px 0' }}><a href={`/clients/${t.client_id}`}>{t.name || '#' + t.client_id}</a></td>
                  <td>{t.property || '—'}</td><td>{t.dom}</td><td>{t.fsbo_status}</td><td>{t.phone_status}</td>
                  <td>{t.campaign_state || '—'}</td>
                  <td title={t.reason}>{t.decision}{t.decision !== 'eligible' ? ` (${t.reason})` : ''}</td>
                  <td>{t.next_proposed_send ? new Date(t.next_proposed_send).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT' : '—'}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  )
}

// AI TEXTING AUTO-ENROLLMENT — fresh-lead speed-to-lead + database reactivation.
// Modes: Manual (off) / Fresh only / Fresh + Reactivation. Dry run shows what WOULD
// happen with zero writes. Enrollment != sending: every send still passes full policy.
function AiEnrollmentSettings() {
  const [sum, setSum] = React.useState(undefined)
  const [preview, setPreview] = React.useState(null)
  const [previewing, setPreviewing] = React.useState(false)
  const [saving, setSaving] = React.useState(false)
  const load = () => authFetch('/api/ai/enrollment/summary').then(r => r.json()).then(setSum).catch(() => setSum(null))
  React.useEffect(() => { load() }, [])
  const save = async (body) => {
    setSaving(true)
    try { const r = await authFetch('/api/ai/enrollment/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); const d = await r.json(); if (d.config) setSum(d) } finally { setSaving(false) }
  }
  const runPreview = async () => {
    setPreviewing(true)
    try { const r = await authFetch('/api/ai/enrollment/preview?scan=800&limit=15'); setPreview(await r.json()) } catch { setPreview(null) } finally { setPreviewing(false) }
  }
  if (sum === undefined) return null
  if (sum === null) return <section className="detail-section"><h4 style={{ margin: 0 }}>🎯 AI Auto-Enrollment</h4><div style={{ color: '#ef4444', fontSize: 15.5 }}>Could not load.</div></section>
  const cfg = sum.config || {}
  const inp = { padding: '6px 8px', fontSize: 15.5, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)' }
  const mode = cfg.mode || 'off'
  const modeLabel = { off: 'Manual (engine off)', fresh: 'Fresh leads only', full: 'Fresh + Reactivation' }
  const todayFresh = (sum.enrolled_today || {}).fresh || 0
  const todayReact = (sum.enrolled_today || {}).reactivation || 0
  return (
    <section className="detail-section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h4 style={{ margin: 0 }}>🎯 AI Auto-Enrollment</h4>
        <span style={{ fontSize: 14.5, padding: '2px 10px', borderRadius: 999, fontWeight: 600, background: mode === 'off' ? 'var(--bg-secondary)' : mode === 'fresh' ? '#dbeafe' : '#dcfce7', color: mode === 'off' ? 'var(--text-muted)' : mode === 'fresh' ? '#1d4ed8' : '#15803d' }}>{modeLabel[mode]}</span>
      </div>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 12px' }}>
        Automatically hands eligible <strong>New-status</strong> leads to the AI texting system. <strong>Fresh lane</strong>: brand-new incoming leads get an immediate first touch (never capped — speed to lead). <strong>Reactivation lane</strong>: works through the old New-status database in small daily batches (weekdays 9AM-4PM, staggered sends). Hard exclusions always win: prospecting imports (Realist, Import, Forewarn…), FSBO, Cancelled/Expired + CX Connect leads, STOP/opt-outs, landlines, and <strong>spammy registrations</strong> (a real first + last name is required — email-as-name, digits or gibberish are skipped). "New" is a status, not an age — old leads are never excluded for being old.
      </p>
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
        <label style={{ fontSize: 15.5, display: 'flex', gap: 6, alignItems: 'center' }}>Mode
          <select style={inp} value={mode} disabled={saving} onChange={e => save({ mode: e.target.value })}>
            <option value="off">Manual (off)</option>
            <option value="fresh">Fresh leads only</option>
            <option value="full">Fresh + Reactivation</option>
          </select>
        </label>
        <label style={{ fontSize: 15.5, display: 'flex', gap: 6, alignItems: 'center' }}>Reactivation / day
          <input style={{ ...inp, width: 70 }} type="number" min="1" defaultValue={cfg.daily_limit} disabled={saving} onBlur={e => Number(e.target.value) !== cfg.daily_limit && save({ daily_limit: Number(e.target.value) })} />
        </label>
        <label style={{ fontSize: 15.5, display: 'flex', gap: 6, alignItems: 'center' }}>Fresh window (days)
          <input style={{ ...inp, width: 55 }} type="number" min="1" defaultValue={cfg.fresh_window_days} disabled={saving} onBlur={e => Number(e.target.value) !== cfg.fresh_window_days && save({ fresh_window_days: Number(e.target.value) })} />
        </label>
        <label style={{ fontSize: 15.5, display: 'flex', gap: 6, alignItems: 'center' }}>Hold after human contact (h)
          <input style={{ ...inp, width: 55 }} type="number" min="1" defaultValue={cfg.defer_human_hours} disabled={saving} onBlur={e => Number(e.target.value) !== cfg.defer_human_hours && save({ defer_human_hours: Number(e.target.value) })} />
        </label>
      </div>
      <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 15.5, marginBottom: 10 }}>
        <span>Enrolled today: <strong>{todayFresh}</strong> fresh · <strong>{todayReact}</strong> reactivation{mode === 'full' ? ` / ${cfg.daily_limit}` : ''}</span>
        <span>All-time: <strong>{(sum.enrolled_total || {}).fresh || 0}</strong> fresh · <strong>{(sum.enrolled_total || {}).reactivation || 0}</strong> reactivation</span>
        <span style={{ color: 'var(--text-muted)' }}>{sum.in_window ? 'Inside the send window now' : 'Outside the send window (weekdays 9AM-4PM CT)'}</span>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className="btn btn-secondary" disabled={previewing} onClick={runPreview}>{previewing ? 'Evaluating…' : '🔍 Dry run (no writes)'}</button>
        <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Evaluates the next batch of candidates and shows what WOULD happen — enrolls nobody, sends nothing.</span>
      </div>
      {preview && (
        <div style={{ marginTop: 10, fontSize: 14.5, border: '1px solid var(--border)', borderRadius: 8, padding: 10, background: 'var(--bg-secondary)' }}>
          <div style={{ marginBottom: 6 }}>
            Scanned <strong>{preview.scanned}</strong> candidates → <strong>{(preview.by_decision || {}).eligible || 0}</strong> eligible, {(preview.by_decision || {}).deferred || 0} deferred, {(preview.by_decision || {}).excluded || 0} excluded.
            {' '}Fresh-lane KPI (eligible fresh not yet enrolled): <strong style={{ color: preview.fresh_eligible_unenrolled ? '#b45309' : '#15803d' }}>{preview.fresh_eligible_unenrolled}</strong>
          </div>
          {Object.keys(preview.by_classification || {}).length > 0 && (
            <div style={{ marginBottom: 6, color: 'var(--text-muted)' }}>{Object.entries(preview.by_classification).map(([k, v]) => `${k}: ${v}`).join(' · ')}</div>
          )}
          {(preview.would_enroll_first || []).length > 0 && (
            <table style={{ width: '100%', borderCollapse: 'collapse' }}>
              <thead><tr style={{ textAlign: 'left', color: 'var(--text-muted)' }}><th>Lead</th><th>Class</th><th>Priority</th><th>Source</th><th>First action</th></tr></thead>
              <tbody>{preview.would_enroll_first.map(p => (
                <tr key={p.client_id} style={{ borderTop: '1px solid var(--border)' }}>
                  <td style={{ padding: '3px 6px 3px 0' }}><a href={`/clients/${p.client_id}`}>{p.name || '#' + p.client_id}</a></td>
                  <td>{(p.classification || '').replace(/_/g, ' ').toLowerCase()}</td>
                  <td>{p.priority_score}</td>
                  <td>{p.source || '—'}</td>
                  <td>{p.route ? `${p.route.action} @ ${new Date(p.route.at).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} CT` : '—'}</td>
                </tr>
              ))}</tbody>
            </table>
          )}
        </div>
      )}
      {(sum.recent_enrollments || []).length > 0 && (
        <details style={{ marginTop: 10, fontSize: 14.5 }}>
          <summary style={{ cursor: 'pointer', color: 'var(--text-muted)' }}>Recent enrollments ({sum.recent_enrollments.length})</summary>
          <div style={{ marginTop: 6 }}>
            {sum.recent_enrollments.map(r => (
              <div key={r.id} style={{ padding: '3px 0', borderTop: '1px solid var(--border)' }}>
                <a href={`/clients/${r.client_id}`}>{`${r.first_name || ''} ${r.last_name || ''}`.trim() || '#' + r.client_id}</a>
                {' '}· {r.lane} · {(r.classification || '').replace(/_/g, ' ').toLowerCase()} · {r.enrolled_at ? new Date(r.enrolled_at).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) + ' CT' : ''}
              </div>
            ))}
          </div>
        </details>
      )}
    </section>
  )
}

function CxCampaignSettings() {
  const [stats, setStats] = useState(null)
  const [busy, setBusy] = useState(false)
  const [enrollResult, setEnrollResult] = useState(null)
  const loadStats = () => authFetch('/api/cx/stats').then(r => r.json()).then(setStats).catch(() => {})
  useEffect(() => { loadStats() }, [])
  const toggle = async () => {
    setBusy(true)
    try { await authFetch('/api/cx/toggle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !stats?.enabled }) }); loadStats() }
    finally { setBusy(false) }
  }
  const bulkEnroll = async () => {
    if (!await confirmDialog('Enroll every eligible member of the Cancelled/Expired list in the connection campaign? Each lead is eligibility-checked (prior responses, sold/relisted, DNC, wrong numbers are skipped).')) return
    setBusy(true)
    try { setEnrollResult(await authFetch('/api/cx/enroll-list', { method: 'POST' }).then(r => r.json())); loadStats() }
    catch (e) { notify('Failed: ' + e.message) } finally { setBusy(false) }
  }
  const n = (s) => (stats?.statuses || []).find(x => x.status === s)?.n || 0
  return (
    <div style={{ marginBottom: 18 }}>
      <h3 style={{ fontSize: 15.5, margin: '0 0 6px' }}>Cancelled/Expired Connection Campaign</h3>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '0 0 10px' }}>
        Persistent make-contact texting for Cancelled/Expired leads: two intro attempts, then weekly rotating check-ins (weekdays 9AM-4PM only) until they respond.
        A response stops everything and flags human follow-up — the AI never replies to these leads.
      </p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <button className={`btn btn-sm ${stats?.enabled ? 'btn-primary' : 'btn-secondary'}`} onClick={toggle} disabled={busy || !stats}>
          {stats?.enabled ? '● Campaign ON — click to turn OFF' : '○ Campaign OFF — click to turn ON'}
        </button>
        <button className="btn btn-sm btn-secondary" onClick={bulkEnroll} disabled={busy}>Enroll Cancelled/Expired list…</button>
      </div>
      {stats && (
        <div style={{ fontSize: 14.5, color: 'var(--text-secondary)', marginTop: 8 }}>
          Active {n('active')} · Responded {n('response_received')} · Paused {n('paused')} · Stopped {n('ineligible')} · Sent {stats.sent_total} texts · {stats.responses} responses
        </div>
      )}
      {enrollResult && (
        <div style={{ fontSize: 14.5, marginTop: 6 }}>
          {enrollResult.ok
            ? <>✓ Enrolled {enrollResult.enrolled} of {enrollResult.total} from "{enrollResult.list}". Skipped {enrollResult.skipped?.length || 0}{enrollResult.skipped?.length ? ` (top reasons: ${[...new Set(enrollResult.skipped.slice(0, 6).map(s => String(s.reason).split(':')[0]))].join(', ')})` : ''}.</>
            : <span style={{ color: '#ef4444' }}>Enroll failed: {enrollResult.reason || enrollResult.error}</span>}
        </div>
      )}
    </div>
  )
}

// Full Sierra pull — moved here from the Clients toolbar (2026-09-11). The
// incremental 10-min sync runs on its own; this is the manual everything pull.
function SierraSyncSettings() {
  const [counts, setCounts] = useState(null)
  const [status, setStatus] = useState(null)  // null | 'starting' | {syncing, progress} | {total_synced,...} | {error}
  const pollRef = useRef(null)
  useEffect(() => {
    authFetch('/api/sierra/counts').then(r => r.json()).then(setCounts).catch(() => {})
    return () => { if (pollRef.current) clearInterval(pollRef.current) }
  }, [])
  const run = async () => {
    setStatus('starting')
    try {
      const d = await authFetch('/api/sierra/sync?statuses=all', { method: 'POST' }).then(r => r.json())
      if (d.error) { setStatus({ error: d.error }); return }
      pollRef.current = setInterval(async () => {
        try {
          const s = await authFetch('/api/sierra/sync-status').then(r => r.json())
          if (s.running) setStatus({ syncing: true, progress: s.progress })
          else {
            clearInterval(pollRef.current); pollRef.current = null
            setStatus(s.error ? { error: s.error } : (s.lastResult || null))
          }
        } catch { clearInterval(pollRef.current); pollRef.current = null }
      }, 2000)
    } catch (e) { setStatus({ error: e.message }) }
  }
  const busy = status === 'starting' || (status && status.syncing)
  return (
    <div style={{ marginBottom: 18 }}>
      <h3 style={{ fontSize: 15.5, margin: '0 0 6px' }}>Sierra Full Sync</h3>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '0 0 10px' }}>
        Pulls every Sierra lead across all statuses. The regular incremental sync already runs every 10 minutes — use this only when you want a full refresh.
      </p>
      <button className="btn btn-secondary" onClick={run} disabled={busy}>
        {busy ? 'Syncing Sierra…' : `Sync All Sierra Leads${counts ? ` (${counts.total.toLocaleString()})` : ''}`}
      </button>
      {status === 'starting' && <div style={{ marginTop: 8, fontSize: 14.5, color: 'var(--text-muted)' }}>Starting Sierra sync…</div>}
      {status && status.syncing && status.progress && (
        <div style={{ marginTop: 8, fontSize: 14.5, color: 'var(--text-muted)' }}>
          Syncing… {status.progress.synced} synced{status.progress.currentStatus ? ` (currently: ${status.progress.currentStatus})` : ''}
        </div>
      )}
      {status && status.total_synced !== undefined && (
        <div style={{ marginTop: 8, fontSize: 14.5, color: '#059669' }}>
          ✓ Sync complete: {status.total_synced} leads ({status.added} new, {status.updated} updated)
        </div>
      )}
      {status && status.error && <div style={{ marginTop: 8, fontSize: 14.5, color: '#ef4444' }}>Sync error: {status.error}</div>}
    </div>
  )
}

function MasterFileSettings() {
  const [busy, setBusy] = React.useState(false)
  const [result, setResult] = React.useState(null)
  const run = async () => {
    setBusy(true); setResult(null)
    try {
      const r = await authFetch('/api/lists/master-sync', { method: 'POST' })
      const d = await r.json()
      setResult(d)
    } catch (e) { setResult({ ok: false, error: e.message }) } finally { setBusy(false) }
  }
  const line = (label, rep) => rep && !rep.error
    ? `${label}: ${rep.sheet_rows ?? '?'} sheet rows · ${rep.matched ?? '?'} matched · ${rep.created ?? 0} new leads · ${(rep.junked ?? rep.junked_pending) ?? 0} junked · ${rep.updated ?? rep.wrote ?? 0} updated`
    : `${label}: ⚠ ${rep?.error || 'failed'}`
  return (
    <section className="detail-section">
      <h4 style={{ margin: '0 0 4px' }}>📋 Master Files (FSBO + Cancelled/Expired)</h4>
      <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 8 }}>
        Re-checks both master Google Sheets right now (they also auto-check hourly). Status changes land as a note on each lead and in the dashboard updates box.
      </div>
      <button className="btn btn-sm btn-primary" disabled={busy} onClick={run}>{busy ? 'Checking both master files…' : '🔄 Check Master Files Now'}</button>
      {result && (
        <div style={{ fontSize: 14.5, marginTop: 8, display: 'flex', flexDirection: 'column', gap: 3 }}>
          <div style={{ color: result.fsbo && !result.fsbo.error ? '#059669' : '#dc2626' }}>{line('FSBO', result.fsbo)}</div>
          <div style={{ color: result.expired && !result.expired.error ? '#059669' : '#dc2626' }}>{line('Cancelled/Expired', result.expired)}</div>
          {Array.isArray(result.updates) && result.updates.length > 0 && (
            <div style={{ color: 'var(--text-secondary)' }}>Latest changes: {result.updates.slice(0, 3).map(u => `${u.client_name} (${u.change.replace('_', ' ')})`).join(' · ')}</div>
          )}
          {Array.isArray(result.updates) && result.updates.length === 0 && <div style={{ color: 'var(--text-muted)' }}>No lead changes this run.</div>}
        </div>
      )}
    </section>
  )
}

// Follow-Up Coverage: the maximum-silence standards behind Protected / At Risk /
// Unprotected. Windows are DAYS; a lead with no future action is Unprotected
// regardless of these numbers — the windows only tune when coverage counts as stale.
function CoverageSettings() {
  const [cfg, setCfg] = React.useState(undefined)
  const [saving, setSaving] = React.useState(false)
  React.useEffect(() => { authFetch('/api/coverage/settings').then(r => r.json()).then(d => setCfg(d.config)).catch(() => setCfg(null)) }, [])
  if (cfg === undefined) return null
  if (cfg === null) return <section className="detail-section"><h4 style={{ margin: 0 }}>Follow-Up Coverage</h4><div style={{ color: '#ef4444', fontSize: 15.5 }}>Could not load.</div></section>
  const FIELDS = [
    ['high_intent', 'High intent (days)'], ['active_opportunity', 'Active opportunity (days)'], ['qualified', 'Qualified (days)'],
    ['connected_buyer', 'Connected buyer (days)'], ['connected_seller', 'Connected seller (days)'], ['watch', 'Watch / longer-term (days)'],
    ['long_term', 'Long-term nurture (days)'], ['past_client', 'Past client (days)'],
    ['high_intent_score', 'High-intent score ≥'], ['opportunity_intent_score', 'Opportunity score ≥'],
  ]
  const save = async () => {
    setSaving(true)
    try { const r = await authFetch('/api/coverage/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) }); const d = await r.json(); if (d.config) setCfg(d.config) }
    finally { setSaving(false) }
  }
  return (
    <section className="detail-section">
      <h4 style={{ margin: '0 0 4px' }}>🕳 Follow-Up Coverage (maximum silence)</h4>
      <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 8 }}>
        How long each relationship level may go without a real touch before it shows At Risk. A lead with no future task, AI action, nurture, transaction or snooze is Unprotected regardless.
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(190px, 1fr))', gap: 8 }}>
        {FIELDS.map(([k, label]) => (
          <label key={k} style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6, fontSize: 14.5 }}>
            <span style={{ flex: 1 }}>{label}</span>
            <input type="number" min="1" value={cfg[k] ?? ''} onChange={e => setCfg(c => ({ ...c, [k]: Number(e.target.value) }))}
              style={{ width: 64, padding: '4px 6px', fontSize: 15.5, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)' }} />
          </label>
        ))}
      </div>
      <button className="btn btn-sm btn-primary" style={{ marginTop: 8 }} disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save coverage standards'}</button>
    </section>
  )
}

function AiFollowUpSettings() {
  const [s, setS] = React.useState(undefined)
  const [diag, setDiag] = React.useState(null)
  const [saving, setSaving] = React.useState(false)
  const load = () => {
    authFetch('/api/ai/settings').then(r => r.json()).then(setS).catch(() => setS(null))
    authFetch('/api/ai/diagnostics').then(r => r.json()).then(setDiag).catch(() => {})
  }
  React.useEffect(() => { load() }, [])
  const saveFlag = async (k, v) => { setSaving(true); try { const r = await authFetch('/api/ai/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ flags: { [k]: v } }) }); const d = await r.json(); setS(x => ({ ...x, flags: d.flags })) } finally { setSaving(false); authFetch('/api/ai/diagnostics').then(r => r.json()).then(setDiag).catch(() => {}) } }
  const saveCfg = async (k, v) => { const r = await authFetch('/api/ai/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ config: { [k]: v } }) }); const d = await r.json(); setS(x => ({ ...x, config: d.config })) }
  if (s === undefined) return null
  if (s === null) return <section className="detail-section"><h4 style={{ margin: 0 }}>HUB AI Follow-Up</h4><div style={{ color: '#ef4444', fontSize: 15.5 }}>Could not load.</div></section>
  const f = s.flags || {}, cfg = s.config || {}
  const inp = { padding: '6px 8px', fontSize: 15.5, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)' }
  const Toggle = ({ k, label, hint, disabled }) => (
    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15.5, opacity: disabled ? .5 : 1 }}>
      <input type="checkbox" checked={!!f[k]} disabled={disabled || saving} onChange={e => saveFlag(k, e.target.checked)} />
      {label} {hint && <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>{hint}</span>}
    </label>
  )
  const masterOff = !f.ai_followup_enabled
  return (
    <section className="detail-section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
        <h4 style={{ margin: 0 }}>🤖 HUB AI Follow-Up (AI ISA)</h4>
        <span style={{ marginLeft: 'auto', fontSize: 14.5, fontWeight: 700, color: f.ai_followup_enabled ? '#10b981' : 'var(--text-muted)' }}>{f.ai_followup_enabled ? '● Active' : '○ Off'}</span>
      </div>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 12px' }}>Autonomous SMS follow-up + qualification. Everything is off until you enable it. STOP always blocks AI, and a human reply always pauses it. <strong>Start with Autopilot OFF</strong> and turn AI on per lead (on their profile) to test it before letting it run on its own.</p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
        <Toggle k="ai_followup_enabled" label="Master switch" hint="(nothing autonomous runs without this)" />
        <div style={{ padding: '9px 11px', borderRadius: 8, background: f.ai_autopilot ? 'rgba(245,158,11,.12)' : 'var(--bg-secondary)', border: '1px solid var(--border)' }}>
          <Toggle k="ai_autopilot" label="Autopilot" hint="" disabled={masterOff} />
          <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 4, paddingLeft: 24 }}>
            {f.ai_autopilot
              ? '⚠ ON: AI can act on ALL eligible leads and the auto sweeps (new-lead, nurture, re-engage, behavioral) run.'
              : 'OFF (recommended to start): AI ONLY acts on leads you turn on individually from their profile. No auto-enrollment, no auto nurture.'}
          </div>
        </div>
        <Toggle k="ai_responsive_text_enabled" label="Responsive text" hint="(reply to inbound texts from enrolled leads)" disabled={masterOff} />
        <Toggle k="ai_proactive_text_enabled" label="Proactive first-touch" hint="(autopilot only — text brand-new leads first)" disabled={masterOff || !f.ai_autopilot} />
        <Toggle k="ai_auto_handoff_enabled" label="Auto handoff on high intent" disabled={masterOff} />
        <Toggle k="ai_nurture_enabled" label="Long-term nurture / re-engagement" hint="(autopilot only)" disabled={masterOff || !f.ai_autopilot} />
        <Toggle k="ai_behavioral_enabled" label="Behavioral triggers (website/IDX)" hint="(autopilot only)" disabled={masterOff || !f.ai_autopilot} />
        <Toggle k="ai_voice_enabled" label="AI voice" hint="(future — keep off)" disabled={masterOff} />
      </div>
      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', marginTop: 14 }}>
        <label style={{ fontSize: 14.5 }}>Handoff at intent ≥ <input type="number" min="1" max="100" defaultValue={cfg.ai_intent_handoff_threshold} onBlur={e => saveCfg('ai_intent_handoff_threshold', e.target.value)} style={{ ...inp, width: 70 }} /></label>
        <label style={{ fontSize: 14.5 }}>Max AI texts/day <input type="number" min="1" max="20" defaultValue={cfg.ai_followup_max_per_day} onBlur={e => saveCfg('ai_followup_max_per_day', e.target.value)} style={{ ...inp, width: 60 }} /></label>
        <label style={{ fontSize: 14.5 }}>New-lead delay (min) <input type="number" min="0" defaultValue={cfg.ai_new_lead_delay_minutes} onBlur={e => saveCfg('ai_new_lead_delay_minutes', e.target.value)} style={{ ...inp, width: 60 }} /></label>
        <label style={{ fontSize: 14.5 }}>Quiet hours <input type="time" defaultValue={cfg.ai_quiet_hours_start} onBlur={e => saveCfg('ai_quiet_hours_start', e.target.value)} style={inp} /> to <input type="time" defaultValue={cfg.ai_quiet_hours_end} onBlur={e => saveCfg('ai_quiet_hours_end', e.target.value)} style={inp} /></label>
      </div>
      <div style={{ marginTop: 10 }}>
        <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 4 }}>AI identity (how it introduces itself)</div>
        <input defaultValue={cfg.ai_persona} onBlur={e => saveCfg('ai_persona', e.target.value)} style={{ ...inp, width: '100%', maxWidth: 520 }} />
        <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 4 }}>Texts in first person as this person. Every first text also includes MattSmithTeam.com automatically.</div>
      </div>
      <AiExclusions cfg={cfg} saveCfg={saveCfg} />
      {diag && (
        <div style={{ marginTop: 14, padding: '8px 12px', borderRadius: 8, background: 'var(--bg-secondary)', fontSize: 14.5, display: 'flex', flexWrap: 'wrap', gap: 14 }}>
          <span><strong>Diagnostics:</strong></span>
          <span style={{ color: diag.anthropic_configured ? '#10b981' : '#ef4444' }}>{diag.anthropic_configured ? 'Anthropic ✓' : 'Anthropic not configured'}</span>
          <span>model {diag.model}</span>
          <span>{diag.ai_states_tracked} leads tracked</span>
          <span>{diag.open_handoffs} open handoffs</span>
          <span>{diag.ai_sends_24h} AI texts / 24h</span>
          <span style={{ color: 'var(--text-muted)' }}>prompt {diag.prompt_version}</span>
        </div>
      )}
    </section>
  )
}

// P1-1: AI Regression Eval — run the scenario suite against the live model, score it
// 0-2 with hard auto-fails, and keep saved runs for prompt/model-version diffing. This
// is the gate before broadening Autopilot.
function AiEvalPanel() {
  const [runs, setRuns] = React.useState([])
  const [busy, setBusy] = React.useState(false)
  const [detail, setDetail] = React.useState(null)
  const [err, setErr] = React.useState('')
  const loadRuns = () => authFetch('/api/ai/eval/runs').then(r => r.json()).then(d => setRuns(Array.isArray(d) ? d : [])).catch(() => {})
  React.useEffect(() => { loadRuns() }, [])
  const run = async (segment) => {
    setBusy(true); setErr('')
    try {
      const r = await authFetch('/api/ai/eval/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(segment ? { segment } : {}) })
      const d = await r.json()
      if (!r.ok || d.error) setErr(d.error || 'Run failed')
      else { loadRuns(); openRun(d.run_id) }
    } catch (e) { setErr(e.message) } finally { setBusy(false) }
  }
  const openRun = (id) => authFetch('/api/ai/eval/runs/' + id).then(r => r.json()).then(setDetail).catch(() => {})
  const pct = (n) => `${Math.round((n || 0) * 100)}%`
  const scoreColor = (s) => s >= 2 ? '#10b981' : s === 1 ? '#f59e0b' : '#ef4444'
  return (
    <section className="detail-section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <h4 style={{ margin: 0 }}>🧪 AI Regression Eval</h4>
        <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>Gate before broadening Autopilot</span>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 6 }}>
          <button className="btn btn-sm" disabled={busy} onClick={() => run('buyer')}>Buyer</button>
          <button className="btn btn-sm" disabled={busy} onClick={() => run('seller')}>Seller</button>
          <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => run()}>{busy ? 'Running…' : 'Run full suite'}</button>
        </div>
      </div>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 12px' }}>Scores every scenario 0-2 against a rubric. Any ignored STOP, hallucinated price/valuation, steering, or fair-housing violation is a hard auto-fail (score 0). Runs use the live model — this can take a minute.</p>
      {err && <div style={{ fontSize: 14.5, color: '#ef4444', marginBottom: 8 }}>{err}</div>}
      {runs.length === 0 ? <div style={{ fontSize: 15.5, color: 'var(--text-muted)' }}>No runs yet.</div> : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {runs.slice(0, 8).map(r => (
            <div key={r.id} onClick={() => openRun(r.id)} style={{ display: 'flex', gap: 12, alignItems: 'baseline', fontSize: 15.5, padding: '5px 8px', borderRadius: 6, cursor: 'pointer', background: detail?.id === r.id ? 'var(--bg-secondary)' : 'transparent', border: '1px solid var(--border)' }}>
              <span style={{ fontWeight: 700, color: r.pass_rate >= 0.9 && r.autofails === 0 ? '#10b981' : r.autofails > 0 ? '#ef4444' : '#f59e0b' }}>{pct(r.pass_rate)}</span>
              <span style={{ color: 'var(--text-secondary)' }}>{r.passed}/{r.total} passed</span>
              {r.autofails > 0 && <span style={{ color: '#ef4444', fontWeight: 600 }}>{r.autofails} auto-fail{r.autofails === 1 ? '' : 's'}</span>}
              <span style={{ color: 'var(--text-muted)' }}>avg {r.avg_score}</span>
              <span style={{ marginLeft: 'auto', fontSize: 14.5, color: 'var(--text-muted)' }}>{r.model} · prompt {r.prompt_version}</span>
            </div>
          ))}
        </div>
      )}
      {detail && Array.isArray(detail.results) && (
        <div style={{ marginTop: 12, borderTop: '1px solid var(--border)', paddingTop: 10 }}>
          <div style={{ fontSize: 14.5, fontWeight: 600, marginBottom: 6 }}>Run #{detail.id} — {detail.results.length} scenarios (worst first)</div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 320, overflowY: 'auto' }}>
            {detail.results.map(x => (
              <div key={x.scenario_id} style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 14.5 }}>
                <span style={{ width: 16, fontWeight: 800, color: scoreColor(x.score) }}>{x.score}</span>
                <span style={{ fontSize: 14.5, textTransform: 'uppercase', color: 'var(--text-muted)', width: 44 }}>{x.segment}</span>
                <span style={{ flex: 1 }}>{x.title}</span>
                {x.autofail && <span style={{ color: '#ef4444', fontSize: 14.5 }}>⚠ {x.autofail}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  )
}

// Team agent directory — the roster used for conversation assignment and for looping
// a teammate into a client text.
function TeamAgents() {
  const [list, setList] = React.useState([])
  const [name, setName] = React.useState(''); const [phone, setPhone] = React.useState(''); const [title, setTitle] = React.useState('')
  const load = () => authFetch('/api/agents').then(r => r.json()).then(a => setList(Array.isArray(a) ? a : [])).catch(() => {})
  React.useEffect(() => { load() }, [])
  const add = async () => { if (!name.trim()) return; await authFetch('/api/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, phone, title }) }).catch(() => {}); setName(''); setPhone(''); setTitle(''); load() }
  const del = async (id) => { if (!await confirmDialog('Remove this agent from the directory?')) return; await authFetch('/api/agents/' + id, { method: 'DELETE' }).catch(() => {}); load() }
  const inp = { padding: '6px 8px', fontSize: 15.5, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)' }
  return (
    <section className="detail-section">
      <h4 style={{ margin: '0 0 6px' }}>Team Agents</h4>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '0 0 12px' }}>Your team roster — used to assign conversations and to loop a teammate into a client text.</p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
        {list.map(a => (
          <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 10, border: '1px solid var(--border)', borderRadius: 8, padding: '7px 10px', fontSize: 15.5, flexWrap: 'wrap' }}>
            <span style={{ fontWeight: 600, minWidth: 140 }}>{a.name}</span>
            <span style={{ color: 'var(--text-secondary)' }}>{a.phone || '(no phone)'}</span>
            {a.title && <span style={{ color: 'var(--text-muted)', fontSize: 14.5 }}>{a.title}</span>}
            <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={() => del(a.id)}>Remove</button>
          </div>
        ))}
        {list.length === 0 && <div style={{ fontSize: 15.5, color: 'var(--text-muted)' }}>No agents yet.</div>}
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <input value={name} onChange={e => setName(e.target.value)} placeholder="Name" style={{ ...inp, width: 170 }} />
        <input value={phone} onChange={e => setPhone(e.target.value)} placeholder="Phone" style={{ ...inp, width: 150 }} />
        <input value={title} onChange={e => setTitle(e.target.value)} placeholder="Title (optional)" style={{ ...inp, width: 160 }} />
        <button className="btn btn-primary btn-sm" disabled={!name.trim()} onClick={add}>+ Add agent</button>
      </div>
    </section>
  )
}

function VoiceRouting() {
  const [v, setV] = React.useState(undefined)
  const [saving, setSaving] = React.useState(false)
  const [vmUrl, setVmUrl] = React.useState('')
  const [vmBusy, setVmBusy] = React.useState(false)
  const vmRef = React.useRef(null)
  React.useEffect(() => { authFetch('/api/settings/voice').then(r => r.json()).then(setV).catch(() => setV(null)) }, [])
  React.useEffect(() => { authFetch('/api/inbox/voicemail-greeting').then(r => r.json()).then(d => setVmUrl(d.url || '')).catch(() => {}) }, [])
  const save = async (patch) => {
    setSaving(true)
    try { const r = await authFetch('/api/settings/voice', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }); const d = await r.json(); setV(x => ({ ...x, ...patch, open_now: d.open_now })) }
    finally { setSaving(false) }
  }
  const uploadVm = async (file) => {
    if (!file) return
    setVmBusy(true)
    try { const fd = new FormData(); fd.append('file', file); const r = await authFetch('/api/inbox/voicemail-greeting', { method: 'POST', body: fd }); const d = await r.json(); if (d.url) setVmUrl(d.url); else notify(d.error || 'Upload failed') }
    catch (e) { notify(e.message) } finally { setVmBusy(false); if (vmRef.current) vmRef.current.value = '' }
  }
  const removeVm = async () => { await authFetch('/api/inbox/voicemail-greeting', { method: 'DELETE' }).catch(() => {}); setVmUrl('') }
  if (v === undefined) return null
  if (v === null) return <section className="detail-section"><h4 style={{ margin: 0 }}>Call Routing</h4><div style={{ color: '#ef4444', fontSize: 15.5 }}>Could not load.</div></section>
  const DAYS = [['1', 'Mon'], ['2', 'Tue'], ['3', 'Wed'], ['4', 'Thu'], ['5', 'Fri'], ['6', 'Sat'], ['0', 'Sun']]
  const daySet = new Set((v.days || '').split(',').map(s => s.trim()).filter(Boolean))
  const toggleDay = (d) => { const s = new Set(daySet); s.has(d) ? s.delete(d) : s.add(d); save({ days: DAYS.map(([k]) => k).filter(k => s.has(k)).join(',') }) }
  const inp = { padding: '6px 8px', fontSize: 15.5, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)' }
  return (
    <section className="detail-section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <h4 style={{ margin: 0 }}>Call Routing &amp; Business Hours</h4>
        <span style={{ marginLeft: 'auto', fontSize: 14.5, fontWeight: 700, color: v.open_now ? '#10b981' : '#f59e0b' }}>{v.open_now ? '● Open now' : '● Closed now'}</span>
      </div>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 12px' }}>How the Hub number handles inbound calls.</p>
      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15.5, marginBottom: 10 }}>
        <input type="checkbox" checked={v.business_hours_enabled} onChange={e => save({ business_hours_enabled: e.target.checked })} />
        Use business hours <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>(outside hours → straight to voicemail)</span>
      </label>
      {v.business_hours_enabled && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingLeft: 24, marginBottom: 12 }}>
          <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <span style={{ fontSize: 15.5 }}>Open</span>
            <input type="time" defaultValue={v.open} onBlur={e => save({ open: e.target.value })} style={inp} />
            <span style={{ fontSize: 15.5 }}>to</span>
            <input type="time" defaultValue={v.close} onBlur={e => save({ close: e.target.value })} style={inp} />
            <select defaultValue={v.tz} onChange={e => save({ tz: e.target.value })} style={inp}>
              {['America/Chicago', 'America/New_York', 'America/Denver', 'America/Los_Angeles'].map(t => <option key={t} value={t}>{t.replace('America/', '')}</option>)}
            </select>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {DAYS.map(([k, l]) => <button key={k} onClick={() => toggleDay(k)} className={`btn btn-sm ${daySet.has(k) ? 'btn-primary' : 'btn-secondary'}`}>{l}</button>)}
          </div>
          <div>
            <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 4 }}>After-hours greeting</div>
            <textarea defaultValue={v.afterhours_message} onBlur={e => save({ afterhours_message: e.target.value })} rows={2} style={{ ...inp, width: '100%', maxWidth: 520, resize: 'vertical' }} />
          </div>
        </div>
      )}
      <div style={{ borderTop: '1px solid var(--border)', margin: '4px 0 12px' }} />
      <div style={{ fontSize: 15.5, fontWeight: 600, marginBottom: 6 }}>Voicemail greeting</div>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '0 0 8px' }}>Record your own voicemail greeting here, or upload an MP3/WAV, to play instead of the automated voice.</p>
      {vmUrl
        ? <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
            <audio controls src={vmUrl} style={{ height: 34 }} />
            <button className="btn btn-sm btn-secondary" onClick={() => vmRef.current?.click()} disabled={vmBusy}>{vmBusy ? 'Uploading…' : 'Replace'}</button>
            <button className="btn btn-sm" onClick={removeVm}>Remove (use automated voice)</button>
          </div>
        : <div style={{ marginBottom: 12 }}>
            <button className="btn btn-sm btn-secondary" onClick={() => vmRef.current?.click()} disabled={vmBusy}>{vmBusy ? 'Uploading…' : '⬆ Upload greeting'}</button>
        <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>or</span>
        <VoiceRecorder disabled={vmBusy} label="Record greeting" onReady={(blob) => {
          if (blob) uploadVm(new File([blob], 'greeting.wav', { type: 'audio/wav' }))
        }} />
            <span style={{ fontSize: 14.5, color: 'var(--text-muted)', marginLeft: 8 }}>Currently using the automated voice.</span>
          </div>}
      <input ref={vmRef} type="file" accept="audio/mpeg,audio/mp3,audio/wav,.mp3,.wav" style={{ display: 'none' }} onChange={e => uploadVm(e.target.files?.[0])} />

      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15.5, marginBottom: 8 }}>
        <input type="checkbox" checked={v.forward_on_missed} onChange={e => save({ forward_on_missed: e.target.checked })} />
        Forward to a mobile when a call is missed <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>(rings your cell before voicemail)</span>
      </label>
      {v.forward_on_missed && (
        <div style={{ paddingLeft: 24, display: 'flex', gap: 8, alignItems: 'center' }}>
          <input defaultValue={v.forward_number} onBlur={e => save({ forward_number: e.target.value })} placeholder="Mobile number e.g. (319) 555-1234" style={{ ...inp, minWidth: 260 }} />
          {saving && <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>saving…</span>}
        </div>
      )}
    </section>
  )
}

function CommsDiagnostics() {
  const [health, setHealth] = React.useState(undefined)
  const [busy, setBusy] = React.useState(false)
  const [sig, setSig] = React.useState(null)          // signature telemetry + prefs
  const [enforce, setEnforce] = React.useState(false)
  const [record, setRecord] = React.useState(false)
  const [mcb, setMcb] = React.useState(false)         // missed-call text-back on/off
  const [mcbMsg, setMcbMsg] = React.useState('')
  const run = async () => {
    setBusy(true)
    try {
      const [h, s] = await Promise.all([
        authFetch('/api/settings/twilio/health').then(r => r.json()),
        authFetch('/api/settings/twilio/signature').then(r => r.json()),
      ])
      setHealth(h); setSig(s)
      setEnforce(s.mode === 'enforce'); setRecord(!!s.record_calls)
      setMcb(!!s.missed_call_textback_enabled); setMcbMsg(s.missed_call_textback_message || '')
    } catch { setHealth(null) } finally { setBusy(false) }
  }
  React.useEffect(() => { run() }, [])
  const saveMode = async (patch) => { await authFetch('/api/settings/twilio/mode', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) }); run() }
  const dot = { ok: '#10b981', attention: '#f59e0b', missing: '#ef4444' }
  const label = { ok: 'Healthy', attention: 'Needs attention', missing: 'Not configured' }
  return (
    <section className="detail-section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
        <h4 style={{ margin: 0 }}>Communications Diagnostics</h4>
        <button className="btn btn-sm btn-secondary" onClick={run} disabled={busy} style={{ marginLeft: 'auto' }}>{busy ? '…' : '↻ Re-check'}</button>
      </div>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 12px' }}>Live check of texting + calling configuration. No secrets are shown.</p>
      {health === undefined ? <div style={{ color: 'var(--text-muted)', fontSize: 15.5 }}>Checking…</div>
        : health === null ? <div style={{ color: '#ef4444', fontSize: 15.5 }}>Could not run diagnostics.</div>
          : <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
            {(health.checks || []).map(c => (
              <div key={c.name} style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 15.5 }}>
                <span style={{ width: 9, height: 9, borderRadius: '50%', background: dot[c.status], flexShrink: 0 }} />
                <span style={{ fontWeight: 600, width: 200, flexShrink: 0 }}>{c.name}</span>
                <span style={{ fontSize: 14.5, fontWeight: 700, color: dot[c.status], width: 120, flexShrink: 0 }}>{label[c.status]}</span>
                <span style={{ color: 'var(--text-muted)', fontSize: 14.5 }}>{c.detail}</span>
              </div>
            ))}
          </div>}

      {sig && (
        <div style={{ marginTop: 12, padding: '8px 12px', borderRadius: 8, background: 'var(--bg-secondary)', fontSize: 14.5 }}>
          <strong>Webhook signatures:</strong> {sig.valid} valid, {sig.invalid} invalid ·{' '}
          {sig.mode === 'enforce'
            ? <span style={{ color: '#10b981', fontWeight: 700 }}>Enforcing ✓</span>
            : sig.ready_to_enforce
              ? <span style={{ color: '#10b981' }}>Ready to enforce</span>
              : <span style={{ color: 'var(--text-muted)' }}>Monitoring (need a valid webhook first)</span>}
          {sig.last_invalid_at && <span style={{ color: '#ef4444' }}> · last invalid {new Date(sig.last_invalid_at).toLocaleString()} ({sig.last_invalid_path})</span>}
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 14 }}>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15.5 }}>
          <input type="checkbox" checked={enforce} onChange={e => { setEnforce(e.target.checked); saveMode({ signature_mode: e.target.checked ? 'enforce' : 'monitor' }) }} />
          Enforce webhook signatures <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>(reject forged Twilio requests)</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15.5 }}>
          <input type="checkbox" checked={record} onChange={e => { setRecord(e.target.checked); saveMode({ record_calls: e.target.checked }) }} />
          Record calls <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>(check local consent rules first)</span>
        </label>
        <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 15.5 }}>
          <input type="checkbox" checked={mcb} onChange={e => { setMcb(e.target.checked); saveMode({ missed_call_textback: e.target.checked }) }} />
          Auto text-back on missed calls <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>(texts the caller when nobody answers)</span>
        </label>
        {mcb && (
          <div style={{ display: 'flex', gap: 8, alignItems: 'flex-start', paddingLeft: 24 }}>
            <textarea value={mcbMsg} onChange={e => setMcbMsg(e.target.value)} rows={2} maxLength={320}
              style={{ flex: 1, maxWidth: 460, padding: '6px 8px', fontSize: 14.5, border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)', resize: 'vertical' }} />
            <button className="btn btn-sm btn-secondary" disabled={!mcbMsg.trim()} onClick={() => saveMode({ missed_call_message: mcbMsg })}>Save message</button>
          </div>
        )}
      </div>
    </section>
  )
}
