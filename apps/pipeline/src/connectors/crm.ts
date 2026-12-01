// Outbound webhook into the CRM (GoHighLevel). The CRM is the record people look at;
// the pipeline decides what happens next. Emails also go out through here.
import { env } from "../config";
import { getDb } from "../db";
import { nowIso } from "../lib/clock";
import { signedPost } from "../lib/outbound";
import type { Lead } from "../core/leads";
import type { Stage } from "../core/stages";

const post = (event: string, data: object, summary: string, leadId: string) =>
  signedPost("crm", env.CRM_WEBHOOK_URL, { event, data, sent_at: nowIso() }, summary, leadId);

export const crm = {
  upsertContact: (lead: Lead, fields: Record<string, unknown> = {}) =>
    post("contact.upsert", {
      external_id: lead.id, email: lead.email, phone: lead.phone, first_name: lead.first_name,
      source: lead.platform, social_handle: lead.handle, ...fields,
    }, `CRM contact.upsert ${lead.email ?? lead.handle}`, lead.id),

  logConversation: (lead: Lead, inbound: string, outbound: string) =>
    post("conversation.log", { external_id: lead.id, inbound, outbound }, "CRM conversation.log", lead.id),

  setStage: (lead: Lead, stage: Stage) =>
    post("pipeline.stage", { external_id: lead.id, stage }, `CRM pipeline.stage ${stage}`, lead.id),

  /**
   * Send an email template through the CRM. Each (lead, template) is sent at most once;
   * returns false if it was already sent.
   */
  async sendEmail(lead: Lead, template: string, vars: Record<string, unknown> = {}) {
    const r = getDb().prepare("INSERT OR IGNORE INTO sends (lead_id, channel, template, at) VALUES (?, 'email', ?, ?)")
      .run(lead.id, template, nowIso());
    if (r.changes === 0) return false;
    await post("email.send", { external_id: lead.id, to: lead.email, template, vars: { first_name: lead.first_name, ...vars } },
      `CRM email.send ${template}`, lead.id);
    return true;
  },
};

export const wasSent = (leadId: string, channel: "email" | "sms", template: string) =>
  !!getDb().prepare("SELECT 1 FROM sends WHERE lead_id = ? AND channel = ? AND template = ?").get(leadId, channel, template);
