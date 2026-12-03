// Outbound HTTP for the provider helpers (Sierra, FUB) and the iCal import (P0-1, 2026-12-02).
//
// None of these requests had a timeout, so one hung connection could stall a sync job
// forever - and while the sync held a transaction, hold that open with it. Every request
// made through here is now bounded:
//   - a timeout (AbortSignal) covering the whole request, body included;
//   - GET/HEAD only: a bounded number of retries on 429/502/503/504 or a dropped
//     connection, with exponential backoff, honouring Retry-After. A Retry-After longer
//     than we are willing to wait returns the 429 to the caller instead of sleeping on it;
//   - NEVER a retry of POST/PUT/DELETE: a write that failed or timed out may still have
//     been applied on the other side, and repeating it could duplicate it;
//   - a timeout is not retried either: a server that hung once tends to hang again, and
//     each retry would multiply how long the caller waits.
export const DEFAULT_TIMEOUT_MS = 30_000
const RETRYABLE_STATUS = new Set([429, 502, 503, 504])
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// HUB_FETCH_TIMEOUT_MS exists so tests can prove a hung request is cut off without
// waiting 30 seconds. Read per call, not at import.
export function fetchTimeoutMs() {
  const v = Number(process.env.HUB_FETCH_TIMEOUT_MS)
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_TIMEOUT_MS
}

// Retry-After is either delta-seconds or an HTTP date. Returns milliseconds, or null.
export function retryAfterMs(header, now = Date.now()) {
  if (header == null || header === '') return null
  const secs = Number(header)
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000)
  const at = Date.parse(header)
  return Number.isNaN(at) ? null : Math.max(0, at - now)
}

export async function fetchWithTimeout(url, opts = {}, { retries = 2, baseDelayMs = 1000, maxRetryAfterMs = 15_000 } = {}) {
  const method = String(opts.method || 'GET').toUpperCase()
  const idempotent = method === 'GET' || method === 'HEAD'
  for (let attempt = 0; ; attempt++) {
    const timeoutMs = fetchTimeoutMs()
    let resp
    try {
      resp = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) })
    } catch (err) {
      if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
        // Host only: a private iCal feed URL carries its secret token in the path.
        let host = 'request'
        try { host = new URL(String(url)).host } catch {}
        const e = new Error(`${method} ${host} timed out after ${timeoutMs} ms`)
        e.code = 'ETIMEDOUT'
        e.cause = err
        throw e
      }
      if (!idempotent || attempt >= retries) throw err
      await sleep(baseDelayMs * 2 ** attempt)
      continue
    }
    if (!idempotent || attempt >= retries || !RETRYABLE_STATUS.has(resp.status)) return resp
    const wait = retryAfterMs(resp.headers.get('retry-after'))
    if (wait != null && wait > maxRetryAfterMs) return resp
    try { await resp.body?.cancel() } catch {}
    await sleep(wait ?? baseDelayMs * 2 ** attempt)
  }
}
