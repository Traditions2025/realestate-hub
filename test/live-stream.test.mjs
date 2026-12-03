// src/lib/liveStream.js - the Inbox's Server-Sent Events connection.
import { test, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { createLiveStream } from '../src/lib/liveStream.js'

function fakeVisibility(hidden = false) {
  const subs = new Set()
  return { hidden, isHidden() { return this.hidden }, subscribe(cb) { subs.add(cb); return () => subs.delete(cb) }, set(h) { this.hidden = h; for (const cb of [...subs]) cb() }, get listeners() { return subs.size } }
}
function fakeES() {
  const all = []
  class ES {
    constructor(url) { this.url = url; this.closed = false; this.listeners = {}; all.push(this) }
    addEventListener(n, f) { (this.listeners[n] ||= []).push(f) }
    close() { this.closed = true }
    emit(n) { for (const f of this.listeners[n] || []) f({}) }
  }
  return { ES, all, open: () => all.filter(e => !e.closed) }
}
const mid = () => 0.5

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }))
afterEach(() => mock.timers.reset())

test('opens one connection and delivers events', () => {
  const f = fakeES(); let changed = 0
  const s = createLiveStream({ url: () => '/api/inbox/stream?x', events: { changed: () => changed++ }, visibility: fakeVisibility(), EventSourceImpl: f.ES, random: mid })
  s.start()
  assert.equal(f.all.length, 1)
  assert.equal(f.all[0].url, '/api/inbox/stream?x')
  f.all[0].emit('changed'); f.all[0].emit('changed')
  assert.equal(changed, 2)
  s.stop()
  assert.equal(f.open().length, 0, 'stop closes it')
})

test('closed while hidden, reopened when shown', () => {
  const f = fakeES(); const vis = fakeVisibility()
  const s = createLiveStream({ url: () => 'u', visibility: vis, EventSourceImpl: f.ES, random: mid })
  s.start()
  vis.set(true)
  assert.equal(f.open().length, 0, 'a hidden tab holds no stream')
  mock.timers.tick(3_600_000)
  assert.equal(f.all.length, 1, 'and does not reconnect while hidden')
  vis.set(false)
  assert.equal(f.open().length, 1)
  assert.equal(f.all.length, 2)
  s.stop()
  assert.equal(vis.listeners, 0)
})

test('errors reconnect with capped exponential backoff, reset once connected; onReopen after an error', () => {
  const f = fakeES(); let reopened = 0
  const s = createLiveStream({ url: () => 'u', onReopen: () => reopened++, visibility: fakeVisibility(), EventSourceImpl: f.ES, minRetry: 5_000, maxRetry: 40_000, random: mid })
  s.start()
  const waits = []
  for (let i = 0; i < 6; i++) {
    const n = f.all.length
    f.all.at(-1).onerror()
    assert.equal(f.open().length, 0, 'the failed connection is closed by us, not left to the browser retry')
    let waited = 0
    while (f.all.length === n) { mock.timers.tick(1_000); waited += 1 }
    waits.push(waited)
  }
  assert.deepEqual(waits, [5, 10, 20, 40, 40, 40])
  assert.equal(reopened, 0, 'not reopened until a connection actually opens')
  f.all.at(-1).onopen()
  assert.equal(reopened, 1, 'a successful reconnect after an error asks for one refresh')
  f.all.at(-1).onerror(); mock.timers.tick(5_000)
  assert.equal(f.all.length, 8, 'backoff reset after the successful open')
  s.stop()
})

test('no reconnect timer survives stop()', () => {
  const f = fakeES()
  const s = createLiveStream({ url: () => 'u', visibility: fakeVisibility(), EventSourceImpl: f.ES, random: mid })
  s.start(); f.all[0].onerror(); s.stop()
  mock.timers.tick(3_600_000)
  assert.equal(f.all.length, 1)
})

test('starting hidden opens nothing until shown', () => {
  const f = fakeES(); const vis = fakeVisibility(true)
  const s = createLiveStream({ url: () => 'u', visibility: vis, EventSourceImpl: f.ES, random: mid })
  s.start()
  assert.equal(f.all.length, 0)
  vis.set(false)
  assert.equal(f.all.length, 1)
  s.stop()
})
