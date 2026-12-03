// Stub backend for measuring frontend load behaviour. NOT the Hub server: it never touches a
// database, never calls a third party, and never sends anything. It serves a built frontend
// (vite build --outDir <dir>) and answers /api/* with canned JSON, with a switchable mode so a
// browser can be measured against a healthy, a slow, or a completely hung "server".
//
//   node test/frontend-load/stub-server.mjs --dir <build dir> --port 8811
//
// Control (not under /api, so the app never calls it):
//   GET /__ctl?mode=ok|hang|delay&ms=5000&chunks=ok|503   switch behaviour
//   GET /__stats                                          JSON counters + request log
//   GET /__reset                                          zero the counters
//   GET /__setup                                          tiny same-origin page (no app) for seeding localStorage
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d }
const DIR = path.resolve(arg('dir', 'dist'))
const PORT = Number(arg('port', 8811))
const TOKEN = 'test-token'

let mode = 'ok'          // ok | hang | delay
let delayMs = 0
let chunks = 'ok'        // ok | 503 (lazy route chunks fail, as when a deploy/outage removed them)
let stats
function reset() {
  stats = { started: 0, finished: 0, aborted: 0, inFlight: 0, maxInFlight: 0, byPath: {}, streamOpens: 0, streamOpen: 0, chunk503: 0, indexHtml: 0, log: [], beacon: null, visLog: [] }
}
reset()

const canned = (p) => {
  if (p === '/api/auth/verify') return { ok: true }
  if (p === '/api/auth/me') return { user: { id: 1, name: 'Test Account', role: 'owner', email: 'test@example.invalid' } }
  if (p === '/api/notifications/unread-count') return { unread: 0, latest: null }
  if (p === '/api/notifications') return { items: [], unread: 0 }
  if (p === '/api/dashboard') return { cards: {}, attention: [], schedule: [], pipeline: {}, prospecting: {}, tx: {}, radar: { examples: {} }, ai: {}, comm_today: {}, master_updates: { items: [] }, home_value_requests: [], health: { ok: true, issues: [] } }
  if (p === '/api/inbox') return { conversations: [], total_unread: 0, prospect_counts: { cx: 0, fsbo: 0 } }
  if (p === '/api/inbox/counts') return { by_channel: {} }
  if (p === '/api/inbox/agents') return []
  if (p === '/api/ai/opportunities') return []
  return {}
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.woff2': 'font/woff2' }

function serveStatic(req, res, p) {
  if (p === '/__setup') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end('<!doctype html><title>setup</title><p>setup</p>') }
  // A lazy route chunk (assets/<Page>-<hash>.js), not the entry bundle.
  if (chunks === '503' && /^\/assets\/(?!index-)[A-Za-z]+-[\w-]+\.js$/.test(p)) { stats.chunk503++; res.writeHead(503); return res.end('') }
  let file = path.join(DIR, decodeURIComponent(p))
  if (!file.startsWith(DIR)) { res.writeHead(403); return res.end() }
  if (!path.extname(p) || !fs.existsSync(file)) {
    if (path.extname(p) && p.startsWith('/assets/')) { res.writeHead(404); return res.end() }
    file = path.join(DIR, 'index.html'); stats.indexHtml++
  }
  // CORS: builds made with `vite build --base http://localhost:<port>/` load their chunks from
  // the "localhost" host name, a separate browser connection pool from the 127.0.0.1 page/API
  // origin. Without that, six hung /api requests (Chrome's HTTP/1.1 per-host cap) would also
  // block the page's own code from loading - an artifact of this HTTP/1.1 stub; production is
  // HTTP/2, where there is no such cap.
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' })
  fs.createReadStream(file).pipe(res)
}

function handleApi(req, res, url) {
  const p = url.pathname
  const rec = { t: Date.now(), method: req.method, path: p, end: null, outcome: 'open' }
  stats.started++; stats.inFlight++; stats.maxInFlight = Math.max(stats.maxInFlight, stats.inFlight)
  stats.byPath[p] = (stats.byPath[p] || 0) + 1
  stats.log.push(rec); if (stats.log.length > 2000) stats.log.shift()
  let done = false
  const finish = (outcome) => { if (done) return; done = true; stats.inFlight--; rec.end = Date.now(); rec.outcome = outcome; if (outcome === 'aborted') stats.aborted++; else stats.finished++ }
  req.on('close', () => { if (!res.writableEnded) finish('aborted') })

  const authed = req.headers['x-auth-token'] === TOKEN || url.searchParams.get('token') === TOKEN
  const respond = () => {
    if (done) return
    if (!authed) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"error":"unauthorized"}'); return finish('401') }
    if (p === '/api/inbox/stream') {
      stats.streamOpens++; stats.streamOpen++
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.write(': connected\n\n')
      const ping = setInterval(() => res.write(': ping\n\n'), 15000)
      req.on('close', () => { clearInterval(ping); stats.streamOpen-- })
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(canned(p)))
    finish('ok')
  }
  if (mode === 'hang') return             // never answer: the request stays open until the client gives up
  if (mode === 'delay') return void setTimeout(respond, delayMs)
  respond()
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x')
  const p = url.pathname
  if (p === '/__ctl') {
    if (url.searchParams.get('mode')) mode = url.searchParams.get('mode')
    if (url.searchParams.get('ms')) delayMs = Number(url.searchParams.get('ms'))
    if (url.searchParams.get('chunks')) chunks = url.searchParams.get('chunks')
    res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ mode, delayMs, chunks }))
  }
  // Page beacon (injected by measure.mjs): visibility + what the page shows, without CDP evaluate.
  if (p === '/__beacon') {
    try { const b = JSON.parse(url.searchParams.get('d') || '{}'); b.t = Date.now(); if (!stats.beacon || stats.beacon.v !== b.v) stats.visLog.push({ t: b.t, v: b.v }); stats.beacon = b } catch {}
    res.writeHead(204, { 'Access-Control-Allow-Origin': '*' }); return res.end()
  }
  if (p === '/__stats') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify(stats)) }
  if (p === '/__reset') { reset(); res.writeHead(200); return res.end('ok') }
  if (p.startsWith('/api/')) return handleApi(req, res, url)
  serveStatic(req, res, p)
}).listen(PORT, '127.0.0.1', () => console.log(`stub listening on http://127.0.0.1:${PORT} serving ${DIR}`))
