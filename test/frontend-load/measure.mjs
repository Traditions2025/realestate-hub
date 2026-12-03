// Drives Chrome over the DevTools protocol (http://127.0.0.1:9222) against the stub server in
// stub-server.mjs and measures how many /api requests the app keeps in flight. Everything runs
// in a fresh, throwaway browser context (own storage, own service worker) that is disposed at
// the end, so the person's normal Chrome profile and tabs are not touched.
//
//   node test/frontend-load/measure.mjs --scenario hang   --route /       --seconds 180
//   node test/frontend-load/measure.mjs --scenario hidden --route /inbox  --seconds 150
//   node test/frontend-load/measure.mjs --scenario chunks --route /       --seconds 60
//   node test/frontend-load/measure.mjs --scenario typing --route /inbox
//
// Counts are taken from the PAGE's network events, not the server: Chrome allows only six
// HTTP/1.1 connections per host, so past six the pile-up waits inside the browser and a
// server-side count would hide it (production is HTTP/2, where all of it reaches the server).
const arg = (k, d) => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d }
const SCENARIO = arg('scenario', 'hang')
const ROUTE = arg('route', '/')
const SECONDS = Number(arg('seconds', 180))
const SAMPLE = Number(arg('sample', 10))
const ORIGIN = arg('origin', 'http://127.0.0.1:8811')
const CDP = arg('cdp', 'http://127.0.0.1:9222')
const ASSETS = arg('assets', ORIGIN.replace('127.0.0.1', 'localhost'))   // the host the build's --base points at
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const ctl = (q) => fetch(`${ORIGIN}/__ctl?${q}`).then(r => r.json())
const stats = () => fetch(`${ORIGIN}/__stats`).then(r => r.json())

async function connect() {
  const { webSocketDebuggerUrl } = await (await fetch(`${CDP}/json/version`)).json()
  const ws = new WebSocket(webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0; const pending = new Map(); const listeners = []
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data)
    if (msg.id && pending.has(msg.id)) { const { res, rej } = pending.get(msg.id); pending.delete(msg.id); msg.error ? rej(new Error(msg.error.message)) : res(msg.result) }
    else if (msg.method) for (const l of listeners) l(msg)
  }
  // Every call times out: one unanswered call (e.g. on an occluded/frozen tab) must not wedge a run.
  const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
    const i = ++id
    const t = setTimeout(() => { pending.delete(i); rej(new Error('CDP timeout: ' + method)) }, 15000)
    pending.set(i, { res: (v) => { clearTimeout(t); res(v) }, rej: (e) => { clearTimeout(t); rej(e) } })
    ws.send(JSON.stringify({ id: i, method, params, sessionId }))
  })
  return { send, on: (f) => listeners.push(f), close: () => ws.close() }
}

async function main() {
  const c = await connect()
  const { browserContextId } = await c.send('Target.createBrowserContext', { disposeOnDetach: true })
  const { targetId } = await c.send('Target.createTarget', { url: 'about:blank', browserContextId, newWindow: true })
  const { sessionId } = await c.send('Target.attachToTarget', { targetId, flatten: true })
  const S = (m, p) => c.send(m, p, sessionId)
  const evaluate = async (expr) => (await S('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result.value

  // Page-side request accounting.
  const live = new Map(); let startedApi = 0; const startedByPath = {}; let navigations = 0
  const t0 = Date.now(); const events = []
  c.on((msg) => {
    if (msg.sessionId !== sessionId) return
    if (msg.method === 'Network.requestWillBeSent') {
      const u = new URL(msg.params.request.url)
      if (!u.pathname.startsWith('/api/')) return
      if (live.has(msg.params.requestId)) return   // redirect hop
      live.set(msg.params.requestId, u.pathname)
      if (u.pathname === '/api/inbox/stream') return
      startedApi++; startedByPath[u.pathname] = (startedByPath[u.pathname] || 0) + 1
      events.push({ s: Math.round((Date.now() - t0) / 1000), path: u.pathname })
    } else if (msg.method === 'Network.loadingFinished' || msg.method === 'Network.loadingFailed') {
      live.delete(msg.params.requestId)
    } else if (msg.method === 'Page.frameNavigated' && !msg.params.frame.parentId && msg.params.frame.url.startsWith(ORIGIN)) {
      navigations++
    }
  })
  const pendingApi = () => [...live.values()].filter(p => p !== '/api/inbox/stream').length
  const pendingStreams = () => [...live.values()].filter(p => p === '/api/inbox/stream').length
  await S('Network.enable'); await S('Page.enable'); await S('Runtime.enable')
  // The page reports its own visibility and on-screen state every 3s (and on every visibility
  // change) to the stub, on the ASSETS host so it never queues behind hung /api requests.
  // (Runtime.evaluate proved unreliable on a page with many hung requests.)
  const BEACON = `${ASSETS}/__beacon`
  await S('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    if (location.pathname === '/__setup') return
    const t = (s) => { const e = document.querySelector(s); return e ? e.textContent.trim().slice(0, 160) : null }
    const send = () => { try { fetch(${JSON.stringify(BEACON)} + '?d=' + encodeURIComponent(JSON.stringify({ v: document.visibilityState, l: t('.page-loading'), a: t('[role=alert]'), h: t('h1'), u: location.pathname })), { mode: 'no-cors' }).catch(() => {}) } catch {} }
    document.addEventListener('visibilitychange', send); setInterval(send, 3000)
  })()` })

  // Seed the test token on the origin without booting the app, then start clean.
  await ctl('mode=ok&chunks=ok')
  await S('Page.navigate', { url: `${ORIGIN}/__setup` }); await sleep(800)
  await evaluate(`localStorage.clear(); localStorage.setItem('mst_token', 'test-token'); 'ok'`)
  await S('Page.bringToFront').catch(() => {})
  const uiState = async () => {
    const b = (await stats().catch(() => ({}))).beacon
    if (!b) return { visibility: 'no beacon yet' }
    return { visibility: b.v, loading: b.l, alert: b.a, h1: b.h, path: b.u, ageS: Math.round((Date.now() - b.t) / 1000) }
  }

  const out = { scenario: SCENARIO, route: ROUTE, seconds: SECONDS, samples: [] }
  try {
    if (SCENARIO === 'hang') {
      await ctl('mode=hang'); await fetch(`${ORIGIN}/__reset`)
      await S('Page.navigate', { url: ORIGIN + ROUTE })
      for (let s = 0; s <= SECONDS; s += SAMPLE) {
        if (s) await sleep(SAMPLE * 1000)
        const st = await stats()
        out.samples.push({ s, pageInFlight: pendingApi(), pageStarted: startedApi, serverInFlight: st.inFlight, serverAborted: st.aborted, ui: await uiState() })
        console.log(JSON.stringify(out.samples.at(-1)))
      }
      out.startedByPath = startedByPath; out.maxPageInFlight = Math.max(...out.samples.map(x => x.pageInFlight))
      // Recovery: the server comes back; does the page recover on its own (backoff retry)?
      await ctl('mode=ok')
      const before = startedApi
      for (let s = 0; s < Number(arg('recover', 0)); s += 5) { await sleep(5000) }
      out.recovery = { startedAfterRecover: startedApi - before, ui: await uiState() }
    } else if (SCENARIO === 'hidden') {
      await ctl('mode=ok')
      await S('Page.navigate', { url: ORIGIN + ROUTE }); await sleep(8000)
      // Hide the tab: open a second tab in the same window and bring it to the front.
      const other = await c.send('Target.createTarget', { url: `${ORIGIN}/__setup`, browserContextId })
      await c.send('Target.activateTarget', { targetId: other.targetId }); await sleep(1500)
      const hiddenUi = await uiState()
      const hiddenStart = startedApi; const hiddenByPath = { ...startedByPath }; const ht0 = Date.now()
      const streamsAtHide = pendingStreams()
      await sleep(SECONDS * 1000)
      const during = {}; for (const [k, v] of Object.entries(startedByPath)) if (v - (hiddenByPath[k] || 0)) during[k] = v - (hiddenByPath[k] || 0)
      out.hidden = { visibility: hiddenUi.visibility, seconds: Math.round((Date.now() - ht0) / 1000), apiRequestsWhileHidden: startedApi - hiddenStart, byPath: during, openStreamsAtHide: streamsAtHide, openStreamsAtEnd: pendingStreams() }
      // Show it again: polling should fire once straight away.
      const visStart = startedApi
      await c.send('Target.activateTarget', { targetId }); await sleep(3000)
      out.visibleAgain = { visibility: (await uiState()).visibility, apiRequestsIn3s: startedApi - visStart, openStreams: pendingStreams() }
      await c.send('Target.closeTarget', { targetId: other.targetId })
    } else if (SCENARIO === 'chunks') {
      await ctl('mode=ok&chunks=503'); await fetch(`${ORIGIN}/__reset`)
      navigations = 0
      await S('Page.navigate', { url: ORIGIN + ROUTE })
      for (let s = 0; s <= SECONDS; s += SAMPLE) {
        if (s) await sleep(SAMPLE * 1000)
        const st = await stats()
        out.samples.push({ s, pageLoads: navigations, chunk503: st.chunk503, apiStarted: st.started, ui: await uiState() })
        console.log(JSON.stringify(out.samples.at(-1)))
      }
      await ctl('chunks=ok')
    } else if (SCENARIO === 'typing') {
      await ctl('mode=ok')
      await S('Page.navigate', { url: ORIGIN + ROUTE }); await sleep(6000)
      const st0 = await stats(); const inbox0 = startedByPath['/api/inbox'] || 0
      await evaluate(`(() => { const i = [...document.querySelectorAll('input')].find(x => /Search name/.test(x.placeholder)); i.focus(); return !!i })()`)
      const word = arg('word', 'woodland')
      for (const ch of word) { await S('Input.insertText', { text: ch }); await sleep(120) }
      await sleep(2500)
      const st1 = await stats()
      out.typing = { word, keystrokes: word.length, streamOpensDuringTyping: st1.streamOpens - st0.streamOpens, inboxListRequests: (startedByPath['/api/inbox'] || 0) - inbox0, openStreamsNow: st1.streamOpen }
    }
  } finally {
    out.timeline = events
    out.serverStats = await stats().then(s => ({ visLog: s.visLog.map(x => ({ s: Math.round((x.t - t0) / 1000), v: x.v })), started: s.started, finished: s.finished, aborted: s.aborted, maxInFlight: s.maxInFlight, byPath: s.byPath, streamOpens: s.streamOpens })).catch(() => null)
    await ctl('mode=ok&chunks=ok').catch(() => {})
    await c.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {})
    c.close()
  }
  console.log('RESULT ' + JSON.stringify(out))
}
main().catch(e => { console.error(e); process.exit(1) })
