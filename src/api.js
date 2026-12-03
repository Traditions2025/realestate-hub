const BASE = '/api'

// ---- Platform + API origin (Capacitor-ready) -------------------------------
// The SAME frontend bundle runs on the web/PWA (served from the Render origin,
// so relative "/api/..." is same-origin and works) AND inside the native
// Capacitor shell (served from capacitor://localhost or http://localhost, where
// "/api/..." would hit the local shell instead of the backend). We detect the
// native shell at RUNTIME via the Capacitor global and, only then, resolve API
// calls against the absolute backend URL. Web behavior is completely unchanged.
export const isNativeApp = typeof window !== 'undefined' && !!(window.Capacitor && (
  typeof window.Capacitor.isNativePlatform === 'function' ? window.Capacitor.isNativePlatform() : (window.Capacitor.platform && window.Capacitor.platform !== 'web')
))
export const platform = isNativeApp
  ? ((window.Capacitor && window.Capacitor.getPlatform && window.Capacitor.getPlatform()) || 'native')
  : (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(display-mode: standalone)').matches ? 'pwa' : 'web')

export const API_ORIGIN = (() => {
  if (!isNativeApp) return ''   // web / PWA: same-origin, no change
  try {
    const o = (typeof window !== 'undefined' && (window.__HUB_API_ORIGIN || localStorage.getItem('hub_api_origin')))
    if (o) return String(o).replace(/\/$/, '')     // dev override for pointing native at a local/staging backend
  } catch {}
  return 'https://realestate-hub-1rzu.onrender.com' // native default: production backend
})()

// Resolve any app URL (relative "/api/..." or already-absolute) to a fetchable URL.
export function apiUrl(path) {
  if (/^https?:\/\//i.test(path)) return path
  return API_ORIGIN + (String(path).startsWith('/') ? path : '/' + path)
}

function getToken() {
  return localStorage.getItem('mst_token') || ''
}

// ---- Request timeouts and cancellation --------------------------------------
// Before this, no request had a timeout: a hung server left the page on an endless spinner
// with no error, and polling kept stacking new requests on top of the stuck ones (audit P1-9).
// Every request now gives up after a while and says so with its OWN error, distinct from an
// HTTP error, so a page can say "the server isn't responding" instead of spinning.
//
// Nothing here retries. A write that times out may still have gone through on the server
// (aborting the request does not stop it there), so it is reported, never resent.
//
// Per call: authFetch(url, { timeout: ms }) / api.x({ timeout: ms }); timeout: 0 = no limit.
// Cancel: pass { signal } (e.g. aborted on unmount); that rejects with an AbortError.
export const READ_TIMEOUT_MS = 30_000     // GET/HEAD
export const WRITE_TIMEOUT_MS = 120_000   // POST/PUT/PATCH/DELETE
export const LONG_TIMEOUT_MS = 600_000    // known long operations, matched below
// Calls that legitimately run long (exports, syncs, imports, backups, bulk sends, reports).
// Their callers live in pages this module cannot change, so they are recognised by path.
const LONG_RUNNING = /\/[\w-]*(?:export|backup|backfill|import|bulk|sync)[\w-]*(?:[/?#]|$)|\/reporting\//i

export class RequestTimeoutError extends Error {
  constructor(ms, method) {
    const write = !/^(GET|HEAD)$/i.test(method || 'GET')
    const secs = Math.round(ms / 1000)
    super(write
      ? `The Hub server didn't answer within ${secs} seconds. This may still have gone through, so check before trying again.`
      : `The Hub server isn't responding (no answer after ${secs} seconds).`)
    this.name = 'TimeoutError'
    this.code = 'HUB_NOT_RESPONDING'
    this.timeoutMs = ms
    this.isWrite = write
  }
}
export const isTimeoutError = (e) => !!e && e.code === 'HUB_NOT_RESPONDING'
export const isAbortError = (e) => !!e && e.name === 'AbortError'

// One AbortController per request, aborted by the timeout OR by the caller's own signal.
function startTimer(url, method, callerSignal, timeout) {
  const m = String(method || 'GET').toUpperCase()
  const ms = timeout != null ? Number(timeout)
    : LONG_RUNNING.test(String(url)) ? LONG_TIMEOUT_MS
    : (m === 'GET' || m === 'HEAD') ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS
  const ctl = new AbortController()
  let timedOut = false
  if (callerSignal) {
    if (callerSignal.aborted) ctl.abort(callerSignal.reason)
    else callerSignal.addEventListener('abort', () => ctl.abort(callerSignal.reason), { once: true })
  }
  const timer = ms > 0 && Number.isFinite(ms) ? setTimeout(() => { timedOut = true; ctl.abort() }, ms) : null
  return {
    signal: ctl.signal,
    done() { if (timer) clearTimeout(timer) },
    error(err) { if (timer) clearTimeout(timer); return timedOut ? new RequestTimeoutError(ms, m) : err },
  }
}

async function request(path, options = {}) {
  const { timeout, signal, ...rest } = options
  const token = getToken()
  const t = startTimer(path, rest.method, signal, timeout)
  try {
    const res = await fetch(apiUrl(`${BASE}${path}`), {
      headers: {
        'Content-Type': 'application/json',
        'x-auth-token': token,
      },
      ...rest,
      signal: t.signal,
      body: rest.body ? JSON.stringify(rest.body) : undefined,
    })
    if (res.status === 401) {
      // Token expired or invalid — force re-login. Only when a token actually
      // existed: a 401 fired from the login screen (no token yet) must never
      // reload, or the login page refreshes in an endless loop.
      if (token) { localStorage.removeItem('mst_token'); window.location.reload() }
      throw new Error('Unauthorized')
    }
    if (!res.ok) throw new Error(`API error: ${res.status}`)
    return await res.json()
  } catch (e) {
    throw t.error(e)
  } finally {
    t.done()
  }
}

export const api = {
  // Dashboard
  dashboard: (opts) => request('/dashboard', opts),

  // Transactions
  getTransactions: (params) => request('/transactions?' + new URLSearchParams(params || {})),
  getTransaction: (id) => request(`/transactions/${id}`),
  createTransaction: (data) => request('/transactions', { method: 'POST', body: data }),
  updateTransaction: (id, data) => request(`/transactions/${id}`, { method: 'PUT', body: data }),
  deleteTransaction: (id) => request(`/transactions/${id}`, { method: 'DELETE' }),

  // Clients
  getClients: (params) => request('/clients?' + new URLSearchParams(params || {})),
  getClientsPaged: async (params) => {
    const token = getToken()
    const url = apiUrl(`${BASE}/clients?` + new URLSearchParams(params || {}))
    const t = startTimer(url, 'GET')
    const res = await fetch(url, { headers: { 'Content-Type': 'application/json', 'x-auth-token': token }, signal: t.signal }).catch(e => { throw t.error(e) })
    t.done()
    if (res.status === 401) { if (token) { localStorage.removeItem('mst_token'); window.location.reload() } throw new Error('Unauthorized') }
    if (!res.ok) throw new Error(`API error: ${res.status}`)
    const data = await res.json()
    return {
      rows: data,
      total: Number(res.headers.get('X-Total-Count') || 0),
      limit: Number(res.headers.get('X-Page-Limit') || 100),
      offset: Number(res.headers.get('X-Page-Offset') || 0),
    }
  },
  getClient: (id) => request(`/clients/${id}`),
  createClient: (data) => request('/clients', { method: 'POST', body: data }),
  updateClient: (id, data) => request(`/clients/${id}`, { method: 'PUT', body: data }),
  deleteClient: (id) => request(`/clients/${id}`, { method: 'DELETE' }),

  // Tasks
  getTasks: (params) => request('/tasks?' + new URLSearchParams(params || {})),
  getTask: (id) => request(`/tasks/${id}`),
  createTask: (data) => request('/tasks', { method: 'POST', body: data }),
  updateTask: (id, data) => request(`/tasks/${id}`, { method: 'PUT', body: data }),
  deleteTask: (id) => request(`/tasks/${id}`, { method: 'DELETE' }),

  // Projects
  getProjects: (params) => request('/projects?' + new URLSearchParams(params || {})),
  getProject: (id) => request(`/projects/${id}`),
  createProject: (data) => request('/projects', { method: 'POST', body: data }),
  updateProject: (id, data) => request(`/projects/${id}`, { method: 'PUT', body: data }),
  deleteProject: (id) => request(`/projects/${id}`, { method: 'DELETE' }),

  // Notes
  getNotes: (params) => request('/notes?' + new URLSearchParams(params || {})),
  getNote: (id) => request(`/notes/${id}`),
  createNote: (data) => request('/notes', { method: 'POST', body: data }),
  updateNote: (id, data) => request(`/notes/${id}`, { method: 'PUT', body: data }),
  deleteNote: (id) => request(`/notes/${id}`, { method: 'DELETE' }),

  // Marketing
  getMarketing: (params) => request('/marketing?' + new URLSearchParams(params || {})),
  getFbAds: () => request('/fb-ads'),
  syncFbAds: () => request('/fb-ads/sync', { method: 'POST' }),
  saveFbAdsToken: (token) => request('/fb-ads/token', { method: 'POST', body: { token } }),
  getCampaign: (id) => request(`/marketing/${id}`),
  createCampaign: (data) => request('/marketing', { method: 'POST', body: data }),
  updateCampaign: (id, data) => request(`/marketing/${id}`, { method: 'PUT', body: data }),
  deleteCampaign: (id) => request(`/marketing/${id}`, { method: 'DELETE' }),

  // Showings
  getShowings: (params) => request('/showings?' + new URLSearchParams(params || {})),
  createShowing: (data) => request('/showings', { method: 'POST', body: data }),
  updateShowing: (id, data) => request(`/showings/${id}`, { method: 'PUT', body: data }),
  deleteShowing: (id) => request(`/showings/${id}`, { method: 'DELETE' }),

  // Activity
  getActivity: (limit) => request(`/activity?limit=${limit || 20}`),
}

// Export for pages that use fetch() directly
//
// Same return value as before (the Response, on any HTTP status). Additions: a timeout (see
// above; it covers the wait for the server's answer, after which the caller reads the body),
// and options.signal cancels it. options.timeout is consumed here, not passed to fetch.
export function authFetch(url, opts = {}) {
  const { timeout, ...options } = opts
  const t = startTimer(url, options.method, options.signal, timeout)
  const token = getToken()
  // A FormData body has to set its OWN Content-Type, because only the browser knows the
  // multipart boundary it generated. Declaring application/json here overrode that, so
  // every file upload in the app went out claiming to be JSON, the server tried to parse
  // the file as JSON, and the caller got back
  //   Unexpected token '-', "------WebK"... is not valid JSON
  // which reads like a broken upload rather than a wrong header. Leave the header off and
  // let fetch fill it in. An explicit options.headers still wins, as before.
  const isForm = typeof FormData !== 'undefined' && options.body instanceof FormData
  return fetch(apiUrl(url), {
    ...options,
    headers: {
      ...(isForm ? null : { 'Content-Type': 'application/json' }),
      'x-auth-token': token,
      ...options.headers,
    },
    signal: t.signal,
  }).then(res => {
    t.done()
    if (res.status === 401 && token) {
      localStorage.removeItem('mst_token')
      window.location.reload()
      // Throw so callers' .json().then(setState) chains never store the
      // {error} body in place of an array while the reload is pending —
      // that's what white-screened the Clients page on session expiry.
      throw new Error('Unauthorized')
    }
    return res
  }, e => { throw t.error(e) })
}
