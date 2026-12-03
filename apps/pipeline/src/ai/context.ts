// What the reply setter is told about the person. Everything the pipeline knows goes in: the lead
// record, the outreach platform's profile, and, when the CRM knows them, the CRM's full record.
import type { CrmLookup } from "../connectors/crm";
import type { Lead, Message } from "../core/leads";
import { nowIso } from "../lib/clock";

export type ReplyContext = {
  booking_url: string;
  first_name?: string | null;
  /** The lead as the pipeline stores it. */
  lead?: Lead;
  /** What contact.lookup returned. Without it the setter is told only the first name. */
  crm?: CrmLookup;
};

// Limits that keep one huge CRM field from crowding out the rest: long texts are cut, long lists
// keep their newest items (CRMs list oldest first), and the whole block is shrunk until it fits.
const MAX_TEXT = 2000;
const MAX_CHARS = 60_000;

function clip(v: unknown, maxItems: number, depth = 0): unknown {
  if (typeof v === "string") return v.length > MAX_TEXT ? v.slice(0, MAX_TEXT) + "…[cut]" : v;
  if (depth > 8 || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    const kept = v.slice(-maxItems).map((x) => clip(x, maxItems, depth + 1));
    return v.length > maxItems ? [`[${v.length - maxItems} earlier items left out]`, ...kept] : kept;
  }
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clip(x, maxItems, depth + 1)]));
}

/** The lead_data block: plain JSON, shrunk to fit. */
export function leadData(ctx: ReplyContext) {
  const l = ctx.lead;
  const data = {
    lead: l
      ? {
          id: l.id, platform: l.platform, handle: l.handle, first_name: l.first_name, email: l.email, phone: l.phone,
          stage: l.stage, stage_history: l.stage_history, call_at: l.call_at, call_booked_at: l.call_booked_at,
          sms_opt_out: l.sms_opt_out, business: l.business, first_contacted_at: l.created_at,
        }
      : { first_name: ctx.first_name ?? null },
    aop_profile: l?.profile ?? null,
    crm_contact: ctx.crm?.found ? ctx.crm.contact : null,
  };
  for (const maxItems of [40, 15, 5]) {
    const clipped = clip(data, maxItems);
    if (JSON.stringify(clipped).length <= MAX_CHARS || maxItems === 5) return clipped;
  }
  return data;
}

/** The user turn for the setter: what we know, then the conversation, then the ask. */
export function setterPrompt(thread: Message[], ctx: ReplyContext) {
  const source = !ctx.crm
    ? "CRM: not checked. You only have the first name and the conversation."
    : ctx.crm.found
      ? `CRM: this person is already in the CRM (matched on ${ctx.crm.match ?? "their details"}). Their full CRM record is crm_contact below.`
      : "CRM: no record for this person yet. What we know comes from the outreach platform (aop_profile) and this conversation.";
  return [
    `Booking link: ${ctx.booking_url}`,
    `Current time: ${nowIso()}`,
    source,
    "",
    "<lead_data>",
    JSON.stringify(leadData(ctx), null, 2),
    "</lead_data>",
    "",
    "<conversation> (oldest first)",
    ...thread.map((m) => `[${m.at}] ${m.role}: ${m.text}`),
    "</conversation>",
    "",
    "Write the next reply.",
  ].join("\n");
}
