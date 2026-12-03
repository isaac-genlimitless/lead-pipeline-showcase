# Lead Pipeline Showcase

[![CI](https://github.com/isaac-genlimitless/lead-pipeline-showcase/actions/workflows/ci.yml/badge.svg)](https://github.com/isaac-genlimitless/lead-pipeline-showcase/actions/workflows/ci.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A multi-agent sales pipeline that takes a lead from a cold social DM to a paying customer
with a customized account. It connects seven platforms, and every connection is a webhook:

| Platform | Direction | What it does here |
|---|---|---|
| Outreach platform (Facebook, Instagram, LinkedIn) | in + out | Sends openers, reports replies, sends the AI's answers |
| CRM | out | Contact record, conversation log, pipeline stage, email sending, cancelling and starting sequences |
| Email (via the CRM) | out | Booking confirmation, reminders, 4-day follow-up, welcome |
| SMS | out | 1-hour call reminder, welcome text |
| Calendly | in | Booked and cancelled calls |
| Stripe | in | Paid checkout (including delayed ACH payments): stops the sales emails, starts onboarding |
| Onboarding chat | in | Interviews the new customer, hands the profile to the account builder |

AI agents read the conversations and fill typed schemas. The pipeline validates every field
and decides what happens next. The AI never calls a platform itself.

**[Open the interactive showcase →](https://isaac-genlimitless.github.io/lead-pipeline-showcase/)** Click any connection to see what it does,
its webhook payload and the code behind it, or play one lead's journey end to end.

**[Open the pipeline builder →](https://isaac-genlimitless.github.io/lead-pipeline-showcase/apps/builder/)** The same pipeline as an editable
workflow: add and remove blocks, edit webhooks, JSON Schemas, prompts and routing, then test-run it.

[![The interactive showcase: seven platforms around the pipeline core, with a play button and event log](docs/screenshots/pipeline.png)](https://isaac-genlimitless.github.io/lead-pipeline-showcase/)

```mermaid
flowchart LR
  AOP[Outreach platform] <-->|replies / sends| Core
  Calendly -->|invitee.created| Core
  Stripe -->|checkout.session.completed| Core
  Chat[Onboarding chat] -->|transcript| Core
  AI[AI agents] <-->|ReplyDraft / IntakeProfile| Core
  Core[Pipeline core<br/>lead stages + jobs] --> CRM
  CRM --> Email
  Core --> SMS
  Core --> Builder[Account builder<br/><i>redacted</i>]
```

## Try it

Requires Node 22.13+.

```bash
cd apps/pipeline
npm ci
npm run demo      # replays one lead's whole journey and prints every event
npm test          # 90 tests, including the full journey end to end
```

The demo output, trimmed:

```
9. They buy (Stripe test mode)
  Dec 5, 14:20  in    stripe     Stripe checkout completed dana@coastalfit.co
  Dec 5, 14:20  state core       stage CALL_DONE → CUSTOMER
  Dec 5, 14:20  out   crm        CRM pipeline.stage CUSTOMER
  Dec 5, 14:20  out   crm        CRM sequence.cancel: all queued email + SMS
  Dec 5, 14:20  out   crm        CRM sequence.start onboarding
  Dec 5, 14:20  out   crm        CRM email.send welcome-start-onboarding
  Dec 5, 14:20  out   sms        SMS welcome → +15125550142

10. Follow-up day 3 would be due
```

Step 10 prints nothing: follow-up day 3 was due, but the lead is a customer now.

To watch it on the showcase page, run `npm run demo -- --serve` and open
`apps/showcase/index.html?api=http://localhost:8787`.

## The journey

1. The outreach platform sends a cold DM and reports it (`message.sent`), which creates the lead.
2. The prospect replies. The reply setter agent writes the next message (`ReplyDraft`), the pipeline sends it back through the outreach platform and logs both sides in the CRM.
3. When the prospect shares an email or phone, the agent pulls it out, the CRM contact is created, and a Calendly link goes out.
4. Calendly reports the booking. Confirmation email now; 24-hour and 1-hour reminders (email and SMS) later.
5. 45 minutes after the call it's marked done, and one follow-up email goes out per day for up to 4 days.
6. Stripe reports the purchase. The lead becomes a customer, which stops the follow-ups, and the welcome email and text go out with a private onboarding link.
7. The onboarding chat interviews the customer about their business. The intake agent turns the transcript into an `IntakeProfile`, the CRM is updated, and the account builder takes over.

## How it's built

- **Forward-only lead stages** ([`stages.ts`](apps/pipeline/src/core/stages.ts)):
  `OUTREACH_SENT → REPLIED → CONTACT_CAPTURED → CALL_BOOKED → CALL_DONE → CUSTOMER → ONBOARDED`.
  Every webhook moves a lead forward through one function, and nothing moves it back. The timed
  emails key on the stage, so a late or repeated webhook can't restart a sequence, and a paying
  customer can't get a sales email.
- **Every inbound webhook is verified and idempotent.** Signatures are checked against the raw
  bytes before parsing (HMAC for the outreach platform and onboarding; Stripe's and Calendly's
  timestamped `t=…,v1=…` scheme). Each event id is recorded, so provider retries are no-ops.
- **Nothing is sent twice.** Each email and text is recorded per lead and template before it goes out.
- **The AI fills schemas, nothing more.** [`schemas.ts`](apps/pipeline/src/ai/schemas.ts) is the
  contract. With `ANTHROPIC_API_KEY` set, the agents call Claude with forced tool use and
  validate the result with zod. Without a key, or if a call fails, a deterministic stand-in
  answers, and failed live replies are handed to a human instead of sent.
- **Showcase mode.** By default no outbound call leaves the process. Each one is written to an
  `outbox` table and the event log, which the demo, the tests and the showcase page read.
  `PIPELINE_MODE=live` sends real signed HTTP requests.
- **A controllable clock** lets the tests and the demo jump days ahead without waiting.

Stack: TypeScript, [Hono](https://hono.dev), Node's built-in `node:sqlite`, zod, the Anthropic SDK.
No other runtime dependencies.

## What's redacted

The account builder at the end is a private product (GenLimitless). Here,
[`provision/index.ts`](apps/pipeline/src/provision/index.ts) records the hand-off and the customer
sees a "what happens next" page. How the account is actually created and customized is not part
of this repo.

## Layout

```
apps/pipeline/
  src/core/         lead store, stages, the one function that changes a stage
  src/webhooks/     outreach platform, Calendly, Stripe, onboarding (inbound)
  src/connectors/   CRM, outreach platform, SMS (outbound, signed)
  src/ai/           schemas, agents, prompts, showcase stand-ins
  src/jobs/         reminders, follow-ups, check-in
  src/onboarding/   onboarding chat page, completion, welcome page
  fixtures/         recorded webhook payloads for one lead
  scripts/          the replayable story and `npm run demo`
apps/showcase/      the interactive page (static, GitHub Pages)
apps/builder/       the pipeline builder (static, GitHub Pages)
docs/CONTRACTS.md   the interfaces the modules build against
```

Configuration is all environment variables; see [`.env.example`](apps/pipeline/.env.example).

## License

[MIT](LICENSE)
