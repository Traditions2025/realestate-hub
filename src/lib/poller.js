// One polling loop for the whole app. Every "refresh this every N seconds" in the Hub goes
// through here so that none of them can do what the old setInterval loops did:
//
//   * Single-flight. A tick never starts while the previous request is still running, so a
//     slow or hung server sees at most ONE request from each loop, not one more every interval.
//     (The old loops stacked a new request every interval on top of the ones still waiting.)
//   * Visibility-aware. Nothing runs while the tab is hidden. A forgotten tab used to hit the
//     heaviest endpoint every 60s, straight through three instance restarts. On becoming
//     visible it refreshes at once if the data is due, otherwise it keeps its normal cadence,
//     so flicking between windows does not cost a reload each time.
//   * Backoff. After a failure or timeout the gap doubles (capped), and resets on success, so
//     a struggling server gets LESS traffic the worse it gets instead of more.
//   * Cancellation. stop() aborts the in-flight request (the task receives an AbortSignal).
//   * Jitter. +/-10% on every gap so tabs that started together drift apart.
//
// Framework-free so it can be unit-tested under `node --test` with mock timers; the React side
// is the thin wrapper in src/hooks/usePoller.js.
//
// task(signal) must return a promise that REJECTS when the refresh failed (that is what drives
// the backoff) and should pass `signal` on to its requests.

export function documentVisibility() {
  if (typeof document === 'undefined') return { isHidden: () => false, subscribe: () => () => {} }
  return {
    isHidden: () => document.hidden === true,
    subscribe(cb) {
      document.addEventListener('visibilitychange', cb)
      return () => document.removeEventListener('visibilitychange', cb)
    },
  }
}

export function createPoller(task, opts = {}) {
  const interval = opts.interval
  if (!(interval > 0)) throw new Error('createPoller: interval (ms) is required')
  const maxInterval = opts.maxInterval || Math.max(interval, 5 * 60_000)
  const factor = opts.factor || 2
  const jitter = opts.jitter ?? 0.1
  const immediate = opts.immediate !== false
  const visibility = opts.visibility || documentVisibility()
  const random = opts.random || Math.random
  const now = () => Date.now()

  let running = false
  let timer = null
  let ctl = null          // AbortController of the request in flight (null = idle)
  let pending = false     // a refresh was asked for while one was in flight
  let failures = 0
  let nextDue = 0
  let unsubscribe = null

  const clear = () => { if (timer) { clearTimeout(timer); timer = null } }
  const gap = () => {
    const base = Math.min(maxInterval, interval * Math.pow(factor, failures))
    return Math.max(0, Math.round(base * (1 + (random() * 2 - 1) * jitter)))
  }
  // Wait for nextDue. Never while hidden or while a request is in flight: the visibility
  // change and the request's completion both come back here.
  function arm() {
    clear()
    if (!running || ctl || visibility.isHidden()) return
    const wait = nextDue - now()
    if (wait <= 0) run()
    else timer = setTimeout(() => { timer = null; run() }, wait)
  }
  function run() {
    if (!running) return
    if (ctl) { pending = true; return }
    if (visibility.isHidden()) { nextDue = now(); return }
    clear()
    const c = ctl = new AbortController()
    let p
    try { p = Promise.resolve(task(c.signal)) } catch (e) { p = Promise.reject(e) }
    p.then(() => true, (err) => { if (opts.onError && running && ctl === c) opts.onError(err, failures + 1); return false })
      .then((ok) => {
        if (ctl !== c) return            // stopped (and maybe restarted) meanwhile: not ours to schedule
        ctl = null
        if (!running) return
        if (ok) { failures = 0; if (opts.onSuccess) opts.onSuccess() } else failures++
        // A refresh asked for mid-flight runs once more straight away - but only if the server
        // just answered. After a failure the backoff decides.
        if (pending && ok) { pending = false; nextDue = now() } else { pending = false; nextDue = now() + gap() }
        arm()
      })
  }
  const onVisibility = () => { if (!running) return; if (visibility.isHidden()) clear(); else arm() }

  return {
    start() {
      if (running) return
      running = true
      unsubscribe = visibility.subscribe(onVisibility)
      nextDue = immediate ? now() : now() + gap()
      arm()
    },
    stop() {
      running = false
      clear()
      if (unsubscribe) { unsubscribe(); unsubscribe = null }
      pending = false
      if (ctl) { const c = ctl; ctl = null; try { c.abort() } catch {} }
    },
    // Refresh now (an SSE "changed" event, a Retry button, after a send). Coalesced: while a
    // request is in flight this queues exactly one follow-up, however often it is called.
    // While hidden it just marks the data as due, so it refreshes when the tab is shown.
    trigger() {
      if (!running) return
      if (ctl) { pending = true; return }
      nextDue = now()
      arm()
    },
    get state() { return { running, inFlight: !!ctl, failures, pending } },
  }
}
