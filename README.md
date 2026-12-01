# Lead Pipeline Showcase

A multi-agent sales pipeline that connects seven platforms: an automated social outreach
platform (Facebook, Instagram, LinkedIn), a CRM (GoHighLevel), email, SMS, Calendly,
Stripe, and an onboarding chatbot that hands off to an account builder.

Every connection is a webhook. AI agents read conversations and fill typed schemas;
the pipeline validates them and decides what happens next.

> Work in progress. Full README, architecture docs and the live showcase page are coming.

```
apps/pipeline   webhook server, connectors, AI schemas, lead stages, jobs
apps/showcase   interactive page showing every connection (GitHub Pages)
```
