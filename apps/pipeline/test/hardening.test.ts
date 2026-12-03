// Edge cases found by trying to break the pipeline: reschedules, retries, opt-outs, hostile input.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fresh, fixture, postWebhook } from "./helpers";
import { assertLiveSecrets, env } from "../src/config";
import { app } from "../src/server";
import { resetAi } from "../src/ai";
import { advance } from "../src/core/leadMachine";
import { leads } from "../src/core/leads";
import { outbox } from "../src/lib/outbound";
import { tick } from "../src/jobs/sequences";
import { hmac } from "../src/lib/sign";
import { DAY, HOUR, setClock } from "../src/lib/clock";
import { getDb } from "../src/db";

beforeEach(() => fresh("2026-12-01T15:00:00Z"));
afterEach(() => { resetAi(); env.MODE = "showcase"; });

const withLead = (name: string, id: string, patch: (o: any) => void = () => {}) => {
  const o = JSON.parse(fixture(name).replaceAll("{{lead_id}}", id));
  patch(o);
  return o;
};
const emails = (t?: string) => outbox("crm").filter((o) => o.event === "email.send" && (!t || o.data.template === t));

async function captured() {
  const lead = leads.upsertByHandle("instagram", "@x", "conv_x");
  leads.update(lead.id, { email: "dana@coastalfit.co", phone: "+15125550142", first_name: "Dana" });
  await advance(lead.id, "REPLIED");
  await advance(lead.id, "CONTACT_CAPTURED");
  return lead.id;
}

test("a cancelled call gets no reminders and is never marked done", async () => {
  const id = await captured();
  await postWebhook("calendly", withLead("calendly-invitee-created.json", id));
  await postWebhook("calendly", withLead("calendly-invitee-canceled.json", id));
  setClock(new Date(Date.parse("2026-12-03T17:00:00Z") - HOUR)); await tick();
  setClock(new Date(Date.parse("2026-12-03T17:00:00Z") + HOUR)); await tick();
  assert.equal(emails("reminder-1h").length, 0, "reminder for a cancelled call");
  assert.notEqual(leads.findById(id)!.stage, "CALL_DONE", "cancelled call marked done");
  assert.equal(emails("post-call-day-1").length, 0, "post-call follow-up for a call that never happened");
});

test("a rescheduled call moves the reminders to the new time", async () => {
  const id = await captured();
  await postWebhook("calendly", withLead("calendly-invitee-created.json", id));
  await postWebhook("calendly", withLead("calendly-invitee-canceled.json", id));
  await postWebhook("calendly", withLead("calendly-invitee-created.json", id, (o) => {
    o.payload.uri = "https://api.calendly.com/scheduled_events/NEW/invitees/NEW";
    o.payload.scheduled_event.start_time = "2026-12-08T17:00:00Z";
  }));
  assert.equal(leads.findById(id)!.call_at, "2026-12-08T17:00:00Z");
  setClock(new Date(Date.parse("2026-12-08T17:00:00Z") - HOUR)); await tick();
  assert.equal(emails("reminder-1h").length, 1);
});

test("a cancellation after paying does not send a rebook link", async () => {
  const id = await captured();
  await postWebhook("calendly", withLead("calendly-invitee-created.json", id));
  await advance(id, "CUSTOMER");
  await postWebhook("calendly", withLead("calendly-invitee-canceled.json", id));
  assert.equal(emails("rebook-link").length, 0);
});

test("an onboarding event that fails can be retried", async () => {
  const id = await captured();
  await advance(id, "CUSTOMER");
  const body = { event_id: "ob_1", lead_id: id, completed_at: "x", transcript: [{ role: "bot", text: "Hi!" }, { role: "customer", text: "hello" }] };
  const r1 = await postWebhook("onboarding", body);
  assert.ok(r1.status >= 400, `first attempt status ${r1.status}`);
  const r2 = await postWebhook("onboarding", body);
  const j2 = await r2.json().catch(() => ({}));
  assert.notEqual(j2.duplicate, true, "retry swallowed as a duplicate");
});

test("an external transcript missing a field is a 4xx, not a 500", async () => {
  const id = await captured();
  await advance(id, "CUSTOMER");
  const body = { event_id: "ob_2", lead_id: id, completed_at: "x", transcript: [{ role: "bot", text: "What is your business name?" }, { role: "customer", text: "Acme" }] };
  const r = await postWebhook("onboarding", body);
  assert.ok(r.status >= 400 && r.status < 500, `status ${r.status}`);
});

test("an unsubscribe in the DMs stops texts", async () => {
  const lead = leads.upsertByHandle("instagram", "@y", "conv_y");
  leads.update(lead.id, { phone: "+15125550142" });
  await postWebhook("aop", { event_id: "e1", type: "message.received", platform: "instagram", handle: "@y", conversation_id: "conv_y", text: "please stop messaging me", received_at: "x" });
  assert.equal(leads.findById(lead.id)!.sms_opt_out, true);
});

test("Stripe signature with two v1 entries (secret rotation) verifies", async () => {
  const id = await captured();
  const raw = JSON.stringify(withLead("stripe-checkout-completed.json", id));
  const t = Math.floor(Date.now() / 1000);
  const good = hmac(`${t}.${raw}`, env.STRIPE_WEBHOOK_SECRET);
  const res = await app.request("/webhooks/stripe", { method: "POST", headers: { "stripe-signature": `t=${t},v1=${good},v1=${"0".repeat(64)}` }, body: raw });
  assert.equal(res.status, 200);
});

test("live mode does not publish lead PII on /events", async () => {
  env.MODE = "live";
  const res = await app.request("/events/recent");
  assert.notEqual(res.status, 200);
});

test("a huge body is refused before it is read into memory", async () => {
  const raw = "x".repeat(5_000_000);
  const res = await app.request("/webhooks/aop", { method: "POST", headers: { "x-aop-signature": hmac(raw, env.AOP_SECRET) }, body: raw });
  assert.equal(res.status, 413);
});

test("an email the CRM rejected is retried by the next tick", async () => {
  env.MODE = "live";
  env.CRM_WEBHOOK_URL = "http://127.0.0.1:9/unreachable";
  const id = await captured();
  const call = new Date(Date.parse("2026-12-01T15:00:00Z") + 3 * DAY).toISOString();
  await advance(id, "CALL_BOOKED", { call_at: call });
  setClock(new Date(Date.parse(call) - HOUR));
  await tick();
  const rows = getDb().prepare("SELECT template FROM sends WHERE lead_id = ? AND channel = 'email'").all(id);
  env.CRM_WEBHOOK_URL = "";
  assert.equal(rows.length, 0, `marked sent despite failure: ${JSON.stringify(rows)}`);
});

test("a blank Calendly name does not store an empty first name", async () => {
  const lead = leads.upsertByHandle("instagram", "@z", "conv_z");
  leads.update(lead.id, { email: "z@z.co" });
  await advance(lead.id, "REPLIED");
  await postWebhook("calendly", withLead("calendly-invitee-created.json", lead.id, (o) => { o.payload.name = "   "; o.payload.email = "z@z.co"; }));
  assert.notEqual(leads.findById(lead.id)!.first_name, "");
});

test("a paying customer who DMs is not pitched the booking link", async () => {
  const id = await captured();
  await advance(id, "CUSTOMER");
  await postWebhook("aop", { event_id: "e2", type: "message.received", platform: "instagram", handle: "@x", conversation_id: "conv_x", text: "yes sounds good, email me at dana@coastalfit.co", received_at: "x" });
  const dms = outbox("aop").map((o) => o.text as string);
  assert.ok(!dms.some((t) => t.includes("utm_content")), `sent: ${dms.join(" | ")}`);
});

test("a reschedule whose new booking arrives before the old cancellation keeps the new call", async () => {
  const id = await captured();
  await postWebhook("calendly", withLead("calendly-invitee-created.json", id));
  await postWebhook("calendly", withLead("calendly-invitee-created.json", id, (o) => {
    o.payload.uri = "https://api.calendly.com/scheduled_events/NEW/invitees/NEW";
    o.payload.scheduled_event.start_time = "2026-12-08T17:00:00Z";
  }));
  await postWebhook("calendly", withLead("calendly-invitee-canceled.json", id, (o) => { o.payload.rescheduled = true; }));
  const lead = leads.findById(id)!;
  assert.equal(lead.call_at, "2026-12-08T17:00:00Z");
  assert.equal(emails("booking-confirmed").length, 2, "each booking is confirmed");
  assert.equal(emails("rebook-link").length, 0, "a reschedule is not a cancellation");
});

test("live mode refuses to start on the built-in dev secrets", () => {
  env.MODE = "live";
  assert.throws(() => assertLiveSecrets({}), /STRIPE_WEBHOOK_SECRET/);
  const all = { OUTBOUND_SIGNING_SECRET: "a", AOP_SECRET: "b", CALENDLY_SIGNING_KEY: "c", STRIPE_WEBHOOK_SECRET: "d", ONBOARDING_SECRET: "e" };
  assert.doesNotThrow(() => assertLiveSecrets(all));
  env.MODE = "showcase";
  assert.doesNotThrow(() => assertLiveSecrets({}));
});

test("a Stripe header with no timestamp or a forged v1 is rejected", async () => {
  const raw = fixture("stripe-checkout-completed.json");
  for (const h of ["v1=abc", "t=,v1=abc", `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}`, "t=1.5,v1=x", "garbage"]) {
    const res = await app.request("/webhooks/stripe", { method: "POST", headers: { "stripe-signature": h }, body: raw });
    assert.equal(res.status, 401, h);
  }
});

test("an unpaid checkout (ACH and other delayed methods) waits for async_payment_succeeded", async () => {
  const id = await captured();
  const pending = withLead("stripe-checkout-completed.json", id, (o) => { o.data.object.payment_status = "unpaid"; });
  const res = await postWebhook("stripe", pending);
  assert.deepEqual(await res.json(), { ok: true, pending: true });
  assert.equal(leads.findById(id)!.stage, "CONTACT_CAPTURED");
  assert.equal(emails("welcome-start-onboarding").length, 0);

  await postWebhook("stripe", withLead("stripe-checkout-completed.json", id, (o) => {
    o.id = "evt_async_ok"; o.type = "checkout.session.async_payment_succeeded";
  }));
  assert.equal(leads.findById(id)!.stage, "CUSTOMER");
  assert.equal(emails("welcome-start-onboarding").length, 1);
});

test("a failed delayed payment changes nothing", async () => {
  const id = await captured();
  await postWebhook("stripe", withLead("stripe-checkout-completed.json", id, (o) => {
    o.type = "checkout.session.async_payment_failed"; o.data.object.payment_status = "unpaid";
  }));
  assert.equal(leads.findById(id)!.stage, "CONTACT_CAPTURED");
});

test("a booking with a call time that isn't a date is rejected, not stored", async () => {
  const id = await captured();
  const res = await postWebhook("calendly", withLead("calendly-invitee-created.json", id, (o) => {
    o.payload.scheduled_event.start_time = "not-a-date";
  }));
  assert.equal(res.status, 400);
  assert.equal(leads.findById(id)!.stage, "CONTACT_CAPTURED");
  // Calendly's own format, with microseconds, still parses.
  const ok = await postWebhook("calendly", withLead("calendly-invitee-created.json", id, (o) => {
    o.payload.scheduled_event.start_time = "2026-12-03T17:00:00.000000Z";
  }));
  assert.equal(ok.status, 200);
});

test("a reschedule to a time less than 24h away gets no 24h reminder", async () => {
  const id = await captured();
  await postWebhook("calendly", withLead("calendly-invitee-created.json", id, (o) => {
    o.payload.scheduled_event.start_time = "2026-12-05T15:00:00Z";
  }));
  setClock("2026-12-04T20:00:00Z");
  await postWebhook("calendly", withLead("calendly-invitee-canceled.json", id, (o) => { o.payload.rescheduled = true; }));
  await postWebhook("calendly", withLead("calendly-invitee-created.json", id, (o) => {
    o.payload.uri = "https://api.calendly.com/scheduled_events/NEW/invitees/NEW";
    o.payload.scheduled_event.start_time = "2026-12-05T10:00:00Z"; // 14h away
  }));
  await tick();
  assert.equal(emails("booking-confirmed").length, 2);
  assert.equal(emails("reminder-24h").length, 0);
  setClock("2026-12-05T09:10:00Z");
  await tick();
  assert.equal(emails("reminder-1h").length, 1);
});

test("a database saved before call_uri and call_booked_at existed gets them on open", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { resetDb } = await import("../src/db");
  const file = join(mkdtempSync(join(tmpdir(), "lp-")), "old.db");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE leads (id TEXT PRIMARY KEY, platform TEXT NOT NULL, handle TEXT NOT NULL, conversation_id TEXT,
    first_name TEXT, email TEXT, phone TEXT, stage TEXT NOT NULL, stage_history TEXT NOT NULL DEFAULT '[]', call_at TEXT,
    sms_opt_out INTEGER NOT NULL DEFAULT 0, business_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (platform, handle))`);
  old.close();
  const saved = env.DB_PATH;
  try {
    env.DB_PATH = file;
    const cols = (resetDb().prepare("PRAGMA table_info(leads)").all() as { name: string }[]).map((c) => c.name);
    assert.ok(cols.includes("call_uri") && cols.includes("call_booked_at"));
  } finally {
    env.DB_PATH = saved;
    resetDb();
  }
});

test("a second payment event for the same customer does not cancel or start again", async () => {
  const id = await captured();
  await postWebhook("stripe", withLead("stripe-checkout-completed.json", id));
  await postWebhook("stripe", withLead("stripe-checkout-completed.json", id, (o) => {
    o.id = "evt_second"; o.type = "checkout.session.async_payment_succeeded";
  }));
  const events = outbox("crm").map((o) => o.event);
  assert.equal(events.filter((e) => e === "sequence.cancel").length, 1);
  assert.equal(events.filter((e) => e === "sequence.start").length, 1);
  assert.equal(emails("welcome-start-onboarding").length, 1);
});

test("if the CRM rejects the cancel, nothing onboarding goes out and Stripe's retry finishes the job", async () => {
  const id = await captured();
  const body = withLead("stripe-checkout-completed.json", id);
  const realFetch = globalThis.fetch;
  let crmDown = true;
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const event = JSON.parse(String(init.body)).event;
    return new Response(null, { status: crmDown && event === "sequence.cancel" ? 503 : 200 });
  }) as typeof fetch;
  const saved = { ...env };
  env.MODE = "live";
  env.CRM_WEBHOOK_URL = "http://crm.test/hook";
  env.SMS_WEBHOOK_URL = "http://sms.test/hook";
  try {
    const first = await postWebhook("stripe", body);
    assert.equal(first.status, 500, "a failed cancel fails the webhook so Stripe retries");
    assert.equal(leads.findById(id)!.stage, "CUSTOMER");
    assert.equal(outbox("crm").filter((o) => o.event === "sequence.start").length, 0);
    assert.equal(emails("welcome-start-onboarding").length, 0);
    assert.equal(outbox("sms").length, 0);

    crmDown = false;
    const retry = await postWebhook("stripe", body);
    assert.equal(retry.status, 200);
    const events = outbox("crm").map((o) => o.event);
    assert.equal(events.filter((e) => e === "sequence.cancel").length, 2, "tried, then succeeded");
    assert.equal(events.filter((e) => e === "sequence.start").length, 1);
    assert.equal(emails("welcome-start-onboarding").length, 1);
    assert.equal(outbox("sms").length, 1);
  } finally {
    globalThis.fetch = realFetch;
    Object.assign(env, saved);
  }
});
