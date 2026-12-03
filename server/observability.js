// Observability: name what freezes the Hub (2026-12-03).
//
// better-sqlite3 is synchronous and the whole Hub is one Node process, so a single
// slow request stalls every other request, the scheduler and the health check at
// once. On 3 Dec the log showed the process silent for 25 minutes (08:16-08:41 CT)
// and recovering on its own, with nothing saying which request did it. These two
// tools make the next freeze diagnosable from the log alone. They only log; they
// change no behaviour.
//
//   slowRequestLogger()  one line for any request slower than SLOW_REQUEST_MS
//                        (default 2000): method, path, status, duration, and
//                        whether the client gave up first.
//   startStallWatch()    a heartbeat every 10 s. If it fires late, the event loop
//                        was blocked; it logs for how long and which requests were
//                        running when the block began.
//
// How the culprit is identified: while the loop is blocked, no new request can even
// start (the middleware itself needs the loop), so requests queued behind a block
// start only after it ends. A request that started BEFORE the heartbeat was due and
// finished AFTER it (or is still running) was running when the block began; the
// longest of those is the cause. By the time the late heartbeat fires the culprit has
// usually just finished, so recently finished requests are kept for a short while.
// If no request matches, the block came from a scheduled job or other internal work.
//
// Privacy: only req.method and req.path are logged. Never the query string (some
// media/stream URLs carry a session token there), never headers, never bodies.
import { performance } from 'perf_hooks'

const SLOW_MS = Math.max(100, Number(process.env.SLOW_REQUEST_MS) || 2000)
const TICK_MS = 10000
const STALL_MS = 5000          // a heartbeat this late means the loop was blocked
const RECENT_MAX = 300         // recently finished requests kept for attribution

const inFlight = new Map()     // id -> { method, path, start }
const recent = []              // { method, path, start, end }, newest last
let nextId = 1

const fmt = ms => (ms >= 10000 ? `${(ms / 1000).toFixed(0)}s` : `${Math.round(ms)}ms`)

export function slowRequestLogger({ thresholdMs = SLOW_MS, log = console.warn } = {}) {
  return function slowRequest(req, res, next) {
    const id = nextId++
    const start = performance.now()
    const entry = { method: req.method, path: req.path, start }
    inFlight.set(id, entry)
    let done = false
    const finish = aborted => {
      if (done) return
      done = true
      inFlight.delete(id)
      const end = performance.now()
      recent.push({ ...entry, end })
      if (recent.length > RECENT_MAX) recent.splice(0, recent.length - RECENT_MAX)
      if (end - start >= thresholdMs) {
        log(`[slow] ${req.method} ${req.path} ${aborted ? 'aborted-by-client' : res.statusCode} ${fmt(end - start)}`)
      }
    }
    res.on('finish', () => finish(false))
    res.on('close', () => finish(!res.writableFinished))
    next()
  }
}

// Requests that were running at time `t`: started before it, and finished after it
// or still running. Longest first. Exported for tests.
export function runningAt(t, now = performance.now()) {
  const out = []
  for (const r of recent) if (r.start < t && r.end > t) out.push({ method: r.method, path: r.path, ms: r.end - r.start, done: true })
  for (const r of inFlight.values()) if (r.start < t) out.push({ method: r.method, path: r.path, ms: now - r.start, done: false })
  return out.sort((a, b) => b.ms - a.ms)
}

export function startStallWatch({ tickMs = TICK_MS, stallMs = STALL_MS, log = console.warn } = {}) {
  let last = performance.now()
  const timer = setInterval(() => {
    const now = performance.now()
    const due = last + tickMs
    const late = now - due
    if (late >= stallMs) {
      const culprits = runningAt(due, now).slice(0, 4)
        .map(r => `${r.method} ${r.path} (${fmt(r.ms)}${r.done ? '' : ', still running'})`)
      log(`[stall] event loop blocked ~${fmt(late)}` +
        `; running when it began: ${culprits.length ? culprits.join(', ') : 'no request (a scheduled job or other internal work)'}` +
        `; requests in flight now: ${inFlight.size}` +
        `; rss ${Math.round(process.memoryUsage().rss / 1048576)}MB`)
    }
    last = now
  }, tickMs)
  timer.unref()
  return () => clearInterval(timer)
}
