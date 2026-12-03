// The slow-request log and the stall watch must name what blocked the event loop,
// never blame a request that was merely queued behind it, and never log a query
// string (2026-12-03).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import http from 'node:http'
import { slowRequestLogger, startStallWatch, runningAt } from '../server/observability.js'
import { performance } from 'node:perf_hooks'

const busy = ms => { const end = Date.now() + ms; while (Date.now() < end) {} }   // a synchronous query
const wait = ms => new Promise(r => setTimeout(r, ms))

async function harness(opts = {}) {
  const lines = []
  const log = s => lines.push(s)
  const app = express()
  app.use(slowRequestLogger({ thresholdMs: opts.thresholdMs ?? 150, log }))
  app.get('/api/fast', (_q, r) => r.json({ ok: true }))
  app.get('/api/slow', async (_q, r) => { await wait(300); r.json({ ok: true }) })
  app.get('/api/clients', (_q, r) => { busy(opts.blockMs ?? 1200); r.json({ ok: true }) })
  const srv = http.createServer(app)
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  return { lines, log, base, close: () => new Promise(r => srv.close(r)) }
}

test('a request slower than the threshold is logged with method, path, status and duration', async () => {
  const h = await harness()
  try {
    await (await fetch(h.base + '/api/fast')).text()
    await (await fetch(h.base + '/api/slow')).text()
    assert.equal(h.lines.length, 1, `exactly one slow line expected, got: ${JSON.stringify(h.lines)}`)
    assert.match(h.lines[0], /^\[slow\] GET \/api\/slow 200 \d+ms$/)
  } finally { await h.close() }
})

test('the query string is never logged, so a token in a URL cannot leak into the log', async () => {
  const h = await harness()
  try {
    await (await fetch(h.base + '/api/slow?token=SECRET-TOKEN-123&email=a@b.c')).text()
    assert.equal(h.lines.length, 1)
    assert.ok(!h.lines[0].includes('SECRET-TOKEN-123'), h.lines[0])
    assert.ok(!h.lines[0].includes('?'), h.lines[0])
  } finally { await h.close() }
})

test('a request that blocks the event loop is named as the cause of the stall', async () => {
  const h = await harness({ thresholdMs: 100000 })
  const stop = startStallWatch({ tickMs: 200, stallMs: 300, log: h.log })
  try {
    await wait(250)
    await (await fetch(h.base + '/api/clients')).text()
    await wait(450)
    const stall = h.lines.find(l => l.startsWith('[stall]'))
    assert.ok(stall, `no stall reported: ${JSON.stringify(h.lines)}`)
    assert.match(stall, /event loop blocked ~\d+ms/)
    assert.match(stall, /running when it began: GET \/api\/clients \(\d+ms\)/)
  } finally { stop(); await h.close() }
})

test('a request merely queued behind the block is NOT blamed for it', async () => {
  const h = await harness({ thresholdMs: 100000 })
  const stop = startStallWatch({ tickMs: 200, stallMs: 300, log: h.log })
  try {
    await wait(250)
    const blocking = fetch(h.base + '/api/clients').then(r => r.text())
    await wait(30)                                   // arrives while the loop is blocked
    const queued = fetch(h.base + '/api/fast').then(r => r.text())
    await Promise.all([blocking, queued])
    await wait(450)
    const stall = h.lines.find(l => l.startsWith('[stall]'))
    assert.ok(stall, `no stall reported: ${JSON.stringify(h.lines)}`)
    assert.match(stall, /GET \/api\/clients/)
    assert.doesNotMatch(stall, /\/api\/fast/, 'the queued request was blamed for a block it did not cause')
  } finally { stop(); await h.close() }
})

test('a block with no request running is attributed to internal work, not to a request', async () => {
  const h = await harness({ thresholdMs: 100000 })
  const stop = startStallWatch({ tickMs: 200, stallMs: 300, log: h.log })
  try {
    await (await fetch(h.base + '/api/fast')).text()   // finished well before the block
    await wait(250)
    busy(900)                                          // a scheduled job's synchronous work
    await wait(450)
    const stall = h.lines.find(l => l.startsWith('[stall]'))
    assert.ok(stall, `no stall reported: ${JSON.stringify(h.lines)}`)
    assert.match(stall, /running when it began: no request \(a scheduled job or other internal work\)/)
  } finally { stop(); await h.close() }
})

test('a healthy loop produces no stall lines', async () => {
  const h = await harness({ thresholdMs: 100000 })
  const stop = startStallWatch({ tickMs: 100, stallMs: 300, log: h.log })
  try {
    for (let i = 0; i < 5; i++) await (await fetch(h.base + '/api/fast')).text()
    await wait(600)
    assert.deepEqual(h.lines.filter(l => l.startsWith('[stall]')), [])
  } finally { stop(); await h.close() }
})

test('attribution rule: a request that started after the block began is never counted as running when it began', async () => {
  // Deterministic version of the queued-request case. It does not depend on whether
  // Node happens to run the late heartbeat before or after it parses the queued
  // request: the moment the block began is captured inside the blocking handler.
  const app = express()
  app.use(slowRequestLogger({ thresholdMs: 100000, log: () => {} }))
  let blockBegan = 0
  app.get('/api/clients', (_q, r) => { blockBegan = performance.now(); busy(600); r.json({ ok: true }) })
  app.get('/api/fast', (_q, r) => r.json({ ok: true }))
  const srv = http.createServer(app)
  await new Promise(r => srv.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${srv.address().port}`
  try {
    const blocking = fetch(base + '/api/clients').then(r => r.text())
    await wait(30)
    const queued = fetch(base + '/api/fast').then(r => r.text())
    await Promise.all([blocking, queued])
    const names = runningAt(blockBegan).map(r => r.path)
    assert.ok(names.includes('/api/clients'), `the blocking request must be found: ${JSON.stringify(names)}`)
    assert.ok(!names.includes('/api/fast'), `the queued request finished after the block began but STARTED after it, so it must not count: ${JSON.stringify(names)}`)
  } finally { await new Promise(r => srv.close(r)) }
})
