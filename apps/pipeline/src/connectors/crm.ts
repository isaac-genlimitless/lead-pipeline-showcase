// Outbound webhook into the CRM. The CRM is the record people look at;
// the pipeline decides what happens next. Emails also go out through here.
import { env } from "../config";
import { getDb } from "../db";
import { nowIso } from "../lib/clock";
import { signedPost } from "../lib/outbound";
import type { Lead } from "../core/leads";
import type { Channel, Step } from "../core/sequences";
import type { Stage } from "../core/stages";

const post = (event: string, data: object, summary: string, leadId: string) =>
  signedPost("crm", env.CRM_WEBHOOK_URL, { event, data, sent_at: nowIso() }, summary, leadId);

/**
 * A command the CRM must carry out exactly once per lead. It is recorded only after the CRM
 * accepts it; a rejection throws, so the webhook that asked for it fails and the provider's
 * retry runs it again. Returns false if it was already done.
 */
async function command(lead: Lead, key: string, event: string, data: object, summary: string) {
  const db = getDb();
  if (db.prepare("SELECT 1 FROM crm_commands WHERE lead_id = ? AND command = ?").get(lead.id, key)) return false;
  const { ok, status } = await post(event, { external_id: lead.id, ...data }, summary, lead.id);
  if (!ok) throw new Error(`CRM rejected ${event} for ${lead.id} (${status})`);
  db.prepare("INSERT OR IGNORE INTO crm_commands (lead_id, command, at) VALUES (?, ?, ?)").run(lead.id, key, nowIso());
  return true;
}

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
   * Send an email template through the CRM now. Each (lead, template) is sent at most once;
   * returns false if it was already sent. A send the CRM rejects is not recorded and throws,
   * so the webhook that triggered it fails and the provider's retry sends it.
   */
  async sendEmail(lead: Lead, template: string, vars: Record<string, unknown> = {}) {
    const r = getDb().prepare("INSERT OR IGNORE INTO sends (lead_id, channel, template, at) VALUES (?, 'email', ?, ?)")
      .run(lead.id, template, nowIso());
    if (r.changes === 0) return false;
    const { ok, status } = await post("email.send", { external_id: lead.id, to: lead.email, template, vars: { first_name: lead.first_name, ...vars } },
      `CRM email.send ${template}`, lead.id);
    if (!ok) {
      forgetSends(lead.id, [template], "email");
      throw new Error(`CRM rejected email.send ${template} for ${lead.id} (${status})`);
    }
    return true;
  },

  /**
   * Stop messages the CRM has scheduled for this lead: every sequence or the named ones, on both
   * channels unless narrowed. `key` makes it happen once (e.g. once per cancelled booking).
   */
  cancelSequences: (lead: Lead, o: { sequences: "all" | readonly string[]; channels?: Channel[]; reason: string; key: string }) => {
    const channels = o.channels ?? ["email", "sms"];
    const which = o.sequences === "all" ? "all" : o.sequences.join(" + ");
    return command(lead, o.key, "sequence.cancel", { sequences: o.sequences, channels, reason: o.reason },
      `CRM sequence.cancel ${which} (${channels.join(" + ")}): ${o.reason}`);
  },

  /**
   * Hand the CRM a sequence to run: each step is a template, a channel and the exact time to
   * send it. The pipeline decides the times when the trigger fires; the CRM sends on time.
   */
  startSequence: (lead: Lead, sequence: string, steps: Step[], vars: Record<string, unknown>, key: string) =>
    command(lead, key, "sequence.start",
      { sequence, to: lead.email, phone: lead.phone, steps, vars: { first_name: lead.first_name, ...vars } },
      `CRM sequence.start ${sequence}: ${steps.map((s) => (s.channel === "sms" ? "sms " : "") + s.template).join(", ")}`),
};

/** Let these templates go out again, e.g. a rebooked call gets its own confirmation and reminders. */
export function forgetSends(leadId: string, templates: readonly string[], channel?: "email" | "sms") {
  const del = getDb().prepare("DELETE FROM sends WHERE lead_id = ? AND template = ? AND channel = coalesce(?, channel)");
  for (const t of templates) del.run(leadId, t, channel ?? null);
}

export const wasSent = (leadId: string, channel: "email" | "sms", template: string) =>
  !!getDb().prepare("SELECT 1 FROM sends WHERE lead_id = ? AND channel = ? AND template = ?").get(leadId, channel, template);
