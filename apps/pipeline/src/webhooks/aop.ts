// Inbound webhook from the automated outreach platform (AOP): our cold openers going out
// and prospects replying. A reply is the start of the pipeline: draft, send, capture contact.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { env } from "../config";
import { ai } from "../ai";
import { aop } from "../connectors/aop";
import { crm } from "../connectors/crm";
import { advance } from "../core/leadMachine";
import { leads } from "../core/leads";
import { emit } from "../lib/events";
import { verifyHmac } from "../lib/sign";
import { once, readSigned } from "../lib/webhook";

const Body = z.object({
  event_id: z.string().min(1),
  type: z.string(),
  platform: z.enum(["facebook", "instagram", "linkedin"]),
  handle: z.string().min(1),
  conversation_id: z.string().min(1),
  text: z.string(),
  first_name: z.string().min(1).optional(),
  received_at: z.string(),
});

const app = new Hono();

const verify = (raw: string, c: Context) => verifyHmac(raw, c.req.header("x-aop-signature"), env.AOP_SECRET);

app.post("/", async (c) => {
  const evt = await readSigned(c, verify, Body);
  if (evt instanceof Response) return evt;
  return once(c, "aop", evt.event_id, () => handle(c, evt));
});

async function handle(c: Context, evt: z.infer<typeof Body>) {
  if (evt.type === "message.sent") {
    // The AOP confirms our opener went out. This is where a lead is born.
    const lead = leads.upsertByHandle(evt.platform, evt.handle, evt.conversation_id);
    if (evt.first_name && !lead.first_name) leads.update(lead.id, { first_name: evt.first_name });
    leads.appendMessage(lead.id, "setter", evt.text);
    emit({ dir: "in", source: "aop", leadId: lead.id, summary: `AOP opener sent to ${evt.handle}`, data: evt });
    return c.json({ ok: true });
  }

  if (evt.type === "message.received") {
    await handleReply(evt);
    return c.json({ ok: true });
  }

  emit({ dir: "in", source: "aop", summary: `AOP ${evt.type} ignored`, data: evt });
  return c.json({ ok: true, ignored: true });
}

async function handleReply(evt: z.infer<typeof Body>) {
  let lead = leads.upsertByHandle(evt.platform, evt.handle, evt.conversation_id);
  if (evt.first_name && !lead.first_name) lead = leads.update(lead.id, { first_name: evt.first_name })!;
  leads.appendMessage(lead.id, "prospect", evt.text);
  emit({ dir: "in", source: "aop", leadId: lead.id, summary: `AOP reply from ${evt.handle}: ${evt.text.slice(0, 60)}`, data: evt });
  if (lead.stage === "OUTREACH_SENT") lead = (await advance(lead.id, "REPLIED")).lead;

  // The setter sells. Someone who already paid gets a person, not a booking link.
  if (lead.stage === "CUSTOMER" || lead.stage === "ONBOARDED") {
    await crm.logConversation(lead, evt.text, "[customer message, handed to the team]");
    emit({ dir: "state", source: "aop", leadId: lead.id, summary: "Message from a customer handed to the team; nothing sent" });
    return;
  }

  // Calendly hands utm_content back on the booking, which is how we match it to this lead.
  const booking_url = `${env.CALENDLY_URL}?utm_content=${lead.id}`;
  const draft = await ai.draftReply(leads.thread(lead.id), { first_name: lead.first_name, booking_url });

  if (draft.handoff_to_human) {
    await crm.logConversation(lead, evt.text, "[handed off to a human]");
    emit({ dir: "state", source: "aop", leadId: lead.id, summary: "Reply handed off to a human; nothing sent" });
    return;
  }

  await aop.sendMessage(lead, draft.message);
  await crm.logConversation(lead, evt.text, draft.message);

  // Someone asking to stop gets a polite close and nothing more, and the opt-out is recorded.
  if (draft.intent === "unsubscribe") {
    lead = leads.update(lead.id, { sms_opt_out: true })!;
    await crm.upsertContact(lead, { opted_out: true });
    // Texts already scheduled in the CRM (a call reminder) must not go out either.
    await crm.cancelSequences(lead, { sequences: "all", channels: ["sms"], reason: "opted out", key: "cancel-sms:opted-out" });
    return;
  }

  const { email, phone, first_name } = draft.contact ?? {};
  if (!((email && !lead.email) || (phone && !lead.phone))) return;

  lead = leads.update(lead.id, {
    email: lead.email ?? email, phone: lead.phone ?? phone, first_name: lead.first_name ?? first_name,
  })!;
  await crm.upsertContact(lead);
  const { changed } = await advance(lead.id, "CONTACT_CAPTURED");
  // A lead who already booked doesn't need the link again.
  if (changed && !draft.message.includes(booking_url)) await aop.sendMessage(lead, `Here's the link to pick a time: ${booking_url}`);
}

export default app;
