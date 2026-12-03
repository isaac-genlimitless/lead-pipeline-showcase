// The showcase CRM: a stand-in for the records a real CRM would answer contact.lookup with, so
// the public demo can show both paths. @coastal.fit.studio (the demo story) is not in it, so her
// replies are written from the outreach platform's data alone; @summit.yoga.co is.
import type { CrmContact } from "./crm";

export const SHOWCASE_CRM: CrmContact[] = [
  {
    id: "crm_c_20418",
    first_name: "Maya",
    last_name: "Okafor",
    email: "maya@summityoga.co",
    phone: "+13035550187",
    company: "Summit Yoga Co.",
    website: "https://summityoga.co",
    social: { instagram: "@summit.yoga.co" },
    tags: ["lead", "no-show", "yoga"],
    source: "Instagram outreach",
    created_at: "2026-08-14T17:22:00Z",
    last_activity_at: "2026-09-03T15:30:00Z",
    custom_fields: { studio_size: "2 locations", monthly_members: 340, current_marketing: "Boosted posts, word of mouth" },
    notes: [
      { at: "2026-08-20T16:05:00Z", by: "Jordan (sales)", text: "Booked a growth call for Sep 3. Main pain: January sign-ups don't stick past March." },
      { at: "2026-09-03T15:30:00Z", by: "Jordan (sales)", text: "No-show on the call. Sent the rebook link, no answer." },
    ],
    opportunities: [{ name: "Summit Yoga: lead gen", stage: "Call no-show", value: 1500, status: "open" }],
    appointments: [{ title: "Growth call", start_time: "2026-09-03T15:00:00Z", status: "no_show" }],
    conversations: [
      { at: "2026-08-14T17:30:00Z", channel: "instagram", direction: "inbound", text: "We're opening a second studio in Boulder, need more intro-offer sign-ups." },
      { at: "2026-08-20T16:00:00Z", channel: "email", direction: "outbound", text: "Booking confirmed: Growth call, Sep 3 at 9:00 MT." },
    ],
    payments: [],
    do_not_contact: false,
  },
];

const norm = (s: unknown) => (typeof s === "string" ? s.trim().toLowerCase() : "");

/** Match the way the contract asks a CRM to: email, then phone, then the social handle. */
export function showcaseLookup(keys: { email?: string | null; phone?: string | null; platform: string; handle: string }) {
  for (const [match, test] of [
    ["email", (c: CrmContact) => !!keys.email && norm(c.email) === norm(keys.email)],
    ["phone", (c: CrmContact) => !!keys.phone && norm(c.phone) === norm(keys.phone)],
    ["social_handle", (c: CrmContact) => norm((c.social as Record<string, unknown> | undefined)?.[keys.platform]) === norm(keys.handle)],
  ] as const) {
    const contact = SHOWCASE_CRM.find(test);
    if (contact) return { found: true as const, match, contact };
  }
  return { found: false as const };
}
