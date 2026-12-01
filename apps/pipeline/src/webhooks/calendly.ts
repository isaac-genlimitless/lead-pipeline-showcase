// Inbound webhook from Calendly: a prospect booked or cancelled the sales call.
import { Hono } from "hono";
import { z } from "zod";
import { env } from "../config";
import { crm } from "../connectors/crm";
import { advance } from "../core/leadMachine";
import { firstTime, leads } from "../core/leads";
import { emit } from "../lib/events";
import { verifyTimestamped } from "../lib/sign";

// Calendly sends explicit nulls for empty tracking fields, hence nullish().
const Body = z.object({
  event: z.enum(["invitee.created", "invitee.canceled"]),
  created_at: z.string(),
  payload: z.object({
    uri: z.string().min(1),
    email: z.string().email(),
    name: z.string().nullish(),
    scheduled_event: z.object({ start_time: z.string(), name: z.string().nullish() }),
    tracking: z.object({ utm_content: z.string().nullish() }).nullish(),
  }),
});

const app = new Hono();

app.post("/", async (c) => {
  const raw = await c.req.text();
  if (!verifyTimestamped(raw, c.req.header("calendly-webhook-signature"), env.CALENDLY_SIGNING_KEY)) {
    return c.json({ error: "invalid signature" }, 401);
  }

  let json: unknown;
  try { json = JSON.parse(raw); } catch { return c.json({ error: "body is not JSON" }, 400); }
  const parsed = Body.safeParse(json);
  if (!parsed.success) return c.json({ error: `${parsed.error.issues[0].path.join(".")}: ${parsed.error.issues[0].message}` }, 400);
  const { event, payload } = parsed.data;

  // Including the event name keeps a booking and its later cancellation distinct.
  if (!firstTime("calendly", `${event}:${payload.uri}`)) return c.json({ ok: true, duplicate: true });

  // The lead id we put in the booking link comes back as utm_content; email is the fallback.
  const utm = payload.tracking?.utm_content;
  let lead = (utm ? leads.findById(utm) : null) ?? leads.findByEmail(payload.email);
  if (!lead) {
    emit({ dir: "in", source: "calendly", summary: `Calendly ${event} for unknown lead ${payload.email}`, data: parsed.data });
    return c.json({ ok: true, note: "no matching lead" });
  }
  emit({ dir: "in", source: "calendly", leadId: lead.id, summary: `Calendly ${event} ${payload.email}`, data: parsed.data });

  if (event === "invitee.canceled") {
    await crm.sendEmail(lead, "rebook-link", { booking_url: `${env.CALENDLY_URL}?utm_content=${lead.id}` });
    return c.json({ ok: true });
  }

  const call_at = payload.scheduled_event.start_time;
  lead = leads.update(lead.id, {
    first_name: lead.first_name ?? payload.name?.trim().split(/\s+/)[0],
    email: lead.email ?? payload.email,
  })!;
  const result = await advance(lead.id, "CALL_BOOKED", { call_at });
  // A booking that arrives after the lead already paid changes nothing, so it gets no confirmation.
  if (result.changed) await crm.sendEmail(result.lead, "booking-confirmed", { call_at });
  return c.json({ ok: true });
});

export default app;
