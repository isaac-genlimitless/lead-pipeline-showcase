// Inbound webhook from Stripe: a paid checkout turns the lead into a customer.
// Once the stage is CUSTOMER the timed sales emails stop (the sequence job keys on stage).
// With delayed methods such as ACH, checkout completes unpaid and the money arrives later as
// checkout.session.async_payment_succeeded, so "completed" alone is not a payment.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { env } from "../config";
import { crm } from "../connectors/crm";
import { sendSms } from "../connectors/sms";
import { advance } from "../core/leadMachine";
import { firstNameOf, leads } from "../core/leads";
import { emit } from "../lib/events";
import { verifyTimestamped } from "../lib/sign";
import { onboardingLink } from "../lib/tokens";
import { once, readSigned } from "../lib/webhook";

// Every field of the session is optional so events we ignore still parse.
const Body = z.object({
  id: z.string().min(1),
  type: z.string(),
  data: z.object({
    object: z.object({
      client_reference_id: z.string().nullish(),
      payment_status: z.string().nullish(), // "paid", "unpaid" or "no_payment_required"
      customer_details: z.object({
        email: z.string().nullish(),
        phone: z.string().nullish(),
        name: z.string().nullish(),
      }).nullish(),
    }),
  }),
});

const verify = (raw: string, c: Context) =>
  verifyTimestamped(raw, c.req.header("stripe-signature"), env.STRIPE_WEBHOOK_SECRET);

const PAID_EVENTS = ["checkout.session.completed", "checkout.session.async_payment_succeeded"];

const app = new Hono();

app.post("/", async (c) => {
  const evt = await readSigned(c, verify, Body);
  if (evt instanceof Response) return evt;
  if (!PAID_EVENTS.includes(evt.type)) return c.json({ ok: true, ignored: true });
  if (evt.data.object.payment_status === "unpaid") {
    emit({ dir: "in", source: "stripe", summary: "Stripe checkout completed, payment still pending; waiting for it to clear", data: evt });
    return c.json({ ok: true, pending: true });
  }
  return once(c, "stripe", evt.id, () => handle(c, evt));
});

async function handle(c: Context, evt: z.infer<typeof Body>) {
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
    first_name: lead.first_name ?? firstNameOf(details?.name),
  })!;

  const result = await advance(lead.id, "CUSTOMER");
  if (result.changed) {
    await crm.sendEmail(result.lead, "welcome-start-onboarding", { onboarding_url: onboardingLink(lead.id) });
    await sendSms(result.lead, "welcome");
  }
  return c.json({ ok: true });
}

export default app;
