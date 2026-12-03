// Inbound webhook from Calendly: a prospect booked, cancelled or rescheduled the sales call.
// A booking schedules everything that call needs, right then: the confirmation goes out, and the
// CRM gets the reminder and follow-up sequences with their send times. A cancellation or
// reschedule cancels them. Calendly reports a reschedule as a cancellation of the old invitee
// plus a new booking, in either order, so each booking is tracked by its invitee uri (lead.call_uri).
import { Hono, type Context } from "hono";
import { z } from "zod";
import { env } from "../config";
import { crm, forgetSends } from "../connectors/crm";
import { advance } from "../core/leadMachine";
import { firstNameOf, leads, type Lead } from "../core/leads";
import { CALL_SEQUENCES, callReminders, postCall } from "../core/sequences";
import { now, nowIso } from "../lib/clock";
import { emit } from "../lib/events";
import { verifyTimestamped } from "../lib/sign";
import { once, readSigned } from "../lib/webhook";

// Calendly sends explicit nulls for empty tracking fields, hence nullish().
const Body = z.object({
  event: z.enum(["invitee.created", "invitee.canceled"]),
  created_at: z.string(),
  payload: z.object({
    uri: z.string().min(1),
    email: z.string().email(),
    name: z.string().nullish(),
    rescheduled: z.boolean().nullish(),
    scheduled_event: z.object({ start_time: z.iso.datetime({ offset: true }), name: z.string().nullish() }),
    tracking: z.object({ utm_content: z.string().nullish() }).nullish(),
  }),
});
type Event = z.infer<typeof Body>;

const verify = (raw: string, c: Context) =>
  verifyTimestamped(raw, c.req.header("calendly-webhook-signature"), env.CALENDLY_SIGNING_KEY);

/** Stop the reminders and follow-ups of one booking. Keyed by its uri, so it happens once. */
const cancelCall = (lead: Lead, uri: string, reason: string) =>
  crm.cancelSequences(lead, { sequences: CALL_SEQUENCES, reason, key: `cancel-call:${uri}` });

const app = new Hono();

app.post("/", async (c) => {
  const evt = await readSigned(c, verify, Body);
  if (evt instanceof Response) return evt;
  // Including the event name keeps a booking and its later cancellation distinct.
  return once(c, "calendly", `${evt.event}:${evt.payload.uri}`, () => handle(c, evt));
});

async function handle(c: Context, evt: Event) {
  const { event, payload } = evt;
  // The lead id we put in the booking link comes back as utm_content; email is the fallback.
  const utm = payload.tracking?.utm_content;
  const lead = (utm ? leads.findById(utm) : null) ?? leads.findByEmail(payload.email);
  if (!lead) {
    emit({ dir: "in", source: "calendly", summary: `Calendly ${event} for unknown lead ${payload.email}`, data: evt });
    return c.json({ ok: true, note: "no matching lead" });
  }
  emit({ dir: "in", source: "calendly", leadId: lead.id, summary: `Calendly ${event} ${payload.email}`, data: evt });

  if (event === "invitee.canceled") await canceled(lead, payload);
  else await created(lead, payload);
  return c.json({ ok: true });
}

async function created(lead: Lead, payload: Event["payload"]) {
  const rebooking = lead.stage === "CALL_BOOKED";
  // A booking that arrives after the purchase changes nothing, so it gets no confirmation.
  if (!rebooking && !(await advance(lead.id, "CALL_BOOKED")).changed) return;

  // A new booking replaces the old one. (The same uri again is Calendly retrying this booking.)
  if (rebooking && lead.call_uri !== payload.uri) {
    if (lead.call_uri) await cancelCall(lead, lead.call_uri, "rescheduled");
    forgetSends(lead.id, ["booking-confirmed"]);
  }
  forgetSends(lead.id, ["rebook-link"]); // a later cancellation should offer the link again

  const call_at = payload.scheduled_event.start_time;
  const updated = leads.update(lead.id, {
    call_at, call_uri: payload.uri, call_booked_at: nowIso(),
    first_name: lead.first_name ?? firstNameOf(payload.name),
    email: lead.email ?? payload.email,
  })!;
  await crm.sendEmail(updated, "booking-confirmed", { call_at });
  await crm.startSequence(updated, "call-reminders", callReminders(updated, call_at, now()), { call_at }, `start:call-reminders:${payload.uri}`);
  await crm.startSequence(updated, "post-call", postCall(call_at), { call_at }, `start:post-call:${payload.uri}`);
}

async function canceled(lead: Lead, payload: Event["payload"]) {
  // Only the booking we're tracking counts: a late cancel of a call that was already moved,
  // or a cancel after the purchase, changes nothing.
  const current = lead.stage === "CALL_BOOKED" && (!lead.call_uri || lead.call_uri === payload.uri);
  if (!current) {
    emit({ dir: "state", source: "calendly", leadId: lead.id, summary: "cancellation of a booking that is no longer current; ignored" });
    return;
  }
  await cancelCall(lead, payload.uri, payload.rescheduled ? "rescheduled" : "canceled");
  leads.update(lead.id, { call_at: null, call_uri: null, call_booked_at: null });
  forgetSends(lead.id, ["booking-confirmed"]);
  // A reschedule's new booking is on its way; only a real cancellation gets the rebook link.
  if (!payload.rescheduled) {
    await crm.sendEmail(lead, "rebook-link", { booking_url: `${env.CALENDLY_URL}?utm_content=${lead.id}` });
  }
}

export default app;
