// On a phone the Hub opened straight to Sent instead of Inbox (John, 2026-12-30).
// The folder is remembered per device, but the folder buttons live in the sidebar,
// which app.css hides on phones, so a remembered "Sent" could never be changed back.
// Phones now always open on Inbox (and Assigned = All); desktop keeps its memory.
// These tests run the shipping initializers out of Inbox.jsx, not a copy.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'

const src = fs.readFileSync(new URL('../src/pages/Inbox.jsx', import.meta.url), 'utf8')
const css = fs.readFileSync(new URL('../src/styles/app.css', import.meta.url), 'utf8')

const helper = src.match(/const sidebarHidden = \(\) => \{.*\}\r?\n/)
assert.ok(helper, 'sidebarHidden helper should exist in Inbox.jsx')
const init = (name) => {
  const m = src.match(new RegExp(`const \\[${name}, set\\w+\\] = useState\\((\\(\\) => .*?)\\)(?:\\s*//.*)?\\r?\\n`))
  assert.ok(m, `${name} initializer should exist`)
  return m[1]
}

function run(name, { width, saved }) {
  const window = { matchMedia: (q) => ({ matches: width <= Number(q.match(/max-width:\s*(\d+)px/)[1]) }) }
  const localStorage = { getItem: (k) => (k in saved ? saved[k] : null) }
  // eslint-disable-next-line no-new-func
  return new Function('window', 'localStorage', `${helper[0]}; return (${init(name)})()`)(window, localStorage)
}

test('a phone opens on Inbox even when Sent was remembered', () => {
  assert.equal(run('folder', { width: 390, saved: { inbox_folder: 'sent' } }), 'inbox')
  assert.equal(run('folder', { width: 768, saved: { inbox_folder: 'closed' } }), 'inbox')
})

test('a phone opens on Assigned = All even when Mine was remembered', () => {
  assert.equal(run('assignFilter', { width: 390, saved: { inbox_assignFilter: 'mine' } }), 'all')
})

test('desktop still remembers the last folder and Assigned filter', () => {
  assert.equal(run('folder', { width: 1440, saved: { inbox_folder: 'sent' } }), 'sent')
  assert.equal(run('folder', { width: 1440, saved: {} }), 'inbox')
  assert.equal(run('assignFilter', { width: 1440, saved: { inbox_assignFilter: 'mine' } }), 'mine')
})

test('the breakpoint matches the CSS rule that hides the sidebar', () => {
  const bp = helper[0].match(/max-width:\s*(\d+)px/)[1]
  const hideRule = css.lastIndexOf('.inbox-panes .inbox-folders { display: none')
  assert.ok(hideRule > 0, 'app.css should still hide the inbox sidebar on phones')
  const media = css.lastIndexOf('@media', hideRule)
  assert.match(css.slice(media, media + 40), new RegExp(`max-width:\\s*${bp}px`))
})
