// FSBO Education Sequence: turn the 13 designed drafts into Hub template bodies.
//
// Source: the branded drafts built from the Hub Build Spec ("FSBO Email Build Campaign/
// Branded Email Drafts/Email NN - <guide>.html"). Output: emails.json beside this file,
// which scripts/fsbo-education-sequence.mjs seeds into Templates + Campaigns.
//
// What changes from the drafts (John, 2026-12-14: the guides go as ATTACHED PDFs, not links):
//   - the guide button ({{guide_url_NN}}) becomes a plain "attached to this email" line;
//   - the video card ({{video_url_NN}}) is removed: the films have no hosted URLs yet,
//     and film 10's numbers do not match email 10;
//   - relative img/ paths point at the Hub's public folder (public/email/fsbo-education/);
//   - the <head> is dropped; the mobile <style> and the hidden preheader are kept.
// Copy, subject lines and the designed signature block are untouched.
//
// Usage: node scripts/fsbo-education/build-templates.mjs "<drafts folder>" [--base <url>]
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const SRC = args[0]
const BASE = args.includes('--base') ? args[args.indexOf('--base') + 1] : 'https://realestate-hub-1rzu.onrender.com'
if (!SRC || !fs.existsSync(SRC)) { console.error('usage: build-templates.mjs "<drafts folder>" [--base <url>]'); process.exit(1) }

const IMG = `${BASE}/email/fsbo-education/`
const ATTACHED = '<div style="margin-top:14px;font-size:14px;line-height:20px;font-weight:700;color:#0D1B2A;">'
  + '<span style="border-bottom:2px solid #EFBF04;">The full guide is attached to this email as a PDF.</span></div>'

const files = fs.readdirSync(SRC).filter(f => /^Email \d\d - .+\.html$/.test(f)).sort()
if (files.length !== 13) { console.error(`expected 13 drafts, found ${files.length}`); process.exit(1) }

const out = []
for (const f of files) {
  const n = Number(f.slice(6, 8))
  const guide = f.replace(/^Email \d\d - /, '').replace(/\.html$/, '')
  const html = fs.readFileSync(path.join(SRC, f), 'utf8')
  // The subject is a mail header, not HTML: decode the entities the draft builder escaped.
  const subject = ((html.match(/<title>([\s\S]*?)<\/title>/) || [])[1] || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim()
  const style = (html.match(/<style>[\s\S]*?<\/style>/) || [])[0] || ''
  let body = (html.match(/<body[^>]*>([\s\S]*)<\/body>/) || [])[1]
  if (!subject || !body) throw new Error(`${f}: no subject or body`)

  const before = body
  body = body.replace(/<table[^>]*style="margin-top:14px;"><tr><td[^>]*><a href="\{\{guide_url_\d\d\}\}"[\s\S]*?<\/table>/, ATTACHED)
  if (body === before) throw new Error(`${f}: guide button not found`)
  body = body.replace(/<table[^>]*style="margin:6px 0 22px 0;">(?:(?!<table)[\s\S])*?\{\{video_url_\d\d\}\}[\s\S]*?<\/table>/, '')
  // Header: the team logo replaces the "MS" circle (Matt, 2026-12-14). Gmail drops the circle's
  // rounded navy background, which left a bare gold "MS".
  const head = body
  body = body.replace(/<td width="44" height="44"[^>]*>MS<\/td>/,
    '<td width="96" valign="middle" style="width:96px;"><img src="img/logo_team_onlight.png" width="96" alt="Matt Smith Team" style="display:block;width:96px;height:auto;border:0;"></td>')
  if (body === head) throw new Error(`${f}: header MS circle not found`)
  body = body.replace(/src="img\//g, `src="${IMG}`)
  body = `${style}\n${body.trim()}`

  const left = body.match(/\{\{(?!first_name\}\})[a-z_0-9]+\}\}|src="img\//g)
  if (left) throw new Error(`${f}: leftover ${left.join(', ')}`)
  if (/—/.test(body + subject)) throw new Error(`${f}: em dash`)
  out.push({ n, name: `FSBO Education ${String(n).padStart(2, '0')} - ${guide}`, subject, body,
    attachment: `fsbo-education/${String(n).padStart(2, '0')} - ${guide}.pdf` })
}

// Every attachment must exist in the Hub's attachments folder, or the step would refuse to send.
const ATT = path.join(HERE, '..', '..', 'server', 'assets', 'drip-attachments')
for (const e of out) if (!fs.existsSync(path.join(ATT, e.attachment))) throw new Error(`missing ${e.attachment}`)

fs.writeFileSync(path.join(HERE, 'emails.json'), JSON.stringify(out, null, 2) + '\n')
console.log(`wrote ${out.length} emails -> scripts/fsbo-education/emails.json`)
for (const e of out) console.log(`  ${String(e.n).padStart(2)}  ${e.subject}  [${e.attachment}]`)
