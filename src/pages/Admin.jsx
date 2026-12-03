import { notify, confirmDialog } from '../notify'
import React, { useState, useEffect, useCallback } from 'react'
import { authFetch } from '../api'
import PasswordField from '../components/PasswordField'

// Admin command center: everything an owner/admin sets up — users & access, roles &
// permissions, the team directory, connected email inboxes, and the system audit log.
const TABS = [
  ['users', '👥 Users & Access'],
  ['roles', '🛡 Roles & Permissions'],
  ['team', '📇 Team Directory'],
  ['email', '✉ Email Inboxes'],
  ['routing', '🎯 Lead Routing'],
  ['health', '🩺 System Health'],
  ['audit', '📜 Audit Log'],
]
const ROLE_LABEL = {
  owner: 'Owner', admin: 'Admin', agent: 'Agent',
  transaction_coordinator: 'Transaction Coordinator', isa: 'ISA', marketing: 'Marketing', read_only: 'Read Only',
}
const fld = { width: '100%', padding: '8px 10px', border: '1px solid var(--border)', borderRadius: 6, background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: 15.5, boxSizing: 'border-box' }

export default function Admin() {
  const [tab, setTab] = useState('users')
  return (
    <div className="page">
      <div className="page-header">
        <h1 className="page-title">Admin</h1>
        <p className="page-subtitle">Users, roles, team, email, and the system audit log.</p>
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', margin: '4px 0 16px' }}>
        {TABS.map(([k, label]) => (
          <button key={k} onClick={() => setTab(k)} className={`btn btn-sm ${tab === k ? 'btn-primary' : 'btn-secondary'}`}>{label}</button>
        ))}
      </div>
      {tab === 'users' && <UsersAdmin />}
      {tab === 'roles' && <RolesPanel />}
      {tab === 'team' && <TeamPanel />}
      {tab === 'email' && <EmailPanel />}
      {tab === 'routing' && <RoutingPanel />}
      {tab === 'health' && <HealthPanel />}
      {tab === 'audit' && <AuditPanel />}
    </div>
  )
}

// ---------------- Users & Access ----------------
function UsersAdmin() {
  const [users, setUsers] = useState([])
  const [roles, setRoles] = useState([])
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [form, setForm] = useState({ name: '', email: '', phone: '', role: 'agent', password: '' })
  const load = useCallback(() => {
    authFetch('/api/users').then(r => r.json()).then(d => Array.isArray(d) ? setUsers(d) : setErr(d.error || 'Not permitted')).catch(() => setErr('Failed to load users'))
    authFetch('/api/users/roles').then(r => r.json()).then(d => setRoles(d.roles || [])).catch(() => {})
  }, [])
  useEffect(() => { load() }, [load])

  const add = async (e) => {
    e.preventDefault(); setErr(''); setBusy(true)
    try {
      const r = await authFetch('/api/users', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) })
      const d = await r.json()
      if (d.error) setErr(d.error)
      else { setForm({ name: '', email: '', phone: '', role: 'agent', password: '' }); load() }
    } catch (e) { setErr(e.message) } finally { setBusy(false) }
  }
  const patch = async (id, body) => { await authFetch(`/api/users/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json()).then(d => { if (d.error) notify(d.error) }); load() }
  const [pwModal, setPwModal] = useState(null)   // the user we're setting a password for
  const [newPw, setNewPw] = useState('')
  const [pwBusy, setPwBusy] = useState(false)
  const savePw = async () => {
    if (newPw.length < 8) { notify('Password must be at least 8 characters.'); return }
    setPwBusy(true)
    try {
      const d = await authFetch(`/api/users/${pwModal.id}/password`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: newPw }) }).then(r => r.json())
      if (d.error) { notify(d.error); return }
      setPwModal(null); setNewPw(''); notify('Password updated. Existing sessions for this user were signed out.'); load()
    } finally { setPwBusy(false) }
  }
  const revoke = async (u) => { if (!await confirmDialog(`Sign ${u.email} out of all devices?`)) return; await authFetch(`/api/users/${u.id}/revoke-sessions`, { method: 'POST' }); notify('All sessions revoked.') }
  const [editing, setEditing] = useState(null)   // { id, name, email }
  const saveEdit = async () => {
    const body = { name: (editing.name || '').trim(), email: (editing.email || '').trim() }
    if (!body.name || !body.email) { notify('Name and email are required.'); return }
    const d = await authFetch(`/api/users/${editing.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())
    if (d.error) { notify(d.error); return }
    setEditing(null); load()
  }

  const roleOpts = roles.length ? roles : Object.keys(ROLE_LABEL)
  return (
    <div>
      {err && <div style={{ background: 'rgba(239,68,68,.1)', border: '1px solid rgba(239,68,68,.3)', color: '#ef4444', padding: '8px 12px', borderRadius: 6, marginBottom: 12, fontSize: 15.5 }}>{err}</div>}

      {/* Set-password modal (with show/hide toggle) */}
      {pwModal && (
        <div onClick={() => setPwModal(null)} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
          <div onClick={e => e.stopPropagation()} style={{ background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 12, padding: 20, width: 380, maxWidth: '90vw' }}>
            <h4 style={{ marginTop: 0 }}>Set password</h4>
            <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '2px 0 10px' }}>{pwModal.name} · {pwModal.email}</p>
            <PasswordField value={newPw} onChange={e => setNewPw(e.target.value)} placeholder="New password (min 8 characters)" autoComplete="new-password" autoFocus inputStyle={fld} onKeyDown={e => { if (e.key === 'Enter') savePw() }} />
            <div style={{ display: 'flex', gap: 8, marginTop: 14, justifyContent: 'flex-end' }}>
              <button className="btn btn-sm" onClick={() => setPwModal(null)}>Cancel</button>
              <button className="btn btn-primary btn-sm" onClick={savePw} disabled={pwBusy}>{pwBusy ? '…' : 'Set password'}</button>
            </div>
            <p style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 8 }}>Setting a password signs this user out of all devices.</p>
          </div>
        </div>
      )}

      {/* Add user */}
      <div className="detail-section" style={{ marginBottom: 18 }}>
        <h4>Add a user</h4>
        <form onSubmit={add} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 8, alignItems: 'end' }}>
          <label style={{ fontSize: 14.5 }}>Name<input required value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} style={fld} /></label>
          <label style={{ fontSize: 14.5 }}>Email<input required type="email" value={form.email} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} style={fld} /></label>
          <label style={{ fontSize: 14.5 }}>Phone<input value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} style={fld} /></label>
          <label style={{ fontSize: 14.5 }}>Role<select value={form.role} onChange={e => setForm(f => ({ ...f, role: e.target.value }))} style={fld}>{roleOpts.map(r => <option key={r} value={r}>{ROLE_LABEL[r] || r}</option>)}</select></label>
          <label style={{ fontSize: 14.5 }}>Password (optional)<PasswordField value={form.password} onChange={e => setForm(f => ({ ...f, password: e.target.value }))} placeholder="min 8 chars, or leave blank to invite" autoComplete="new-password" inputStyle={fld} /></label>
          <button className="btn btn-primary" disabled={busy}>{busy ? 'Adding…' : '+ Add user'}</button>
        </form>
        <p style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 6 }}>Leave the password blank to create an “invited” account, then set a password later. Passwords are stored hashed (scrypt) — never in plain text.</p>
      </div>

      {/* User list */}
      <div className="detail-section">
        <h4>Users ({users.length})</h4>
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 15.5 }}>
            <thead><tr style={{ textAlign: 'left', color: 'var(--text-muted)', fontSize: 14.5, textTransform: 'uppercase', letterSpacing: '.04em' }}>
              <th style={{ padding: '6px 8px' }}>Name</th><th style={{ padding: '6px 8px' }}>Email</th><th style={{ padding: '6px 8px' }}>Role</th><th style={{ padding: '6px 8px' }}>Status</th><th style={{ padding: '6px 8px' }}>Last login</th><th style={{ padding: '6px 8px' }}>Actions</th>
            </tr></thead>
            <tbody>
              {users.map(u => (
                <tr key={u.id} style={{ borderTop: '1px solid var(--border)' }}>
                  <td style={{ padding: '7px 8px', fontWeight: 600 }}>
                    {editing?.id === u.id
                      ? <input value={editing.name} onChange={e => setEditing(s => ({ ...s, name: e.target.value }))} style={{ ...fld, padding: '4px 6px' }} />
                      : <>{u.name}{u.two_factor_enabled ? <span title="2FA on" style={{ marginLeft: 6, fontSize: 14.5 }}>🔐</span> : null}</>}
                  </td>
                  <td style={{ padding: '7px 8px', color: 'var(--text-secondary)' }}>
                    {editing?.id === u.id
                      ? <input type="email" value={editing.email} onChange={e => setEditing(s => ({ ...s, email: e.target.value }))} style={{ ...fld, padding: '4px 6px' }} />
                      : u.email}
                  </td>
                  <td style={{ padding: '7px 8px' }}>
                    <select value={u.role} onChange={e => patch(u.id, { role: e.target.value })} style={{ ...fld, width: 'auto', fontSize: 14.5, padding: '4px 6px' }}>
                      {roleOpts.map(r => <option key={r} value={r}>{ROLE_LABEL[r] || r}</option>)}
                    </select>
                  </td>
                  <td style={{ padding: '7px 8px' }}>
                    <span style={{ fontSize: 14.5, fontWeight: 700, padding: '2px 8px', borderRadius: 10, background: u.status === 'active' ? 'rgba(16,185,129,.12)' : u.status === 'invited' ? 'rgba(245,158,11,.14)' : 'rgba(239,68,68,.12)', color: u.status === 'active' ? '#10b981' : u.status === 'invited' ? '#b45309' : '#ef4444' }}>{u.status}</span>
                  </td>
                  <td style={{ padding: '7px 8px', color: 'var(--text-muted)', fontSize: 14.5 }}>{u.last_login_at ? new Date(u.last_login_at).toLocaleDateString() : '—'}</td>
                  <td style={{ padding: '7px 8px', whiteSpace: 'nowrap' }}>
                    {editing?.id === u.id ? (
                      <>
                        <button className="btn btn-primary btn-sm" onClick={saveEdit}>Save</button>{' '}
                        <button className="btn btn-sm" onClick={() => setEditing(null)}>Cancel</button>
                      </>
                    ) : (
                      <>
                        <button className="btn btn-sm" onClick={() => setEditing({ id: u.id, name: u.name, email: u.email })} title="Edit name & email">✎ Edit</button>{' '}
                        <button className="btn btn-sm" onClick={() => { setPwModal(u); setNewPw('') }} title="Set / reset password">🔑 Password</button>{' '}
                        {u.status === 'active'
                          ? <button className="btn btn-sm" onClick={() => patch(u.id, { status: 'disabled' })} title="Disable login">Disable</button>
                          : <button className="btn btn-sm" onClick={() => patch(u.id, { status: 'active' })} title="Enable login">Enable</button>}{' '}
                        <button className="btn btn-sm" onClick={() => revoke(u)} title="Sign out everywhere">Revoke</button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
              {users.length === 0 && !err && <tr><td colSpan={6} style={{ padding: 12, color: 'var(--text-muted)' }}>No users yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  )
}

// ---------------- Roles & Permissions ----------------
function RolesPanel() {
  const [data, setData] = useState(null)
  const [err, setErr] = useState('')
  useEffect(() => { authFetch('/api/users/roles').then(r => r.json()).then(d => d.error ? setErr(d.error) : setData(d)).catch(() => setErr('Failed to load')) }, [])
  if (err) return <div style={{ color: '#ef4444', fontSize: 15.5 }}>{err}</div>
  if (!data) return <div style={{ color: 'var(--text-muted)' }}>Loading…</div>
  return (
    <div className="detail-section">
      <h4>What each role can do</h4>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 10 }}>Owner has full control. Permissions are enforced server-side; route-by-route enforcement is rolling out.</p>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ borderCollapse: 'collapse', fontSize: 14.5 }}>
          <thead><tr>
            <th style={{ padding: '6px 8px', textAlign: 'left', position: 'sticky', left: 0, background: 'var(--bg-primary)' }}>Permission</th>
            {data.roles.map(r => <th key={r} style={{ padding: '6px 8px', writingMode: 'vertical-rl', transform: 'rotate(180deg)', color: 'var(--navy, var(--text-primary))', fontWeight: 700 }}>{ROLE_LABEL[r] || r}</th>)}
          </tr></thead>
          <tbody>
            {data.permissions.map(p => (
              <tr key={p} style={{ borderTop: '1px solid var(--border)' }}>
                <td style={{ padding: '5px 8px', fontFamily: 'monospace', position: 'sticky', left: 0, background: 'var(--bg-primary)' }}>{p}</td>
                {data.roles.map(r => (
                  <td key={r} style={{ padding: '5px 8px', textAlign: 'center', color: data.matrix[r]?.includes(p) ? '#10b981' : 'var(--border)' }}>{data.matrix[r]?.includes(p) ? '●' : '·'}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

// ---------------- Team Directory (team_agents) ----------------
function TeamPanel() {
  const [agents, setAgents] = useState([])
  const [form, setForm] = useState({ name: '', phone: '', title: '' })
  const load = useCallback(() => authFetch('/api/agents').then(r => r.json()).then(d => setAgents(Array.isArray(d) ? d : [])).catch(() => {}), [])
  useEffect(() => { load() }, [load])
  const add = async (e) => { e.preventDefault(); if (!form.name.trim()) return; await authFetch('/api/agents', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) }); setForm({ name: '', phone: '', title: '' }); load() }
  const remove = async (id) => { if (!await confirmDialog('Remove this teammate from the directory?')) return; await authFetch(`/api/agents/${id}`, { method: 'DELETE' }); load() }
  return (
    <div className="detail-section">
      <h4>Team directory</h4>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 10 }}>Teammates you can loop into a client text and assign conversations to. (This is the contact directory — login accounts are under “Users & Access”.)</p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
        {agents.map(a => (
          <div key={a.id} style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px' }}>
            <span style={{ fontWeight: 600 }}>{a.name}</span>
            <span style={{ color: 'var(--text-muted)', fontSize: 15.5 }}>{a.phone || '—'}</span>
            {a.title && <span style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>· {a.title}</span>}
            <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={() => remove(a.id)}>Remove</button>
          </div>
        ))}
        {agents.length === 0 && <div style={{ color: 'var(--text-muted)', fontSize: 15.5 }}>No teammates yet.</div>}
      </div>
      <form onSubmit={add} style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} placeholder="Name" style={{ ...fld, width: 'auto', flex: '1 1 150px' }} />
        <input value={form.phone} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} placeholder="Phone" style={{ ...fld, width: 'auto', flex: '1 1 130px' }} />
        <input value={form.title} onChange={e => setForm(f => ({ ...f, title: e.target.value }))} placeholder="Title (optional)" style={{ ...fld, width: 'auto', flex: '1 1 130px' }} />
        <button className="btn btn-primary">+ Add teammate</button>
      </form>
    </div>
  )
}

// ---------------- Email Inboxes (Gmail IMAP via app passwords) ----------------
function EmailPanel() {
  const [boxes, setBoxes] = useState([])
  const [form, setForm] = useState({ user: '', app_password: '' })
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const load = useCallback(() => authFetch('/api/settings/mailboxes').then(r => r.json()).then(d => setBoxes(Array.isArray(d) ? d : [])).catch(() => {}), [])
  useEffect(() => { load() }, [load])
  const add = async (e) => {
    e.preventDefault(); setBusy(true); setMsg('')
    try {
      const r = await authFetch('/api/settings/mailboxes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) })
      const d = await r.json()
      if (d.error) setMsg('⚠ ' + d.error)
      else { setMsg(d.connected ? '✓ Connected' : ('⚠ Could not connect: ' + (d.last_error || 'check the app password'))); setForm({ user: '', app_password: '' }); load() }
    } catch (e) { setMsg('⚠ ' + e.message) } finally { setBusy(false) }
  }
  const test = async (id) => { const d = await authFetch(`/api/settings/mailboxes/${id}/test`, { method: 'POST' }).then(r => r.json()); notify(d.connected ? 'Connected ✓' : 'Not connected: ' + (d.last_error || 'unknown')); load() }
  const remove = async (id) => { if (!await confirmDialog('Disconnect this inbox?')) return; await authFetch(`/api/settings/mailboxes/${id}`, { method: 'DELETE' }); load() }
  return (
    <div className="detail-section">
      <h4>Connected email inboxes</h4>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 10 }}>Connect a Gmail account with an <b>App Password</b> (Google Account → Security → 2-Step Verification → App passwords). The Hub reads client replies from these inboxes and can pull full email history.</p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 12 }}>
        {boxes.map(b => (
          <div key={b.id} style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px' }}>
            <span style={{ fontWeight: 600 }}>{b.user}</span>
            <span style={{ fontSize: 14.5, fontWeight: 700, padding: '2px 8px', borderRadius: 10, background: b.connected ? 'rgba(16,185,129,.12)' : 'rgba(239,68,68,.12)', color: b.connected ? '#10b981' : '#ef4444' }}>{b.connected ? 'connected' : 'not connected'}</span>
            {b.last_error && <span style={{ fontSize: 14.5, color: '#b45309' }}>{b.last_error}</span>}
            <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={() => test(b.id)}>Test</button>
            <button className="btn btn-sm" onClick={() => remove(b.id)}>Disconnect</button>
          </div>
        ))}
        {boxes.length === 0 && <div style={{ color: 'var(--text-muted)', fontSize: 15.5 }}>No inboxes connected yet.</div>}
      </div>
      <form onSubmit={add} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <input type="email" value={form.user} onChange={e => setForm(f => ({ ...f, user: e.target.value }))} placeholder="you@gmail.com" style={{ ...fld, width: 'auto', flex: '1 1 200px' }} />
        <input type="password" value={form.app_password} onChange={e => setForm(f => ({ ...f, app_password: e.target.value }))} placeholder="16-char app password" style={{ ...fld, width: 'auto', flex: '1 1 200px' }} />
        <button className="btn btn-primary" disabled={busy}>{busy ? 'Connecting…' : '+ Connect inbox'}</button>
        {msg && <span style={{ fontSize: 14.5, color: msg.startsWith('✓') ? '#10b981' : '#b45309' }}>{msg}</span>}
      </form>
    </div>
  )
}

// ---------------- Lead Routing ----------------
const METHOD_LABEL = { round_robin: 'Round robin', weighted: 'Weighted', specific: 'Specific agent' }
const csv = (arr) => (Array.isArray(arr) ? arr.join(', ') : '')
const fromCsv = (s) => String(s || '').split(',').map(x => x.trim()).filter(Boolean)

function RoutingPanel() {
  const [enabled, setEnabled] = useState(false)
  const [rules, setRules] = useState([])
  const [agents, setAgents] = useState([])
  const [history, setHistory] = useState([])
  const [editing, setEditing] = useState(null)
  const [runResult, setRunResult] = useState(null)
  const load = useCallback(() => {
    authFetch('/api/routing/settings').then(r => r.json()).then(d => setEnabled(!!d.enabled)).catch(() => {})
    authFetch('/api/routing/rules').then(r => r.json()).then(d => setRules(Array.isArray(d) ? d : [])).catch(() => {})
    authFetch('/api/routing/history?limit=40').then(r => r.json()).then(d => setHistory(Array.isArray(d) ? d : [])).catch(() => {})
  }, [])
  useEffect(() => { load(); authFetch('/api/agents').then(r => r.json()).then(a => setAgents(Array.isArray(a) ? a : [])).catch(() => {}) }, [load])
  const toggle = async () => { await authFetch('/api/routing/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !enabled }) }); load() }
  const del = async (id) => { if (!await confirmDialog('Delete this rule?')) return; await authFetch('/api/routing/rules/' + id, { method: 'DELETE' }); load() }
  const toggleRule = async (r) => { await authFetch('/api/routing/rules/' + r.id, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !r.enabled }) }); load() }
  const run = async (apply) => { const d = await authFetch('/api/routing/run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apply }) }).then(r => r.json()); setRunResult(d); load() }

  return (
    <div>
      {/* Master switch */}
      <div className="detail-section" style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <h4 style={{ margin: 0 }}>Automatic lead routing</h4>
          <span style={{ fontSize: 14.5, fontWeight: 700, padding: '2px 9px', borderRadius: 10, background: enabled ? 'rgba(16,185,129,.12)' : 'rgba(107,114,128,.15)', color: enabled ? '#10b981' : 'var(--text-muted)' }}>{enabled ? 'ON' : 'OFF'}</span>
          <button className={`btn btn-sm ${enabled ? '' : 'btn-primary'}`} style={{ marginLeft: 'auto' }} onClick={toggle}>{enabled ? 'Turn off' : 'Turn on'}</button>
        </div>
        <p style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 8 }}>
          {enabled
            ? 'ON — routing will assign matching leads per your rules when you run it. A lead that already has an agent is never reassigned automatically.'
            : 'OFF — nothing is being routed. Configure your rules below, then turn this on when you’re ready. Rules only take effect while this is ON.'}
        </p>
      </div>

      {/* Rules */}
      <div className="detail-section" style={{ marginBottom: 16 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <h4 style={{ margin: 0 }}>Routing rules ({rules.length})</h4>
          <button className="btn btn-primary btn-sm" style={{ marginLeft: 'auto' }} onClick={() => setEditing({ name: '', priority: 100, method: 'round_robin', conditions: {}, targets: [] })}>+ Add rule</button>
        </div>
        <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 10px' }}>Evaluated top to bottom (lowest priority number first); the first match wins.</p>
        {rules.length === 0 ? <div style={{ color: 'var(--text-muted)', fontSize: 15.5 }}>No rules yet.</div> : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {rules.map(r => (
              <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px', opacity: r.enabled ? 1 : 0.55 }}>
                <span style={{ fontSize: 14.5, color: 'var(--text-muted)', width: 34 }}>#{r.priority}</span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 600, fontSize: 15.5 }}>{r.name}</div>
                  <div style={{ fontSize: 14.5, color: 'var(--text-muted)' }}>{METHOD_LABEL[r.method] || r.method} → {(r.targets || []).map(t => t.agent + (r.method === 'weighted' ? ` (${t.weight || 1})` : '')).join(', ') || '(no agents)'}</div>
                </div>
                <button className="btn btn-sm" onClick={() => toggleRule(r)}>{r.enabled ? 'Disable' : 'Enable'}</button>
                <button className="btn btn-sm" onClick={() => setEditing(r)}>Edit</button>
                <button className="btn btn-sm" onClick={() => del(r.id)}>Delete</button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Run */}
      <div className="detail-section" style={{ marginBottom: 16 }}>
        <h4>Run on unassigned leads</h4>
        <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '4px 0 8px' }}>Preview shows what would happen without changing anything. Apply actually assigns (requires routing ON).</p>
        <div style={{ display: 'flex', gap: 8 }}>
          <button className="btn btn-sm" onClick={() => run(false)}>👁 Preview</button>
          <button className="btn btn-primary btn-sm" onClick={() => run(true)} disabled={!enabled} title={enabled ? '' : 'Turn routing on first'}>Apply</button>
        </div>
        {runResult && (
          <div style={{ marginTop: 10, fontSize: 14.5 }}>
            {!runResult.ok ? <span style={{ color: '#b45309' }}>{runResult.reason}</span> : (
              <>
                <div>{runResult.dryRun ? 'Would route' : 'Routed'} <b>{runResult.routed}</b> of {runResult.considered} unassigned leads.</div>
                {(runResult.sample || []).length > 0 && <ul style={{ margin: '6px 0 0 18px', color: 'var(--text-muted)' }}>{runResult.sample.map((s, i) => <li key={i}>{s.client} → <b>{s.agent}</b> <span style={{ opacity: .7 }}>({s.rule})</span></li>)}</ul>}
              </>
            )}
          </div>
        )}
      </div>

      {/* History */}
      <div className="detail-section">
        <h4>Recent routing history</h4>
        {history.length === 0 ? <div style={{ color: 'var(--text-muted)', fontSize: 15.5 }}>No routing has happened yet.</div> : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 14.5 }}>
            {history.map(h => (
              <div key={h.id} style={{ display: 'flex', gap: 10, borderBottom: '1px solid var(--border)', padding: '4px 0' }}>
                <span style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{h.created_at ? new Date(h.created_at.replace(' ', 'T') + 'Z').toLocaleString() : ''}</span>
                <span>#{h.client_id} → <b>{h.new_owner}</b></span>
                <span style={{ color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{h.reason}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {editing && <RuleEditor rule={editing} agents={agents} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); load() }} />}
    </div>
  )
}

function RuleEditor({ rule, agents, onClose, onSaved }) {
  const [f, setF] = useState(() => ({
    name: rule.name || '', priority: rule.priority ?? 100, method: rule.method || 'round_robin',
    conditions: rule.conditions || {}, targets: rule.targets && rule.targets.length ? rule.targets : [{ agent: '', weight: 1 }],
  }))
  const setC = (k, v) => setF(s => ({ ...s, conditions: { ...s.conditions, [k]: v } }))
  const save = async () => {
    if (!f.name.trim()) { notify('Give the rule a name.'); return }
    const targets = f.targets.filter(t => t.agent).map(t => ({ agent: t.agent, weight: Number(t.weight) || 1 }))
    if (!targets.length) { notify('Add at least one agent.'); return }
    const body = { name: f.name.trim(), priority: Number(f.priority) || 100, method: f.method, conditions: f.conditions, targets }
    const url = rule.id ? '/api/routing/rules/' + rule.id : '/api/routing/rules'
    const d = await authFetch(url, { method: rule.id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json())
    if (d.error) notify(d.error); else onSaved()
  }
  const inp = { ...fld }
  return (
    <div onClick={onClose} style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', zIndex: 1000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div onClick={e => e.stopPropagation()} style={{ background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 12, padding: 20, width: 560, maxWidth: '96vw', maxHeight: '90vh', overflowY: 'auto' }}>
        <h4 style={{ marginTop: 0 }}>{rule.id ? 'Edit rule' : 'New routing rule'}</h4>
        <div style={{ display: 'grid', gridTemplateColumns: '2fr 1fr 1.5fr', gap: 8, marginBottom: 10 }}>
          <label style={{ fontSize: 14.5 }}>Name<input value={f.name} onChange={e => setF(s => ({ ...s, name: e.target.value }))} style={inp} /></label>
          <label style={{ fontSize: 14.5 }}>Priority<input type="number" value={f.priority} onChange={e => setF(s => ({ ...s, priority: e.target.value }))} style={inp} /></label>
          <label style={{ fontSize: 14.5 }}>Method<select value={f.method} onChange={e => setF(s => ({ ...s, method: e.target.value }))} style={inp}>{Object.entries(METHOD_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        </div>
        <div style={{ fontSize: 14.5, textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--text-muted)', margin: '4px 0 6px' }}>Conditions (leave blank = matches anything)</div>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
          {[['sources', 'Sources'], ['cities', 'Cities'], ['zips', 'ZIP codes'], ['types', 'Types (buyer/seller/both)'], ['statuses', 'Statuses'], ['tags_any', 'Tags (any of)']].map(([k, label]) => (
            <label key={k} style={{ fontSize: 14.5 }}>{label}<input value={csv(f.conditions[k])} onChange={e => setC(k, fromCsv(e.target.value))} placeholder="comma-separated" style={inp} /></label>
          ))}
          <label style={{ fontSize: 14.5 }}>Min price<input type="number" value={f.conditions.price_min || ''} onChange={e => setC('price_min', e.target.value ? Number(e.target.value) : undefined)} style={inp} /></label>
          <label style={{ fontSize: 14.5 }}>Max price<input type="number" value={f.conditions.price_max || ''} onChange={e => setC('price_max', e.target.value ? Number(e.target.value) : undefined)} style={inp} /></label>
        </div>
        <div style={{ fontSize: 14.5, textTransform: 'uppercase', letterSpacing: '.05em', color: 'var(--text-muted)', margin: '12px 0 6px' }}>Assign to</div>
        {f.targets.map((t, i) => (
          <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 6 }}>
            <select value={t.agent} onChange={e => setF(s => { const ts = [...s.targets]; ts[i] = { ...ts[i], agent: e.target.value }; return { ...s, targets: ts } })} style={{ ...inp, flex: 1 }}>
              <option value="">Select agent…</option>
              {agents.map(a => <option key={a.id} value={a.name}>{a.name}</option>)}
            </select>
            {f.method === 'weighted' && <input type="number" value={t.weight} onChange={e => setF(s => { const ts = [...s.targets]; ts[i] = { ...ts[i], weight: e.target.value }; return { ...s, targets: ts } })} placeholder="weight" style={{ ...inp, width: 90 }} />}
            <button className="btn btn-sm" onClick={() => setF(s => ({ ...s, targets: s.targets.filter((_, j) => j !== i) }))}>✕</button>
          </div>
        ))}
        <button className="btn btn-sm" onClick={() => setF(s => ({ ...s, targets: [...s.targets, { agent: '', weight: 1 }] }))}>+ Add agent</button>
        <div style={{ display: 'flex', gap: 8, marginTop: 16, justifyContent: 'flex-end' }}>
          <button className="btn btn-sm" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary btn-sm" onClick={save}>Save rule</button>
        </div>
      </div>
    </div>
  )
}

// ---------------- System Health (backups + failures) ----------------
function HealthPanel() {
  const [health, setHealth] = useState(null)
  const [dbh, setDbh] = useState(null)
  const [failures, setFailures] = useState([])
  const [err, setErr] = useState('')
  const load = useCallback(() => {
    authFetch('/api/admin/health').then(r => r.json()).then(d => d.error ? setErr(d.error) : setHealth(d)).catch(() => setErr('Failed to load'))
    authFetch('/api/admin/db-health').then(r => r.json()).then(d => setDbh(d && !d.error ? d : null)).catch(() => {})
    authFetch('/api/admin/failures?state=open').then(r => r.json()).then(d => setFailures(Array.isArray(d) ? d : [])).catch(() => {})
    authFetch('/api/admin/integrations').then(r => r.json()).then(d => setIntg(d && !d.error ? d : null)).catch(() => {})
    // Recorded readings only (Phase 0, 2026-12-03): opening this panel never scans or unpacks anything.
    authFetch('/api/admin/storage').then(r => r.json()).then(d => setStorage(d && !d.error ? d : null)).catch(() => {})
  }, [])
  const [intg, setIntg] = useState(null)
  const [storage, setStorage] = useState(null)
  const exportTable = async (t) => {
    try {
      const r = await authFetch(`/api/admin/export/${t}`)
      if (!r.ok) throw new Error('export failed')
      const blob = await r.blob(); const url = URL.createObjectURL(blob)
      const a = document.createElement('a'); a.href = url; a.download = `${t}-export-${new Date().toISOString().slice(0, 10)}.csv`
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 2000)
    } catch (e) { notify('Could not export: ' + e.message) }
  }
  useEffect(() => { load() }, [load])
  const resolve = async (id) => { await authFetch(`/api/admin/failures/${id}/resolve`, { method: 'POST' }); load() }
  const resolveAll = async () => { if (!await confirmDialog('Mark all open failures resolved?')) return; await authFetch('/api/admin/failures/resolve-all', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }); load() }
  const [gBusy, setGBusy] = useState(false)
  const [gcid, setGcid] = useState('')
  const [gcsec, setGcsec] = useState('')
  const saveGConfig = async () => {
    const d = await authFetch('/api/gdrive/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_id: gcid.trim(), client_secret: gcsec.trim() }) }).then(r => r.json())
    if (d.error) notify(d.error); else { setGcid(''); setGcsec(''); load() }
  }
  const gdriveBackupNow = async () => {
    setGBusy(true)
    try { const d = await authFetch('/api/gdrive/backup-now', { method: 'POST' }).then(r => r.json()); if (d.error) notify('Backup failed: ' + d.error); else if (d.skipped) notify('Skipped: ' + d.skipped); else notify(`Backed up ${d.uploaded} (${d.sizeKb} KB) to Google Drive → Matt Smith Team Hub / Render.`); load() }
    catch (e) { notify('Backup failed: ' + e.message) } finally { setGBusy(false) }
  }
  if (err) return <div className="detail-section"><h4>System Health</h4><div style={{ color: '#ef4444', fontSize: 15.5 }}>{err}</div></div>
  const b = health?.backup
  const badge = (ok, okText, badText) => <span style={{ fontSize: 14.5, fontWeight: 700, padding: '2px 9px', borderRadius: 10, background: ok ? 'rgba(16,185,129,.12)' : 'rgba(239,68,68,.12)', color: ok ? '#10b981' : '#ef4444' }}>{ok ? okText : badText}</span>
  const gb = (n) => (n == null ? '?' : (n / 1073741824).toFixed(2) + ' GB')
  const st = storage?.reading
  return (
    <div>
      {/* Disk storage (Phase 0, 2026-12-03): last 15-minute reading, growth, thresholds. */}
      {st && (
        <div className="detail-section" style={{ marginBottom: 16 }}>
          <h4>Disk storage {badge(storage.level === 'ok', 'OK', storage.level === 'critical' ? 'CRITICAL' : 'WARNING')}</h4>
          <div style={{ fontSize: 15.5 }}>
            {gb(st.used_bytes)} used of {gb(st.total_bytes)} ({st.used_pct}%), {gb(st.free_bytes)} free.
            Database {gb(st.db_bytes)}, backups {gb(st.backups_bytes)}{st.staging_bytes ? `, temporary files ${gb(st.staging_bytes)}` : ''}.
          </div>
          <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 4 }}>
            {storage.growth?.usedPerDay7 != null ? `Growth ${Math.round(storage.growth.usedPerDay7 / 1048576)} MB/day over 7 days` : 'Growth: collecting history'}
            {storage.eta_days != null ? `; about ${Math.round(storage.eta_days)} days until ${storage.thresholds.critPct}% full` : ''}.
            {' '}Warning at {storage.thresholds.warnPct}%, critical at {storage.thresholds.critPct}%, {storage.thresholds.floorMb} MB headroom kept free of backups and other heavy jobs (helps, not a guarantee).
            {' '}Reading taken {new Date(st.at).toLocaleString()}.
          </div>
          {storage.reasons?.length > 0 && <div style={{ fontSize: 14.5, color: storage.level === 'critical' ? '#ef4444' : '#f59e0b', marginTop: 4 }}>{storage.reasons.join(' · ')}</div>}
          {storage.reservations?.length > 0 && <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 4 }}>Running: {storage.reservations.map(r => `${r.op} (${r.mb} MB)`).join(', ')}</div>}
        </div>
      )}
      {/* Integrations + queues (P2-6) */}
      {intg && (
        <div className="detail-section" style={{ marginBottom: 16 }}>
          <h4>Integrations</h4>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 12 }}>
            {Object.entries(intg.integrations).map(([k, v]) => (
              <div key={k} style={{ background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px', minWidth: 150 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>{badge(v.ok, 'OK', 'Off')}<span style={{ fontWeight: 600, fontSize: 15.5, textTransform: 'capitalize' }}>{k.replace(/_/g, ' ')}</span></div>
                <div style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 3 }}>{v.detail}</div>
              </div>
            ))}
          </div>
          <h4>Queues</h4>
          <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap' }}>
            {Object.entries(intg.queues).map(([k, v]) => (
              <div key={k} style={{ textAlign: 'center' }}>
                <div style={{ fontSize: 22, fontWeight: 800, color: v > 0 ? '#f59e0b' : 'var(--text-primary)' }}>{v}</div>
                <div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>{k.replace(/_/g, ' ')}</div>
              </div>
            ))}
          </div>
          {intg.sync?.last_error && <div style={{ fontSize: 14.5, color: '#ef4444', marginTop: 10 }}>Last sync error: {intg.sync.last_error.message}</div>}
        </div>
      )}

      {/* Data export (P2-7) */}
      <div className="detail-section" style={{ marginBottom: 16 }}>
        <h4>Data Export</h4>
        <p style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 0 }}>Download your data as CSV. Secrets, logins, and keys are never exported.</p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {['clients', 'transactions', 'tasks', 'notes', 'communications'].map(t => (
            <button key={t} className="btn btn-sm btn-secondary" onClick={() => exportTable(t)}>⬇ {t}.csv</button>
          ))}
        </div>
      </div>

      {/* Database */}
      <div className="detail-section" style={{ marginBottom: 16 }}>
        <h4>Database</h4>
        {!dbh ? <div style={{ color: 'var(--text-muted)' }}>Loading…</div> : (
          <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', fontSize: 15.5 }}>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Integrity</div>{badge(dbh.integrity_ok, `✓ ${dbh.quick_check}`, `⚠ ${dbh.quick_check || 'unknown'}`)}</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Size</div>{dbh.size_mb} MB</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Persistent</div>{badge(dbh.is_persistent, 'yes (disk)', 'no (ephemeral)')}</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Journal</div>{dbh.journal_mode || '—'}</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Tables</div>{dbh.tables ?? '—'}</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Migrations</div>{dbh.migrations ?? '—'}</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Clients</div>{dbh.clients?.toLocaleString?.() ?? '—'}</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Sync errors (24h)</div>{badge(!dbh.recent_sync_errors, '0', String(dbh.recent_sync_errors))}</div>
          </div>
        )}
      </div>

      {/* Backups */}
      <div className="detail-section" style={{ marginBottom: 16 }}>
        <h4>Backups</h4>
        {!b ? <div style={{ color: 'var(--text-muted)' }}>Loading…</div> : (
          <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', fontSize: 15.5 }}>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Status</div>{badge(b.ok, '✓ Healthy', '⚠ Attention')}</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Newest backup</div>{b.newest ? `${b.newest.name.replace('realestate-hub.db.', '')} · ${b.newest.sizeKb} KB` : '— none —'}</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Age</div>{b.age_hours != null ? `${b.age_hours}h ` : '—'}{badge(!b.stale, 'fresh', 'stale')}</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Verified usable</div>{badge(b.verified, `✓ integrity ok${b.verify?.clients != null ? ` · ${b.verify.clients} clients` : ''}`, '⚠ not verified')}</div>
            <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Total on disk</div>{b.count}</div>
          </div>
        )}
        <p style={{ fontSize: 14.5, color: 'var(--text-muted)', marginTop: 8 }}>Each backup is opened and integrity-checked, so “verified usable” means a real, restorable database — not just that the backup job ran.</p>
      </div>

      {/* Off-site backup: Google Drive */}
      <div className="detail-section" style={{ marginBottom: 16 }}>
        <h4>Off-site backup — Google Drive</h4>
        {(() => {
          const g = health?.gdrive
          if (!g) return <div style={{ color: 'var(--text-muted)' }}>Loading…</div>
          if (!g.oauth_configured) return (
            <div style={{ fontSize: 15.5 }}>
              <div style={{ color: '#b45309', marginBottom: 8 }}>⚠ Not set up yet. Create a Google OAuth client, then paste it here (one-time).</div>
              <ol style={{ fontSize: 14.5, color: 'var(--text-muted)', lineHeight: 1.7, margin: '0 0 10px 18px' }}>
                <li>Google Cloud Console → APIs &amp; Services → <b>Enable the Google Drive API</b>.</li>
                <li>Credentials → Create OAuth client ID → type <b>Web application</b>.</li>
                <li>Add this Authorized redirect URI: <code style={{ background: 'var(--bg-secondary)', padding: '1px 5px', borderRadius: 4 }}>{window.location.origin}/api/gdrive/callback</code></li>
                <li>OAuth consent screen → add your Google account as a <b>Test user</b>.</li>
                <li>Paste the Client ID &amp; Secret below, Save, then click Connect.</li>
              </ol>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <input value={gcid} onChange={e => setGcid(e.target.value)} placeholder="Client ID" style={{ ...fld, flex: '1 1 240px', width: 'auto' }} />
                <input value={gcsec} onChange={e => setGcsec(e.target.value)} placeholder="Client Secret" style={{ ...fld, flex: '1 1 200px', width: 'auto' }} />
                <button className="btn btn-primary btn-sm" onClick={saveGConfig} disabled={!gcid.trim() || !gcsec.trim()}>Save</button>
              </div>
            </div>
          )
          if (!g.connected) return (
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 15.5, color: 'var(--text-muted)' }}>Not connected. Backups go to <b>{g.folder}</b>.</span>
              <a className="btn btn-primary btn-sm" href="/api/gdrive/connect">🔗 Connect Google Drive</a>
            </div>
          )
          return (
            <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap', fontSize: 15.5, alignItems: 'center' }}>
              <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Status</div>{badge(true, '✓ Connected', '')}</div>
              <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Folder</div>{g.folder}</div>
              <div><div style={{ fontSize: 14.5, color: 'var(--text-muted)', textTransform: 'uppercase' }}>Last off-site backup</div>{g.last_backup_at ? `${new Date(g.last_backup_at).toLocaleString()}${g.last_backup_kb ? ` · ${g.last_backup_kb} KB` : ''}` : '— none yet —'}</div>
              <button className="btn btn-sm" onClick={gdriveBackupNow} disabled={gBusy}>{gBusy ? 'Backing up…' : '⤒ Back up now'}</button>
              <a className="btn btn-sm" href="/api/gdrive/connect" title="Reconnect a different Google account">Reconnect</a>
            </div>
          )
        })()}
      </div>

      {/* Failures */}
      <div className="detail-section">
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <h4 style={{ margin: 0 }}>Open failures ({failures.length})</h4>
          {failures.length > 0 && <button className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={resolveAll}>Resolve all</button>}
          <button className="btn btn-sm" onClick={load}>↻ Refresh</button>
        </div>
        <p style={{ fontSize: 14.5, color: 'var(--text-muted)', margin: '6px 0 8px' }}>Failed sends, backups, and background jobs — nothing is silently lost.</p>
        {failures.length === 0 ? (
          <div style={{ color: '#10b981', fontSize: 15.5 }}>✓ No open failures.</div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {failures.map(f => (
              <div key={f.id} style={{ display: 'flex', alignItems: 'center', gap: 10, background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px' }}>
                <span style={{ fontSize: 14.5, fontWeight: 700, textTransform: 'uppercase', padding: '2px 7px', borderRadius: 8, background: 'rgba(239,68,68,.12)', color: '#ef4444' }}>{f.kind}</span>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontSize: 15.5, fontWeight: 600 }}>{f.summary || '(no summary)'}{f.retry_count > 0 && <span style={{ fontSize: 14.5, color: 'var(--text-muted)', fontWeight: 400 }}> · recurred {f.retry_count}×</span>}</div>
                  <div style={{ fontSize: 14.5, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{f.last_error}</div>
                </div>
                <span style={{ fontSize: 14.5, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{f.updated_at ? new Date(f.updated_at.replace(' ', 'T') + 'Z').toLocaleString() : ''}</span>
                <button className="btn btn-sm" onClick={() => resolve(f.id)}>Resolve</button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}

// ---------------- Audit Log ----------------
function AuditPanel() {
  const [rows, setRows] = useState([])
  const [err, setErr] = useState('')
  useEffect(() => { authFetch('/api/users/audit?limit=200').then(r => r.json()).then(d => Array.isArray(d) ? setRows(d) : setErr(d.error || 'Not permitted')).catch(() => setErr('Failed to load')) }, [])
  if (err) return <div className="detail-section"><h4>Audit log</h4><div style={{ color: '#ef4444', fontSize: 15.5 }}>{err}</div></div>
  return (
    <div className="detail-section">
      <h4>System audit log</h4>
      <p style={{ fontSize: 14.5, color: 'var(--text-muted)', marginBottom: 10 }}>Logins, user/role changes, password resets, and permission checks. Newest first.</p>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 14.5 }}>
          <thead><tr style={{ textAlign: 'left', color: 'var(--text-muted)', fontSize: 14.5, textTransform: 'uppercase' }}>
            <th style={{ padding: '5px 8px' }}>When</th><th style={{ padding: '5px 8px' }}>Action</th><th style={{ padding: '5px 8px' }}>Actor</th><th style={{ padding: '5px 8px' }}>Target</th><th style={{ padding: '5px 8px' }}>IP</th>
          </tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.id} style={{ borderTop: '1px solid var(--border)' }}>
                <td style={{ padding: '5px 8px', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{r.created_at ? new Date(r.created_at.replace(' ', 'T') + 'Z').toLocaleString() : ''}</td>
                <td style={{ padding: '5px 8px', fontFamily: 'monospace' }}>{r.action}</td>
                <td style={{ padding: '5px 8px' }}>{r.actor || '—'}</td>
                <td style={{ padding: '5px 8px', color: 'var(--text-muted)' }}>{r.entity_type ? `${r.entity_type}${r.entity_id ? ' #' + r.entity_id : ''}` : '—'}</td>
                <td style={{ padding: '5px 8px', color: 'var(--text-muted)', fontSize: 14.5 }}>{r.ip_address || ''}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={5} style={{ padding: 12, color: 'var(--text-muted)' }}>No audit entries yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
