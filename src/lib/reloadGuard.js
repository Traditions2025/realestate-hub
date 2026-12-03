// Reload the page to recover from a code chunk that failed to load (a deploy replaced it while
// the tab was open) - but at most once per window.
//
// The old rule in App.jsx reloaded whenever the last reload was more than 10 seconds ago. During
// an outage the chunk fails every time, so every open tab reloaded itself about every 10 seconds
// and re-fired its whole start-up fan-out of API calls: a self-inflicted retry storm. Now a tab
// reloads once; if the chunk still fails, the page shows a "couldn't load - reload" message and
// waits for a person. A later deploy (after the window) can reload once again.
//
// If the reload cannot be recorded (storage blocked), it does NOT reload: without the record
// there is no way to know it is not looping.
export const CHUNK_RELOAD_KEY = 'mst_chunk_reload_at'
export const CHUNK_RELOAD_WINDOW_MS = 10 * 60_000

export function reloadForChunkFailure(opts = {}) {
  const storage = opts.storage || (typeof sessionStorage !== 'undefined' ? sessionStorage : null)
  const now = opts.now != null ? opts.now : Date.now()
  const windowMs = opts.windowMs != null ? opts.windowMs : CHUNK_RELOAD_WINDOW_MS
  const reload = opts.reload || (() => window.location.reload())
  try {
    if (!storage) return false
    const last = Number(storage.getItem(CHUNK_RELOAD_KEY) || 0)
    if (last && now - last < windowMs) return false
    storage.setItem(CHUNK_RELOAD_KEY, String(now))
  } catch { return false }
  reload()
  return true
}

// True for the errors a browser throws when a lazy chunk cannot be fetched.
export function isChunkLoadError(err) {
  const m = String((err && err.message) || err || '')
  return /dynamically imported module|Importing a module script failed|error loading dynamically imported module|Loading chunk .* failed|ChunkLoadError/i.test(m)
}
