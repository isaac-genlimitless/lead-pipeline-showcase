# Contracts between modules

Branches build against these. Change them only in the core branch.

## Lead stages (`src/core/stages.ts`)
`OUTREACH_SENT → REPLIED → CONTACT_CAPTURED → CALL_BOOKED → CUSTOMER → ONBOARDED`
(Also allowed: `REPLIED → CALL_BOOKED`, `REPLIED → CUSTOMER`, `CONTACT_CAPTURED → CUSTOMER`, `CALL_BOOKED → CUSTOMER`: people book or pay through a forwarded link, before giving details, or without a call.)
Change stage only with `advance(id, to, { call_at? })` from `src/core/leadMachine.ts`. It ignores moves that aren't allowed and mirrors each change to the CRM.

## Stores (`src/core/leads.ts`)
`leads.upsertByHandle / findById / findByEmail / findByConversation / update / appendMessage / thread / stageAt / inStage`, plus `firstTime(source, eventId)` for idempotency.

## Outbound (`src/connectors/*`)
- `crm.upsertContact(lead, extraFields?)`, `crm.logConversation(lead, in, out)`, `crm.setStage` (called by advance), `crm.sendEmail(lead, template, vars?)` (once per lead+template, returns false on repeat), `crm.startSequence(lead, sequence, steps, vars, key)` and `crm.cancelSequences(lead, { sequences, channels?, reason, key })` (CRM `sequence.start` / `sequence.cancel`; once per key, recorded in `crm_commands` only after the CRM accepts). Every send and command throws when rejected, so the inbound webhook fails and the provider retries it
- `aop.sendMessage(lead, text)` (also appends to the thread)
- `sendSms(lead, "welcome")` (sent now; once per lead+template; skips opted-out / no phone)
All go through `signedPost`, which in showcase mode records to the `outbox` table and the event log instead of sending.

## AI (`src/ai/schemas.ts`, `src/ai/agents.ts`)
- `draftReply(thread, { first_name, booking_url }) → ReplyDraft`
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
