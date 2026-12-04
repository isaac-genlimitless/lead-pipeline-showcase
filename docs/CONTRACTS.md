# Contracts between modules

Branches build against these. Change them only in the core branch.

## Lead stages (`src/core/stages.ts`)
`OUTREACH_SENT → REPLIED → CONTACT_CAPTURED → CALL_BOOKED → CUSTOMER → ONBOARDED`
(Also allowed: `REPLIED → CALL_BOOKED`, `REPLIED → CUSTOMER`, `CONTACT_CAPTURED → CUSTOMER`, `CALL_BOOKED → CUSTOMER`: people book or pay through a forwarded link, before giving details, or without a call.)
Change stage only with `advance(id, to, { call_at? })` from `src/core/leadMachine.ts`. It ignores moves that aren't allowed and mirrors each change to the CRM.

## Stores (`src/core/leads.ts`)
`leads.upsertByHandle / findById / findByEmail / findByConversation / update / appendMessage / thread / stageAt / inStage`, plus `firstTime(source, eventId)` for idempotency.

## Outbound (`src/connectors/*`)
- `crm.findContact(lead) → { found: true, match?, contact } | { found: false }`: CRM `contact.lookup`, sent to `CRM_LOOKUP_URL` (defaults to `CRM_WEBHOOK_URL`) before the reply setter writes. Throws on a failed or malformed answer, so the AOP webhook fails and is retried. Showcase mode answers from `src/connectors/crmShowcase.ts`
- `crm.upsertContact(lead, extraFields?)`, `crm.logConversation(lead, in, out)`, `crm.setStage` (called by advance), `crm.sendEmail(lead, template, vars?)` (once per lead+template, returns false on repeat), `crm.startSequence(lead, sequence, steps, vars, key)` and `crm.cancelSequences(lead, { sequences, channels?, reason, key })` (CRM `sequence.start` / `sequence.cancel`; once per key, recorded in `crm_commands` only after the CRM accepts). Every send and command throws when rejected, so the inbound webhook fails and the provider retries it
- `aop.sendMessage(lead, text)` (also appends to the thread)
- `sendSms(lead, "welcome")` (sent now; once per lead+template; skips opted-out / no phone)
All go through `signedPost`, which in showcase mode records to the `outbox` table and the event log instead of sending.

## AI (`src/ai/schemas.ts`, `src/ai/agents.ts`)
- `draftReply(thread, { booking_url, first_name?, lead?, crm? }) → ReplyDraft`. The prompt (`src/ai/context.ts`) carries the lead record, `aop_profile` and `crm_contact` as JSON in `<lead_data>`, trimmed to fit (texts over 2,000 characters cut, long lists keep their newest items)
- `extractIntake(transcript: Turn[]) → IntakeProfile`

## Inbound signatures (`src/lib/sign.ts`, see `test/helpers.ts#postWebhook`)
| Source | Header | Scheme |
|---|---|---|
| AOP | `x-aop-signature` | hex HMAC-SHA256(raw body, AOP_SECRET) |
| Onboarding | `x-onboarding-signature` | hex HMAC-SHA256(raw body, ONBOARDING_SECRET) |
| Calendly | `calendly-webhook-signature` | `t=…,v1=…` over `t.body`, CALENDLY_SIGNING_KEY |
| Stripe | `stripe-signature` | `t=…,v1=…` over `t.body`, STRIPE_WEBHOOK_SECRET |

## Email templates
Sent immediately by webhooks: `booking-confirmed`, `rebook-link` (Calendly), `welcome-start-onboarding` (Stripe, var `onboarding_url`).
Scheduled in the CRM by the trigger that makes them due (`src/core/sequences.ts`); nothing polls:
| Trigger | Sequence | Steps (send time) |
|---|---|---|
| Calendly booking | `call-reminders` | `reminder-24h` (call − 24h, skipped if booked inside 24h), `reminder-1h` email + SMS (call − 1h, or now if booked inside the hour; SMS only with a phone and no opt-out) |
| Calendly booking | `post-call` | `post-call-day-1..4` (call + 45 min, then daily) |
| Stripe payment | `onboarding` | `welcome-check-in` (payment + 2 days) |
Cancelled by: a reschedule or cancellation (that booking's `call-reminders` + `post-call`), a payment (`all`), a STOP reply (`all`, SMS only).

## CRM contact lookup (`contact.lookup`)
Signed like every outbound call (`x-signature`: hex HMAC-SHA256(body, OUTBOUND_SIGNING_SECRET)). The pipeline sends everything that could identify the person; the CRM matches however it can (email, then phone, then social handle is the suggested order):
```json
{ "event": "contact.lookup", "sent_at": "…",
  "data": { "external_id": "lead_…", "platform": "instagram", "handle": "@…", "conversation_id": "…",
            "profile_url": "…", "full_name": "…", "first_name": "…", "email": null, "phone": null } }
```
The CRM answers `200` with `{ "found": false }` or `{ "found": true, "match": "email", "contact": { … } }`. `contact` may hold any fields; all of them reach the setter. The pipeline acts on: `id` (stored as `leads.crm_contact_id`), `first_name` / `email` / `phone` (fill what the lead is missing; a new email or phone moves `REPLIED → CONTACT_CAPTURED`), and `do_not_contact: true` (no draft, no DM; the message is logged for the team).

## AOP profile
`message.sent` and `message.received` may carry `profile` (`full_name`, `profile_url`, `bio`, `headline`, `location`, `company`, `website`, `followers`, or anything else) and extra top-level fields. All of it is merged into `leads.profile_json`, newest values winning, and given to the setter as `aop_profile`.

## Assistant (`src/assistant`)

- `GET /assistant/briefing` → `{ snapshot, insights, ai }`. `snapshot` is `metrics.ts#Snapshot`; `insights` are the open ones, challenges first.
- `POST /assistant/chat` with `{ messages: [{ role: "user" | "assistant", text }] }`, ending with the user's question → `{ answer, via: "claude" | "rules", tools_used, error? }`. 20 questions a minute.
- `POST /assistant/review` → Claude looks across the pipeline now → `{ added, error?, insights }`.
- `POST /assistant/insights/:key/dismiss` hides an open insight until it resolves.
- Live mode: every route needs `Authorization: Bearer <ASSISTANT_TOKEN>`; with no token set they answer 404.
- An insight: `{ key, source: "rules" | "claude", kind: "challenge" | "pattern" | "suggestion", severity: "high" | "medium" | "low", title, detail, suggestion, lead_ids, status, first_seen, last_seen }`. The key is stable while the same problem lasts.
- Notify webhook (`ASSISTANT_NOTIFY_URL`, signed with `x-signature` like every outbound call), once per new high or medium insight: `{ event: "insight.opened", text, insight, sent_at }`. `text` is a ready-to-post summary (it suits a Slack incoming webhook as is).
- Events: `dir: "insight", source: "assistant"` for each new or resolved insight.

