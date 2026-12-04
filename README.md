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
  Core[Pipeline core<br/>lead stages] -->|send now / schedule / cancel| CRM
  CRM --> Email
  CRM -->|scheduled texts| SMS
  Core --> SMS
  Core --> Builder[Account builder<br/><i>redacted</i>]
```

## Try it

Requires Node 22.13+.

```bash
cd apps/pipeline
npm ci
npm run demo      # replays one lead's whole journey and prints every event
npm test          # 88 tests, including the full journey end to end
```

The demo output, trimmed:

```
4. Call booked on Calendly
  Dec 1, 18:12  in    calendly   Calendly invitee.created dana@coastalfit.co
  Dec 1, 18:12  state core       stage CONTACT_CAPTURED → CALL_BOOKED
  Dec 1, 18:12  out   crm        CRM pipeline.stage CALL_BOOKED
  Dec 1, 18:12  out   crm        CRM email.send booking-confirmed
  Dec 1, 18:12  out   crm        CRM sequence.start call-reminders: reminder-24h, reminder-1h, sms reminder-1h
  Dec 1, 18:12  out   crm        CRM sequence.start post-call: post-call-day-1, post-call-day-2, post-call-day-3, post-call-day-4

5. They buy (Stripe test mode)
  Dec 5, 14:20  in    stripe     Stripe checkout completed dana@coastalfit.co
  Dec 5, 14:20  state core       stage CALL_BOOKED → CUSTOMER
  Dec 5, 14:20  out   crm        CRM pipeline.stage CUSTOMER
  Dec 5, 14:20  out   crm        CRM sequence.cancel all (email + sms): payment evt_1QdXyZ2eZvKYlo2C0aBcDeFg
  Dec 5, 14:20  out   crm        CRM sequence.start onboarding: welcome-check-in
  Dec 5, 14:20  out   crm        CRM email.send welcome-start-onboarding
  Dec 5, 14:20  out   sms        SMS welcome → +15125550142
```

Every step is a webhook. Nothing in the pipeline runs on a timer: the booking hands the CRM the
reminders and follow-ups with their send times, and the payment cancels whatever is left.

To watch it on the showcase page, run `npm run demo -- --serve` and open
`apps/showcase/index.html?api=http://localhost:8787`.

## The journey

1. The outreach platform sends a cold DM and reports it (`message.sent`), which creates the lead and stores everything the platform knows about the person (profile, bio, location, ...).
2. The prospect replies. Before anything is written, the pipeline asks the CRM whether it already knows them (`contact.lookup`, matched on email, phone or social handle). The reply setter agent then gets everything: the lead record, the outreach platform's profile, the whole conversation and, if the CRM knows them, their full CRM record (notes, deals, appointments, past messages). It writes the next message (`ReplyDraft`), the pipeline sends it back through the outreach platform and logs both sides in the CRM.
3. When the prospect shares an email or phone, the agent pulls it out, the CRM contact is created, and a Calendly link goes out.
4. Calendly reports the booking. The confirmation email goes out, and the CRM gets two sequences with exact send times: the 24-hour and 1-hour reminders (email and SMS), and one follow-up a day for 4 days starting 45 minutes after the call. A cancellation or reschedule cancels them.
5. Stripe reports the purchase. The CRM cancels everything still scheduled and starts the onboarding sequence; the welcome email and text go out with a private onboarding link.
6. The onboarding chat interviews the customer about their business. The intake agent turns the transcript into an `IntakeProfile`, the CRM is updated, and the account builder takes over.

## The assistant

A chat assistant sits on top of the pipeline ([`src/assistant`](apps/pipeline/src/assistant)). Ask it
anything: who needs a reply, where a lead is and what was said, why bookings dropped, how to
answer a price objection. It looks things up with read-only tools (a pipeline overview, a lead
lookup that returns the whole record and conversation, any SQL `SELECT` on the database, and the
event log) and searches the web for questions the data can't answer. It can read everything and
change nothing.

It also works without being asked. Whenever a webhook comes in, it re-checks the pipeline and
raises what it finds, each with a concrete next step:

- **Challenges** that need a person now: prospects left waiting after a hand-off, leads stuck at a
  stage, calls that happened without a payment, paid customers who haven't onboarded, an
  integration that keeps failing.
- **Patterns** in the numbers, once there are enough leads to mean something: the biggest drop-off
  (counting only leads that have had time to move on), a gap between platforms, slow booking,
  cancellations, opt-outs.
- **Suggestions** to make the workflow work better, such as cutting the setter's hand-off rate.

Each one is announced once, in the event log and, with `ASSISTANT_NOTIFY_URL` set, to the team's
alert webhook (Slack, the CRM). It stays one insight while the problem lasts and resolves itself
when the problem goes away. When something serious opens, Claude reviews the whole pipeline
(numbers plus recent conversations) for patterns the rules can't see, at most once an hour. It
is trigger-based like the rest of the pipeline: nothing runs on a timer, and time-based checks
(a lead stuck for two days) are re-checked whenever something happens or someone asks.

On the showcase page and in the builder, the assistant is the chat button in the bottom-right
corner. Connect it to a running pipeline (the ⚙ in its window, or live mode on the showcase
page) and it answers from that pipeline's data; new problems pop up next to the button as they're
announced. Not connected, it shows example insights and answers.

`GET /assistant/briefing`, `POST /assistant/chat`, `POST /assistant/review`. In live mode they
need `Authorization: Bearer $ASSISTANT_TOKEN` and are off until it is set. Without an
`ANTHROPIC_API_KEY` the chat answers the common questions from the rules.

## How it's built

- **Forward-only lead stages** ([`stages.ts`](apps/pipeline/src/core/stages.ts)):
  `OUTREACH_SENT → REPLIED → CONTACT_CAPTURED → CALL_BOOKED → CUSTOMER → ONBOARDED`.
  Every webhook moves a lead forward through one function, and nothing moves it back, so a late
  or repeated webhook can't restart a sequence.
- **Trigger-based, no polling** ([`sequences.ts`](apps/pipeline/src/core/sequences.ts)). Every action
  starts with a webhook. A message that is due later is scheduled in the CRM by the webhook that
  makes it due, with its exact send time (`sequence.start`), and a later webhook cancels what no
  longer applies (`sequence.cancel`): a reschedule, a cancellation, a payment.
- **Every inbound webhook is verified and idempotent.** Signatures are checked against the raw
  bytes before parsing (HMAC for the outreach platform and onboarding; Stripe's and Calendly's
  timestamped `t=…,v1=…` scheme). Each event id is recorded, so provider retries are no-ops.
- **Nothing is sent twice.** Each email and text is recorded per lead and template before it goes out.
- **The AI fills schemas, nothing more.** [`schemas.ts`](apps/pipeline/src/ai/schemas.ts) is the
  contract. With `ANTHROPIC_API_KEY` set, the agents call Claude with structured output (JSON in
  the schema's shape) and validate the result with zod. Without a key, or if a call fails, a deterministic stand-in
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
  src/core/         lead store, stages, the one function that changes a stage, sequence timing
  src/webhooks/     outreach platform, Calendly, Stripe, onboarding (inbound)
  src/connectors/   CRM, outreach platform, SMS (outbound, signed)
  src/ai/           schemas, agents, prompts, showcase stand-ins
  src/assistant/    pipeline assistant: metrics, insight rules, chat + review agent, routes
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
