// A Server-Sent Events connection that behaves itself under load (used by the Inbox).
//
//   * Opened ONCE per mount. The Inbox used to tear down and reopen its stream whenever the
//     list's filters changed - including on every keystroke in the search box - and each
//     server-side connection runs its own 3-second database poll.
//   * Closed while the tab is hidden (so a forgotten Inbox tab holds no connection and costs the
//     server nothing) and reopened when it is shown again.
//   * On an error it is closed and reopened by US with a capped, jittered backoff
//     (5s, 10s, 20s ... 5 min), instead of the browser's own fixed retry every few seconds.
//   * onReopen() runs after a reconnect that followed an ERROR, because 'changed' events sent
//     while it was down are lost. (After hide/show the caller's poller decides whether a refresh
//     is due, so flicking between tabs does not cost a full list reload each time.)
import { documentVisibility } from './poller.js'

export function createLiveStream({ url, events = {}, onReopen, visibility = documentVisibility(), EventSourceImpl = globalThis.EventSource, minRetry = 5_000, maxRetry = 300_000, random = Math.random }) {
  let running = false
  let es = null
  let timer = null
  let failures = 0
  let missed = false      // an error dropped the connection, so events may have been missed
  let unsubscribe = null

  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null } }
  const close = () => { if (es) { const s = es; es = null; try { s.close() } catch {} } }
  function retry() {
    clearTimer()
    failures++
    const base = Math.min(maxRetry, minRetry * Math.pow(2, failures - 1))
    timer = setTimeout(() => { timer = null; open() }, Math.round(base * (1 + (random() * 2 - 1) * 0.1)))
  }
  function open() {
    clearTimer()
    if (!running || es || visibility.isHidden() || !EventSourceImpl) return
    let s
    try { s = new EventSourceImpl(url()) } catch { retry(); return }
    es = s
    for (const [name, fn] of Object.entries(events)) s.addEventListener(name, fn)
    s.onopen = () => {
      if (es !== s) return
      failures = 0
      if (missed) { missed = false; if (onReopen) onReopen() }
    }
    s.onerror = () => {
      if (es !== s) return
      close()
      missed = true
      if (running && !visibility.isHidden()) retry()
    }
  }
  const onVisibility = () => {
    if (!running) return
    if (visibility.isHidden()) { clearTimer(); close() } else open()
  }
  return {
    start() {
      if (running) return
      running = true
      unsubscribe = visibility.subscribe(onVisibility)
      open()
    },
    stop() {
      running = false
      clearTimer()
      close()
      if (unsubscribe) { unsubscribe(); unsubscribe = null }
    },
    get state() { return { running, open: !!es, failures } },
  }
}
