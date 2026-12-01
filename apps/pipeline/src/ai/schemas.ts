// The contract between the AI and the rest of the pipeline. The AI only ever fills these
// schemas; the pipeline validates every field before anything is sent anywhere.
import { z } from "zod";

export const Contact = z.object({
  email: z.string().email().optional(),
  phone: z.string().regex(/^\+?[0-9]{10,15}$/).optional(),
  first_name: z.string().min(1).max(60).optional(),
});
export type Contact = z.infer<typeof Contact>;

export const ReplyDraft = z.object({
  message: z.string().min(1).max(600),
  intent: z.enum(["interested", "question", "not_now", "unsubscribe"]),
  contact: Contact.optional(),
  handoff_to_human: z.boolean(),
});
export type ReplyDraft = z.infer<typeof ReplyDraft>;

export const IntakeProfile = z.object({
  business_name: z.string().min(1),
  niche: z.string().min(1),
  offer: z.string().min(1),
  ideal_customer: z.string().min(1),
  monthly_lead_goal: z.number().int().nonnegative(),
  brand_tone: z.enum(["friendly", "premium", "direct", "playful"]),
  must_avoid: z.array(z.string()).default([]),
});
export type IntakeProfile = z.infer<typeof IntakeProfile>;

export type Turn = { role: "bot" | "customer"; text: string };
