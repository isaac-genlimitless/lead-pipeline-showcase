# Contracts between modules

Branches build against these. Change them only in the core branch.

## Lead stages (`src/core/stages.ts`)
`OUTREACH_SENT → REPLIED → CONTACT_CAPTURED → CALL_BOOKED → CALL_DONE → CUSTOMER → ONBOARDED`
(Also allowed: `REPLIED → CALL_BOOKED`, `REPLIED → CUSTOMER`, `CONTACT_CAPTURED → CUSTOMER`, `CALL_BOOKED → CUSTOMER`: people book or pay through a forwarded link, before giving details, or without a call.)
Change stage only with `advance(id, to, { call_at? })` from `src/core/leadMachine.ts`. It ignores moves that aren't allowed and mirrors each change to the CRM.

## Stores (`src/core/leads.ts`)
`leads.upsertByHandle / findById / findByEmail / findByConversation / update / appendMessage / thread / stageAt / inStage`, plus `firstTime(source, eventId)` for idempotency.

## Outbound (`src/connectors/*`)
- `crm.upsertContact(lead, extraFields?)`, `crm.logConversation(lead, in, out)`, `crm.setStage` (called by advance), `crm.sendEmail(lead, template, vars?)` (once per lead+template, returns false on repeat), `crm.cancelSequences(lead, reason)` and `crm.startSequence(lead, sequence, vars?)` (CRM `sequence.cancel` / `sequence.start`; once per lead, recorded in `crm_commands` only after the CRM accepts, throw on rejection so the inbound webhook is retried)
- `aop.sendMessage(lead, text)` (also appends to the thread)
- `sendSms(lead, "reminder-1h" | "welcome")` (once per lead+template; skips opted-out / no phone)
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
Sent on a timer by `jobs/sequences.ts#tick`: `reminder-24h`, `reminder-1h` (+ SMS `reminder-1h`), `post-call-day-1..4`, `welcome-check-in`.
