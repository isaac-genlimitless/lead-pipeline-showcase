// Outbound side of the automated outreach platform (AOP). The pipeline never talks to
// Facebook, Instagram or LinkedIn directly: it asks the AOP to send a message.
import { env } from "../config";
import { signedPost } from "../lib/outbound";
import { leads, type Lead } from "../core/leads";

export const aop = {
  async sendMessage(lead: Lead, text: string) {
    if (!lead.conversation_id) throw new Error(`aop.sendMessage: lead ${lead.id} has no conversation`);
    leads.appendMessage(lead.id, "setter", text);
    return signedPost("aop", env.AOP_WEBHOOK_URL,
      { action: "send_message", conversation_id: lead.conversation_id, platform: lead.platform, text },
      `AOP send_message → ${lead.handle}`, lead.id);
  },
};
