// Inbound webhook from the automated outreach platform (AOP): our cold openers going out
// and prospects replying. A reply is the start of the pipeline: draft, send, capture contact.
import { Hono, type Context } from "hono";
import { z } from "zod";
import { env } from "../config";
import { ai, Contact } from "../ai";
import { aop } from "../connectors/aop";
import { crm, type CrmContact } from "../connectors/crm";
import { advance } from "../core/leadMachine";
import { leads, type Lead } from "../core/leads";
import { emit } from "../lib/events";
import { verifyHmac } from "../lib/sign";
import { once, readSigned } from "../lib/webhook";

// Whatever the AOP knows about the person. The common fields are typed; any others it sends are
// kept too, because all of it goes to the reply setter.
const Profile = z.looseObject({
  full_name: z.string().optional(),
  profile_url: z.string().optional(),
  bio: z.string().optional(),
  headline: z.string().optional(),
  location: z.string().optional(),
  company: z.string().optional(),
  website: z.string().optional(),
  followers: z.number().optional(),
});

// Loose as well: extra top-level fields the AOP adds are stored with the profile.
const Body = z.looseObject({
  event_id: z.string().min(1),
  type: z.string(),
  platform: z.enum(["facebook", "instagram", "linkedin"]),
  handle: z.string().min(1),
  conversation_id: z.string().min(1),
  text: z.string(),
  first_name: z.string().min(1).optional(),
  received_at: z.string(),
  profile: Profile.optional(),
});
type Evt = z.infer<typeof Body>;
const CORE = new Set(["event_id", "type", "platform", "handle", "conversation_id", "text", "first_name", "received_at", "profile"]);

/** Save everything the AOP told us about the person, newest values winning. */
function saveProfile(lead: Lead, evt: Evt): Lead {
  const extra = Object.fromEntries(Object.entries(evt).filter(([k]) => !CORE.has(k)));
  const incoming = { ...extra, ...(evt.profile ?? {}) };
  if (!Object.keys(incoming).length) return lead;
  return leads.update(lead.id, { profile: { ...(lead.profile ?? {}), ...incoming } })!;
}

/**
 * Fill details the lead is missing from the CRM's record, and remember which record it is. A lead
 * whose email or phone now comes from the CRM has its contact details captured.
 */
async function adoptCrmContact(lead: Lead, c: CrmContact): Promise<Lead> {
  // Each field is checked on its own, so one malformed CRM value doesn't drop the others.
  const valid = (schema: z.ZodType, v: unknown) => schema.safeParse(v ?? undefined).data as string | undefined;
  const email = valid(Contact.shape.email, c.email);
  const tel = valid(Contact.shape.phone, c.phone?.replace(/[^\d+]/g, ""));
  const first_name = valid(Contact.shape.first_name, c.first_name);
  const gained = (email && !lead.email) || (tel && !lead.phone);
  lead = leads.update(lead.id, {
    email: lead.email ?? email, phone: lead.phone ?? tel, first_name: lead.first_name ?? first_name,
    crm_contact_id: c.id ?? lead.crm_contact_id,
  })!;
  if (gained && lead.stage === "REPLIED") lead = (await advance(lead.id, "CONTACT_CAPTURED")).lead;
  return lead;
}

const app = new Hono();

const verify = (raw: string, c: Context) => verifyHmac(raw, c.req.header("x-aop-signature"), env.AOP_SECRET);

app.post("/", async (c) => {
  const evt = await readSigned(c, verify, Body);
  if (evt instanceof Response) return evt;
  return once(c, "aop", evt.event_id, () => handle(c, evt));
});

async function handle(c: Context, evt: Evt) {
  if (evt.type === "message.sent") {
    // The AOP confirms our opener went out. This is where a lead is born.
    const lead = saveProfile(leads.upsertByHandle(evt.platform, evt.handle, evt.conversation_id), evt);
    if (evt.first_name && !lead.first_name) leads.update(lead.id, { first_name: evt.first_name });
    leads.appendMessage(lead.id, "setter", evt.text);
    emit({ dir: "in", source: "aop", leadId: lead.id, summary: `AOP opener sent to ${evt.handle}`, data: evt });
    // Record our side in the CRM too, so the history a later reply looks up starts at the opener.
    await crm.logConversation(lead, "", evt.text);
    return c.json({ ok: true });
  }

  if (evt.type === "message.received") {
    await handleReply(evt);
    return c.json({ ok: true });
  }

  emit({ dir: "in", source: "aop", summary: `AOP ${evt.type} ignored`, data: evt });
  return c.json({ ok: true, ignored: true });
}

async function handleReply(evt: Evt) {
  let lead = saveProfile(leads.upsertByHandle(evt.platform, evt.handle, evt.conversation_id), evt);
  if (evt.first_name && !lead.first_name) lead = leads.update(lead.id, { first_name: evt.first_name })!;
  // The setter sells. Someone who already paid gets a person, not a booking link.
  const isCustomer = lead.stage === "CUSTOMER" || lead.stage === "ONBOARDED";

  // Before the setter writes anything: is this person already in the CRM? If so it gets their
  // whole CRM record; if not, it works from what the AOP sent. A failed lookup throws, so the
  // AOP retries the webhook instead of the setter writing blind. It runs before the message is
  // saved, so the retry doesn't add the message to the thread a second time.
  const found = isCustomer ? null : await crm.findContact(lead);

  leads.appendMessage(lead.id, "prospect", evt.text);
  emit({ dir: "in", source: "aop", leadId: lead.id, summary: `AOP reply from ${evt.handle}: ${evt.text.slice(0, 60)}`, data: evt });
  if (lead.stage === "OUTREACH_SENT") lead = (await advance(lead.id, "REPLIED")).lead;

  if (!found) {
    await crm.logConversation(lead, evt.text, "[customer message, handed to the team]");
    emit({ dir: "state", source: "aop", leadId: lead.id, summary: "Message from a customer handed to the team; nothing sent" });
    return;
  }

  if (found.found) {
    lead = await adoptCrmContact(lead, found.contact);
    if (found.contact.do_not_contact) {
      await crm.logConversation(lead, evt.text, "[CRM marks this contact do-not-contact; handed to the team]");
      emit({ dir: "state", source: "aop", leadId: lead.id, summary: "CRM says do not contact: handed to the team; nothing sent" });
      return;
    }
  }

  // Calendly hands utm_content back on the booking, which is how we match it to this lead.
  const booking_url = `${env.CALENDLY_URL}?utm_content=${lead.id}`;
  const draft = await ai.draftReply(leads.thread(lead.id), { first_name: lead.first_name, booking_url, lead, crm: found });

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
