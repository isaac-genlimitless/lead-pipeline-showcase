import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { fixture, fresh, postWebhook } from "./helpers";
import { app } from "../src/server";
import { ai, resetAi, type IntakeProfile, type Turn } from "../src/ai";
import { leads } from "../src/core/leads";
import { advance } from "../src/core/leadMachine";
import { outbox } from "../src/lib/outbound";
import { onboardingToken } from "../src/lib/tokens";
import { getDb } from "../src/db";
import { completeOnboarding } from "../src/onboarding/complete";
import { QUESTIONS } from "../src/onboarding/questions";

const PROFILE: IntakeProfile = {
  business_name: "Coastal Fit Studio",
  niche: "Small-group fitness training",
  offer: "8-week starter program",
  ideal_customer: "Busy parents aged 30 to 45",
  monthly_lead_goal: 40,
  brand_tone: "friendly",
  must_avoid: ["no pain no gain", "before/after photos"],
};

let received: Turn[][] = [];

beforeEach(() => {
  fresh();
  received = [];
  ai.extractIntake = async (transcript) => { received.push(transcript); return PROFILE; };
});
afterEach(() => resetAi());

async function makeLead(upTo: "REPLIED" | "CUSTOMER" = "CUSTOMER") {
  const lead = leads.upsertByHandle("instagram", "@coastalfit", "conv_1");
  leads.update(lead.id, { first_name: "Dana", email: "dana@coastalfit.example" });
  await advance(lead.id, "REPLIED");
  if (upTo === "CUSTOMER") {
    await advance(lead.id, "CONTACT_CAPTURED");
    await advance(lead.id, "CUSTOMER");
  }
  return leads.findById(lead.id)!;
}

const webhookBody = (leadId: string, over: object = {}) =>
  ({ ...JSON.parse(fixture("onboarding-complete.json").replace("{{lead_id}}", leadId)), ...over });

const jobs = () => getDb().prepare("SELECT * FROM provision_jobs").all() as { id: string; lead_id: string; status: string }[];

test("signed webhook onboards the customer and hands off to the builder", async () => {
  const lead = await makeLead();
  const res = await postWebhook("onboarding", webhookBody(lead.id));
  assert.equal(res.status, 200);
  const body = await res.json() as { ok: boolean; next: string };
  assert.equal(body.ok, true);

  const after = leads.findById(lead.id)!;
  assert.equal(after.stage, "ONBOARDED");
  assert.deepEqual(after.business, PROFILE);
  assert.equal(received[0].length, 14, "the whole transcript reaches the extractor");

  const contact = outbox("crm").filter((o) => o.event === "contact.upsert").at(-1);
  assert.equal(contact.data.business_name, "Coastal Fit Studio");
  assert.equal(contact.data.brand_tone, "friendly");
  assert.equal(contact.data.ideal_customer, PROFILE.ideal_customer);

  const [job] = jobs();
  assert.equal(job.lead_id, lead.id);
  assert.equal(job.status, "queued");
  assert.equal(body.next, `/welcome/${job.id}`);
});

test("a bad or missing signature is rejected", async () => {
  const lead = await makeLead();
  assert.equal((await postWebhook("onboarding", webhookBody(lead.id), false)).status, 401);
  assert.equal(jobs().length, 0);
  assert.equal(leads.findById(lead.id)!.stage, "CUSTOMER");
});

test("a malformed body is a 400", async () => {
  const lead = await makeLead();
  assert.equal((await postWebhook("onboarding", webhookBody(lead.id, { transcript: [] }))).status, 400);
  assert.equal((await postWebhook("onboarding", "not json")).status, 400);
});

test("a retried event does not create a second job", async () => {
  const lead = await makeLead();
  const body = webhookBody(lead.id);
  assert.equal((await postWebhook("onboarding", body)).status, 200);
  const again = await postWebhook("onboarding", body);
  assert.equal(again.status, 200);
  assert.equal(jobs().length, 1);
  assert.equal(received.length, 1);
});

test("a new event for an onboarded customer returns the existing job", async () => {
  const lead = await makeLead();
  const first = await completeOnboarding(lead.id, webhookBody(lead.id).transcript);
  const res = await postWebhook("onboarding", webhookBody(lead.id, { event_id: "evt_other" }));
  assert.equal((await res.json() as { next: string }).next, first.nextUrl);
  assert.equal(jobs().length, 1);
});

test("someone who has not paid yet gets 409, and the provider's retry works once they have", async () => {
  const lead = await makeLead("REPLIED");
  const res = await postWebhook("onboarding", webhookBody(lead.id));
  assert.equal(res.status, 409);
  assert.equal(jobs().length, 0);

  await advance(lead.id, "CONTACT_CAPTURED");
  await advance(lead.id, "CUSTOMER");
  assert.equal((await postWebhook("onboarding", webhookBody(lead.id))).status, 200);
});

test("an unknown lead is a 404", async () => {
  assert.equal((await postWebhook("onboarding", webhookBody("lead_nope"))).status, 404);
});

test("the chat page rejects a bad token and shows the first question for a good one", async () => {
  const lead = await makeLead();
  assert.equal((await app.request("/onboard/lead_x.forged")).status, 404);
  assert.equal((await app.request(`/onboard/${lead.id}.forged`)).status, 404);

  const res = await app.request(`/onboard/${onboardingToken(lead.id)}`);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.match(html, /^<!DOCTYPE html>/);
  assert.ok(html.includes(QUESTIONS[0]));
  assert.ok(html.includes("Hi Dana"));
  assert.ok(html.includes("Question 1 of 7"));
});

test("the chat page waits for payment", async () => {
  const lead = await makeLead("REPLIED");
  assert.equal((await app.request(`/onboard/${onboardingToken(lead.id)}`)).status, 409);
});

test("the browser path completes onboarding with just the token", async () => {
  const lead = await makeLead();
  const token = onboardingToken(lead.id);
  const post = (t: string, body: unknown) =>
    app.request(`/onboard/${t}/complete`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  const transcript = webhookBody(lead.id).transcript;
  assert.equal((await post(`${lead.id}.forged`, { transcript })).status, 404);
  assert.equal((await post(token, { transcript: [] })).status, 400);

  const res = await post(token, { transcript });
  assert.equal(res.status, 200);
  const { next } = await res.json() as { next: string };
  assert.equal(leads.findById(lead.id)!.stage, "ONBOARDED");
  assert.equal(next, `/welcome/${jobs()[0].id}`);

  // Opening the chat link again sends them to the same welcome page.
  const again = await app.request(`/onboard/${token}`);
  assert.equal(again.status, 302);
  assert.equal(again.headers.get("location"), next);
});

test("the browser and the webhook finishing together queue one build", async () => {
  const lead = await makeLead();
  const transcript = webhookBody(lead.id).transcript;
  const [a, b] = await Promise.all([completeOnboarding(lead.id, transcript), completeOnboarding(lead.id, transcript)]);
  assert.equal(a.jobId, b.jobId);
  assert.equal(jobs().length, 1);
});

test("the welcome page shows the captured business and the redacted note", async () => {
  const lead = await makeLead();
  const { next } = await (await postWebhook("onboarding", webhookBody(lead.id))).json() as { next: string };

  const res = await app.request(next);
  assert.equal(res.status, 200);
  const html = await res.text();
  assert.ok(html.includes("all set, Dana."));
  assert.ok(html.includes("Coastal Fit Studio"));
  assert.ok(html.includes("8-week starter program"));
  assert.ok(html.includes("Account builder internals are redacted in this showcase"));

  assert.equal((await app.request("/welcome/job_nope")).status, 404);
});

test("customer-supplied text is escaped on the welcome page", async () => {
  ai.extractIntake = async () => ({ ...PROFILE, business_name: "<script>alert(1)</script>" });
  const lead = await makeLead();
  const html = await (await app.request((await completeOnboarding(lead.id, webhookBody(lead.id).transcript)).nextUrl)).text();
  assert.ok(!html.includes("<script>alert(1)"));
  assert.ok(html.includes("&lt;script&gt;alert(1)"));
});
