import React, { useState, useRef, useEffect } from 'react'

// Searchable template picker. Replaces the plain "Insert template…" <select> everywhere
// we compose a text/email: a button that opens a search box + filtered list. Clicking a
// template calls onPick(template). Matches on both the template name and its body.
//
// `field` (John, 2026-12-08): the same search shown as a full-width form field that names
// the chosen template, for the Bulk Email and lead Email composers that used a long
// <select>. Entries marked `special: true` (Custom, Homes They Viewed) always show at the
// top, whatever is typed.
export default function TemplatePicker({ templates, onPick, label = 'Insert template', field = false, disabled = false }) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const ref = useRef(null)
  const list = Array.isArray(templates) ? templates : []
  useEffect(() => {
    if (!open) return
    const onDoc = (e) => { if (ref.current && !ref.current.contains(e.target)) setOpen(false) }
    const onEsc = (e) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', onDoc)
    document.addEventListener('keydown', onEsc)
    return () => { document.removeEventListener('mousedown', onDoc); document.removeEventListener('keydown', onEsc) }
  }, [open])
  const plain = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
  const needle = q.trim().toLowerCase()
  const filtered = needle ? list.filter(t => t.special || (t.name || '').toLowerCase().includes(needle) || plain(t.body).toLowerCase().includes(needle)) : list
  const real = list.filter(t => !t.special).length
  const anyReal = filtered.some(t => !t.special)
  const toggle = () => { if (disabled) return; setOpen(o => !o); setQ('') }
  return (
    <div ref={ref} style={{ position: 'relative', display: field ? 'block' : 'inline-block' }}>
      {field
        ? <button type="button" disabled={disabled} onClick={toggle} title="Search the saved templates"
            style={{ width: '100%', display: 'flex', alignItems: 'center', gap: 8, textAlign: 'left', padding: '8px 12px', background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 8, color: 'var(--text-primary)', fontSize: 15.5, fontFamily: 'inherit', fontWeight: 400, cursor: disabled ? 'default' : 'pointer' }}>
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
            <span style={{ color: 'var(--text-muted)', fontSize: 14.5, whiteSpace: 'nowrap' }}>🔍 {real} templates ▾</span>
          </button>
        : <button type="button" className="btn btn-sm btn-secondary" onClick={toggle} style={{ fontSize: 14.5 }}
            title="Search and insert a saved template">📄 {label}{list.length ? ` (${list.length})` : ''} ▾</button>}
      {open && (
        <div style={{ position: 'absolute', zIndex: 70, top: '100%', left: 0, marginTop: 4, width: field ? '100%' : 300, maxWidth: field ? '100%' : '86vw', background: 'var(--bg-primary)', border: '1px solid var(--border)', borderRadius: 8, boxShadow: '0 12px 32px rgba(0,0,0,0.28)', overflow: 'hidden' }}>
          <input autoFocus value={q} onChange={e => setQ(e.target.value)} placeholder="Search templates…"
            style={{ width: '100%', boxSizing: 'border-box', padding: '8px 10px', fontSize: 15.5, border: 'none', borderBottom: '1px solid var(--border)', background: 'var(--bg-secondary)', color: 'var(--text-primary)', outline: 'none' }} />
          <div style={{ maxHeight: 280, overflowY: 'auto' }}>
            {filtered.map(t => (
              <div key={t.id} onClick={() => { onPick(t); setOpen(false) }}
                style={{ padding: '8px 11px', cursor: 'pointer', borderBottom: '1px solid var(--border)' }}
                onMouseEnter={e => { e.currentTarget.style.background = 'var(--bg-secondary)' }}
                onMouseLeave={e => { e.currentTarget.style.background = 'transparent' }}>
                <div style={{ fontWeight: 600, fontSize: 14.5, color: 'var(--text-primary)' }}>{t.name || '(untitled)'}</div>
                {t.body && !t.special && <div style={{ fontSize: 14.5, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{plain(t.body).slice(0, 70)}</div>}
              </div>
            ))}
            {!anyReal && <div style={{ padding: '12px', fontSize: 14.5, color: 'var(--text-muted)' }}>{real ? 'No templates match.' : 'No templates yet.'}</div>}
          </div>
        </div>
      )}
    </div>
  )
}
