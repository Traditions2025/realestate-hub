// src/lib/reloadGuard.js - the chunk-load-failure reload must not loop during an outage.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { reloadForChunkFailure, isChunkLoadError, CHUNK_RELOAD_WINDOW_MS } from '../src/lib/reloadGuard.js'

const mem = () => { const m = new Map(); return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) } }

test('an outage where the chunk keeps failing reloads the tab ONCE, not every 10 seconds', () => {
  const storage = mem(); let reloads = 0
  const reload = () => reloads++
  // The old rule reloaded whenever the previous reload was >10s ago: over 10 minutes of an
  // outage that is ~60 reloads per tab, each re-firing every start-up API call.
  for (let t = 0; t < 10 * 60_000; t += 11_000) reloadForChunkFailure({ storage, now: 1e12 + t, reload })
  assert.equal(reloads, 1)
})

test('a later deploy, after the window, may reload once again', () => {
  const storage = mem(); let reloads = 0
  const reload = () => reloads++
  reloadForChunkFailure({ storage, now: 1e12, reload })
  reloadForChunkFailure({ storage, now: 1e12 + CHUNK_RELOAD_WINDOW_MS - 1, reload })
  reloadForChunkFailure({ storage, now: 1e12 + CHUNK_RELOAD_WINDOW_MS, reload })
  assert.equal(reloads, 2)
})

test('blocked storage means no automatic reload (it could not prove it is not looping)', () => {
  let reloads = 0
  const storage = { getItem() { throw new Error('blocked') }, setItem() { throw new Error('blocked') } }
  assert.equal(reloadForChunkFailure({ storage, now: 1, reload: () => reloads++ }), false)
  assert.equal(reloads, 0)
})

test('recognises the browsers\' chunk-load errors', () => {
  assert.equal(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: http://x/assets/Dashboard-abc.js')), true)
  assert.equal(isChunkLoadError(new TypeError('Importing a module script failed.')), true)
  assert.equal(isChunkLoadError(new Error('Cannot read properties of undefined')), false)
})
