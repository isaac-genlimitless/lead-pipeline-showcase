// Inbound webhook from Stripe: a completed checkout turns the lead into a customer.
// Once the stage is CUSTOMER the timed sales emails stop (the sequence job keys on stage).
import { Hono } from "hono";
import { z } from "zod";
import { env } from "../config";
import { crm } from "../connectors/crm";
import { sendSms } from "../connectors/sms";
import { advance } from "../core/leadMachine";
import { firstTime, leads } from "../core/leads";
import { emit } from "../lib/events";
import { verifyTimestamped } from "../lib/sign";
import { onboardingLink } from "../lib/tokens";

// Every field of the session is optional so events we ignore still parse.
const Body = z.object({
  id: z.string().min(1),
  type: z.string(),
  data: z.object({
    object: z.object({
      client_reference_id: z.string().nullish(),
      customer_details: z.object({
        email: z.string().nullish(),
        phone: z.string().nullish(),
        name: z.string().nullish(),
      }).nullish(),
    }),
  }),
});

const app = new Hono();

app.post("/", async (c) => {
  const raw = await c.req.text();
  if (!verifyTimestamped(raw, c.req.header("stripe-signature"), env.STRIPE_WEBHOOK_SECRET)) {
    return c.json({ error: "invalid signature" }, 401);
  }

  let json: unknown;
  try { json = JSON.parse(raw); } catch { return c.json({ error: "body is not JSON" }, 400); }
  const parsed = Body.safeParse(json);
  if (!parsed.success) return c.json({ error: `${parsed.error.issues[0].path.join(".")}: ${parsed.error.issues[0].message}` }, 400);
  const evt = parsed.data;

  if (evt.type !== "checkout.session.completed") return c.json({ ok: true, ignored: true });
  if (!firstTime("stripe", evt.id)) return c.json({ ok: true, duplicate: true });

  const session = evt.data.object;
  const details = session.customer_details;
  let lead = (session.client_reference_id ? leads.findById(session.client_reference_id) : null)
    ?? (details?.email ? leads.findByEmail(details.email) : null);
  if (!lead) {
    emit({ dir: "in", source: "stripe", summary: `Stripe checkout for unknown lead ${details?.email ?? evt.id}`, data: evt });
    return c.json({ ok: true, note: "no matching lead" });
  }
  emit({ dir: "in", source: "stripe", leadId: lead.id, summary: `Stripe checkout completed ${details?.email ?? ""}`.trim(), data: evt });

  // Checkout often captures contact details the DMs never did.
  lead = leads.update(lead.id, {
    email: lead.email ?? details?.email ?? undefined,
    phone: lead.phone ?? details?.phone ?? undefined,
    first_name: lead.first_name ?? details?.name?.trim().split(/\s+/)[0],
  })!;

  const result = await advance(lead.id, "CUSTOMER");
  if (result.changed) {
    await crm.sendEmail(result.lead, "welcome-start-onboarding", { onboarding_url: onboardingLink(lead.id) });
    await sendSms(result.lead, "welcome");
  }
  return c.json({ ok: true });
});

export default app;
