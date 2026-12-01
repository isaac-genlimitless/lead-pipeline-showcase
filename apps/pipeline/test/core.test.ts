import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { fresh } from "./helpers";
import { leads, firstTime } from "../src/core/leads";
import { advance } from "../src/core/leadMachine";
import { outbox } from "../src/lib/outbound";
import { crm } from "../src/connectors/crm";
import { sendSms } from "../src/connectors/sms";
import { verifyTimestamped, signTimestamped } from "../src/lib/sign";

beforeEach(() => fresh());

test("stages only move forward and every change is mirrored to the CRM", async () => {
  const lead = leads.upsertByHandle("instagram", "@a", "conv_1");
  assert.equal(lead.stage, "OUTREACH_SENT");
  assert.equal((await advance(lead.id, "REPLIED")).changed, true);
  assert.equal((await advance(lead.id, "CALL_DONE")).changed, false, "can't skip ahead");
  assert.equal((await advance(lead.id, "OUTREACH_SENT")).changed, false, "can't go back");
  const stages = outbox("crm").filter((o) => o.event === "pipeline.stage").map((o) => o.data.stage);
  assert.deepEqual(stages, ["REPLIED"]);
});

test("the same handle maps to the same lead", () => {
  const a = leads.upsertByHandle("linkedin", "dana", "c1");
  const b = leads.upsertByHandle("linkedin", "dana", "c1");
  assert.equal(a.id, b.id);
});

test("events are idempotent", () => {
  assert.equal(firstTime("aop", "evt_1"), true);
  assert.equal(firstTime("aop", "evt_1"), false);
});

test("emails and texts are never sent twice, and STOP is respected", async () => {
  const lead = leads.update(leads.upsertByHandle("instagram", "@b", "c2").id, { email: "b@x.co", phone: "+15125550100" })!;
  assert.equal(await crm.sendEmail(lead, "booking-confirmed"), true);
  assert.equal(await crm.sendEmail(lead, "booking-confirmed"), false);
  const opted = leads.update(lead.id, { sms_opt_out: true })!;
  assert.equal(await sendSms(opted, "welcome"), false);
  assert.equal(outbox("sms").length, 0);
});

test("timestamped signatures verify and expire", () => {
  const body = '{"x":1}', t = Math.floor(Date.now() / 1000);
  const h = signTimestamped(body, "k", t);
  assert.equal(verifyTimestamped(body, h, "k"), true);
  assert.equal(verifyTimestamped(body + " ", h, "k"), false);
  assert.equal(verifyTimestamped(body, h, "k", 300, t + 301), false);
});
