// End to end: one lead from cold DM to onboarded account, through every webhook.
import { test } from "node:test";
import assert from "node:assert/strict";
import { runStory } from "../scripts/story";
import { outbox } from "../src/lib/outbound";
import { getDb } from "../src/db";

test("a lead goes from cold DM to onboarded, and sales emails stop at purchase", async () => {
  const lead = await runStory();

  assert.equal(lead.stage, "ONBOARDED");
  assert.equal(lead.email, "dana@coastalfit.co");
  assert.equal(lead.phone, "+15125550142");
  assert.deepEqual(lead.stage_history.map((h) => h.stage), [
    "OUTREACH_SENT", "REPLIED", "CONTACT_CAPTURED", "CALL_BOOKED", "CALL_DONE", "CUSTOMER", "ONBOARDED",
  ]);

  const emails = outbox("crm").filter((o) => o.event === "email.send").map((o) => o.data.template);
  assert.deepEqual(emails, [
    "booking-confirmed", "reminder-24h", "reminder-1h", "post-call-day-1", "post-call-day-2",
    "welcome-start-onboarding", "welcome-check-in",
  ]);
  assert.ok(!emails.includes("post-call-day-3"), "no sales email after purchase");

  assert.deepEqual(outbox("sms").map((o) => o.template), ["reminder-1h", "welcome"]);

  const dms = outbox("aop").map((o) => o.text as string);
  assert.ok(dms.some((t) => t.includes("calendly.com")), "booking link went out over the AOP");

  const contact = outbox("crm").find((o) => o.event === "contact.upsert" && o.data.business_name);
  assert.equal(contact?.data.business_name, "Coastal Fit Studio");

  const job = getDb().prepare("SELECT status FROM provision_jobs WHERE lead_id = ?").get(lead.id) as { status: string };
  assert.equal(job.status, "queued");
});
