// =====================================================================
// FOLLOW UP BOSS (FUB) — connection layer only (no lead/contact sync yet).
// FUB REST API: https://api.followupboss.com/v1
// Auth: HTTP Basic, API key as the username with an empty password.
// The key is read at call time from env FUB_API_KEY or the app_settings table
// (set via POST /api/fub/config). It is never stored in source control.
// =====================================================================
import { getSetting } from './database.js'
// Every FUB request has a timeout; only GETs are retried, honouring Retry-After (outbound-fetch.js).
import { fetchWithTimeout } from './outbound-fetch.js'

const FUB_API_URL = 'https://api.followupboss.com/v1'

export function fubKey() {
  return process.env.FUB_API_KEY || getSetting('fub_api_key') || null
}
export function fubConfigured() {
  return !!fubKey()
}

function authHeader() {
  const key = fubKey()
  if (!key) return null
  // Basic auth: base64("APIKEY:") — key is the username, blank password.
  return 'Basic ' + Buffer.from(key + ':').toString('base64')
}

// fetchOpts: { retries, deadlineMs, ... } for outbound-fetch.js. fubGet already retries
// 429/5xx itself, so a caller must NOT wrap it in a second retry loop; a caller with a
// person waiting passes { deadlineMs } instead.
export async function fubGet(endpoint, params = {}, fetchOpts = {}) {
  const auth = authHeader()
  if (!auth) throw new Error('Follow Up Boss API key not configured')
  const url = new URL(`${FUB_API_URL}${endpoint}`)
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))
  const resp = await fetchWithTimeout(url.toString(), {
    headers: {
      'Authorization': auth,
      'Content-Type': 'application/json',
      // X-System identifies this integration in FUB's logs (courtesy header).
      'X-System': 'MattSmithTeamHub',
    },
  }, fetchOpts)
  if (!resp.ok) {
    let body = ''
    try { body = (await resp.text()).slice(0, 300) } catch {}
    const err = new Error(`FUB API ${resp.status} ${resp.statusText}${body ? ' — ' + body : ''}`)
    err.status = resp.status
    throw err
  }
  return resp.json()
}

// ── WRITING to FUB ───────────────────────────────────────────────────────────────────
// The Hub had no write path at all until now, and that was a reasonable default: FUB is
// a live system the team works out of. Everything below is therefore deliberately narrow
// — it updates ONE person by id, and nothing else. There is no bulk endpoint here and no
// delete, because neither is needed for a status push and both are easy to regret.
//
// Direction is one way. The Hub is master for status; leads are never pulled FROM FUB,
// which is what would create duplicates (John, 2026-09-30).
export async function fubPut(endpoint, body) {
  const auth = authHeader()
  if (!auth) throw new Error('Follow Up Boss API key not configured')
  const resp = await fetchWithTimeout(`${FUB_API_URL}${endpoint}`, {
    method: 'PUT',
    headers: { 'Authorization': auth, 'Content-Type': 'application/json', 'X-System': 'MattSmithTeamHub' },
    body: JSON.stringify(body),
  })
  if (!resp.ok) {
    let text = ''
    try { text = (await resp.text()).slice(0, 300) } catch {}
    const err = new Error(`FUB API ${resp.status} ${resp.statusText}${text ? ' — ' + text : ''}`)
    err.status = resp.status
    throw err
  }
  return resp.json()
}

/**
 * Create something in FUB: a stage, or a person.
 *
 * Creating a person was refused until John asked for it (2026-10-01: "when someone is
 * added in HUB make sure they are also pushed in FUB"). That is not a loosening of the
 * duplicate rule - the rule has always been about DIRECTION. Nothing is pulled FROM FUB
 * into the Hub, because that is what makes Hub duplicates. Pushing a Hub lead INTO FUB is
 * the opposite, and the Hub is master.
 *
 * The caller searches FUB first: linkOrCreateInFub never creates a person it can already
 * find by email or phone.
 */
export async function fubPost(endpoint, body) {
  const auth = authHeader()
  if (!auth) throw new Error('Follow Up Boss API key not configured')
  const resp = await fetchWithTimeout(`${FUB_API_URL}${endpoint}`, {
    method: 'POST',
    headers: { 'Authorization': auth, 'Content-Type': 'application/json', 'X-System': 'MattSmithTeamHub' },
    body: JSON.stringify(body),
  })
  if (!resp.ok) {
    let text = ''
    try { text = (await resp.text()).slice(0, 300) } catch {}
    const err = new Error(`FUB API ${resp.status} ${resp.statusText}${text ? ' — ' + text : ''}`)
    err.status = resp.status
    throw err
  }
  return resp.json()
}

/** Update one person's stage and/or tags. Returns the updated person. */
export async function fubUpdatePerson(personId, { stage = null, tags = null } = {}) {
  const body = {}
  if (stage) body.stage = String(stage)
  // FUB REPLACES the tag array on a PUT, so the caller must pass the full set it wants
  // kept. Sending only the new tag would silently wipe every other tag on the record.
  if (Array.isArray(tags)) body.tags = tags
  if (!Object.keys(body).length) throw new Error('nothing to update')
  return fubPut(`/people/${Number(personId)}`, body)
}

// Connection test — returns the account/user this key belongs to.
export async function fubIdentity() {
  return fubGet('/identity')
}
