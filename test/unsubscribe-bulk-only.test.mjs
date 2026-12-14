// Which mail carries an unsubscribe. Marketing-only from 2026-09-28; since 2026-12-14 (Matt)
// ALL mail except password resets and team-only mail (see needsUnsubscribe).
//
// Background: the SendGrid account's own Subscription Tracking is off and there are no
// ASM groups, so nothing the Hub sent had an opt-out link. Marketing Campaigns adds one
// automatically; the Email API, which is what the Hub uses, does not.
//
// The trap this pins: EVERY automated send carries a category, including password
// resets, calendar invites, internal lead alerts and Inbox 1:1s. Gating on "a category
// exists" would have put an unsubscribe footer on all of them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'fs'
import { isBulkCategory } from '../server/routes/email.js'

const SRC = fs.readFileSync(new URL('../server/routes/email.js', import.meta.url), 'utf8')
// Slice to the END of the block rather than a guessed character count: the footer markup
// grew and a fixed window silently stopped covering the `text:` line it was asserting on.
const _start = SRC.indexOf('tracking_settings: {')
const RAW = SRC.slice(_start, SRC.indexOf('\n      subject,', _start))
// Assert against CODE, not the comments explaining it.
const BLOCK = RAW.split('\n').filter(l => !l.trim().startsWith('//')).join('\n')

test('marketing sends are treated as bulk', () => {
  for (const c of ['drip_20', 'drip_5', 'drip_test_20', 'auto_7', 'campaign_3', 'bulk_2024'])
    assert.equal(isBulkCategory(c), true, c + ' is marketing and needs an unsubscribe')
})

test('transactional and personal sends are NOT treated as bulk', () => {
  // these are the real categories the codebase sends with
  for (const c of ['password_reset', 'appointment', 'inbox_notify', 'inbox_compose',
    'ai_handoff', 'fb_lead_alert', 'sequence', null, undefined, ''])
    assert.equal(isBulkCategory(c), false, JSON.stringify(c) + ' is not a marketing category')
})

test('a password reset is not marketing (and needsUnsubscribe excludes it too)', () => {
  assert.equal(isBulkCategory('password_reset'), false)
})

// Since 2026-12-14 (Matt) EVERY email carries the link except password resets and team-only
// mail. needsUnsubscribe decides (as `unsub`); test/unsubscribe-every-email.test.mjs checks
// real sends. isBulkCategory above still classifies categories but no longer gates the footer.
test('the send gates on needsUnsubscribe (recipients + category), not on a category merely existing', () => {
  assert.match(SRC, /const unsub = needsUnsubscribe\(category, allTo\)/)
  assert.match(BLOCK, /unsub \? \{ subscription_tracking:/)
  assert.doesNotMatch(BLOCK, /\(category \? \{ subscription_tracking/)
})

test('it supplies html and text rather than a substitution tag', () => {
  // a substitution_tag is only swapped where a template already contains it, and none of
  // the Hub's templates does — precisely how the missing link went unnoticed
  assert.doesNotMatch(BLOCK, /substitution_tag/)
  assert.match(BLOCK, /html:/)
  assert.match(BLOCK, /text:/)
})

test('both versions carry the placeholder SendGrid swaps for the link', () => {
  const placeholders = BLOCK.match(/<%[^%]*%>/g) || []
  assert.ok(placeholders.length >= 2,
    `html and text each need a <% %> or no link is inserted — found ${placeholders.length}`)
})

test('open and click tracking are untouched', () => {
  assert.match(BLOCK, /open_tracking: \{ enable: true \}/)
  assert.match(BLOCK, /click_tracking: \{ enable: true/)
})

test('the wording is plain and does not apologise', () => {
  assert.match(BLOCK, /Unsubscribe/i)
  assert.doesNotMatch(BLOCK, /sorry|apolog/i)
})
