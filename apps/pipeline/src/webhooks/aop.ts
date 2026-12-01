// Inbound webhook from the automated outreach platform (AOP): our cold openers going out
// and prospects replying. A reply is the start of the pipeline: draft, send, capture contact.
import { Hono } from "hono";
import { z } from "zod";
import { env } from "../config";
import { ai } from "../ai";
import { aop } from "../connectors/aop";
import { crm } from "../connectors/crm";
import { advance } from "../core/leadMachine";
import { firstTime, leads } from "../core/leads";
import { emit } from "../lib/events";
import { verifyHmac } from "../lib/sign";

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

app.post("/", async (c) => {
  // Verify against the exact bytes we received, before trusting anything in them.
  const raw = await c.req.text();
  if (!verifyHmac(raw, c.req.header("x-aop-signature"), env.AOP_SECRET)) return c.json({ error: "invalid signature" }, 401);

  let json: unknown;
  try { json = JSON.parse(raw); } catch { return c.json({ error: "body is not JSON" }, 400); }
  const parsed = Body.safeParse(json);
  if (!parsed.success) return c.json({ error: `${parsed.error.issues[0].path.join(".")}: ${parsed.error.issues[0].message}` }, 400);
  const evt = parsed.data;

  if (!firstTime("aop", evt.event_id)) return c.json({ ok: true, duplicate: true });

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
});

async function handleReply(evt: z.infer<typeof Body>) {
  let lead = leads.upsertByHandle(evt.platform, evt.handle, evt.conversation_id);
  if (evt.first_name && !lead.first_name) lead = leads.update(lead.id, { first_name: evt.first_name })!;
  leads.appendMessage(lead.id, "prospect", evt.text);
  emit({ dir: "in", source: "aop", leadId: lead.id, summary: `AOP reply from ${evt.handle}: ${evt.text.slice(0, 60)}`, data: evt });
  if (lead.stage === "OUTREACH_SENT") lead = (await advance(lead.id, "REPLIED")).lead;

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

  // Someone asking to stop gets a polite close and nothing more.
  if (draft.intent === "unsubscribe") return;

  const { email, phone, first_name } = draft.contact ?? {};
  if (!((email && !lead.email) || (phone && !lead.phone))) return;

  lead = leads.update(lead.id, {
    email: lead.email ?? email, phone: lead.phone ?? phone, first_name: lead.first_name ?? first_name,
  })!;
  await crm.upsertContact(lead);
  await advance(lead.id, "CONTACT_CAPTURED");
  if (!draft.message.includes(booking_url)) await aop.sendMessage(lead, `Here's the link to pick a time: ${booking_url}`);
}

export default app;
