# Clients smart lists: how each one is built

Written 3 Dec 2026, from the code in Release 1 (commit 1a08b84). Release 1.1 takes the Smart Lists row off the Clients tab. This file keeps a record of what each list was and how it was worked out, so any of them can be brought back.

## What a smart list is

A smart list is not stored anywhere. It is a saved **rule** (a piece of SQL) in `server/routes/clients.js`, in the block called `SMART_LIST_SQL`. Every time someone opens a smart list, the Hub runs that rule against every lead and shows the ones that match. Nothing is saved on the lead.

There were three moving parts:

1. **The rules**: `SMART_LIST_SQL` in `server/routes/clients.js`. These are NOT removed. Other parts of the Hub use them: the Dashboard tiles, and automation audiences through `buildClientFilter`.
2. **The badge numbers**: `GET /api/clients/smart-lists` counted all 33 lists, every time the Clients tab opened (cached for 2 minutes from Release 1). This is what froze the Hub.
3. **The row of buttons**: the `SMART_LISTS` list in `src/pages/Clients.jsx`, with the label and the hover text of each button. Clicking one asked for the client list with `?smart=<key>`.

## Why they froze the Hub

8 of the 33 rules look at each lead's **messages** (the `communications` table, about 1 GB). To count them, the Hub has to read most of that table in random order: about 450,000 page reads for one set of badges. That took 6.5 seconds on a fast local disk; on Render's network disk it is minutes, and while it runs the whole Hub is stuck, because the Hub can only do one database job at a time. That matches the 20 to 24 minute freezes on 3 Dec, each starting right after someone opened the Clients tab.

The other 25 rules only read the leads table and small side tables; they are fast.

The 8 slow ones (marked **reads messages** below): `past_client_no_email`, `responded_email`, `responded_text`, `email_clicked_no_reply`, `fsbo_dom14_untexted`, `cx_no_response`, `fsbo_dom14_no_text_2w`, `nim_possible_return`.

## Two shared building blocks

Some rules use these, written as `${WORKABLE}` and `${PAST_CLIENT_SQL}`:

**WORKABLE**: not Junk, not Do Not Contact, not Archived, and has not texted STOP.

```sql
(lower(COALESCE(clients.status,'')) NOT IN ('junk','donotcontact','archived')
  AND COALESCE(clients.hub_text_opt_out,0) = 0)
```

**PAST_CLIENT_SQL**: status Closed, or tagged "past client" (and not tagged "unsubscribed").

```sql
(lower(coalesce(clients.status,''))='closed' OR (lower(coalesce(clients.tags,'')) LIKE '%past client%' AND lower(coalesce(clients.tags,'')) NOT LIKE '%unsubscribed%'))
```

## The 33 lists

In the order they appeared on the Clients tab. Every rule also has "not merged into another lead" added in front of it when it runs.

| # | Button label | Key | Speed | Also used on |
|---|---|---|---|---|
| 1 | Home Value · Requested | `home_value_requested` | fast | Dashboard |
| 2 | Past Client Blast · Ready | `past_client_blast_ready` | fast |  |
| 3 | Marion Condo · Viewers | `marion_condo_viewers` | fast |  |
| 4 | Marion Condo · Owners | `marion_condo_owners` | fast |  |
| 5 | Past Client Returned (180d+) | `returned_past_client` | fast |  |
| 6 | Past Client · No Email 90d | `past_client_no_email` | **reads messages (slow)** |  |
| 7 | Most Active (20+ / 30d) | `most_active` | fast |  |
| 8 | Viewed within 24 hours | `viewed_24h` | fast |  |
| 9 | Responded to Email | `responded_email` | **reads messages (slow)** |  |
| 10 | Responded to Text | `responded_text` | **reads messages (slow)** |  |
| 11 | FSBO 14+ DOM · Not Texted | `fsbo_dom14_untexted` | **reads messages (slow)** |  |
| 12 | Cancelled/Expired · No Response | `cx_no_response` | **reads messages (slow)** | Dashboard |
| 13 | FSBO 14+ DOM · No Text 2wk | `fsbo_dom14_no_text_2w` | **reads messages (slow)** | Dashboard |
| 14 | FSBO · Reaching 14 Days | `fsbo_reaching_dom14` | fast |  |
| 15 | FSBO · Campaign Active | `fsbo_campaign_active` | fast |  |
| 16 | FSBO · Response Received | `fsbo_campaign_responded` | fast |  |
| 17 | Opened Email (7d) | `email_engaged_7d` | fast |  |
| 18 | Clicked · No Reply | `email_clicked_no_reply` | **reads messages (slow)** |  |
| 19 | 🤖 AI Enroll Candidates | `ai_enroll_candidates` | fast |  |
| 20 | 🤖 AI Enrolled Today | `ai_enrolled_today` | fast |  |
| 21 | 🕳 Falling Through Cracks | `falling_through_cracks` | fast |  |
| 22 | Active · No Next Action | `active_no_next_action` | fast |  |
| 23 | Sellers Going Cold | `connected_sellers_going_cold` | fast |  |
| 24 | Buyers Going Cold | `connected_buyers_going_cold` | fast |  |
| 25 | 🔥 High Intent · No Human Touch | `high_intent_no_human` | fast |  |
| 26 | Follow-Up Overdue | `followup_overdue` | fast |  |
| 27 | ⏰ Snoozes Waking (7d) | `snooze_waking` | fast |  |
| 28 | Past Clients Due | `past_clients_due` | fast |  |
| 29 | No Owner Assigned | `ownerless_meaningful` | fast |  |
| 30 | AI Managed · No Next Action | `ai_no_next_action` | fast |  |
| 31 | Not in Market · Recent (30d) | `nim_recent` | fast |  |
| 32 | Not in Market · Recheck Due | `nim_recheck_due` | fast |  |
| 33 | 🔄 Possible Return to Market | `nim_possible_return` | **reads messages (slow)** |  |

### 1. Home Value · Requested

- **Key:** `home_value_requested`
- **What it shows:** Everyone who has asked what their home is worth online; excludes Dead and Do Not Contact. A repeat requester appears once
- **Speed:** fast
- **Also used on:** Dashboard tile "Home Value Requests" counts it on every Dashboard load

```sql
(lower(COALESCE(clients.status,'')) NOT IN ('junk','donotcontact','archived')
  AND clients.tags NOT LIKE '%HV: Exclude%'
  AND (clients.tags LIKE '%cedarrapidsmetroareahomevalue.sierrasellersites.com%'
       OR EXISTS (SELECT 1 FROM activity_log al
                   WHERE al.entity_type = 'client' AND al.entity_id = clients.id
                     AND al.action = 'home_value_submission')))
```

### 2. Past Client Blast · Ready

- **Key:** `past_client_blast_ready`
- **What it shows:** Past clients verified ready for the Oct 2026 weekly blast; excludes real email opt-outs, bad addresses and spam reports
- **Speed:** fast

```sql
(${WORKABLE} AND clients.tags LIKE '%Blast Ready 2026-10-09%'
  AND COALESCE(clients.email,'') <> ''
  AND COALESCE(clients.marketing_email_opt_out,0) = 0
  AND COALESCE(clients.email_status,'') NOT IN ('OptedOut','ReportedAsSpam','WrongAddress'))
```

### 3. Marion Condo · Viewers

- **Key:** `marion_condo_viewers`
- **What it shows:** Viewed a Marion condo $150k-$300k, ever; confirmed against the MLS condo export
- **Speed:** fast

```sql
(${WORKABLE} AND EXISTS (
    SELECT 1 FROM fub_activity fa
    WHERE fa.client_id = clients.id AND fa.marion_condo_band = 1))
```

### 4. Marion Condo · Owners

- **Key:** `marion_condo_owners`
- **What it shows:** Lives at an address that is a Marion condo in the MLS export; potential sellers
- **Speed:** fast

```sql
(${WORKABLE} AND COALESCE(clients.address,'') <> '' AND EXISTS (
    SELECT 1 FROM condo_properties cp
    WHERE lower(COALESCE(cp.city,'')) = 'marion'
      AND cp.address_key = clients.address_key))
```

### 5. Past Client Returned (180d+)

- **Key:** `returned_past_client`
- **What it shows:** Past clients who came back to the website after 180+ days away
- **Speed:** fast

```sql
(${PAST_CLIENT_SQL} AND EXISTS (
    SELECT 1 FROM fub_activity fa1
    WHERE fa1.client_id = clients.id AND fa1.occurred_at >= datetime('now','-30 days')
      AND NOT EXISTS (
        SELECT 1 FROM fub_activity fa2
        WHERE fa2.client_id = clients.id AND fa2.occurred_at < fa1.occurred_at
          AND fa2.occurred_at >= datetime(fa1.occurred_at, '-180 days'))))
```

### 6. Past Client · No Email 90d

- **Key:** `past_client_no_email`
- **What it shows:** Past clients we haven't emailed in the last 90 days
- **Speed:** reads every matching lead's messages (slow on the live Hub, one of the 8 that froze it)

```sql
(${PAST_CLIENT_SQL} AND NOT EXISTS (
    SELECT 1 FROM communications co
    WHERE co.client_id = clients.id AND co.channel='email' AND co.direction='outgoing'
      AND co.occurred_at >= datetime('now','-90 days')))
```

### 7. Most Active (20+ / 30d)

- **Key:** `most_active`
- **What it shows:** Leads who viewed 20+ listings in the last 30 days
- **Speed:** fast

```sql
((SELECT COUNT(DISTINCT fa.prop_mls) FROM fub_activity fa
    WHERE fa.client_id = clients.id AND fa.prop_mls IS NOT NULL AND fa.prop_mls != ''
      AND fa.occurred_at >= datetime('now','-30 days')) >= 20)
```

### 8. Viewed within 24 hours

- **Key:** `viewed_24h`
- **What it shows:** Leads who viewed the website in the last 24 hours
- **Speed:** fast

```sql
((EXISTS (SELECT 1 FROM fub_activity fa WHERE fa.client_id = clients.id AND fa.occurred_at >= datetime('now','-1 day'))
    OR EXISTS (SELECT 1 FROM lead_activity la WHERE la.client_id = clients.id AND la.created_at >= datetime('now','-1 day')))
  AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact','closed','pending','archived')
  AND (clients.fsbo_status IS NULL OR clients.fsbo_status = '')
  AND lower(coalesce(clients.tags,'')) NOT LIKE '%past client%'
  AND lower(coalesce(clients.tags,'') || ' ' || coalesce(clients.source,'')) NOT LIKE '%fsbo%'
  AND lower(coalesce(clients.tags,'') || ' ' || coalesce(clients.source,'')) NOT LIKE '%expired%'
  AND lower(coalesce(clients.tags,'') || ' ' || coalesce(clients.source,'')) NOT LIKE '%cancelled%')
```

### 9. Responded to Email

- **Key:** `responded_email`
- **What it shows:** Leads who have replied to one of our emails (excludes Junk / DNC)
- **Speed:** reads every matching lead's messages (slow on the live Hub, one of the 8 that froze it)

```sql
(EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id AND co.channel='email' AND co.direction='incoming')
  AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact'))
```

### 10. Responded to Text

- **Key:** `responded_text`
- **What it shows:** Leads who have replied to one of our texts (excludes Junk / DNC)
- **Speed:** reads every matching lead's messages (slow on the live Hub, one of the 8 that froze it)

```sql
(EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id AND co.channel='text' AND co.direction='incoming')
  AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact'))
```

### 11. FSBO 14+ DOM · Not Texted

- **Key:** `fsbo_dom14_untexted`
- **What it shows:** FSBOs with 14+ days on market we have never texted
- **Speed:** reads every matching lead's messages (slow on the live Hub, one of the 8 that froze it)

```sql
(clients.fsbo_status IS NOT NULL AND clients.fsbo_status != ''
  AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact')
  AND clients.fsbo_dom IS NOT NULL AND clients.fsbo_dom != '' AND CAST(clients.fsbo_dom AS INTEGER) >= 14
  AND NOT EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id AND co.channel='text' AND co.direction='outgoing'))
```

### 12. Cancelled/Expired · No Response

- **Key:** `cx_no_response`
- **What it shows:** Cancelled/Expired with no text back from them (excludes Junk / DNC)
- **Speed:** reads every matching lead's messages (slow on the live Hub, one of the 8 that froze it)
- **Also used on:** Dashboard "No Response Yet" chip counts it on every Dashboard load (reads messages: slow)

```sql
(clients.status IN ('new','qualify','watch')
  AND (clients.tags LIKE '%"Sierra: Cancelled"%' OR clients.tags LIKE '%"Sierra: Expired"%'
       OR clients.tags LIKE '%"MLS: Cancelled"%' OR clients.tags LIKE '%"MLS: Expired"%')
  AND NOT EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id AND co.channel='text' AND co.direction='incoming'))
```

### 13. FSBO 14+ DOM · No Text 2wk

- **Key:** `fsbo_dom14_no_text_2w`
- **What it shows:** FSBOs with 14+ days on market we have not texted in the last 2 weeks
- **Speed:** reads every matching lead's messages (slow on the live Hub, one of the 8 that froze it)
- **Also used on:** Dashboard "Follow-Up Due" chip counts it on every Dashboard load (reads messages: slow)

```sql
(clients.fsbo_status IS NOT NULL AND clients.fsbo_status != ''
  AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact')
  AND clients.fsbo_dom IS NOT NULL AND clients.fsbo_dom != '' AND CAST(clients.fsbo_dom AS INTEGER) >= 14
  AND NOT EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id AND co.channel='text' AND co.direction='outgoing' AND co.occurred_at >= datetime('now','-14 days')))
```

### 14. FSBO · Reaching 14 Days

- **Key:** `fsbo_reaching_dom14`
- **What it shows:** Available FSBOs at DOM 10-13; the auto-campaign starts at DOM 14
- **Speed:** fast

```sql
(clients.fsbo_status='Available'
  AND CAST(COALESCE(NULLIF(clients.fsbo_dom,''),'0') AS INTEGER) BETWEEN 10 AND 13)
```

### 15. FSBO · Campaign Active

- **Key:** `fsbo_campaign_active`
- **What it shows:** FSBOs enrolled in the automatic text campaign with a future send
- **Speed:** fast

```sql
(EXISTS (SELECT 1 FROM fsbo_followups ff WHERE ff.client_id = clients.id AND ff.status='active'))
```

### 16. FSBO · Response Received

- **Key:** `fsbo_campaign_responded`
- **What it shows:** FSBO campaign leads who replied; humans own these conversations
- **Speed:** fast

```sql
(EXISTS (SELECT 1 FROM fsbo_followups ff WHERE ff.client_id = clients.id AND (ff.status='responded' OR ff.replied=1)))
```

### 17. Opened Email (7d)

- **Key:** `email_engaged_7d`
- **What it shows:** Opened one of our emails in the last 7 days (tracked opens; excludes Junk/DNC/Closed/Pending)
- **Speed:** fast

```sql
(clients.last_email_opened_at >= datetime('now','-7 days')
  AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact','closed','pending'))
```

### 18. Clicked · No Reply

- **Key:** `email_clicked_no_reply`
- **What it shows:** Clicked an email link in the last 7 days with no message from them since
- **Speed:** reads every matching lead's messages (slow on the live Hub, one of the 8 that froze it)

```sql
(clients.last_email_clicked_at >= datetime('now','-7 days')
  AND lower(coalesce(clients.status,'')) NOT IN ('junk','donotcontact')
  AND NOT EXISTS (SELECT 1 FROM communications co WHERE co.client_id = clients.id
    AND co.direction='incoming' AND co.occurred_at >= clients.last_email_clicked_at))
```

### 19. 🤖 AI Enroll Candidates

- **Key:** `ai_enroll_candidates`
- **What it shows:** New-status leads that look auto-enrollable for AI texting (the evaluator makes the final call)
- **Speed:** fast

```sql
(lower(coalesce(clients.status,''))='new'
  AND clients.phone IS NOT NULL AND clients.phone != ''
  AND COALESCE(clients.hub_text_opt_out,0)=0 AND COALESCE(clients.sms_undeliverable,0)=0
  AND (clients.fsbo_status IS NULL OR clients.fsbo_status='')
  AND (clients.mls_status IS NULL OR clients.mls_status='')
  AND lower(trim(coalesce(clients.source,''))) NOT IN ('realist','import','imported','csv import','piesync','forewarn','batchleads','fsbo','fsbo zillow','expired','expired/cancelled mls','cancelled','cancel','withdrawn','foreclosure','foreclosures')
  AND trim(coalesce(clients.first_name,'')) != '' AND trim(coalesce(clients.last_name,'')) != ''
  AND clients.first_name NOT LIKE '%@%' AND clients.last_name NOT LIKE '%@%'
  AND lower(coalesce(clients.tags,'') || ' ' || coalesce(clients.source,'')) NOT LIKE '%mls: expired%'
  AND lower(coalesce(clients.tags,'') || ' ' || coalesce(clients.source,'')) NOT LIKE '%mls: cancelled%'
  AND NOT EXISTS (SELECT 1 FROM cx_campaign cx WHERE cx.client_id = clients.id)
  AND NOT EXISTS (SELECT 1 FROM ai_lead_state s WHERE s.client_id = clients.id AND (s.ai_managed=1 OR s.ai_enabled=1 OR s.auto_enroll_excluded=1)))
```

### 20. 🤖 AI Enrolled Today

- **Key:** `ai_enrolled_today`
- **What it shows:** Leads the auto-enrollment engine enrolled today (fresh + reactivation lanes)
- **Speed:** fast

```sql
(EXISTS (SELECT 1 FROM ai_enrollment_log el WHERE el.client_id = clients.id
    AND el.enrolled=1 AND date(el.enrolled_at)=date('now')))
```

### 21. 🕳 Falling Through Cracks

- **Key:** `falling_through_cracks`
- **What it shows:** Connected+ leads with NO future task, AI action, nurture, transaction or snooze
- **Speed:** fast

```sql
(clients.id IN (SELECT client_id FROM followup_coverage WHERE coverage_status = 'unprotected'
    AND relationship_level IN ('connected','qualified','active_opportunity','client')))
```

### 22. Active · No Next Action

- **Key:** `active_no_next_action`
- **What it shows:** Prime/Active status leads with no future coverage of any kind
- **Speed:** fast

```sql
(clients.status IN ('prime','active')
  AND clients.id IN (SELECT client_id FROM followup_coverage WHERE coverage_status = 'unprotected'))
```

### 23. Sellers Going Cold

- **Key:** `connected_sellers_going_cold`
- **What it shows:** Connected sellers past their maximum silence window
- **Speed:** fast

```sql
(clients.id IN (SELECT client_id FROM followup_coverage WHERE risk_flags LIKE '%seller_going_cold%'))
```

### 24. Buyers Going Cold

- **Key:** `connected_buyers_going_cold`
- **What it shows:** Connected buyers past their maximum silence window
- **Speed:** fast

```sql
(clients.id IN (SELECT client_id FROM followup_coverage WHERE risk_flags LIKE '%buyer_going_cold%'))
```

### 25. 🔥 High Intent · No Human Touch

- **Key:** `high_intent_no_human`
- **What it shows:** High AI intent with no recent human contact
- **Speed:** fast

```sql
(clients.id IN (SELECT client_id FROM followup_coverage WHERE risk_flags LIKE '%high_intent_no_human_contact%' AND coverage_status IN ('unprotected','at_risk')))
```

### 26. Follow-Up Overdue

- **Key:** `followup_overdue`
- **What it shows:** Past the follow-up standard (overdue task or silence limit exceeded)
- **Speed:** fast

```sql
(clients.id IN (SELECT client_id FROM followup_coverage WHERE overdue_by_days > 0 AND coverage_status IN ('at_risk','unprotected')))
```

### 27. ⏰ Snoozes Waking (7d)

- **Key:** `snooze_waking`
- **What it shows:** Snoozed leads whose wake-up date is due or within 7 days
- **Speed:** fast

```sql
(clients.snooze_until IS NOT NULL AND clients.snooze_until <= datetime('now','+7 days'))
```

### 28. Past Clients Due

- **Key:** `past_clients_due`
- **What it shows:** Past clients past the 90-day touch standard
- **Speed:** fast

```sql
(lower(coalesce(clients.status,'')) = 'closed'
  AND clients.id IN (SELECT client_id FROM followup_coverage WHERE coverage_status IN ('unprotected','at_risk')))
```

### 29. No Owner Assigned

- **Key:** `ownerless_meaningful`
- **What it shows:** Connected+ leads with no assigned agent; clear ownership errors
- **Speed:** fast

```sql
((clients.agent_assigned IS NULL OR trim(clients.agent_assigned) = '')
  AND clients.id IN (SELECT client_id FROM followup_coverage WHERE relationship_level IN ('connected','qualified','active_opportunity','client')))
```

### 30. AI Managed · No Next Action

- **Key:** `ai_no_next_action`
- **What it shows:** AI-enabled leads whose engine has nothing scheduled and nothing else covers them
- **Speed:** fast

```sql
(EXISTS (SELECT 1 FROM ai_lead_state s WHERE s.client_id = clients.id AND s.ai_enabled = 1)
  AND NOT EXISTS (SELECT 1 FROM ai_scheduled_actions a WHERE a.client_id = clients.id AND a.state = 'pending')
  AND clients.id IN (SELECT client_id FROM followup_coverage WHERE coverage_status IN ('unprotected','at_risk')))
```

### 31. Not in Market · Recent (30d)

- **Key:** `nim_recent`
- **What it shows:** Confirmed no current buying/selling intent within the last 30 days
- **Speed:** fast

```sql
(clients.status = 'not_in_market' AND clients.not_in_market_at >= datetime('now','-30 days'))
```

### 32. Not in Market · Recheck Due

- **Key:** `nim_recheck_due`
- **What it shows:** Annual recheck due or coming within 30 days
- **Speed:** fast

```sql
(clients.status = 'not_in_market' AND EXISTS (SELECT 1 FROM tasks t WHERE t.related_type='client' AND t.related_id=clients.id
    AND t.title='Annual Not in Market Recheck' AND t.status NOT IN ('done','completed','cancelled','canceled')
    AND t.due_date <= date('now','+30 days')))
```

### 33. 🔄 Possible Return to Market

- **Key:** `nim_possible_return`
- **What it shows:** Not in Market leads showing new inbound messages or real browsing activity again
- **Speed:** reads every matching lead's messages (slow on the live Hub, one of the 8 that froze it)

```sql
(clients.status = 'not_in_market'
  AND (EXISTS (SELECT 1 FROM communications co WHERE co.client_id=clients.id AND co.direction='incoming' AND co.occurred_at >= datetime('now','-14 days'))
       OR (SELECT COUNT(*) FROM fub_activity fa WHERE fa.client_id=clients.id AND fa.occurred_at >= datetime('now','-7 days')) >= 3))
```

## How to bring one back

- The rules are still in the code, so nothing needs rebuilding. The client list still accepts `?smart=<key>` on `GET /api/clients`.
- To show the buttons again, restore the `SMART_LISTS` list and the "Smart Lists" row in `src/pages/Clients.jsx` from commit 1a08b84.
- Bring back the 25 fast ones first. The 8 that read messages should only come back after the message index (`idx_comm_client_chan` on `communications(client_id, channel, direction, occurred_at)`) exists in production, and even then they should be counted in the background, not on every page open.
