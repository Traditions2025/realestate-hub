// Summarise measure.mjs outputs: node test/frontend-load/summarize.mjs <dir with before-*.txt / after-*.txt>
import fs from 'node:fs'
import path from 'node:path'
const dir = process.argv[2]
const load = (f) => { try { const l = fs.readFileSync(path.join(dir, f), 'utf8').split('\n').find(x => x.startsWith('RESULT ')); return l ? JSON.parse(l.slice(7)) : null } catch { return null } }
for (const which of ['before', 'after']) {
  console.log(`\n===== ${which.toUpperCase()} =====`)
  for (const route of ['dashboard', 'inbox']) {
    const r = load(`${which}-hang-${route}.txt`)
    if (!r) { console.log(`hang ${route}: missing`); continue }
    const at = (s) => r.samples.find(x => x.s === s) || {}
    const vis = [...new Set(r.samples.map(x => x.ui && (x.ui.visibility || 'n/a')))].join('/')
    console.log(`hang ${route}: page in-flight @30s=${at(30).pageInFlight} @60s=${at(60).pageInFlight} @120s=${at(120).pageInFlight} @180s=${at(180).pageInFlight} max=${r.maxPageInFlight}; requests started in 180s=${at(180).pageStarted}; server-side aborted (timeouts)=${at(180).serverAborted}; visibility=${vis}`)
    console.log(`   by path: ${JSON.stringify(r.startedByPath)}`)
    const last = r.samples.at(-1).ui || {}
    console.log(`   UI at 180s: ${JSON.stringify(last)}`)
    if (r.recovery) console.log(`   after server recovers (90s): ${r.recovery.startedAfterRecover} requests, UI ${JSON.stringify(r.recovery.ui)}`)
  }
  for (const route of ['dashboard', 'inbox']) {
    const r = load(`${which}-hidden-${route}.txt`)
    if (!r) { console.log(`hidden ${route}: missing`); continue }
    console.log(`hidden ${route}: visibility=${r.hidden.visibility}, ${r.hidden.seconds}s hidden -> ${r.hidden.apiRequestsWhileHidden} API requests ${JSON.stringify(r.hidden.byPath)}; SSE open at hide/end=${r.hidden.openStreamsAtHide}/${r.hidden.openStreamsAtEnd}; shown again -> ${r.visibleAgain.apiRequestsIn3s} requests in 3s, SSE open=${r.visibleAgain.openStreams}`)
  }
  const c = load(`${which}-chunks.txt`)
  if (c) { const l = c.samples.at(-1); console.log(`chunk 503 for 60s: page loads=${l.pageLoads}, chunk requests=${l.chunk503}, API requests=${l.apiStarted}; UI ${JSON.stringify(l.ui)}`) }
  const t = load(`${which}-typing.txt`)
  if (t) console.log(`typing "${t.typing.word}": SSE reopened ${t.typing.streamOpensDuringTyping}x, /api/inbox list requests ${t.typing.inboxListRequests}, streams open now ${t.typing.openStreamsNow}`)
}
