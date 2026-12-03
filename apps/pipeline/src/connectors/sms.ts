// Outbound webhook to the SMS provider (Twilio in the example config), for texts sent the
// moment something happens. Scheduled texts (the 1h call reminder) are steps in a CRM sequence.
import { env } from "../config";
import { getDb } from "../db";
import { nowIso } from "../lib/clock";
import { signedPost } from "../lib/outbound";
import type { Lead } from "../core/leads";
import { forgetSends } from "./crm";

export const SMS_TEMPLATES = {
  welcome: "Welcome aboard, {{first_name}}! Check your email for your setup link. Reply STOP to opt out.",
} as const;
export type SmsTemplate = keyof typeof SMS_TEMPLATES;

const render = (t: string, lead: Lead) => t.replace(/\{\{first_name\}\}/g, lead.first_name ?? "there");

/**
 * Sends at most once per (lead, template). Skips leads with no phone or who opted out.
 * A rejected send throws, so the webhook that triggered it fails and the provider retries.
 */
export async function sendSms(lead: Lead, template: SmsTemplate) {
  if (!lead.phone || lead.sms_opt_out) return false;
  const r = getDb().prepare("INSERT OR IGNORE INTO sends (lead_id, channel, template, at) VALUES (?, 'sms', ?, ?)")
    .run(lead.id, template, nowIso());
  if (r.changes === 0) return false;
  const { ok, status } = await signedPost("sms", env.SMS_WEBHOOK_URL,
    { to: lead.phone, body: render(SMS_TEMPLATES[template], lead), external_id: lead.id, template },
    `SMS ${template} → ${lead.phone}`, lead.id);
  if (!ok) {
    forgetSends(lead.id, [template], "sms");
    throw new Error(`SMS provider rejected ${template} for ${lead.id} (${status})`);
  }
  return true;
}
