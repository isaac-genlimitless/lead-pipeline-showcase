import { test, beforeEach, mock } from "node:test";
import assert from "node:assert/strict";
import { fresh } from "./helpers";
import { tick, SEQUENCES } from "../src/jobs/sequences";
import { leads } from "../src/core/leads";
import { advance } from "../src/core/leadMachine";
import { crm } from "../src/connectors/crm";
import { outbox } from "../src/lib/outbound";
import { recent } from "../src/lib/events";
import { DAY, HOUR, MINUTE, advanceClock, now, setClock } from "../src/lib/clock";

beforeEach(() => fresh());

const at = (ms: number) => setClock(new Date(ms));
const emails = () => outbox("crm").filter((o) => o.event === "email.send").map((o) => o.data.template as string);

/** A lead whose call is `callIn` ms from the (fixed) current time, booked right now. */
async function booked(handle: string, callIn: number, extra: { phone?: string; sms_opt_out?: boolean } = {}) {
  const lead = leads.upsertByHandle("instagram", handle, `conv_${handle}`);
  leads.update(lead.id, { email: `${handle}@x.co`, first_name: "Sam", ...extra });
  await advance(lead.id, "REPLIED");
  await advance(lead.id, "CONTACT_CAPTURED");
  const callAt = now().getTime() + callIn;
  await advance(lead.id, "CALL_BOOKED", { call_at: new Date(callAt).toISOString() });
  return { id: lead.id, callAt };
}

test("24h and 1h reminders go out at the right times, once each, and emit job events", async () => {
  const { id, callAt } = await booked("a", 3 * DAY);
  assert.deepEqual(await tick(), []);

  at(callAt - DAY - MINUTE);
  assert.deepEqual(await tick(), []);
  at(callAt - DAY);
  assert.deepEqual(await tick(), [`${id} email reminder-24h`]);
  assert.deepEqual(await tick(), [], "second tick in the same window does nothing");

  at(callAt - HOUR - MINUTE);
  assert.deepEqual(await tick(), []);
  at(callAt - HOUR);
  assert.deepEqual(await tick(), [`${id} email reminder-1h`]);
  assert.deepEqual(await tick(), []);

  assert.deepEqual(emails(), ["reminder-24h", "reminder-1h"]);
  const jobEvents = recent().filter((e) => e.dir === "job" && e.source === "jobs");
  assert.deepEqual(jobEvents.map((e) => e.summary), [`${id} email reminder-24h`, `${id} email reminder-1h`]);
});

test("the 1h text needs a phone and is skipped after STOP", async () => {
  const withPhone = await booked("p", 3 * DAY, { phone: "+15125550100" });
  await booked("nophone", 3 * DAY);
  await booked("stopped", 3 * DAY, { phone: "+15125550101", sms_opt_out: true });

  at(withPhone.callAt - HOUR);
  const actions = await tick();
  assert.ok(actions.includes(`${withPhone.id} sms reminder-1h`));
  assert.equal(actions.filter((a) => a.includes("sms")).length, 1);
  assert.equal(actions.filter((a) => a.endsWith("email reminder-1h")).length, 3, "everyone still gets the email");

  const texts = outbox("sms");
  assert.equal(texts.length, 1);
  assert.equal(texts[0].to, "+15125550100");

  await tick();
  assert.equal(outbox("sms").length, 1, "never texted twice");
});

test("a same-day booking skips the 24h reminder", async () => {
  const { callAt } = await booked("sameday", 23 * HOUR);
  assert.deepEqual(await tick(), [], "inside 24h of the call but booked too late for a day-before reminder");
  at(callAt - HOUR);
  await tick();
  assert.deepEqual(emails(), ["reminder-1h"]);
});

test("the call is marked done 45 minutes after it starts, and day 1 follows in the same tick", async () => {
  const { id, callAt } = await booked("done", 2 * HOUR);
  at(callAt + SEQUENCES.callDoneAfter - MINUTE);
  await tick();
  assert.equal(leads.findById(id)!.stage, "CALL_BOOKED");

  at(callAt + SEQUENCES.callDoneAfter);
  assert.deepEqual(await tick(), [`${id} stage CALL_DONE`, `${id} email post-call-day-1`]);
  assert.equal(leads.findById(id)!.stage, "CALL_DONE");
  assert.equal(outbox("crm").filter((o) => o.event === "pipeline.stage" && o.data.stage === "CALL_DONE").length, 1);
});

test("follow-ups go out one per day, days 1 to 4", async () => {
  const { id, callAt } = await booked("f", 2 * HOUR);
  const doneAt = callAt + SEQUENCES.callDoneAfter;
  at(doneAt);
  await tick();

  at(doneAt + 12 * HOUR);
  assert.deepEqual(await tick(), []);
  for (const n of [2, 3, 4]) {
    at(doneAt + (n - 1) * DAY);
    assert.deepEqual(await tick(), [`${id} email post-call-day-${n}`]);
  }
  at(doneAt + 10 * DAY);
  assert.deepEqual(await tick(), [], "sequence ends after day 4");
  assert.deepEqual(emails().filter((t) => t.startsWith("post-call")), ["post-call-day-1", "post-call-day-2", "post-call-day-3", "post-call-day-4"]);
});

test("after missed ticks only the latest due follow-up is sent", async () => {
  const { id, callAt } = await booked("missed", 2 * HOUR);
  at(callAt + SEQUENCES.callDoneAfter);
  await advance(id, "CALL_DONE"); // the tick that would have sent day 1 never ran

  advanceClock(2 * DAY + HOUR);
  assert.deepEqual(await tick(), [`${id} email post-call-day-3`]);
  advanceClock(30 * DAY);
  assert.deepEqual(await tick(), [`${id} email post-call-day-4`]);
  assert.deepEqual(emails(), ["post-call-day-3", "post-call-day-4"], "days 1 and 2 are skipped for good");
});

test("buying on day 2 stops the follow-ups; the check-in arrives 2 days after purchase", async () => {
  const { id, callAt } = await booked("buyer", 2 * HOUR);
  const doneAt = callAt + SEQUENCES.callDoneAfter;
  at(doneAt);
  await tick();
  at(doneAt + DAY);
  await tick();

  at(doneAt + DAY + 3 * HOUR);
  await advance(id, "CUSTOMER");
  const boughtAt = now().getTime();

  at(doneAt + 3 * DAY);
  assert.deepEqual(await tick(), [], "no day 3 for a paying customer");
  at(boughtAt + 2 * DAY - MINUTE);
  assert.deepEqual(await tick(), []);

  at(boughtAt + 2 * DAY);
  await advance(id, "ONBOARDED"); // onboarding finishing doesn't cancel the check-in
  assert.deepEqual(await tick(), [`${id} email welcome-check-in`]);
  assert.deepEqual(await tick(), []);
  assert.deepEqual(emails(), ["post-call-day-1", "post-call-day-2", "welcome-check-in"]);
});

test("a lead that pays before the call gets no reminders", async () => {
  const { id, callAt } = await booked("early", 36 * HOUR); // inside the 24h window, before the 2-day check-in
  await advance(id, "CUSTOMER");
  at(callAt - DAY);
  assert.deepEqual(await tick(), []);
  at(callAt - HOUR);
  assert.deepEqual(await tick(), []);
  assert.deepEqual(emails(), []);
});

test("one lead failing does not stop the others", async () => {
  const bad = await booked("bad", 3 * DAY);
  const good = await booked("good", 3 * DAY);
  const send = crm.sendEmail;
  mock.method(crm, "sendEmail", (lead: Parameters<typeof send>[0], template: string) => {
    if (lead.id === bad.id) throw new Error("CRM exploded");
    return send.call(crm, lead, template);
  });
  try {
    at(bad.callAt - DAY);
    assert.deepEqual(await tick(), [`${good.id} email reminder-24h`]);
  } finally {
    mock.restoreAll();
  }
  const failure = recent().find((e) => e.dir === "job" && e.leadId === bad.id);
  assert.match(failure!.summary, /failed.*CRM exploded/);
});

test("a tick with nothing due returns an empty list", async () => {
  assert.deepEqual(await tick(), [], "no leads at all");
  await booked("idle", 5 * DAY);
  assert.deepEqual(await tick(), []);
});
