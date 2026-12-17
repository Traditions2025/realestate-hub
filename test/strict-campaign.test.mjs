// Potential Seller Education (2026-12-15): a "strict" campaign never emails opt-outs and looks
// at the person again before EVERY email. Every other campaign must behave exactly as before.
import express from 'express'
import { test, mock } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'

const DIR = join(os.tmpdir(), 'hubstrict_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR
process.env.SENDGRID_API_KEY = 'test-key'
process.env.ANTHROPIC_API_KEY = ''

// Every outbound request is captured here. Nothing leaves the machine.
const sent = []
let sgStatus = 202
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  if (/127\.0\.0\.1/.test(String(url))) return realFetch(url, init)
  if (sgStatus !== 202) return new Response('no', { status: sgStatus })
  if (/sendgrid/.test(String(url)) && init?.method === 'POST') sent.push(JSON.parse(init.body))
  return new Response('', { status: 202, headers: { 'x-message-id': 'm' + sent.length } })
}
mock.timers.enable({ apis: ['Date'], now: new Date('2027-02-10T16:00:00Z') })   // a Wednesday, 10 AM Central

const { initDb } = await import('../server/database.js')
await initDb()
const db = (await import('../server/database.js')).default
const { enrollInDrip, dripBlockReason, dripTick } = await import('../server/routes/drips.js')

const { GUIDES_SENT_SQL } = await import('../server/strict-campaign.js')

const G7 = 'fsbo-education/07 - Understanding Buyer Psychology.pdf', G14 = 'fsbo-education/14 - Which Home Improvements Are Actually Worth the Money.pdf'
const drip = (strict, files = [G14, G7], reply = 0) => db.run('INSERT INTO drip_campaigns (name, steps, strict_checks, pause_on_reply) VALUES (?,?,?,?)',
  ['D' + Math.random(), JSON.stringify(files.map((f, i) => ({ subject: 'Guide', body: '<p>Hi {{first_name}},</p>', attachments: [f], delay_days: i ? 30 : 0, send_time: '09:00', send_time_end: '17:00' }))), strict, reply]).lastInsertRowid
let n = 0
const lead = (f = {}) => {
  const c = { first_name: 'Test', last_name: 'Account', type: 'seller', status: 'watch', email: `t${++n}@example.com`, email_status: 'ValidAddress', tags: '[]', ...f }
  return db.run(`INSERT INTO clients (${Object.keys(c).join(',')}) VALUES (${Object.keys(c).map(() => '?').join(',')})`, Object.values(c)).lastInsertRowid
}
const enr = (d, c) => db.get('SELECT * FROM drip_enrollments WHERE drip_id=? AND client_id=? ORDER BY id DESC', [d, c])
const due = async (d, c) => { db.run("UPDATE drip_enrollments SET next_run_at='2027-02-10T15:00:00.000Z' WHERE drip_id=? AND client_id=?", [d, c]); sent.length = 0; await dripTick(); return enr(d, c) }

const STOPS = {
  'unsubscribed from our email': { hub_email_unsubscribed: 1 },
  'Sierra opt-out, reason unclear': { marketing_email_opt_out: 1 },
  'email status OptedOut': { email_status: 'OptedOut' },
  'Do_Not_Contact tag': { tags: '["Do_Not_Contact"]' },
  'no marketing tag (cold imports)': { tags: '["Realist","NO_MARKETING"]' },
  'Opted Out - Emails tag': { tags: '["Opted Out - Emails"]' },
  'not in market': { status: 'not_in_market' },
  'archived': { status: 'archived' },
  'active client': { status: 'active' },
  'pending client': { status: 'pending' },
  'listed with another agent': { mls_status: 'Active' },
  'sold on MLS': { mls_status: 'Sold' },
  'now an FSBO': { fsbo_status: 'Available' },
}
for (const [name, f] of Object.entries(STOPS)) {
  test(`strict: cannot enroll, and is pulled out before the next email: ${name}`, async () => {
    const d = drip(1)
    assert.equal(enrollInDrip(d, lead(f)), null)
    assert.ok(dripBlockReason(d, lead(f)).reason)
    const c = lead(); assert.ok(enrollInDrip(d, c))
    for (const [k, v] of Object.entries(f)) db.run(`UPDATE clients SET ${k}=? WHERE id=?`, [v, c])
    const e = await due(d, c)
    assert.equal(sent.length, 0); assert.equal(e.status, 'removed'); assert.ok(e.last_error)
    assert.ok(db.get("SELECT id FROM activity_log WHERE action='drip_removed' AND entity_id=?", [c]), 'reason and date are on the record')
  })
}

// John 2026-12-17: "Imported Stage: Do Not Contact" is an old FUB tag that was never updated,
// so drip emails ignore it. Real opt-outs and a Do Not Contact status still stop it.
test('strict: the old FUB "Imported Stage: Do Not Contact" tag no longer stops it', async () => {
  const d = drip(1), c = lead({ tags: '["Imported Stage: Do Not Contact"]' })
  assert.equal(dripBlockReason(d, c), null)
  assert.ok(enrollInDrip(d, c))
  const e = await due(d, c); assert.equal(sent.length, 1); assert.equal(e.status, 'active')
  const p = lead({ tags: 'Realist, Imported Stage: Do Not Contact' })
  assert.equal(dripBlockReason(d, p), null)
})
test('strict: with that tag, a listing-alert-only opt-out is still emailable', () => {
  assert.ok(enrollInDrip(drip(1), lead({ marketing_email_opt_out: 1, ealert_opt_out: 1, tags: '["Imported Stage: Do Not Contact"]' })))
})
test('strict: with that tag, real opt-outs and a Do Not Contact status still stop it', () => {
  const d = drip(1), t = '"Imported Stage: Do Not Contact"'
  assert.match(dripBlockReason(d, lead({ tags: `[${t},"Opted Out - Emails"]` })).reason, /Opted Out - Emails/)
  assert.match(dripBlockReason(d, lead({ tags: `[${t},"Do_Not_Contact"]` })).reason, /Do_Not_Contact/)
  assert.match(dripBlockReason(d, lead({ tags: `[${t}]`, marketing_email_opt_out: 1 })).reason, /opted out/)
  assert.match(dripBlockReason(d, lead({ tags: `[${t}]`, hub_email_unsubscribed: 1 })).reason, /opted out/)
  assert.ok(dripBlockReason(d, lead({ tags: `[${t}]`, status: 'donotcontact' })).reason)
})
test('strict: on their OTHER record, the old tag alone does not stop it, a real opt-out with it still does', () => {
  const d = drip(1), t = '["Imported Stage: Do Not Contact"]'
  const a = lead(); const em = db.get('SELECT email FROM clients WHERE id=?', [a]).email
  lead({ email: em, tags: t })
  assert.equal(dripBlockReason(d, a), null)
  const b = lead(); const em2 = db.get('SELECT email FROM clients WHERE id=?', [b]).email
  lead({ email: em2, tags: t, hub_email_unsubscribed: 1 })
  assert.match(dripBlockReason(d, b).reason, /opted out/)
})
test('the Hub-wide opt-out rule is unchanged outside drips: tag plus alert opt-out still blocked there', async () => {
  const { isMarketingBlocked } = await import('../server/email-optout.js')
  assert.equal(isMarketingBlocked({ marketing_email_opt_out: 1, ealert_opt_out: 1, tags: '["Imported Stage: Do Not Contact"]' }), true)
})

// John 2026-12-17: Prime and Closed get the campaign too (long-term follow-up).
for (const status of ['prime', 'closed']) {
  test(`strict: a ${status} lead can be added and gets the email`, async () => {
    const d = drip(1), c = lead({ status })
    assert.equal(dripBlockReason(d, c), null)
    assert.ok(enrollInDrip(d, c))
    const e = await due(d, c)
    assert.equal(sent.length, 1); assert.equal(e.status, 'active'); assert.equal(e.current_step, 1)
  })
  test(`strict: becoming ${status} mid-campaign does not pull them out`, async () => {
    const d = drip(1), c = lead(); enrollInDrip(d, c)
    db.run('UPDATE clients SET status=? WHERE id=?', [status, c])
    const e = await due(d, c); assert.equal(sent.length, 1); assert.equal(e.status, 'active')
  })
}

test('strict: a closed (past) client still waits for the past-client cap', async () => {
  const d = drip(1), c = lead({ status: 'closed' }); enrollInDrip(d, c)
  // another campaign emailed them 5 days ago: past clients get 1 email per 14 days
  db.run("INSERT INTO email_log (client_id,to_email,template,status,sent_at) VALUES (?,?,'drip_12','sent','2027-02-05T16:00:00.000Z')", [c, 'x@example.com'])
  const e = await due(d, c)
  assert.equal(sent.length, 0); assert.equal(e.status, 'active'); assert.equal(e.current_step, 0)
  assert.ok(e.next_run_at > '2027-02-19', `held past the 14 days, got ${e.next_run_at}`)
  // a prime lead with the same history is under the normal 2-a-week cap, so it sends
  const p = lead({ status: 'prime' }); enrollInDrip(d, p)
  db.run("INSERT INTO email_log (client_id,to_email,template,status,sent_at) VALUES (?,?,'drip_12','sent','2027-02-05T16:00:00.000Z')", [p, 'y@example.com'])
  await due(d, p); assert.equal(sent.length, 1)
  assert.match(db.get("SELECT details FROM activity_log WHERE action='drip_deferred' AND entity_id=? ORDER BY id DESC", [c]).details, /past client/)
})

for (const [name, mk] of Object.entries({
  'a "Past Client" tag': () => lead({ tags: '["Past Client"]' }),
  'a Closed duplicate record': () => { const e = `pc${++n}@example.com`; lead({ email: e, status: 'closed' }); return lead({ email: e }) },
})) {
  test(`strict: the past-client cap also holds someone with ${name}`, async () => {
    const d = drip(1), c = mk(); assert.ok(enrollInDrip(d, c))
    db.run("INSERT INTO email_log (client_id,to_email,template,status,sent_at) VALUES (?,?,'drip_12','sent','2027-02-05T16:00:00.000Z')", [c, 'x@example.com'])
    const e = await due(d, c); assert.equal(sent.length, 0); assert.ok(e.next_run_at > '2027-02-19')
  })
}

test('strict: someone on it who closes with us can still join a past-client campaign, which then wins', async () => {
  const d = drip(1), c = lead(); enrollInDrip(d, c)
  db.run("UPDATE clients SET status='closed' WHERE id=?", [c])
  const pc = drip(0)
  assert.ok(enrollInDrip(pc, c), 'the past-client campaign is not refused')
  const e = await due(d, c)
  assert.equal(sent.length, 0); assert.equal(e.status, 'removed'); assert.match(e.last_error, /already on/)
})

test('strict: it also gives way when their OTHER record is Prime or Closed, as before', () => {
  const e = `gw${++n}@example.com`, d = drip(1), c = lead({ email: e }); assert.ok(enrollInDrip(d, c))
  lead({ email: e, status: 'closed' })
  assert.ok(enrollInDrip(drip(0), c), 'the other campaign is not refused')
})

test('every other campaign keeps its pacing: a Closed duplicate does not cap a non-strict drip', async () => {
  const e = `nc${++n}@example.com`; lead({ email: e, status: 'closed' })
  const d = drip(0), c = lead({ email: e }); assert.ok(enrollInDrip(d, c))
  db.run("INSERT INTO email_log (client_id,to_email,template,status,sent_at) VALUES (?,?,'drip_12','sent','2027-02-05T16:00:00.000Z')", [c, 'x@example.com'])
  await due(d, c); assert.equal(sent.length, 1)
})

test('strict: a bad address found mid-campaign stops it', async () => {
  const d = drip(1), c = lead(); enrollInDrip(d, c)
  db.run("UPDATE clients SET email_status='WrongAddress' WHERE id=?", [c])
  const e = await due(d, c); assert.equal(sent.length, 0); assert.equal(e.status, 'removed')
})

test('strict: our own open listing or open deal stops it; a closed deal does not', () => {
  const d = drip(1), a = lead(), b = lead(), ok = lead()
  db.run("INSERT INTO listings (property_address, stage, client_id) VALUES ('1 A St','active',?)", [a])
  db.run("INSERT INTO transactions (property_address, property_status, client_id) VALUES ('1 B St','Under Contract',?)", [b])
  db.run("INSERT INTO transactions (property_address, property_status, client_id) VALUES ('1 C St','Closed',?)", [ok])
  db.run("INSERT INTO transactions (property_address, property_status, client_id) VALUES ('1 D St','Terminated Sale Contract',?)", [ok])
  assert.match(dripBlockReason(d, a).reason, /listing/); assert.match(dripBlockReason(d, b).reason, /transaction/)
  assert.ok(enrollInDrip(d, ok))
})

test('strict: what they told our texts is respected', () => {
  const d = drip(1), a = lead(), b = lead()
  db.run("INSERT INTO cx_campaign (client_id, response_class) VALUES (?, 'LISTED_WITH_AGENT')", [a])
  db.run("INSERT INTO fsbo_followups (client_id, response_class) VALUES (?, 'NOT_INTERESTED')", [b])
  assert.match(dripBlockReason(d, a).reason, /agent/); assert.match(dripBlockReason(d, b).reason, /not interested/)
})

test('strict: someone who only stopped listing alerts can still get it, as John decided 2026-12-08', () => {
  assert.ok(enrollInDrip(drip(1), lead({ marketing_email_opt_out: 1, ealert_opt_out: 1 })))
})

test('strict: a cancelled or expired listing is not a stop by itself', () => {
  assert.ok(enrollInDrip(drip(1), lead({ mls_status: 'Expired' })))
})

test('strict: one email address gets one copy, even on two lead records', () => {
  const d = drip(1); assert.ok(enrollInDrip(d, lead({ email: 'Pair@example.com' })))
  assert.match(dripBlockReason(d, lead({ email: 'pair@example.com ' })).reason, /already on .*other record/)
})

test('strict: sends the email with its guide, then waits 30 days', async () => {
  const d = drip(1), c = lead(); enrollInDrip(d, c)
  const e = await due(d, c)
  assert.equal(sent.length, 1); assert.equal(sent[0].attachments[0].filename, G14.split('/').pop())
  assert.equal(e.current_step, 1)
  const days = (Date.parse(e.next_run_at) - Date.now()) / 86400000
  assert.ok(days > 29 && days < 31, `next in ${days} days`)
})

test('strict: a guide already sent by another campaign is not sent again', async () => {
  const d = drip(1, [G7, G14]), c = lead(); enrollInDrip(d, c)
  db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment) VALUES (?,?,?,?,?,1)",
    [c, 'x@example.com', 'drip_22', 'sent', JSON.stringify([{ filename: G7.split('/').pop() }])])
  const e = await due(d, c)
  assert.equal(sent.length, 0); assert.equal(e.current_step, 1); assert.equal(e.status, 'active')
  await due(d, c)
  assert.equal(sent.length, 1); assert.equal(sent[0].attachments[0].filename, G14.split('/').pop())
  assert.equal(enr(d, c).status, 'completed')
})

test('strict: a test send or a bounced email does not count as having the guide', async () => {
  const d = drip(1, [G7]), c = lead(); enrollInDrip(d, c)
  const row = (t, s) => db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment,delivery_status) VALUES (?,?,?,'sent',?,1,?)", [c, 'x@example.com', t, JSON.stringify([{ filename: G7.split('/').pop() }]), s])
  row('drip_test_24', 'delivered'); row('drip_22', 'bounce')
  await due(d, c); assert.equal(sent.length, 1)
})

test('strict: if every remaining guide was already sent, the campaign completes without an email', async () => {
  const d = drip(1, [G7]), c = lead(); enrollInDrip(d, c)
  db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment) VALUES (?,?,'drip_22','sent',?,1)", [c, 'x@example.com', JSON.stringify([{ filename: G7.split('/').pop() }])])
  const e = await due(d, c); assert.equal(sent.length, 0); assert.equal(e.status, 'completed')
})

test('strict: a reply still pauses it and hands over, even if their status changed too', async () => {
  const d = drip(1, [G14, G7], 1), c = lead(); enrollInDrip(d, c)
  db.run("UPDATE drip_enrollments SET entered_at='2027-01-01 10:00:00' WHERE client_id=?", [c])
  db.run("INSERT INTO communications (client_id, direction, channel, occurred_at, preview) VALUES (?,'incoming','email','2027-02-01T10:00:00Z','Interested')", [c])
  db.run("UPDATE clients SET status='prime' WHERE id=?", [c])
  const e = await due(d, c); assert.equal(sent.length, 0); assert.equal(e.status, 'paused')
})

// ---- found by the independent review, 2026-12-15: one person can have two lead records ----
for (const [name, f] of Object.entries({
  'unsubscribed': { hub_email_unsubscribed: 1 }, 'Do Not Contact': { status: 'donotcontact' }, 'junk': { status: 'Junk' },
  'under contract': { status: 'pending' }, 'bad address': { email_status: 'WrongAddress' },
})) {
  test(`strict: another record with the same email is ${name}`, async () => {
    const d = drip(1), c = lead({ email: `twin${++n}@example.com` }); assert.ok(enrollInDrip(d, c))
    const email = db.get('SELECT email FROM clients WHERE id=?', [c]).email
    lead({ ...f, email: ' ' + email.toUpperCase() })
    const e = await due(d, c)
    assert.equal(sent.length, 0); assert.equal(e.status, 'removed'); assert.match(e.last_error, /other record/)
    assert.ok(dripBlockReason(drip(1), c).reason)
  })
}

// The Hub's real merge, not a hand-made row: it archives the duplicate and moves only some tables.
const app = express(); app.use(express.json()); app.use('/c', (await import('../server/routes/clients.js')).default)
const srv = app.listen(0, '127.0.0.1'); await new Promise(r => srv.once('listening', r)); srv.unref()
const merge = async (keep, dup) => {
  const x = await fetch(`http://127.0.0.1:${srv.address().port}/c/merge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ primary_id: keep, duplicate_ids: [dup] }) })
  assert.equal(x.status, 200); assert.equal(db.get('SELECT merged_into FROM clients WHERE id=?', [dup]).merged_into, keep)
}
const tx = s => db.run('INSERT INTO transactions (property_address, property_status) VALUES (?,?)', [`${++n} X St`, s]).lastInsertRowid
const ON_DUP = {
  'nothing wrong': [{}, () => {}, null],
  'junk before the merge, the kept record is fine': [{ status: 'junk' }, () => {}, null],
  'unsubscribed': [{ hub_email_unsubscribed: 1 }, () => {}, /opted out/],
  'Do Not Contact before the merge': [{ status: 'donotcontact' }, () => {}, /donotcontact/],
  'Not in Market before the merge': [{ status: 'not_in_market' }, () => {}, /not_in_market/],
  'listed on the MLS': [{ mls_status: 'Active' }, () => {}, /MLS/],
  'not interested by text': [{}, c => db.run("INSERT INTO cx_campaign (client_id, response_class) VALUES (?, 'NOT_INTERESTED')", [c]), /not interested/],
  'a listing with us': [{}, c => db.run("INSERT INTO listings (property_address, stage, client_id) VALUES ('5 L St','active',?)", [c]), /listing/],
  'a pre-listing with us': [{}, c => db.run("INSERT INTO pre_listings (property_address, status, client_id) VALUES ('6 P St','New',?)", [c]), /pre-listing/],
  'a co-seller under contract': [{}, c => db.run("INSERT INTO transaction_people (transaction_id, client_id, name, role) VALUES (?,?,'T','co-seller')", [tx('Under Contract'), c]), /transaction/],
}
for (const [name, [f, setup, want]] of Object.entries(ON_DUP)) {
  test(`strict: after a real merge, the duplicate had: ${name}`, async () => {
    const email = `m${++n}@example.com`, keep = lead({ email }), dup = lead({ email, ...f }); setup(dup)
    await merge(keep, dup)
    const why = dripBlockReason(drip(1), keep)?.reason
    if (want) assert.match(why, want); else assert.equal(why, undefined)
  })
}
test('strict: a merged record that is marked Do Not Contact or Not in Market LATER still stops it', async () => {
  for (const st of ['donotcontact', 'not_in_market']) {
    const email = `late${++n}@example.com`, keep = lead({ email }), dup = lead({ email }); await merge(keep, dup)
    assert.equal(dripBlockReason(drip(1), keep), null)
    db.run('UPDATE clients SET status=? WHERE id=?', [st, dup])          // what the Sierra sync does
    assert.match(dripBlockReason(drip(1), keep).reason, new RegExp(st))
  }
})
test('strict: a duplicate with a different email that unsubscribed also counts once merged', async () => {
  const keep = lead(), dup = lead({ hub_email_unsubscribed: 1 }); await merge(keep, dup)
  assert.match(dripBlockReason(drip(1), keep).reason, /opted out/)
  const k2 = lead(), d2 = lead({ email_status: 'WrongAddress' }); await merge(k2, d2)
  assert.equal(dripBlockReason(drip(1), k2), null, 'a different address that bounced says nothing about this one')
  assert.match(dripBlockReason(drip(1), dup).reason, /merged|archived/)
})

test('strict: a co-seller, a pre-listing and a listing matched by email all stop it; an expired deal does not', () => {
  const d = drip(1), co = lead(), pre = lead(), mail = lead({ email: 'owner@example.com' }), old = lead()
  db.run("INSERT INTO transaction_people (transaction_id, client_id, name, role) VALUES (?,?,'T','co-seller')", [tx('Under Contract'), co])
  db.run("INSERT INTO transaction_people (transaction_id, client_id, name, role) VALUES (?,?,'T','seller')", [tx('Expired'), old])
  db.run("INSERT INTO pre_listings (property_address, status, client_id) VALUES ('2 P St','New',?)", [pre])
  db.run("INSERT INTO listings (property_address, stage, seller_email) VALUES ('3 L St','active','Owner@Example.com')")
  assert.match(dripBlockReason(d, co).reason, /transaction/); assert.match(dripBlockReason(d, pre).reason, /pre-listing/)
  assert.match(dripBlockReason(d, mail).reason, /listing/); assert.ok(enrollInDrip(d, old))
})

test('strict: refusals on the Off Market texts and to the AI count, and so do plain-text tags', () => {
  const d = drip(1), om = lead(), ai = lead()
  db.run("INSERT INTO fsbo_om_campaign (client_id, response_class) VALUES (?, 'NOT_INTERESTED')", [om])
  db.run("INSERT INTO ai_lead_state (client_id, ai_state) VALUES (?, 'NOT_INTERESTED')", [ai])
  for (const c of [om, ai]) assert.match(dripBlockReason(d, c).reason, /not interested/)
  assert.match(dripBlockReason(d, lead({ tags: 'Realist, NO_MARKETING' })).reason, /NO_MARKETING/)
  assert.match(dripBlockReason(d, lead({ tags: '["Import", "Opted Out - Emails", "Cedar Ra' })).reason, /Opted Out/)
})

test('strict: a guide they got yesterday still leaves 30 days before the next email', async () => {
  const d = drip(1, [G7, G14]), c = lead({ email: 'spaced@example.com' }); enrollInDrip(d, c)
  db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment,sent_at) VALUES (999999,'Spaced@Example.com','manual','sent',?,1,'2027-02-09 16:00:00')", [JSON.stringify([{ filename: G7.split('/').pop() }])])
  assert.equal((await due(d, c)).current_step, 1); assert.equal(sent.length, 0)
  const e = await due(d, c), days = (Date.parse(e.next_run_at) - Date.now()) / 86400000
  assert.equal(sent.length, 0); assert.equal(e.current_step, 1); assert.ok(days > 28 && days < 30, `next in ${days} days`)
})

test('strict: someone paused on another campaign is not added too', () => {
  const other = drip(0), c = lead(); const id = enrollInDrip(other, c)
  db.run("UPDATE drip_enrollments SET status='paused' WHERE id=?", [id])
  assert.match(dripBlockReason(drip(1), c).reason, /already on D/)
  assert.equal(dripBlockReason(drip(0), c), null, 'other campaigns keep their own rule')
})

test('strict: it steps aside for FSBO Education when they become an FSBO, and only then', async () => {
  const d = drip(1), fsbo = drip(0), c = lead(); enrollInDrip(d, c)
  assert.match(dripBlockReason(fsbo, c).reason, /already in an active drip/)
  db.run("UPDATE clients SET fsbo_status='Available' WHERE id=?", [c])
  assert.ok(enrollInDrip(fsbo, c))
  assert.equal((await due(d, c)).status, 'removed'); assert.equal(enr(fsbo, c).status, 'active')
})

test('strict: an error that cannot fix itself pauses that person and alerts; an outage just retries', async () => {
  const d = drip(1, ['fsbo-education/99 - Missing.pdf', G7]), c = lead(); enrollInDrip(d, c)
  assert.equal((await due(d, c)).status, 'paused'); assert.match(enr(d, c).last_error, /not found/)
  assert.ok(db.get("SELECT id FROM notifications WHERE type='drip_failed' AND client_id=?", [c]))
  const d2 = drip(1), a = lead(), bad = lead(); enrollInDrip(d2, a); enrollInDrip(d2, bad)
  try {
    for (const s of [503, 503, 503, 503, 429, 401]) { sgStatus = s; assert.equal((await due(d2, a)).status, 'active', `still trying after ${s}`) }
    sgStatus = 400; assert.equal((await due(d2, bad)).status, 'paused')
  } finally { sgStatus = 202 }
  const e = await due(d2, a); assert.equal(sent.length, 1); assert.equal(e.current_step, 1)
})

test('strict: a later guide sent early also keeps the 30 days', async () => {
  const d = drip(1, [G14, G7, 'fsbo-education/16 - What Is Your Home Really Worth.pdf']), c = lead(); enrollInDrip(d, c)
  db.run("UPDATE drip_enrollments SET current_step=1 WHERE client_id=?", [c])
  db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment,sent_at) VALUES (?,'x@example.com','manual','sent',?,1,'2027-02-09 16:00:00')", [c, JSON.stringify([{ filename: '16 - What Is Your Home Really Worth.pdf' }])])
  const e = await due(d, c), days = (Date.parse(e.next_run_at) - Date.now()) / 86400000
  assert.equal(sent.length, 0); assert.equal(e.current_step, 1); assert.ok(days > 28 && days < 30, `next in ${days} days`)
})

test('strict: the normal monthly email is not held back by the one before it', async () => {
  const d = drip(1), c = lead(); enrollInDrip(d, c)
  db.run("UPDATE drip_enrollments SET current_step=1 WHERE client_id=?", [c])
  db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment,sent_at) VALUES (?,'x@example.com','drip_1','sent',?,1,'2027-01-11 22:59:00')", [c, JSON.stringify([{ filename: G14.split('/').pop() }])])
  await due(d, c); assert.equal(sent.length, 1)
})

test('strict: never sends while any record of theirs is on another campaign', async () => {
  const d = drip(1), other = drip(0), c = lead({ email: 'two@example.com' }), twin = lead({ email: 'two@example.com' })
  enrollInDrip(d, c); assert.ok(enrollInDrip(other, twin))
  const e = await due(d, c); assert.equal(sent.length, 0); assert.equal(e.status, 'removed'); assert.match(e.last_error, /already on/)
})

test('strict: a pre-listing marked Listed counts until a deal at that address ends', () => {
  const d = drip(1), c = lead()
  db.run("INSERT INTO pre_listings (property_address, status, client_id) VALUES ('77 Oak St','Listed',?)", [c])
  assert.match(dripBlockReason(d, c).reason, /pre-listing/)
  db.run("INSERT INTO transactions (property_address, property_status) VALUES ('77 oak st ','Closed')")
  assert.equal(dripBlockReason(d, c), null)
  db.run("INSERT INTO transactions (property_address, property_status) VALUES ('77 Oak St','Active')")   // sold it to them years ago, listing it now
  assert.match(dripBlockReason(d, c).reason, /pre-listing/)
})

test('the other-record lookup is indexed, so adding many people does not freeze the Hub', () => {
  const plan = db.all("EXPLAIN QUERY PLAN SELECT id FROM clients WHERE lower(trim(email)) = 'a' UNION SELECT id FROM clients WHERE merged_into = 1").map(r => r.detail).join(' | ')
  assert.match(plan, /idx_clients_email_key/); assert.match(plan, /idx_clients_merged_into/)
})

test('every other campaign is unchanged: opt-outs and statuses do not stop it', async () => {
  const d = drip(0), c = lead({ marketing_email_opt_out: 1, email_status: 'OptedOut', status: 'prime', mls_status: 'Active' })
  assert.ok(enrollInDrip(d, c)); await due(d, c); assert.equal(sent.length, 1)
})

test('every other campaign still sends a guide the person already has', async () => {
  const d = drip(0, [G7]), c = lead(); enrollInDrip(d, c)
  db.run("INSERT INTO email_log (client_id,to_email,template,status,attachments,has_attachment) VALUES (?,?,'drip_22','sent',?,1)", [c, 'x@example.com', JSON.stringify([{ filename: G7.split('/').pop() }])])
  await due(d, c); assert.equal(sent.length, 1)
})

test('the guide lookup reads only emails that had a file, not the whole email log', () => {
  const plan = db.all('EXPLAIN QUERY PLAN ' + GUIDES_SENT_SQL, [1, 'a']).map(r => r.detail).join(' | ')
  assert.match(plan, /INDEX idx_email_log_attach\b/)
})
