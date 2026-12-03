// src/api.js request timeouts and cancellation (audit P1-9: "no request timeout anywhere in
// the frontend - a hung request leaves the page spinning forever with no error").
//
// fetch is mocked with a promise that never resolves (a hung server) but, like the real fetch,
// rejects when its signal is aborted. Mock timers stand in for the wait.
import { test, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'

// The browser globals api.js touches.
globalThis.localStorage = { _m: new Map([['mst_token', 'test-token']]), getItem(k) { return this._m.has(k) ? this._m.get(k) : null }, setItem(k, v) { this._m.set(k, String(v)) }, removeItem(k) { this._m.delete(k) } }
const reloads = []
globalThis.window = { location: { reload: () => reloads.push(1) } }

const api = await import('../src/api.js')
const { authFetch } = api

let calls
function hungFetch() {
  calls = []
  globalThis.fetch = (url, init = {}) => {
    const call = { url, init, settled: false }
    calls.push(call)
    return new Promise((resolve, reject) => {
      const s = init.signal
      if (s && s.aborted) return reject(s.reason)   // like the real fetch
      if (s) s.addEventListener('abort', () => reject(s.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })
  }
}
function okFetch(body = { ok: true }, status = 200) {
  calls = []
  globalThis.fetch = (url, init = {}) => {
    calls.push({ url, init })
    return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: () => null } })
  }
}
// Track whether a promise has settled after the timers fire.
function watch(p) {
  const w = { settled: false, value: undefined, error: undefined }
  p.then(v => { w.settled = true; w.value = v }, e => { w.settled = true; w.error = e })
  return w
}
const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }

beforeEach(() => { mock.timers.enable({ apis: ['setTimeout'] }); reloads.length = 0 })
afterEach(() => { mock.timers.reset() })

test('authFetch GET against a hung server rejects with a distinct "not responding" error and aborts the request', async () => {
  hungFetch()
  const w = watch(authFetch('/api/inbox?folder=inbox'))
  mock.timers.tick(29_000); await flush()
  assert.equal(w.settled, false, 'must not give up before the read timeout')
  mock.timers.tick(1_000); await flush()
  assert.equal(w.settled, true, 'a hung GET must settle once the read timeout passes (it used to hang forever)')
  assert.ok(w.error, 'it rejects')
  assert.equal(api.isTimeoutError(w.error), true, 'the error is recognisable as "server not responding"')
  assert.match(w.error.message, /isn.t responding/i)
  assert.equal(calls[0].init.signal.aborted, true, 'the underlying fetch was aborted, not left open')
})

test('the api.* helpers (request()) time out the same way, distinct from an HTTP error', async () => {
  hungFetch()
  const w = watch(api.api.dashboard())
  mock.timers.tick(30_000); await flush()
  assert.equal(w.settled, true)
  assert.equal(api.isTimeoutError(w.error), true)
  assert.equal(calls[0].init.signal.aborted, true)

  okFetch({ error: 'x' }, 500)
  const w2 = watch(api.api.dashboard())
  await flush()
  assert.equal(w2.settled, true)
  assert.equal(api.isTimeoutError(w2.error), false, 'an HTTP 500 is NOT reported as a timeout')
  assert.match(w2.error.message, /API error: 500/)
})

test('a caller signal cancels the request (unmount) and is reported as an abort, not a timeout', async () => {
  hungFetch()
  const ctl = new AbortController()
  const w = watch(authFetch('/api/dashboard', { signal: ctl.signal }))
  await flush()
  ctl.abort()
  await flush()
  assert.equal(w.settled, true)
  assert.equal(api.isAbortError(w.error), true)
  assert.equal(api.isTimeoutError(w.error), false)
  assert.equal(calls[0].init.signal.aborted, true)

  const w2 = watch(api.api.dashboard({ signal: AbortSignal.abort() }))
  await flush()
  assert.equal(api.isAbortError(w2.error), true, 'an already-aborted signal rejects straight away')
})

test('writes get a longer timeout, are never retried, and the message warns they may have gone through', async () => {
  hungFetch()
  const w = watch(authFetch('/api/inbox/send', { method: 'POST', body: '{}' }))
  mock.timers.tick(30_000); await flush()
  assert.equal(w.settled, false, 'a POST is not cut off at the read timeout')
  mock.timers.tick(90_000); await flush()
  assert.equal(w.settled, true, 'but it does not hang forever either')
  assert.equal(api.isTimeoutError(w.error), true)
  assert.match(w.error.message, /may still have gone through/i)
  mock.timers.tick(600_000); await flush()
  assert.equal(calls.length, 1, 'a timed-out write is NEVER retried')
})

test('per-call timeout override, and known long operations (exports, syncs, bulk) get a long default', async () => {
  hungFetch()
  const w = watch(authFetch('/api/inbox/counts', { timeout: 5_000 }))
  mock.timers.tick(5_000); await flush()
  assert.equal(api.isTimeoutError(w.error), true)
  assert.equal('timeout' in calls[0].init, false, 'the timeout option is not passed through to fetch')

  const exp = watch(authFetch('/api/admin/export/clients'))
  const off = watch(authFetch('/api/something', { timeout: 0 }))
  mock.timers.tick(120_000); await flush()
  assert.equal(exp.settled, false, 'an export is not cut off at the read timeout')
  assert.equal(off.settled, false, 'timeout: 0 disables the timeout')
})

test('success is unchanged: authFetch resolves to the Response itself and the timer is cleared', async () => {
  okFetch({ hello: 'world' })
  const res = await authFetch('/api/dashboard')
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { hello: 'world' })
  mock.timers.tick(10 * 60_000); await flush()
  assert.equal(calls[0].init.signal.aborted, false, 'a completed request is never aborted later by a stale timer')
  assert.equal(calls[0].init.headers['x-auth-token'], 'test-token')
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json')
  assert.deepEqual(await api.api.dashboard(), { hello: 'world' })
})

test('a network failure passes through unchanged (not mislabelled as a timeout)', async () => {
  globalThis.fetch = () => Promise.reject(new TypeError('Failed to fetch'))
  const w = watch(authFetch('/api/dashboard'))
  await flush()
  assert.equal(w.error instanceof TypeError, true)
  assert.equal(api.isTimeoutError(w.error), false)
})

test('401 behaviour is unchanged: token cleared, page reloaded, Unauthorized thrown', async () => {
  okFetch({ error: 'no' }, 401)
  await assert.rejects(authFetch('/api/dashboard'), /Unauthorized/)
  assert.equal(reloads.length, 1)
  assert.equal(globalThis.localStorage.getItem('mst_token'), null)
  globalThis.localStorage.setItem('mst_token', 'test-token')
})
