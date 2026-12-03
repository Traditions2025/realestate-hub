// Outbound HTTP for the provider helpers (Sierra, FUB) and the iCal import (P0-1, 2026-12-02).
//
// None of these requests had a timeout, so one hung connection could stall a sync job
// forever - and while the sync held a transaction, hold that open with it. Every request
// made through here is now bounded:
//   - a timeout (AbortSignal) covering the whole request, body included: 30 s for reads,
//     120 s for writes (POST/PUT/PATCH/DELETE). A write is given longer because cutting
//     off a slow write that the other side DID apply is how duplicates get made;
//   - GET/HEAD only: a bounded number of retries on 429/502/503/504 or a dropped
//     connection, with exponential backoff, honouring Retry-After. A Retry-After longer
//     than we are willing to wait returns the 429 to the caller instead of sleeping on it;
//   - an optional overall deadline (deadlineMs) across every attempt and wait, for a
//     caller with a person waiting on the answer;
//   - NEVER a retry of a write. A write that timed out or lost its connection may still
//     have been applied on the other side: its error carries outcomeUnknown = true, and
//     the caller must check before trying again (search for the record it meant to
//     create) rather than repeat it blindly;
//   - a timeout is not retried either: a server that hung once tends to hang again, and
//     each retry would multiply how long the caller waits.
export const DEFAULT_TIMEOUT_MS = 30_000
export const DEFAULT_WRITE_TIMEOUT_MS = 120_000
const RETRYABLE_STATUS = new Set([429, 502, 503, 504])
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// HUB_FETCH_TIMEOUT_MS / HUB_FETCH_WRITE_TIMEOUT_MS exist so tests can prove a hung
// request is cut off without waiting. Read per call, not at import.
const envMs = (name, fallback) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : fallback }
export function fetchTimeoutMs() { return envMs('HUB_FETCH_TIMEOUT_MS', DEFAULT_TIMEOUT_MS) }
export function writeTimeoutMs() { return envMs('HUB_FETCH_WRITE_TIMEOUT_MS', DEFAULT_WRITE_TIMEOUT_MS) }

// Retry-After (RFC 9110 10.2.3) is a non-negative integer of seconds, or an HTTP-date.
// Anything else - blank, signed, fractional, hex, exponent, a bare year - is ignored
// (null), so a malformed header can neither cause an instant retry nor a long sleep.
const IMF_FIXDATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/
export function retryAfterMs(header, now = Date.now()) {
  if (header == null) return null
  const v = String(header).trim()
  if (/^\d+$/.test(v)) return Number(v) * 1000
  if (!IMF_FIXDATE.test(v)) return null
  const at = Date.parse(v)
  return Number.isNaN(at) ? null : Math.max(0, at - now)
}

const hostOf = (url) => { try { return new URL(String(url)).host } catch { return 'request' } }   // never the path: a private iCal URL carries its token there

export async function fetchWithTimeout(url, opts = {}, { retries = 2, baseDelayMs = 1000, maxRetryAfterMs = 15_000, deadlineMs = null } = {}) {
  const method = String(opts.method || 'GET').toUpperCase()
  const idempotent = method === 'GET' || method === 'HEAD'
  const deadline = deadlineMs ? Date.now() + deadlineMs : Infinity
  const remaining = () => deadline - Date.now()
  for (let attempt = 0; ; attempt++) {
    const timeoutMs = Math.max(1, Math.min(idempotent ? fetchTimeoutMs() : writeTimeoutMs(), remaining()))
    let resp
    try {
      resp = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) })
    } catch (err) {
      const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError'
      if (timedOut || !idempotent) {
        const e = new Error(timedOut
          ? `${method} ${hostOf(url)} timed out after ${timeoutMs} ms${idempotent ? '' : '; outcome unknown - the write may have been applied'}`
          : `${method} ${hostOf(url)} failed (${err?.message || err}); outcome unknown - the write may have been applied`)
        e.code = timedOut ? 'ETIMEDOUT' : (err?.code || 'ECONNFAILED')
        if (!idempotent) e.outcomeUnknown = true
        e.cause = err
        throw e
      }
      const backoff = baseDelayMs * 2 ** attempt
      if (attempt >= retries || backoff >= remaining()) throw err
      await sleep(backoff)
      continue
    }
    if (!idempotent || attempt >= retries || !RETRYABLE_STATUS.has(resp.status)) return resp
    const wait = retryAfterMs(resp.headers.get('retry-after')) ?? baseDelayMs * 2 ** attempt
    if (wait > maxRetryAfterMs || wait >= remaining()) return resp
    try { await resp.body?.cancel() } catch {}
    await sleep(wait)
  }
}
