import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fresh, fixture, postWebhook } from "./helpers";
import { env } from "../src/config";
import { ai, resetAi, type ReplyDraft } from "../src/ai";
import { advance } from "../src/core/leadMachine";
import { leads } from "../src/core/leads";
import { outbox } from "../src/lib/outbound";

beforeEach(() => fresh());
afterEach(() => resetAi());

const BOOKING = (id: string) => `${env.CALENDLY_URL}?utm_content=${id}`;
const withLead = (name: string, id: string) => fixture(name).replaceAll("{{lead_id}}", id);

/** Swap the AI for a fake draft and record what it was asked. */
function fakeDraft(draft: Partial<ReplyDraft> = {}) {
  const calls: { first_name?: string | null; booking_url: string }[] = [];
  ai.draftReply = async (_thread, ctx) => {
    calls.push(ctx);
    return { message: "Love that. What's the best email or number to reach you?", intent: "interested", handoff_to_human: false, ...draft };
  };
  return calls;
}

/** A lead created the way production creates one: the AOP confirms our opener went out. */
async function openedLead() {
  await postWebhook("aop", fixture("aop-opener-sent.json"));
  return leads.all()[0];
}

/** A lead that has given us their email, i.e. ready to book. */
async function capturedLead() {
  const lead = await openedLead();
  leads.update(lead.id, { email: "dana@coastalfit.co", phone: "+15125550142" });
  await advance(lead.id, "REPLIED");
  await advance(lead.id, "CONTACT_CAPTURED");
  return leads.findById(lead.id)!;
}

const emails = (template: string) =>
  outbox("crm").filter((o) => o.event === "email.send" && o.data.template === template);

test("every source rejects a bad signature with 401", async () => {
  for (const [source, file] of [["aop", "aop-opener-sent.json"], ["calendly", "calendly-invitee-created.json"], ["stripe", "stripe-checkout-completed.json"]] as const) {
    const res = await postWebhook(source, fixture(file), false);
    assert.equal(res.status, 401, source);
  }
  assert.equal(leads.all().length, 0);
});

test("every source rejects a signed body that is not valid with 400", async () => {
  for (const source of ["aop", "calendly", "stripe"] as const) {
    assert.equal((await postWebhook(source, "not json")).status, 400, `${source} non-JSON`);
    assert.equal((await postWebhook(source, {})).status, 400, `${source} empty object`);
  }
});

test("AOP: a confirmed opener creates the lead and sends nothing", async () => {
  fakeDraft();
  const lead = await openedLead();
  assert.equal(lead.handle, "@coastal.fit.studio");
  assert.equal(lead.stage, "OUTREACH_SENT");
  assert.equal(lead.first_name, "Dana");
  assert.equal(leads.thread(lead.id)[0].role, "setter");
  assert.equal(outbox("aop").length, 0);
});

test("AOP: a confirmed opener is logged in the CRM as our message", async () => {
  fakeDraft();
  const lead = await openedLead();
  const logged = outbox("crm").filter((o) => o.event === "conversation.log");
  assert.equal(logged.length, 1);
  assert.equal(logged[0].data.external_id, lead.id);
  assert.equal(logged[0].data.inbound, "");
  assert.equal(logged[0].data.outbound, leads.thread(lead.id)[0].text);
});

test("AOP: a reply advances the lead, answers through the AOP and logs to the CRM", async () => {
  const calls = fakeDraft();
  const lead = await openedLead();
  const res = await postWebhook("aop", fixture("aop-reply-interested.json"));
  assert.equal(res.status, 200);

  assert.equal(leads.findById(lead.id)!.stage, "REPLIED");
  assert.equal(calls[0].booking_url, BOOKING(lead.id));
  assert.equal(calls[0].first_name, "Dana");
  const sent = outbox("aop");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].conversation_id, "conv_ig_8841");
  assert.match(sent[0].text, /best email or number/);
  const logged = outbox("crm").filter((o) => o.event === "conversation.log" && o.data.inbound);
  assert.equal(logged.length, 1);
  assert.match(logged[0].data.inbound, /new sign-ups have been slow/);
  assert.deepEqual(leads.thread(lead.id).map((m) => m.role), ["setter", "prospect", "setter"]);
});

test("AOP: a duplicate event has no second side effect", async () => {
  fakeDraft();
  await openedLead();
  await postWebhook("aop", fixture("aop-reply-interested.json"));
  const res = await postWebhook("aop", fixture("aop-reply-interested.json"));
  assert.deepEqual(await res.json(), { ok: true, duplicate: true });
  assert.equal(outbox("aop").length, 1);
});

test("AOP: contact details are captured, saved to the CRM, and the booking link follows", async () => {
  const lead = await openedLead();
  fakeDraft();
  await postWebhook("aop", fixture("aop-reply-interested.json"));
  fakeDraft({ message: "Perfect, thanks Dana!", contact: { email: "dana@coastalfit.co", phone: "+15125550142" } });
  await postWebhook("aop", fixture("aop-reply-contact.json"));

  const saved = leads.findById(lead.id)!;
  assert.equal(saved.email, "dana@coastalfit.co");
  assert.equal(saved.phone, "+15125550142");
  assert.equal(saved.stage, "CONTACT_CAPTURED");
  const upserts = outbox("crm").filter((o) => o.event === "contact.upsert");
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].data.email, "dana@coastalfit.co");
  const texts = outbox("aop").map((o) => o.text);
  assert.equal(texts.length, 3);
  assert.ok(texts[2].includes(BOOKING(lead.id)));
});

test("AOP: no second message when the draft already contains the booking link", async () => {
  const lead = await openedLead();
  fakeDraft();
  await postWebhook("aop", fixture("aop-reply-interested.json"));
  fakeDraft({ message: `Great, book here: ${BOOKING(lead.id)}`, contact: { email: "dana@coastalfit.co" } });
  await postWebhook("aop", fixture("aop-reply-contact.json"));
  assert.equal(outbox("aop").length, 2);
  assert.equal(leads.findById(lead.id)!.stage, "CONTACT_CAPTURED");
});

test("AOP: an unsubscribe gets a polite close and no contact capture", async () => {
  const lead = await openedLead();
  fakeDraft({ message: "No problem, I won't message again.", intent: "unsubscribe", contact: { email: "dana@coastalfit.co" } });
  await postWebhook("aop", fixture("aop-reply-contact.json"));
  assert.equal(outbox("aop").length, 1);
  assert.equal(leads.findById(lead.id)!.email, null);
  assert.equal(leads.findById(lead.id)!.stage, "REPLIED");
});

test("AOP: a handoff sends nothing to the prospect and is logged for a human", async () => {
  const lead = await openedLead();
  fakeDraft({ handoff_to_human: true });
  await postWebhook("aop", fixture("aop-reply-interested.json"));
  assert.equal(outbox("aop").length, 0);
  const logged = outbox("crm").filter((o) => o.event === "conversation.log" && o.data.inbound);
  assert.equal(logged[0].data.outbound, "[handed off to a human]");
  assert.equal(leads.findById(lead.id)!.stage, "REPLIED");
});

test("AOP: unknown event types are acknowledged and ignored", async () => {
  const res = await postWebhook("aop", { ...JSON.parse(fixture("aop-opener-sent.json")), event_id: "x1", type: "conversation.closed" });
  assert.deepEqual(await res.json(), { ok: true, ignored: true });
  assert.equal(leads.all().length, 0);
});

test("Calendly: a booking sets call_at and sends the confirmation exactly once", async () => {
  const lead = await capturedLead();
  const body = withLead("calendly-invitee-created.json", lead.id);
  assert.equal((await postWebhook("calendly", body)).status, 200);

  const booked = leads.findById(lead.id)!;
  assert.equal(booked.stage, "CALL_BOOKED");
  assert.equal(booked.call_at, "2026-12-03T17:00:00Z");
  assert.equal(emails("booking-confirmed").length, 1);
  assert.equal(emails("booking-confirmed")[0].data.vars.call_at, "2026-12-03T17:00:00Z");

  const again = await postWebhook("calendly", body);
  assert.deepEqual(await again.json(), { ok: true, duplicate: true });
  assert.equal(emails("booking-confirmed").length, 1);
});

test("Calendly: falls back to the invitee email when utm_content matches no lead", async () => {
  const lead = await capturedLead();
  await postWebhook("calendly", withLead("calendly-invitee-created.json", "lead_unknown"));
  assert.equal(leads.findById(lead.id)!.stage, "CALL_BOOKED");
});

test("Calendly: a booking after the lead already paid gets no confirmation", async () => {
  const lead = await capturedLead();
  await advance(lead.id, "CUSTOMER");
  await postWebhook("calendly", withLead("calendly-invitee-created.json", lead.id));
  assert.equal(leads.findById(lead.id)!.stage, "CUSTOMER");
  assert.equal(emails("booking-confirmed").length, 0);
});

test("Calendly: a cancellation clears the call and sends the rebook link", async () => {
  const lead = await capturedLead();
  await postWebhook("calendly", withLead("calendly-invitee-created.json", lead.id));
  await postWebhook("calendly", withLead("calendly-invitee-canceled.json", lead.id));
  const [mail] = emails("rebook-link");
  assert.equal(mail.data.vars.booking_url, BOOKING(lead.id));
  assert.equal(leads.findById(lead.id)!.call_at, null);
});

test("Calendly: an unknown invitee is acknowledged with a note", async () => {
  const res = await postWebhook("calendly", fixture("calendly-invitee-created.json"));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).note, "no matching lead");
});

test("Stripe: a purchase makes the lead a customer, welcomes them by email and SMS", async () => {
  const lead = await capturedLead();
  assert.equal((await postWebhook("stripe", withLead("stripe-checkout-completed.json", lead.id))).status, 200);

  assert.equal(leads.findById(lead.id)!.stage, "CUSTOMER");
  const [mail] = emails("welcome-start-onboarding");
  assert.match(mail.data.vars.onboarding_url, new RegExp(`^${env.PUBLIC_URL}/onboard/${lead.id}\\.`));
  const texts = outbox("sms");
  assert.equal(texts.length, 1);
  assert.equal(texts[0].template, "welcome");
});

test("Stripe: a purchase tells the CRM to cancel every queued email and SMS, then starts onboarding", async () => {
  const lead = await capturedLead();
  await postWebhook("stripe", withLead("stripe-checkout-completed.json", lead.id));

  const events = outbox("crm").map((o) => o.event);
  const cancel = events.indexOf("sequence.cancel"), start = events.indexOf("sequence.start");
  assert.ok(cancel >= 0 && start > cancel, `cancel before start: ${events.join(", ")}`);
  assert.ok(start < events.indexOf("email.send"), "the welcome email goes out after the switch");
  const [c] = outbox("crm").filter((o) => o.event === "sequence.cancel");
  assert.deepEqual(c.data.channels, ["email", "sms"]);
  assert.equal(c.data.sequences, "all");
  assert.equal(c.data.external_id, lead.id);
  const [s] = outbox("crm").filter((o) => o.event === "sequence.start");
  assert.equal(s.data.sequence, "onboarding");
  assert.match(s.data.vars.onboarding_url, new RegExp(`/onboard/${lead.id}\\.`));
});

test("Stripe: checkout fills in contact details the DMs never captured", async () => {
  const lead = await openedLead();
  await advance(lead.id, "REPLIED");
  await advance(lead.id, "CONTACT_CAPTURED");
  await postWebhook("stripe", withLead("stripe-checkout-completed.json", lead.id));
  const saved = leads.findById(lead.id)!;
  assert.equal(saved.email, "dana@coastalfit.co");
  assert.equal(saved.phone, "+15125550142");
});

test("Stripe: a repeated event sends nothing more", async () => {
  const lead = await capturedLead();
  const body = withLead("stripe-checkout-completed.json", lead.id);
  await postWebhook("stripe", body);
  const again = await postWebhook("stripe", body);
  assert.deepEqual(await again.json(), { ok: true, duplicate: true });
  assert.equal(emails("welcome-start-onboarding").length, 1);
  assert.equal(outbox("sms").length, 1);
});

test("Stripe: other event types are ignored", async () => {
  const lead = await capturedLead();
  const body = withLead("stripe-checkout-completed.json", lead.id).replace("checkout.session.completed", "charge.refunded");
  const res = await postWebhook("stripe", body);
  assert.deepEqual(await res.json(), { ok: true, ignored: true });
  assert.equal(leads.findById(lead.id)!.stage, "CONTACT_CAPTURED");
});

test("Stripe: a purchase from an unknown lead is acknowledged with a note", async () => {
  const res = await postWebhook("stripe", withLead("stripe-checkout-completed.json", "lead_nobody"));
  assert.equal(res.status, 200);
  assert.equal((await res.json()).note, "no matching lead");
  assert.equal(outbox().length, 0);
});
