// src/lib/poller.js - the shared polling loop (audit Part 3 / P1-9, owner checklist item
// "No overlapping expensive polling requests").
import { test, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createPoller } from '../src/lib/poller.js'

const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve() }
const noJitter = () => 0.5        // random() = 0.5 -> jitter factor exactly 1
function fakeVisibility(hidden = false) {
  const subs = new Set()
  return {
    hidden,
    isHidden() { return this.hidden },
    subscribe(cb) { subs.add(cb); return () => subs.delete(cb) },
    set(h) { this.hidden = h; for (const cb of [...subs]) cb() },
    get listeners() { return subs.size },
  }
}
// A request against a hung server: never answers, but (like fetch) rejects when aborted.
function hungTask() {
  const t = { calls: 0, open: 0, maxOpen: 0, signals: [] }
  t.fn = (signal) => {
    t.calls++; t.open++; t.maxOpen = Math.max(t.maxOpen, t.open); t.signals.push(signal)
    return new Promise((_, reject) => signal.addEventListener('abort', () => { t.open--; reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }))
  }
  return t
}
function scriptedTask(results) {   // results: array of 'ok' | 'fail'; then ok forever
  const t = { calls: 0, at: [] }
  t.fn = () => { const r = results[t.calls] || 'ok'; t.calls++; t.at.push(Date.now()); return r === 'ok' ? Promise.resolve() : Promise.reject(new Error('boom')) }
  return t
}

beforeEach(() => mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 }))
afterEach(() => mock.timers.reset())

test('REPRODUCTION: the old setInterval pattern piles up requests against a hung server', async () => {
  // This is what App.jsx / Dashboard.jsx / Inbox.jsx / AiOpportunities.jsx did before:
  //   useEffect(() => { load(); const t = setInterval(load, 60_000); ... })
  const t = hungTask(); const ctl = new AbortController()
  const load = () => t.fn(ctl.signal).catch(() => {})
  load()
  const iv = setInterval(load, 60_000)
  for (let i = 0; i < 10; i++) { mock.timers.tick(60_000); await flush() }
  clearInterval(iv)
  assert.equal(t.open, 11, 'ten minutes of a hung server = 11 requests stuck open from ONE tab')
  ctl.abort()
})

test('single-flight: against a hung server the poller never has more than one request open', async () => {
  const t = hungTask(); const vis = fakeVisibility()
  const p = createPoller(t.fn, { interval: 60_000, visibility: vis, random: noJitter })
  p.start(); await flush()
  for (let i = 0; i < 10; i++) { mock.timers.tick(60_000); await flush() }
  assert.equal(t.calls, 1, 'no new tick starts while the previous request is still in flight')
  assert.equal(t.maxOpen, 1)
  p.stop()
})

test('a hung request that times out (the api.js timeout) is followed by backed-off retries, still one at a time', async () => {
  // Task that behaves like authFetch with a 30s timeout against a hung server.
  let open = 0, maxOpen = 0
  const at = []
  const task = () => { open++; maxOpen = Math.max(maxOpen, open); at.push(Date.now()); return new Promise((_, rej) => setTimeout(() => { open--; rej(new Error('not responding')) }, 30_000)) }
  const p = createPoller(task, { interval: 60_000, maxInterval: 300_000, visibility: fakeVisibility(), random: noJitter })
  p.start(); await flush()
  for (let s = 0; s < 30 * 60; s += 5) { mock.timers.tick(5_000); await flush() }
  assert.equal(maxOpen, 1)
  const gaps = at.slice(1).map((x, i) => (x - at[i]) / 1000)
  // start of each attempt: previous start + 30s timeout + backoff gap (120, 240, 300 cap, ...)
  assert.deepEqual(gaps.slice(0, 4), [150, 270, 330, 330])
  assert.ok(at.length <= 7, `30 minutes of outage = ${at.length} requests (the old loop: 30, all left open)`)
  p.stop()
})

test('backoff doubles per failure up to the cap and resets after a success', async () => {
  const t = scriptedTask(['fail', 'fail', 'fail', 'fail', 'fail', 'ok', 'ok'])
  const p = createPoller(t.fn, { interval: 10_000, maxInterval: 100_000, visibility: fakeVisibility(), random: noJitter })
  p.start(); await flush()
  for (let s = 0; s < 1000; s++) { mock.timers.tick(1_000); await flush() }
  const gaps = t.at.slice(1).map((x, i) => (x - t.at[i]) / 1000)
  assert.deepEqual(gaps.slice(0, 7), [20, 40, 80, 100, 100, 10, 10], 'x2 per failure, capped at 100s, back to 10s after a success')
  p.stop()
})

test('jitter stays within +/-10% of the gap', async () => {
  for (const r of [0, 1]) {
    mock.timers.reset(); mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 })
    const t = scriptedTask([])
    const p = createPoller(t.fn, { interval: 10_000, visibility: fakeVisibility(), random: () => r })
    p.start(); await flush()
    for (let s = 0; s < 30; s++) { mock.timers.tick(1_000); await flush() }
    const gap = (t.at[1] - t.at[0]) / 1000
    assert.equal(gap, r === 0 ? 9 : 11)
    p.stop()
  }
})

test('visibility: nothing runs while hidden; on becoming visible it refreshes once if due', async () => {
  const t = scriptedTask([]); const vis = fakeVisibility()
  const p = createPoller(t.fn, { interval: 60_000, visibility: vis, random: noJitter })
  p.start(); await flush()
  assert.equal(t.calls, 1, 'fires immediately on start')
  vis.set(true)
  for (let i = 0; i < 30; i++) { mock.timers.tick(60_000); await flush() }
  assert.equal(t.calls, 1, '30 minutes hidden = zero requests')
  vis.set(false); await flush()
  assert.equal(t.calls, 2, 'shown again after a long absence: one refresh straight away')
  mock.timers.tick(59_000); await flush()
  assert.equal(t.calls, 2)
  mock.timers.tick(1_000); await flush()
  assert.equal(t.calls, 3, 'then back on the normal cadence')
  p.stop()
})

test('visibility: flicking away and back inside the interval does not cost an extra request', async () => {
  const t = scriptedTask([]); const vis = fakeVisibility()
  const p = createPoller(t.fn, { interval: 60_000, visibility: vis, random: noJitter })
  p.start(); await flush()
  mock.timers.tick(10_000); vis.set(true); mock.timers.tick(5_000); vis.set(false); await flush()
  assert.equal(t.calls, 1, 'not due yet, so no refresh on return')
  mock.timers.tick(45_000); await flush()
  assert.equal(t.calls, 2, 'the original schedule is kept')
  p.stop()
})

test('hiding and showing the tab while a request hangs does not start a second one', async () => {
  const t = hungTask(); const vis = fakeVisibility()
  const p = createPoller(t.fn, { interval: 30_000, visibility: vis, random: noJitter })
  p.start(); await flush()
  for (let i = 0; i < 5; i++) { mock.timers.tick(60_000); vis.set(true); vis.set(false); await flush() }
  assert.equal(t.calls, 1)
  assert.equal(t.maxOpen, 1)
  p.stop()
})

test('starting while hidden does nothing until the tab is shown', async () => {
  const t = scriptedTask([]); const vis = fakeVisibility(true)
  const p = createPoller(t.fn, { interval: 30_000, visibility: vis, random: noJitter })
  p.start()
  mock.timers.tick(600_000); await flush()
  assert.equal(t.calls, 0)
  vis.set(false); await flush()
  assert.equal(t.calls, 1)
  p.stop()
})

test('stop() aborts the in-flight request, unsubscribes, and nothing runs afterwards', async () => {
  const t = hungTask(); const vis = fakeVisibility()
  const p = createPoller(t.fn, { interval: 20_000, visibility: vis, random: noJitter })
  p.start(); await flush()
  assert.equal(vis.listeners, 1)
  p.stop(); await flush()
  assert.equal(t.signals[0].aborted, true, 'unmount cancels the request')
  assert.equal(t.open, 0)
  assert.equal(vis.listeners, 0)
  vis.set(true); vis.set(false)
  mock.timers.tick(600_000); await flush()
  assert.equal(t.calls, 1, 'a stopped poller never fires again')
})

test('a request that finishes after stop() does not reschedule anything', async () => {
  let resolve
  const task = () => new Promise(r => { resolve = r })
  let calls = 0
  const p = createPoller(() => { calls++; return task() }, { interval: 10_000, visibility: fakeVisibility(), random: noJitter })
  p.start(); await flush()
  p.stop(); resolve(); await flush()
  mock.timers.tick(100_000); await flush()
  assert.equal(calls, 1)
})

test('trigger() runs now when idle, and coalesces to ONE follow-up while a request is in flight', async () => {
  let resolve; let calls = 0
  const task = () => { calls++; return new Promise(r => { resolve = r }) }
  const p = createPoller(task, { interval: 60_000, visibility: fakeVisibility(), random: noJitter, immediate: false })
  p.start(); await flush()
  assert.equal(calls, 0, 'immediate:false waits a full interval')
  p.trigger(); await flush()
  assert.equal(calls, 1, 'trigger runs straight away')
  for (let i = 0; i < 20; i++) p.trigger()   // a burst of SSE "changed" events
  await flush()
  assert.equal(calls, 1, 'still one in flight')
  resolve(); await flush()
  assert.equal(calls, 2, 'the whole burst becomes exactly one follow-up')
  resolve(); await flush()
  assert.equal(calls, 2)
  p.stop()
})

test('a burst of triggers against a failing server does not bypass the backoff', async () => {
  let reject; let calls = 0
  const task = () => { calls++; return new Promise((_, r) => { reject = r }) }
  const p = createPoller(task, { interval: 10_000, visibility: fakeVisibility(), random: noJitter })
  p.start(); await flush()
  p.trigger(); p.trigger()
  reject(new Error('down')); await flush()
  assert.equal(calls, 1, 'the queued follow-up is dropped when the request failed')
  mock.timers.tick(19_999); await flush()
  assert.equal(calls, 1)
  mock.timers.tick(1); await flush()
  assert.equal(calls, 2, 'next attempt after the backed-off gap')
  p.stop()
})

test('trigger() while hidden waits for the tab to be shown', async () => {
  const t = scriptedTask([]); const vis = fakeVisibility()
  const p = createPoller(t.fn, { interval: 60_000, visibility: vis, random: noJitter })
  p.start(); await flush()
  vis.set(true)
  p.trigger(); await flush()
  assert.equal(t.calls, 1)
  vis.set(false); await flush()
  assert.equal(t.calls, 2)
  p.stop()
})

test('a task that throws synchronously counts as a failure, not a crash', async () => {
  let calls = 0
  const p = createPoller(() => { calls++; throw new Error('sync') }, { interval: 1_000, visibility: fakeVisibility(), random: noJitter })
  p.start(); await flush()
  mock.timers.tick(2_000); await flush()
  assert.equal(calls, 2)
  assert.equal(p.state.failures, 2)
  p.stop()
})
