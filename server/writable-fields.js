// WRITABLE-FIELD ALLOWLISTS for the generic "update one row" endpoints (P0-6, 2026-12-02).
//
// Eleven PUT handlers built their SET clause from Object.keys(req.body), so a JSON KEY became
// SQL: {"notes = (SELECT password_hash FROM users LIMIT 1), first_name": "x"} copied a password
// hash into a client record, and a key ending in "WHERE 1=1 --" rewrote every row. Values were
// always bound; the keys never were.
//
// Each table below lists, explicitly, the columns a person may write through its PUT. The
// lists were reviewed against every frontend caller (src/pages, src/components) and the repo's
// scripts, so every field the UI sends is here. Left out on purpose: id, created_at, and
// anything system-managed or sensitive (sync ids and stamps, provider verdicts, opt-out flags
// set by STOP/unsubscribe, invite signatures, counters). Those columns still change through
// the code paths that own them; they just cannot be set by an arbitrary request body.
//
//   writable : keys a request may set
//   server   : extra keys the handler itself may add after validation (derived values)
//   ignore   : keys the edit forms echo back from the row they loaded; dropped, never written
//
// A key that is none of these is refused: the handler answers 400 and logs the key NAMES
// (never values). setClause() re-checks every key it is given, so a handler that forgets
// pickWritable() still cannot put an unlisted name into SQL.

const ECHO = ['id', 'created_at', 'updated_at']

const TABLES = {
  clients: {
    writable: [
      // the edit form (src/pages/Clients.jsx emptyClient)
      'first_name', 'last_name', 'email', 'phone', 'type', 'status', 'source', 'agent_assigned',
      'address', 'city', 'state', 'zip', 'budget_min', 'budget_max', 'preapproval_amount',
      'preapproval_lender', 'notes', 'linkedin_url', 'facebook_url',
      // inline editors and pickers on the profile (Clients.jsx, ClientProfile.jsx)
      'lead_score', 'alt_phones', 'alt_emails', 'alt_phone_labels', 'off_market_date', 'mls_number', 'closed_date',
      // tag scripts (scripts outside src PUT {tags}); a person clearing a STOP after a number
      // change has explicit handling in the PUT handler
      'tags', 'hub_text_opt_out',
      // batch scripts in mls-expired-cancelled/: realist-sell-score.js and notify-hub.js
      'realist_sell_score', 'realist_matched_at', 'listing_agent',
    ],
    server: ['updated_at', 'address_key', 'cleared_fields', 'lead_grade', 'phone_sierra_shadow'],
  },
  calendar_events: {
    writable: ['title', 'event_type', 'event_date', 'start_time', 'end_time', 'location', 'description',
      'attendees', 'reminder_minutes', 'recurring', 'color', 'completed', 'related_type', 'related_id'],
    server: ['updated_at'],
  },
  marketing: {
    writable: ['name', 'type', 'status', 'platform', 'budget', 'spent', 'leads_generated', 'start_date',
      'end_date', 'target_audience', 'description', 'notes'],
    server: ['updated_at'],
  },
  notes: {
    writable: ['title', 'content', 'color', 'pinned', 'tags', 'related_type', 'related_id'],
    server: ['updated_at'],
  },
  partners: {
    writable: ['name', 'company', 'role', 'phone', 'email', 'website', 'address', 'city', 'state', 'specialty',
      'relationship_level', 'referral_count', 'last_referral_date', 'preferred', 'notes'],
    server: ['updated_at'],
  },
  pre_listings: {
    writable: ['property_address', 'owner_name', 'walkthrough', 'status', 'notes', 'client_id', 'marketing_tasks',
      // the checklist (src/pages/PreListings.jsx checklistItems)
      'marketing_materials_sent', 'seller_discovery_form', 'cma', 'seller_netsheet', 'loop_created',
      'listing_contract_signed', 'getting_home_ready', 'schedule_photoshoot', 'get_spare_keys', 'install_lockbox',
      'install_signs', 'written_description', 'coming_soon_post', 'coming_soon_email', 'listing_submitted_mls',
      'posted_social_media'],
    server: ['updated_at'],
  },
  projects: {
    writable: ['name', 'description', 'status', 'category', 'priority', 'due_date', 'owner', 'progress', 'canvas_data'],
    server: ['updated_at'],
    ignore: ['task_counts'],   // decoration added by GET /api/projects, echoed back by the edit form
  },
  showings: {
    writable: ['client_id', 'address', 'city', 'mls_number', 'showing_date', 'showing_time', 'feedback',
      'interest_level', 'list_price', 'notes'],
    server: [],
    ignore: ['client_name'],   // joined in by GET /api/showings
  },
  social_posts: {
    // the post editor (src/pages/SocialMedia.jsx emptyPost) plus the two link columns the
    // create endpoint accepts
    writable: ['title', 'platform', 'post_type', 'content', 'media_url', 'scheduled_date', 'scheduled_time',
      'status', 'hashtags', 'engagement_likes', 'engagement_comments', 'engagement_shares', 'notes',
      'image_file', 'targets', 'listing_id', 'campaign_id'],
    server: ['updated_at'],
    // publish_status / published_at / publish_results belong to the n8n queue + result
    // endpoints (and queue/unqueue); a post edit must not fake or reset a publish.
  },
  templates: {
    writable: ['name', 'type', 'category', 'subject', 'body', 'is_html', 'tags'],
    server: ['updated_at'],
  },
  transactions: {
    writable: [
      'property_address', 'mls_number', 'type', 'source', 'buyer_name', 'buyers_agent_name', 'seller_name',
      'sellers_agent_name', 'agency_type', 'property_status', 'list_price', 'purchase_price', 'contract_date',
      'closing_date', 'mortgage_contingency_date', 'appraisal_contingency_date', 'appraisal_contingency_status',
      'inspection_contingency_date', 'financing_release', 'final_walkthrough', 'inspection_release',
      'final_inspection_waiver', 'final_walkthrough_time', 'final_walkthrough_location', 'final_walkthrough_confirmed',
      'financing_status', 'type_of_finance', 'earnest_money_due_date', 'ipi_due_date', 'lender_name', 'lender_company',
      'lender_email', 'dotloop_status', 'has_insurance_contingency', 'has_home_warranty', 'home_warranty_paid_by',
      'remove_listing_alerts', 'email_contract_closing', 'ayse_added_to_loop', 'ayse_contracts_signed',
      'earnest_money_deposit', 'earnest_money_amount', 'home_inspection', 'home_inspector', 'inspection_date',
      'whole_property_inspection', 'radon_test', 'wdi_inspection', 'septic_inspection', 'well_inspection',
      'sewer_inspection', 'seller_acknowledgment', 'abstract', 'title_commitment', 'mortgage_payoff', 'alta_statement',
      'deed_package', 'utilities_set', 'sales_worksheet_added', 'submit_loop_review', 'approved_commission',
      'closing_complete', 'testimonial_request', 'client_id', 'tc_assigned', 'notes', 'closing_time',
      'closing_location', 'closing_time_confirmed', 'closing_location_confirmed', 'closing_attendees_notified',
      'closing_disclosure_reviewed', 'wire_instructions_sent', 'seller_signed_deed', 'mls_pending_marked',
      'mls_sold_marked', 'sellers_disclosure_received', 'hoa_docs_provided', 'keys_remotes_collected',
      'sign_lockbox_removed', 'commission_received', 'thank_you_gift_sent', 'referral_followup_30day',
      'buyer_payment_method', 'financing_release_followup', 'marketing_tasks', 'seller_prepaids', 'seller_prepaids_amount',
    ],
    server: ['updated_at'],
    // Invite idempotency stamps are written only by the invite senders. The edit form loads and
    // echoes them; writing the stale echo back is what lets a save re-trigger a sent invite.
    ignore: ['final_walkthrough_invite_signature', 'final_walkthrough_invite_sent_at',
      'closing_invite_signature', 'closing_invite_sent_at', 'client_name'],
  },
  vendors: {
    writable: ['company_name', 'contact_name', 'category', 'phone', 'email', 'website', 'address', 'city', 'state',
      'rating', 'preferred', 'notes'],
    server: ['updated_at'],
  },
}

const IDENT = /^[a-z_][a-z0-9_]*$/
const SPECS = {}
for (const [table, t] of Object.entries(TABLES)) {
  for (const k of [...t.writable, ...t.server]) if (!IDENT.test(k)) throw new Error(`[writable-fields] bad column name ${table}.${k}`)
  SPECS[table] = { writable: new Set(t.writable), server: new Set(t.server), ignore: new Set([...ECHO, ...(t.ignore || [])]) }
}
const spec = (table) => {
  const s = SPECS[table]
  if (!s) throw new Error(`[writable-fields] no allowlist for table ${table}`)
  return s
}

export function writableColumns(table) { return [...spec(table).writable] }

// Split a request body into the fields it may write and the keys it may not.
// Returns { fields, rejected }: fields is a fresh object (safe to add server keys to).
export function pickWritable(table, body) {
  const s = spec(table)
  const fields = {}, rejected = []
  const src = body && typeof body === 'object' ? body : {}
  for (const k of Object.keys(src)) {
    if (s.writable.has(k)) fields[k] = src[k]
    else if (!s.ignore.has(k)) rejected.push(k)
  }
  return { fields, rejected }
}

// "a = ?, b = ?" for keys that are ALL allowlisted for this table; throws otherwise.
export function setClause(table, keys) {
  const s = spec(table)
  for (const k of keys) {
    if (!(s.writable.has(k) || s.server.has(k)) || !IDENT.test(k)) throw new Error(`[writable-fields] refusing to write ${table} column outside the allowlist`)
  }
  return keys.map(k => `${k} = ?`).join(', ')
}

// 400 for a body carrying unknown keys. Logs key NAMES only (escaped, capped), never values.
export function rejectUnknownFields(res, route, rejected) {
  const names = rejected.slice(0, 20).map(k => String(k).slice(0, 64))
  const more = rejected.length > names.length ? ` (+${rejected.length - names.length} more)` : ''
  console.warn(`[writable-fields] ${route}: rejected unknown field(s) ${names.map(n => JSON.stringify(n)).join(', ')}${more}`)
  return res.status(400).json({ error: 'Unknown or read-only field(s) in update', fields: names })
}
