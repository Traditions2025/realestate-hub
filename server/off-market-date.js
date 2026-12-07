// ONE stored format for clients.off_market_date: 'YYYY-MM-DD' (John, 2026-12-07).
//
// The Expired master sheet sends 'MM/DD/YYYY' and was saved as-is, while the Hub's own date
// box saves 'YYYY-MM-DD'. Two formats broke the Off Market Date sort and filter (date() reads
// only one) and left the profile's date box blank. Every writer passes the value through
// toOffMarketDay(), and initDb converts anything already stored.
//
// Only a slash or dash month/day/year is rewritten. A value that already starts 'YYYY-MM-DD'
// is left exactly as it is, time included: the 48 hour Cancelled hold reads the time when one
// is there. Anything unrecognised is kept as it arrived rather than lost.
export function toOffMarketDay(v) {
  if (v == null) return v
  const s = String(v).trim()
  const m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4}|\d{2})$/)
  if (!m) return s
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])
  const mo = Number(m[1]), d = Number(m[2])
  const dt = new Date(Date.UTC(y, mo - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return s   // 13/45/2026 etc.
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

// Rewrites every stored 'MM/DD/YYYY' to 'YYYY-MM-DD' in one transaction. Idempotent: once
// converted nothing matches, so later boots find no rows. Returns how many changed.
// updated_at is not touched: the date is the same, only how it is written changes.
export function convertStoredOffMarketDates(db, withTransaction) {
  const rows = db.all("SELECT id, off_market_date FROM clients WHERE off_market_date IS NOT NULL AND off_market_date != '' AND off_market_date NOT LIKE '____-%'")
  const changes = rows.map(r => [toOffMarketDay(r.off_market_date), r.id]).filter(([v], i) => v !== rows[i].off_market_date)
  if (!changes.length) return 0
  withTransaction(() => { for (const [v, id] of changes) db.run('UPDATE clients SET off_market_date=? WHERE id=?', [v, id]) })
  return changes.length
}
