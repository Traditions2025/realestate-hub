import React from 'react'
import { isTimeoutError } from '../api'

// The visible, recoverable state for a page whose data could not be fetched. A timeout (the
// server did not answer at all) reads differently from an ordinary error, because "the server
// isn't responding" is what people need to know during an incident - and it is not something a
// page reload or a different click will fix.
//
//   error      the error from the failed load (falsy = render nothing)
//   what       "the dashboard", "the inbox"...
//   stale      true when older data is still on screen
//   auto       true when a poller will keep retrying on its own (with backoff)
//   onRetry    "Retry now"
export default function LoadProblem({ error, what = 'this page', stale = false, auto = true, onRetry }) {
  if (!error) return null
  const verb = stale ? 'refresh' : 'load'
  const head = isTimeoutError(error)
    ? `The Hub server isn't responding, so ${what} couldn't ${verb}.`
    : `Couldn't ${verb} ${what}.`
  const tail = [
    stale ? 'What you see below may be out of date.' : null,
    auto ? 'It keeps trying on its own, less often while the server is struggling.' : null,
  ].filter(Boolean).join(' ')
  return (
    <div role="alert" style={{ display: 'flex', alignItems: 'center', gap: 12, justifyContent: 'space-between', padding: '12px 16px', margin: '12px 0', background: 'rgba(239,68,68,.08)', border: '1px solid rgba(239,68,68,.35)', borderRadius: 10, fontSize: 15.5 }}>
      <span><strong>{head}</strong>{tail ? ' ' + tail : ''}</span>
      {onRetry && <button className="btn btn-secondary btn-sm" onClick={() => onRetry()} style={{ flexShrink: 0 }}>Retry now</button>}
    </div>
  )
}
