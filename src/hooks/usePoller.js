import { useEffect, useRef, useCallback } from 'react'
import { createPoller } from '../lib/poller.js'

// React wrapper around createPoller (src/lib/poller.js): single-flight, paused while the tab is
// hidden, backs off on failure, aborts the in-flight request on unmount.
//
//   const refresh = usePoller((signal) => load(signal), { interval: 60_000 })
//
// `task(signal)` must return a promise that rejects on failure. The latest `task` is always the
// one that runs (it is read through a ref), so the loop is NOT torn down and restarted when the
// task's closure changes - only when interval/enabled/immediate change. The returned `refresh()`
// is stable and coalesces: calling it while a request is in flight queues one follow-up.
export function usePoller(task, { interval, enabled = true, immediate = true, maxInterval } = {}) {
  const taskRef = useRef(task)
  taskRef.current = task
  const pollerRef = useRef(null)
  useEffect(() => {
    if (!enabled) return undefined
    const p = createPoller((signal) => taskRef.current(signal), { interval, immediate, maxInterval })
    pollerRef.current = p
    p.start()
    return () => { p.stop(); if (pollerRef.current === p) pollerRef.current = null }
  }, [enabled, interval, immediate, maxInterval])
  return useCallback(() => { if (pollerRef.current) pollerRef.current.trigger() }, [])
}
