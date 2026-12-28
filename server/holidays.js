// US federal holidays (incl. the weekend-observed dates), evaluated on the
// America/Chicago calendar. Used to make sure no automated email/text is sent on
// a holiday — sends that would land on one get pushed to the next non-holiday day.
const _cache = {}
const fmt = (y, m, d) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
const dow = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay() // 0=Sun … 6=Sat

function nthWeekday(y, m, weekday, n) {
  let c = 0
  for (let d = 1; d <= 31; d++) { const dt = new Date(Date.UTC(y, m - 1, d)); if (dt.getUTCMonth() !== m - 1) break; if (dt.getUTCDay() === weekday && ++c === n) return d }
  return null
}
function lastWeekday(y, m, weekday) {
  let last = null
  for (let d = 1; d <= 31; d++) { const dt = new Date(Date.UTC(y, m - 1, d)); if (dt.getUTCMonth() !== m - 1) break; if (dt.getUTCDay() === weekday) last = d }
  return last
}
// add a fixed-date holiday plus its observed date (Sat→Fri, Sun→Mon)
function addFixed(set, y, m, d) {
  set.add(fmt(y, m, d))
  const w = dow(y, m, d)
  if (w === 6) { const p = new Date(Date.UTC(y, m - 1, d - 1)); set.add(fmt(p.getUTCFullYear(), p.getUTCMonth() + 1, p.getUTCDate())) }
  else if (w === 0) { const n = new Date(Date.UTC(y, m - 1, d + 1)); set.add(fmt(n.getUTCFullYear(), n.getUTCMonth() + 1, n.getUTCDate())) }
}
function holidaysForYear(y) {
  if (_cache[y]) return _cache[y]
  const s = new Set()
  addFixed(s, y, 1, 1)                       // New Year's Day
  s.add(fmt(y, 1, nthWeekday(y, 1, 1, 3)))   // MLK Jr — 3rd Mon Jan
  s.add(fmt(y, 2, nthWeekday(y, 2, 1, 3)))   // Presidents' Day — 3rd Mon Feb
  s.add(fmt(y, 5, lastWeekday(y, 5, 1)))     // Memorial Day — last Mon May
  addFixed(s, y, 6, 19)                      // Juneteenth
  addFixed(s, y, 7, 4)                       // Independence Day
  s.add(fmt(y, 9, nthWeekday(y, 9, 1, 1)))   // Labor Day — 1st Mon Sep
  // Columbus Day (2nd Mon Oct) is deliberately NOT here. It is a federal holiday but a
  // normal working day for most of the people we text and email, so pausing on it just
  // cost us a day of touches for no benefit (John, 2026-10-12: "Columbus Day is not widely
  // celebrated as in no texting day so we can turn texting and email on today").
  // This list is "days our audience is not at work", not "days federal offices are shut".
  addFixed(s, y, 11, 11)                     // Veterans Day
  s.add(fmt(y, 11, nthWeekday(y, 11, 4, 4))) // Thanksgiving — 4th Thu Nov
  // The day after Thanksgiving. Not a federal holiday, but nobody we email or text
  // is at work, which is the test this list applies (Leon, 2026-11-25: nothing goes
  // out 26 or 27 Nov). Same reasoning that removed Columbus Day, inverted.
  s.add(fmt(y, 11, nthWeekday(y, 11, 4, 4) + 1))
  addFixed(s, y, 12, 25)                     // Christmas Day
  if (dow(y + 1, 1, 1) === 6) s.add(fmt(y, 12, 31)) // next New Year observed on Dec 31
  // Christmas Eve, New Year's Eve and Jan 2: no automated texts either (John, 2026-12-18:
  // "should be no emails, no auto text, no drip, on those days"). Same five days as the
  // email blackout below, so texts, emails and drips all stop together.
  s.add(fmt(y, 12, 24)); s.add(fmt(y, 12, 31)); s.add(fmt(y, 1, 2))
  // One-off 2026 holiday break, TEXTS (John, 2026-12-24: nothing until Jan 4; then
  // 2026-12-28: "turn on texting only for today until 12/30 ... but not for emails yet").
  // Automated texts are off Dec 24-27 and Dec 31 - Jan 3, and back on Dec 28, 29 and 30.
  // Emails stay off for the whole break: see EMAIL_BREAK_2026 below.
  if (y === 2026) for (let d = 24; d <= 27; d++) s.add(fmt(2026, 12, d))
  if (y === 2027) s.add('2027-01-03')
  _cache[y] = s
  return s
}
const chicagoYMD = (dateLike) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit' }).format(dateLike instanceof Date ? dateLike : new Date(dateLike))

export function isUsHoliday(dateLike = new Date()) {
  const ymd = chicagoYMD(dateLike)
  return holidaysForYear(Number(ymd.slice(0, 4))).has(ymd)
}
// If the instant lands on a holiday (Chicago), move it forward a day at a time
// (keeping the clock time) until it's not a holiday.
export function bumpPastHolidays(iso) { return bumpPast(iso, isUsHoliday) }
function bumpPast(iso, isBlocked) {
  let d = new Date(iso), guard = 0
  while (isBlocked(d) && guard++ < 25) d = new Date(d.getTime() + 86400000)
  return d.toISOString()
}

// NO EMAIL on these days, every year (John, 2026-12-10: "block all emails on dec 24 and 25
// and 31 and January 1 and 2"). Kept apart from the holiday list above because that one
// stops texts too, and John asked for email only.
const EMAIL_BLACKOUT_MMDD = new Set(['12-24', '12-25', '12-31', '01-01', '01-02'])
// One-off 2026 holiday break, EMAILS: no automated email or drip from Dec 24 2026 through
// Jan 3 2027, back on Monday Jan 4 (John, 2026-12-24), even on Dec 28-30 when texts are
// back on (John, 2026-12-28: "only texting ... but not for emails yet").
const EMAIL_BREAK_2026 = (ymd) => ymd >= '2026-12-24' && ymd <= '2027-01-03'
export function isEmailBlackoutDay(dateLike = new Date()) {
  const ymd = chicagoYMD(dateLike)
  return EMAIL_BLACKOUT_MMDD.has(ymd.slice(5)) || EMAIL_BREAK_2026(ymd)
}
// Every day automated email stays quiet: the blackout days plus the US holidays.
export function isNoEmailDay(dateLike = new Date()) {
  return isUsHoliday(dateLike) || isEmailBlackoutDay(dateLike)
}
export function bumpPastNoEmailDays(iso) { return bumpPast(iso, isNoEmailDay) }
