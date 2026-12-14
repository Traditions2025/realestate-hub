// Unsubscribe on EVERY email (Matt, 2026-12-14), and team copies that cannot misfire (John,
// 2026-12-14: "Go and work on it").
//
// Why the team copies had to change first. A team member copied on a lead's email (Matt is
// BCC'd on every 1:1; the team gmails are CC'd on transaction emails) rode in the SAME SendGrid
// message, so they shared its one unsubscribe link and one open pixel:
//   - Matt clicking Unsubscribe in his copy unsubscribed the LEAD: the event webhook matches
//     events to email_log by message id, and that row belongs to the lead;
//   - Matt opening his copy counted as the lead opening it.
// Now: when the footer is on, every team address comes off the real message and gets its own
// copy, sent after it, with tracking fully off.
//
// SendGrid is faked: every fetch is captured here, nothing leaves the machine. Fresh temp
// database, never the real one.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync } from 'fs'

const DIR = join(os.tmpdir(), 'hubunsuball_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR
process.env.SENDGRID_API_KEY = 'test-key-not-real'

const sent = []
let failCall = 0          // 1-based index of a SendGrid call to fail with a 500, 0 = none
globalThis.fetch = async (url, opts = {}) => {
  if (String(url).includes('api.sendgrid.com/v3/mail/send')) {
    sent.push(JSON.parse(opts.body))
    if (sent.length === failCall) return new Response('boom', { status: 500 })
    return new Response('', { status: 202, headers: { 'x-message-id': 'm' + sent.length } })
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
}

const { default: db, initDb } = await import('../server/database.js')
await initDb()
const { sendViaSendGrid, withPersonalBcc, needsUnsubscribe } = await import('../server/routes/email.js')

const MATT_BCC = 'matt@mattsmithteam.com'
const TEAM = ['johnwithmattsmithteam@gmail.com', 'mattsmithremax@gmail.com']
const addrs = (p, k) => (p.personalizations[0][k] || []).map(r => r.email.toLowerCase())
const everyone = (p) => [...addrs(p, 'to'), ...addrs(p, 'cc'), ...addrs(p, 'bcc')]
const html = (p) => p.content.find(c => c.type === 'text/html').value
const plain = (p) => p.content.find(c => c.type === 'text/plain').value

beforeEach(() => { sent.length = 0; failCall = 0 })

test('a 1:1 email to a lead carries the unsubscribe in Matt\'s wording', async () => {
  await sendViaSendGrid('lead.one@example.com', 'Lead', 'Hi', '<p>Hello</p>', null, [], [], [], 'inbox_compose')
  await sendViaSendGrid('lead.two@example.com', 'Lead', 'Hi', '<p>Hello</p>', null, [], [], [], null)
  assert.equal(sent.length, 2)
  for (const p of sent) {
    const st = p.tracking_settings.subscription_tracking
    assert.equal(st?.enable, true)
    assert.match(st.html, /I&#39;m a real person and I&#39;ll respond to this email; but if you don&#39;t want to hear from us, <% click here to Unsubscribe %>\./)
    assert.match(st.html, /Matt Smith Team - 5235 Buffalo Rdg Dr NE #116, Cedar Rapids, IA 52411/)
    assert.match(st.text, /<% %>/)
  }
})

test('never on a password reset, or on mail only to the team', async () => {
  db.run('INSERT INTO users (name, email, role) VALUES (?,?,?)', ['Test Account', 'agent.login@example.com', 'agent'])
  await sendViaSendGrid('lead.three@example.com', 'X', 'Reset', '<p>r</p>', null, [], [], [], 'password_reset')
  await sendViaSendGrid(TEAM.join(','), 'Team', 'Alert', '<p>a</p>', null, [], [], [], 'fb_lead_alert')
  await sendViaSendGrid('Agent.Login@example.com', 'Agent', 'Task', '<p>t</p>', null, [], [], [MATT_BCC], null)
  assert.equal(sent.length, 3, 'team-only mail is NOT split into copies: one message each')
  for (const p of sent) assert.equal(p.tracking_settings.subscription_tracking, undefined)
  assert.deepEqual(addrs(sent[2], 'bcc'), [MATT_BCC], 'team-only mail keeps its BCC exactly as before')
  assert.equal(needsUnsubscribe(null, ['x@example.com', TEAM[0]]), true, 'a lead on the To line with the team gets it')
})

test('Matt\'s BCC on a 1:1 comes OFF the lead\'s email and goes as its own untracked copy', async () => {
  const pdf = { filename: 'Value.pdf', type: 'application/pdf', content_base64: Buffer.from('%PDF-1.4 x').toString('base64') }
  const r = await sendViaSendGrid('lead.test@example.com', 'Test Account', 'Your Home Value', '<p>Hi</p>', null, [], [pdf],
    withPersonalBcc([], 'lead.test@example.com'), 'inbox_compose')
  assert.equal(sent.length, 2, 'the lead\'s email, then the team copy')
  const [main, copy] = sent
  // the lead's email: no team address anywhere on it, footer and tracking on
  assert.deepEqual(everyone(main), ['lead.test@example.com'])
  assert.equal(main.tracking_settings.subscription_tracking.enable, true)
  assert.equal(main.tracking_settings.open_tracking.enable, true)
  // the copy: to Matt only, nothing tracked, no unsubscribe, same subject and attachment
  assert.deepEqual(everyone(copy), [MATT_BCC])
  assert.equal(copy.tracking_settings.subscription_tracking.enable, false)
  assert.equal(copy.tracking_settings.open_tracking.enable, false)
  assert.equal(copy.tracking_settings.click_tracking.enable, false)
  assert.equal(copy.categories, undefined, 'the copy must not count in SendGrid category stats')
  assert.equal(copy.subject, 'Your Home Value')
  assert.ok(copy.attachments.some(a => a.filename === 'Value.pdf'), 'the copy carries the same PDF')
  assert.match(html(copy), /Team copy\. This email was sent to lead\.test@example\.com\./)
  assert.match(plain(copy), /^Team copy\. This email was sent to lead\.test@example\.com\./)
  assert.match(html(copy), /<p>Hi<\/p>/, 'the body is the same email')
  assert.equal(r.messageId, 'm1', 'the id returned is the LEAD\'s message, which is what email_log keys on')
  assert.equal(r.team_copy, 'sent')
})

test('a lead email with the team on CC: team gmails leave the CC line, other parties stay on it', async () => {
  await sendViaSendGrid('lead.cc@example.com', 'Lead', 'Docs', '<p>Docs</p>', null,
    [...TEAM, 'spouse.test@example.com'], [], [], null)
  assert.equal(sent.length, 2)
  const [main, copy] = sent
  assert.deepEqual(addrs(main, 'to'), ['lead.cc@example.com'])
  assert.deepEqual(addrs(main, 'cc'), ['spouse.test@example.com'])
  assert.equal(main.tracking_settings.subscription_tracking.enable, true)
  assert.deepEqual(addrs(copy, 'to').sort(), [...TEAM].sort())
  assert.match(html(copy), /sent to lead\.cc@example\.com \(cc spouse\.test@example\.com\)/)
})

// Review, 2026-12-14: an account-wide unsubscribe in front of a lender, title company or closer
// would let one click silently stop every later email about a closing. Deal coordination keeps
// working exactly as before: no footer, team visibly on CC so reply-all reaches them, one message.
test('transaction and pre-listing emails: no unsubscribe, team stays on the visible CC', async () => {
  for (const cat of ['transaction', 'prelisting']) {
    sent.length = 0
    await sendViaSendGrid('lender.test@example.com', 'Lender', 'Closing docs', '<p>Docs</p>', null,
      [...TEAM, 'title.test@example.com'], [], [], cat)
    assert.equal(sent.length, 1, cat + ': one message, no separate copy')
    assert.equal(sent[0].tracking_settings.subscription_tracking, undefined, cat + ' must carry no unsubscribe')
    assert.deepEqual(addrs(sent[0], 'cc').sort(), [...TEAM, 'title.test@example.com'].sort())
  }
})

test('the transaction and pre-listing routes send under those categories', async () => {
  const src = (await import('fs')).readFileSync(new URL('../server/routes/email.js', import.meta.url), 'utf8')
  assert.match(src, /sendViaSendGrid\(to_email, to_name, subject, body, REPLY_TO, ccList, attachments, \[\], 'transaction'\)/)
  assert.match(src, /sendViaSendGrid\(to_email, to_name, subject, body, REPLY_TO, ccList, attachments, \[\], 'prelisting'\)/)
  assert.doesNotMatch(src, /sendViaSendGrid\(to_email, to_name, subject, body, REPLY_TO, ccList, attachments\)/)
})

test('an address set as the personal BCC counts as team, even when it is not a built-in one', async () => {
  db.setSetting('personal_email_bcc', 'office.test@example.com')
  try {
    await sendViaSendGrid('lead.bcc@example.com', 'L', 'S', '<p>b</p>', null, [], [], withPersonalBcc([], 'lead.bcc@example.com'), 'inbox_compose')
    assert.deepEqual(everyone(sent[0]), ['lead.bcc@example.com'], 'the configured BCC must not ride on the lead\'s message')
    assert.deepEqual(everyone(sent[1]), ['office.test@example.com'])
    sent.length = 0
    await sendViaSendGrid('office.test@example.com', 'Team', 'Alert', '<p>a</p>', null, [], [], [], 'inbox_notify')
    assert.equal(sent[0].tracking_settings.subscription_tracking, undefined, 'an alert to it is team-only mail')
  } finally { db.setSetting('personal_email_bcc', 'matt@mattsmithteam.com') }
})

test('a team member on the To line beside a lead gets a copy, not the lead\'s message', async () => {
  await sendViaSendGrid(['client.test@example.com', TEAM[0]], 'Client', 'Appointment', '<p>a</p>', null, [], [], [], 'appointment')
  assert.deepEqual(everyone(sent[0]), ['client.test@example.com'])
  assert.equal(sent[0].personalizations[0].to[0].name, 'Client', 'the name stays with its own address')
  assert.deepEqual(everyone(sent[1]), [TEAM[0]])
})

test('if the team copy fails, the send still succeeds (the lead already has it)', async () => {
  failCall = 2
  const r = await sendViaSendGrid('lead.four@example.com', 'L', 'S', '<p>b</p>', null, [], [], [MATT_BCC], 'inbox_compose')
  assert.equal(r.success, true)
  assert.equal(r.messageId, 'm1')
  assert.equal(r.team_copy, 'failed')
})

test('if the lead\'s email fails, no team copy goes out and the send throws', async () => {
  failCall = 1
  await assert.rejects(sendViaSendGrid('lead.five@example.com', 'L', 'S', '<p>b</p>', null, [], [], [MATT_BCC], 'inbox_compose'), /SendGrid 500/)
  assert.equal(sent.length, 1, 'a copy of an email that never went would be a lie')
})

test('a designed email gets the banner inside <body>, not before <html>', async () => {
  await sendViaSendGrid('lead.six@example.com', 'L', 'S', '<html><head></head><body style="margin:0"><table><tr><td>x</td></tr></table></body></html>', null, [], [], [MATT_BCC], 'drip_9')
  assert.match(html(sent[1]), /<body style="margin:0"><div[^>]*>Team copy\./)
})

test('the Inbox 1:1 send writes the email_log row that SendGrid events are matched to', () => {
  const src = (p) => import('fs').then(fs => fs.readFileSync(new URL('../server/routes/' + p, import.meta.url), 'utf8'))
  return src('inbox.js').then(s => {
    const i = s.indexOf("'inbox_compose')")
    assert.ok(i > 0)
    const after = s.slice(i, i + 1200)
    assert.match(after, /INSERT INTO email_log \(client_id, to_email, subject, body, status, provider, provider_message_id/)
    assert.match(after, /sg\?\.messageId/)
  })
})

// ── The event webhook: only the lead's OWN unsubscribe marks the lead ─────────────────────
// Matching falls back to the message id alone, so before this a CC'd lender clicking
// Unsubscribe (or bouncing) on a lead's email marked the LEAD unsubscribed (or undeliverable).
test('webhook: a CC\'d party unsubscribing does not mark the lead; the lead doing it does', async () => {
  const express = (await import('express')).default
  const router = (await import('../server/routes/email.js')).default
  const app = express(); app.use(express.json()); app.use('/api/email', router)
  const srv = app.listen(0); await new Promise(r => srv.once('listening', r))
  const url = `http://127.0.0.1:${srv.address().port}/api/email/events`
  const realFetch = (await import('node:http')).default
  const post = (events) => new Promise((resolve, reject) => {
    const body = JSON.stringify(events)
    const req = realFetch.request(url, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } },
      res => { res.resume(); res.on('end', () => resolve(res.statusCode)) })
    req.on('error', reject); req.end(body)
  })
  try {
    const cid = db.run('INSERT INTO clients (type, first_name, last_name, email, status) VALUES (?,?,?,?,?)',
      ['buyer', 'Test', 'Account', 'lead.hook@example.com', 'new']).lastInsertRowid
    db.run("INSERT INTO email_log (client_id, to_email, subject, status, provider, provider_message_id) VALUES (?,?,?,?,?,?)",
      [cid, 'lead.hook@example.com', 'S', 'sent', 'sendgrid', 'hookmsg'])
    const flags = () => db.get('SELECT marketing_email_opt_out o, hub_email_unsubscribed h FROM clients WHERE id=?', [cid])
    assert.equal(await post([{ event: 'unsubscribe', sg_message_id: 'hookmsg.x', sg_event_id: 'e1', email: 'lender.cc@example.com', timestamp: 1 }]), 200)
    assert.ok(!flags().o && !flags().h, 'a CC\'d stranger opted the lead out')
    assert.equal(await post([{ event: 'unsubscribe', sg_message_id: 'hookmsg.x', sg_event_id: 'e2', email: 'Lead.Hook@example.com', timestamp: 2 }]), 200)
    assert.equal(flags().o, 1)
    assert.equal(flags().h, 1)

    // A transaction row: the LENDER is on the To line, logged against the client. The
    // lender unsubscribing or bouncing must not touch the client (review, 2026-12-14).
    const cid2 = db.run('INSERT INTO clients (type, first_name, last_name, email, alt_emails, status) VALUES (?,?,?,?,?,?)',
      ['buyer', 'Test', 'Account', 'buyer.hook@example.com', 'spouse.hook@example.com', 'new']).lastInsertRowid
    db.run("INSERT INTO email_log (client_id, to_email, subject, status, provider, provider_message_id) VALUES (?,?,?,?,?,?)",
      [cid2, 'lender.to@example.com', 'Docs', 'sent', 'sendgrid', 'txmsg'])
    const flags2 = () => db.get('SELECT marketing_email_opt_out o, hub_email_unsubscribed h, email_status s FROM clients WHERE id=?', [cid2])
    await post([{ event: 'unsubscribe', sg_message_id: 'txmsg.x', sg_event_id: 'e3', email: 'lender.to@example.com', timestamp: 3 }])
    await post([{ event: 'bounce', sg_message_id: 'txmsg.x', sg_event_id: 'e4', email: 'lender.to@example.com', type: 'bounce', status: '5.1.1', reason: 'no such user', timestamp: 4 }])
    assert.ok(!flags2().o && !flags2().h, 'the lender\'s unsubscribe marked the buyer')
    assert.notEqual(flags2().s, 'WrongAddress', 'the lender\'s bounce marked the buyer\'s email bad')
    // ...but the spouse's address on the same profile IS the client
    await post([{ event: 'unsubscribe', sg_message_id: 'txmsg.x', sg_event_id: 'e5', email: 'spouse.hook@example.com', timestamp: 5 }])
    assert.equal(flags2().h, 1)
  } finally { srv.close() }
})

// Review, 2026-12-14: closing and walkthrough invites go to buyers, sellers, lenders and title.
// Every send in transactions.js is deal coordination and must say so, or it gains the link.
test('every send in transactions.js (closing and walkthrough invites) is marked as a transaction', async () => {
  const src = (await import('fs')).readFileSync(new URL('../server/routes/transactions.js', import.meta.url), 'utf8')
  const calls = src.split('await sendViaSendGrid(').slice(1).map(c => c.slice(0, c.indexOf('\n  )') + 4))
  assert.ok(calls.length >= 2, 'expected the closing and walkthrough invite sends')
  for (const c of calls) assert.match(c, /'transaction'/, 'a transactions.js send without the transaction category:\n' + c.slice(0, 200))
})
