// Timed messages are scheduled by the trigger that makes them due, never by a poller:
// a booking hands the CRM its reminders and follow-ups, a reschedule or cancellation cancels
// them, and a payment cancels everything left and starts onboarding.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fresh, fixture, postWebhook } from "./helpers";
import { env } from "../src/config";
import { advance } from "../src/core/leadMachine";
import { leads } from "../src/core/leads";
import { callReminders, onboarding, postCall } from "../src/core/sequences";
import { DAY, HOUR, MINUTE, setClock } from "../src/lib/clock";
import { outbox } from "../src/lib/outbound";

beforeEach(() => fresh("2026-12-01T15:00:00Z"));

const CALL = "2026-12-03T17:00:00Z"; // the start_time in the Calendly fixture
const NEW_URI = "https://api.calendly.com/scheduled_events/NEW/invitees/NEW";

const withLead = (name: string, id: string, patch: (o: any) => void = () => {}) => {
  const o = JSON.parse(fixture(name).replaceAll("{{lead_id}}", id));
  patch(o);
  return o;
};
const crmOut = (event: string) => outbox("crm").filter((o) => o.event === event);
const starts = (sequence?: string) => crmOut("sequence.start").filter((o) => !sequence || o.data.sequence === sequence);
const cancels = () => crmOut("sequence.cancel");
const emails = (t: string) => crmOut("email.send").filter((o) => o.data.template === t);
const steps = (o: any) => o.data.steps.map((s: any) => `${s.channel} ${s.template} @ ${s.send_at}`);
const iso = (ms: number) => new Date(ms).toISOString();

async function captured(extra: { phone?: string | null; sms_opt_out?: boolean } = {}) {
  const lead = leads.upsertByHandle("instagram", "@x", "conv_x");
  leads.update(lead.id, { email: "dana@coastalfit.co", phone: "+15125550142", first_name: "Dana", ...extra });
  await advance(lead.id, "REPLIED");
  await advance(lead.id, "CONTACT_CAPTURED");
  return lead.id;
}
const book = (id: string, patch?: (o: any) => void) => postWebhook("calendly", withLead("calendly-invitee-created.json", id, patch));
const cancel = (id: string, patch?: (o: any) => void) => postWebhook("calendly", withLead("calendly-invitee-canceled.json", id, patch));

test("nothing polls: the server starts no timer and there is no job module", () => {
  const main = readFileSync(new URL("../src/main.ts", import.meta.url), "utf8");
  assert.doesNotMatch(main, /setInterval|setTimeout|tick/);
  assert.equal(existsSync(new URL("../src/jobs", import.meta.url)), false);
});

test("a booking schedules the reminders and follow-ups in the CRM, with exact send times", async () => {
  const id = await captured();
  assert.equal((await book(id)).status, 200);

  const call = Date.parse(CALL);
  assert.equal(emails("booking-confirmed").length, 1, "the confirmation goes out immediately");
  const [reminders] = starts("call-reminders");
  assert.equal(reminders.data.external_id, id);
  assert.equal(reminders.data.vars.call_at, CALL);
  assert.deepEqual(steps(reminders), [
    `email reminder-24h @ ${iso(call - DAY)}`,
    `email reminder-1h @ ${iso(call - HOUR)}`,
    `sms reminder-1h @ ${iso(call - HOUR)}`,
  ]);
  const [followUps] = starts("post-call");
  assert.deepEqual(steps(followUps), [1, 2, 3, 4].map((n) => `email post-call-day-${n} @ ${iso(call + 45 * MINUTE + (n - 1) * DAY)}`));
  assert.equal(leads.findById(id)!.stage, "CALL_BOOKED", "the stage only changes on a trigger");
});

test("a repeated booking event schedules nothing twice", async () => {
  const id = await captured();
  await book(id);
  assert.deepEqual(await (await book(id)).json(), { ok: true, duplicate: true });
  assert.equal(starts().length, 2);
  assert.equal(emails("booking-confirmed").length, 1);
});

test("reminder rules: same-day bookings skip the 24h email, last-minute ones get the 1h straight away, no phone or STOP means no text", () => {
  const lead = { phone: "+15125550142", sms_opt_out: false } as any;
  const call = Date.parse(CALL);
  const names = (s: ReturnType<typeof callReminders>) => s.map((x) => `${x.channel} ${x.template}`);

  assert.deepEqual(names(callReminders(lead, CALL, new Date(call - 23 * HOUR))), ["email reminder-1h", "sms reminder-1h"]);
  const late = callReminders(lead, CALL, new Date(call - 20 * MINUTE));
  assert.equal(late[0].send_at, iso(call - 20 * MINUTE), "booked inside the hour: send now, not in the past");
  assert.deepEqual(names(callReminders({ ...lead, phone: null }, CALL, new Date(call - 3 * DAY))), ["email reminder-24h", "email reminder-1h"]);
  assert.deepEqual(names(callReminders({ ...lead, sms_opt_out: true }, CALL, new Date(call - 3 * DAY))), ["email reminder-24h", "email reminder-1h"]);
  assert.equal(postCall(CALL).length, 4);
  assert.deepEqual(onboarding(new Date(call)), [{ channel: "email", template: "welcome-check-in", send_at: iso(call + 2 * DAY) }]);
});

test("a cancellation cancels that call's sequences and sends the rebook link", async () => {
  const id = await captured();
  await book(id);
  await cancel(id);
  const [c] = cancels();
  assert.deepEqual(c.data.sequences, ["call-reminders", "post-call"]);
  assert.deepEqual(c.data.channels, ["email", "sms"]);
  assert.equal(c.data.reason, "canceled");
  assert.equal(emails("rebook-link").length, 1);
  assert.equal(leads.findById(id)!.call_at, null);
});

test("a reschedule (cancel first) cancels the old schedule and starts one for the new time", async () => {
  const id = await captured();
  await book(id);
  await cancel(id, (o) => { o.payload.rescheduled = true; });
  await book(id, (o) => { o.payload.uri = NEW_URI; o.payload.scheduled_event.start_time = "2026-12-08T17:00:00Z"; });

  assert.equal(cancels().length, 1);
  assert.equal(cancels()[0].data.reason, "rescheduled");
  assert.equal(emails("rebook-link").length, 0, "a reschedule is not a cancellation");
  const [, second] = starts("call-reminders");
  assert.equal(second.data.vars.call_at, "2026-12-08T17:00:00Z");
  assert.equal(second.data.steps.at(-1).send_at, iso(Date.parse("2026-12-08T17:00:00Z") - HOUR));
  assert.equal(emails("booking-confirmed").length, 2, "the new time gets its own confirmation");
});

test("a reschedule (new booking first) cancels the old schedule once; the late cancel is ignored", async () => {
  const id = await captured();
  await book(id);
  await book(id, (o) => { o.payload.uri = NEW_URI; o.payload.scheduled_event.start_time = "2026-12-08T17:00:00Z"; });
  await cancel(id, (o) => { o.payload.rescheduled = true; });

  assert.equal(cancels().length, 1);
  assert.deepEqual(cancels()[0].data.sequences, ["call-reminders", "post-call"]);
  assert.equal(starts("call-reminders").length, 2);
  assert.equal(leads.findById(id)!.call_uri, NEW_URI);
  assert.equal(leads.findById(id)!.call_at, "2026-12-08T17:00:00Z");
});

test("a payment cancels everything still queued and starts onboarding with the check-in", async () => {
  const id = await captured();
  await book(id);
  setClock("2026-12-05T14:20:00Z");
  await postWebhook("stripe", withLead("stripe-checkout-completed.json", id));

  const events = outbox("crm").map((o) => o.event + (o.data.sequence ? ` ${o.data.sequence}` : ""));
  const cancelAt = events.indexOf("sequence.cancel"), onboardAt = events.indexOf("sequence.start onboarding");
  assert.ok(cancelAt > events.indexOf("sequence.start post-call") && onboardAt > cancelAt, events.join(", "));
  assert.equal(cancels()[0].data.sequences, "all");
  assert.deepEqual(steps(starts("onboarding")[0]), [`email welcome-check-in @ ${iso(Date.parse("2026-12-05T14:20:00Z") + 2 * DAY)}`]);
});

test("a booking after paying schedules nothing", async () => {
  const id = await captured();
  await advance(id, "CUSTOMER");
  await book(id);
  assert.equal(starts().length, 0);
});

test("asking to stop cancels any texts the CRM has queued", async () => {
  const { ai, resetAi } = await import("../src/ai");
  const id = await captured();
  await book(id);
  ai.draftReply = async () => ({ message: "Understood, we won't message you again.", intent: "unsubscribe", handoff_to_human: false });
  try {
    await postWebhook("aop", withLead("aop-reply-interested.json", id, (o) => { o.handle = "@x"; o.conversation_id = "conv_x"; o.event_id = "stop_1"; }));
  } finally {
    resetAi();
  }
  const smsCancel = cancels().find((c) => c.data.reason === "opted out");
  assert.deepEqual(smsCancel?.data.channels, ["sms"]);
  assert.equal(leads.findById(id)!.sms_opt_out, true);
});

test("if the CRM rejects a sequence, the booking webhook fails and Calendly's retry finishes it", async () => {
  const id = await captured();
  const body = withLead("calendly-invitee-created.json", id);
  const realFetch = globalThis.fetch, saved = { ...env };
  let down = true;
  globalThis.fetch = (async (_u: string, init: RequestInit) => {
    const sent = JSON.parse(String(init.body));
    return new Response(null, { status: down && sent.data?.sequence === "post-call" ? 503 : 200 });
  }) as typeof fetch;
  Object.assign(env, { MODE: "live", CRM_WEBHOOK_URL: "http://crm.test/hook" });
  try {
    assert.equal((await postWebhook("calendly", body)).status, 500);
    down = false;
    assert.equal((await postWebhook("calendly", body)).status, 200);
  } finally {
    globalThis.fetch = realFetch;
    Object.assign(env, saved);
  }
  assert.equal(starts("call-reminders").length, 1, "the accepted one is not sent again");
  assert.equal(starts("post-call").length, 2, "rejected, then accepted");
  assert.equal(emails("booking-confirmed").length, 1);
});
