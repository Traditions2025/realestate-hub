// Files a drip step sends WITH the email (FSBO Education sequence, John 2026-12-14: "the email
// would have the attached files PDF's not as links").
//
// A step names its files relative to one folder, e.g. "fsbo-education/01 - ....pdf". They are
// read at send time, so editing a guide means replacing the file, not re-seeding the campaign.
//
// Only PDFs, only from inside that folder: a step's JSON is editable from the Campaigns UI, and a
// path like "../../realestate-hub.db" must never turn into an email attachment.
//
// A listed file that is missing THROWS, so the step does not send: a "here is the guide" email
// without the guide is worse than a late one. NOTE: dripTick retries a thrown step every 15
// minutes and (as of 2026-12-14) never gives up, so a missing file shows only as the
// enrollment's last_error. Check every listed file is deployed before enrolling anyone. Content is returned for SendGrid only; callers record filenames, never bytes
// (base64 in communications.body is what grew the database to 660MB in November 2026).
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { cleanEmailAttachments } from './email-attachments.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_DIR = path.join(HERE, 'assets', 'drip-attachments')
const attachmentsDir = () => path.resolve(process.env.DRIP_ATTACHMENTS_DIR || DEFAULT_DIR)

export function loadDripAttachments(list) {
  // A hand-edited step may hold one name as a plain string: treat it as a list of one, never
  // as "no attachments" (that would send the email without its guide).
  const names = (Array.isArray(list) ? list : (list ? [list] : [])).filter(Boolean)
  if (!names.length) return []
  const root = attachmentsDir()
  const out = []
  for (const raw of names) {
    const rel = String(typeof raw === 'object' ? raw.file : raw).trim()
    if (!rel || path.isAbsolute(rel) || /^[a-z]:/i.test(rel)) throw new Error(`attachment "${rel}" is not allowed (outside the attachments folder)`)
    const full = path.resolve(root, rel)
    if (full !== root && !full.startsWith(root + path.sep)) throw new Error(`attachment "${rel}" is not allowed (outside the attachments folder)`)
    if (!/\.pdf$/i.test(full)) throw new Error(`attachment "${rel}" is not a PDF`)
    if (!fs.existsSync(full)) throw new Error(`attachment "${rel}" not found`)
    out.push({ filename: path.basename(full), type: 'application/pdf', content_base64: fs.readFileSync(full).toString('base64') })
  }
  // Same size/count/type rules as every other Hub send (10 MB, 5 files).
  const clean = cleanEmailAttachments(out)
  if (clean.error) throw new Error(clean.error)
  return clean.ok
}
