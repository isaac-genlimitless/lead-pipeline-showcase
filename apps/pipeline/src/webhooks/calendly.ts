// Inbound webhook from Calendly: a prospect booked, cancelled or rescheduled the sales call.
// Calendly reports a reschedule as a cancellation of the old invitee plus a new booking,
// in either order, so each booking is tracked by its invitee uri (lead.call_uri).
import { Hono, type Context } from "hono";
import { z } from "zod";
import { env } from "../config";
import { crm, forgetSends } from "../connectors/crm";
import { advance } from "../core/leadMachine";
import { firstNameOf, leads, type Lead } from "../core/leads";
import { nowIso } from "../lib/clock";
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

/** Everything that belongs to one booking. Cleared on cancel so the next booking gets its own. */
const PER_BOOKING = ["booking-confirmed", "reminder-24h", "reminder-1h"] as const;

const verify = (raw: string, c: Context) =>
  verifyTimestamped(raw, c.req.header("calendly-webhook-signature"), env.CALENDLY_SIGNING_KEY);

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
  // A booking that arrives after the call or the purchase changes nothing, so it gets no confirmation.
  if (!rebooking && !(await advance(lead.id, "CALL_BOOKED")).changed) return;

  const call_at = payload.scheduled_event.start_time;
  if (rebooking) forgetSends(lead.id, PER_BOOKING);
  forgetSends(lead.id, ["rebook-link"]); // a later cancellation should offer the link again
  const updated = leads.update(lead.id, {
    call_at, call_uri: payload.uri, call_booked_at: nowIso(),
    first_name: lead.first_name ?? firstNameOf(payload.name),
    email: lead.email ?? payload.email,
  })!;
  await crm.sendEmail(updated, "booking-confirmed", { call_at });
}

async function canceled(lead: Lead, payload: Event["payload"]) {
  // Only the booking we're tracking counts: a late cancel of a call that was already moved,
  // or a cancel after the call or the purchase, changes nothing.
  const current = lead.stage === "CALL_BOOKED" && (!lead.call_uri || lead.call_uri === payload.uri);
  if (!current) {
    emit({ dir: "state", source: "calendly", leadId: lead.id, summary: "cancellation of a booking that is no longer current; ignored" });
    return;
  }
  // With no call time the sequence job sends no reminders and never marks the call done.
  leads.update(lead.id, { call_at: null, call_uri: null, call_booked_at: null });
  forgetSends(lead.id, PER_BOOKING);
  // A reschedule's new booking is on its way; only a real cancellation gets the rebook link.
  if (!payload.rescheduled) {
    await crm.sendEmail(lead, "rebook-link", { booking_url: `${env.CALENDLY_URL}?utm_content=${lead.id}` });
  }
}

export default app;
