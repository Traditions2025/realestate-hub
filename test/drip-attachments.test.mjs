// Drip steps that carry a PDF (FSBO Education sequence, John 2026-12-14: "the email would have the
// attached files PDF's not as links"). SendGrid is faked: every fetch is captured here, nothing
// leaves the machine. Fresh temp database, never the real one.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'os'
import { join } from 'path'
import { mkdirSync, writeFileSync, rmSync } from 'fs'

const DIR = join(os.tmpdir(), 'hubdripatt_' + process.pid + '_' + Number(process.hrtime.bigint() % 100000n))
mkdirSync(join(DIR, 'backups'), { recursive: true })
process.env.DB_DIR = DIR
process.env.SENDGRID_API_KEY = 'test-key-not-real'

// A private attachments folder for the test, so the real guides are never needed or touched.
const ATT = join(DIR, 'att')
mkdirSync(join(ATT, 'demo'), { recursive: true })
writeFileSync(join(ATT, 'demo', '01 - Demo Guide.pdf'), Buffer.from('%PDF-1.4 demo guide'))
writeFileSync(join(ATT, 'demo', 'notes.txt'), 'not a pdf')
writeFileSync(join(DIR, 'secret.pdf'), Buffer.from('%PDF-1.4 outside the folder'))
process.env.DRIP_ATTACHMENTS_DIR = ATT

const sent = []
globalThis.fetch = async (url, opts = {}) => {
  if (String(url).includes('api.sendgrid.com/v3/mail/send')) {
    sent.push(JSON.parse(opts.body))
    return new Response('', { status: 202, headers: { 'x-message-id': 'm' + sent.length } })
  }
  return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
}

const { default: db, initDb } = await import('../server/database.js')
await initDb()
const { sendSequenceEmail } = await import('../server/routes/email.js')
const { loadDripAttachments } = await import('../server/drip-attachments.js')

const newLead = (email) => {
  const id = db.run('INSERT INTO clients (type, first_name, last_name, email, status) VALUES (?,?,?,?,?)',
    ['seller', 'Test', 'Account', email, 'new']).lastInsertRowid
  return db.get('SELECT * FROM clients WHERE id = ?', [id])
}

test('loadDripAttachments: reads a listed PDF from the attachments folder as base64', () => {
  const r = loadDripAttachments(['demo/01 - Demo Guide.pdf'])
  assert.equal(r.length, 1)
  assert.equal(r[0].filename, '01 - Demo Guide.pdf')
  assert.equal(r[0].type, 'application/pdf')
  assert.equal(Buffer.from(r[0].content_base64, 'base64').toString(), '%PDF-1.4 demo guide')
})

test('loadDripAttachments: refuses paths outside the folder, non-PDFs and missing files', () => {
  assert.throws(() => loadDripAttachments(['../secret.pdf']), /not allowed|outside/i)
  assert.throws(() => loadDripAttachments(['demo/../../secret.pdf']), /not allowed|outside/i)
  assert.throws(() => loadDripAttachments(['C:/Windows/win.ini']), /not allowed|outside|PDF/i)
  assert.throws(() => loadDripAttachments(['demo/notes.txt']), /PDF/i)
  assert.throws(() => loadDripAttachments(['demo/02 - Missing.pdf']), /not found|missing/i)
  assert.deepEqual(loadDripAttachments([]), [])
  assert.deepEqual(loadDripAttachments(undefined), [])
})

test('a drip step with attachments sends the PDF to SendGrid and logs only the filename', async () => {
  const lead = newLead('pdf.step@example.com')
  sent.length = 0
  const r = await sendSequenceEmail(lead, { subject: 'Guide', body: '<p>Hi {{first_name}}</p>', attachments: ['demo/01 - Demo Guide.pdf'] }, 'drip_77')
  assert.equal(r.ok, true)
  assert.equal(sent.length, 1)
  const att = sent[0].attachments.filter(a => a.filename === '01 - Demo Guide.pdf')
  assert.equal(att.length, 1, 'the PDF rides along')
  assert.equal(att[0].type, 'application/pdf')
  assert.equal(att[0].disposition, 'attachment')
  assert.equal(Buffer.from(att[0].content, 'base64').toString(), '%PDF-1.4 demo guide')
  // filenames only: base64 in these tables is what grew the database in November 2026
  const log = db.get('SELECT body, attachments, has_attachment FROM email_log WHERE client_id = ? ORDER BY id DESC', [lead.id])
  assert.equal(log.has_attachment, 1)
  assert.match(String(log.attachments), /01 - Demo Guide\.pdf/)
  assert.doesNotMatch(String(log.attachments) + String(log.body), /JVBERi0x/, 'no base64 PDF content stored')
  const comm = db.get("SELECT body FROM communications WHERE client_id = ? AND channel = 'email' ORDER BY id DESC", [lead.id])
  assert.doesNotMatch(String(comm?.body || ''), /JVBERi0x/, 'no base64 in communications either')
})

test('a step whose PDF is missing does not send at all (never a guide email without its guide)', async () => {
  const lead = newLead('pdf.missing@example.com')
  sent.length = 0
  await assert.rejects(() => sendSequenceEmail(lead, { subject: 'Guide', body: '<p>Hi</p>', attachments: ['demo/09 - Gone.pdf'] }, 'drip_77'), /not found|missing/i)
  assert.equal(sent.length, 0)
})

test('a step without attachments is unchanged', async () => {
  const lead = newLead('plain.step@example.com')
  sent.length = 0
  const r = await sendSequenceEmail(lead, { subject: 'Hi', body: '<p>Hello</p>' }, 'drip_77')
  assert.equal(r.ok, true)
  assert.equal((sent[0].attachments || []).filter(a => a.disposition === 'attachment').length, 0)
})

test('a step holding ONE name as a plain string still attaches it (never silently dropped)', async () => {
  const lead = newLead('pdf.string@example.com')
  sent.length = 0
  const r = await sendSequenceEmail(lead, { subject: 'Guide', body: '<p>Hi</p>', attachments: 'demo/01 - Demo Guide.pdf' }, 'drip_77')
  assert.equal(r.ok, true)
  assert.equal(sent[0].attachments.filter(a => a.filename === '01 - Demo Guide.pdf').length, 1)
})

test('the Inbox preview of a designed email skips its <style> block', async () => {
  const lead = newLead('pdf.style@example.com')
  await sendSequenceEmail(lead, { subject: 'Styled', body: '<style>@media only screen{.pad{padding:0!important}}</style><p>Real first line</p>' }, 'drip_77')
  const comm = db.get("SELECT preview FROM communications WHERE client_id = ? AND channel = 'email' ORDER BY id DESC", [lead.id])
  assert.equal(comm.preview, 'Real first line')
})

// ── Unsubscribe on every email (Matt, 2026-12-14) ─────────────────────────────────────
// Except password resets and team-only mail: SendGrid's unsubscribe is account-wide, so a
// click on an internal alert would cut that team member off from every later Hub email.
test('unsubscribe: a 1:1 email to a lead carries the link and Matt\'s wording', async () => {
  const { sendViaSendGrid } = await import('../server/routes/email.js')
  sent.length = 0
  await sendViaSendGrid('lead.one@example.com', 'Lead', 'Hi', '<p>Hello</p>', null, [], [], [], 'inbox_compose')
  await sendViaSendGrid('lead.two@example.com', 'Lead', 'Hi', '<p>Hello</p>', null, [], [], [], null)
  for (const p of sent) {
    const st = p.tracking_settings.subscription_tracking
    assert.equal(st?.enable, true)
    assert.match(st.html, /I&#39;m a real person and I&#39;ll respond to this email; but if you don&#39;t want to hear from us, <% click here to Unsubscribe %>\./)
    assert.match(st.html, /Matt Smith Team - 5235 Buffalo Rdg Dr NE #116, Cedar Rapids, IA 52411/)
    assert.match(st.text, /<% %>/)
  }
})

test('unsubscribe: never on a password reset or on mail only to the team', async () => {
  const { sendViaSendGrid } = await import('../server/routes/email.js')
  db.run('INSERT INTO users (name, email, role) VALUES (?,?,?)', ['Test Account', 'agent.login@example.com', 'agent'])
  sent.length = 0
  await sendViaSendGrid('lead.three@example.com', 'X', 'Reset', '<p>r</p>', null, [], [], [], 'password_reset')
  await sendViaSendGrid('johnwithmattsmithteam@gmail.com,mattsmithremax@gmail.com', 'Team', 'Alert', '<p>a</p>', null, [], [], [], 'fb_lead_alert')
  await sendViaSendGrid('Agent.Login@example.com', 'Agent', 'Task', '<p>t</p>', null, [], [], [], null)
  for (const p of sent) assert.equal(p.tracking_settings.subscription_tracking, undefined)
  // ...but a lead on the To line with the team gets it
  sent.length = 0
  await sendViaSendGrid('mattsmithremax@gmail.com,lead.four@example.com', 'X', 'Hi', '<p>h</p>', null, [], [], [], null)
  assert.equal(sent[0].tracking_settings.subscription_tracking?.enable, true)
})

test.after(() => { try { rmSync(DIR, { recursive: true, force: true }) } catch {} })
