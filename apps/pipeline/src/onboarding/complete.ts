// The finish line of onboarding, shared by both entry points: the built-in chat page and the
// signed webhook from an external chatbot provider. Transcript in, account build queued out.
import { z } from "zod";
import { ai, IntakeProfile } from "../ai";
import { advance } from "../core/leadMachine";
import { leads, type Lead } from "../core/leads";
import { crm } from "../connectors/crm";
import { emit } from "../lib/events";
import { getJobByLead, provision } from "../provision";

export const TranscriptSchema = z.array(z.object({
  role: z.enum(["bot", "customer"]),
  text: z.string().min(1).max(4000),
})).min(2).max(200);

export type Completed = { jobId: string; nextUrl: string };

/** Carries the HTTP status the routes should answer with. */
export class OnboardingError extends Error {
  constructor(message: string, readonly status: 404 | 409 | 422) { super(message); }
}

/** The lead must exist and have paid. Callers use this to reject early, before any side effect. */
export function requireCustomer(leadId: string): Lead {
  const lead = leads.findById(leadId);
  if (!lead) throw new OnboardingError("unknown lead", 404);
  if (lead.stage !== "CUSTOMER" && lead.stage !== "ONBOARDED") throw new OnboardingError("lead is not a customer yet", 409);
  return lead;
}

const done = (jobId: string): Completed => ({ jobId, nextUrl: `/welcome/${jobId}` });

// The browser and the webhook can both report the same chat. Sharing the in-flight call
// keeps that from queueing two account builds while the AI is still thinking.
const inFlight = new Map<string, Promise<Completed>>();

export function completeOnboarding(leadId: string, transcript: z.infer<typeof TranscriptSchema>): Promise<Completed> {
  const running = inFlight.get(leadId);
  if (running) return running;
  const call = run(leadId, transcript).finally(() => inFlight.delete(leadId));
  inFlight.set(leadId, call);
  return call;
}

async function run(leadId: string, transcript: z.infer<typeof TranscriptSchema>): Promise<Completed> {
  const lead = requireCustomer(leadId);
  if (lead.stage === "ONBOARDED") {
    const existing = getJobByLead(leadId);
    if (existing) return done(existing.id);
  }

  emit({ dir: "in", source: "onboarding", leadId, summary: `onboarding chat finished (${transcript.length} turns)` });

  // Validate the AI's output before it touches the CRM or the builder. The live agent already
  // falls back to the rule-based one, so a failure here means the transcript lacks answers.
  const profile = IntakeProfile.safeParse(await ai.extractIntake(transcript).catch(() => null));
  if (!profile.success) throw new OnboardingError("transcript is missing required answers", 422);
  const updated = leads.update(leadId, { business: profile.data })!;
  await crm.upsertContact(updated, {
    business_name: profile.data.business_name,
    niche: profile.data.niche,
    ideal_customer: profile.data.ideal_customer,
    brand_tone: profile.data.brand_tone,
  });
  const job = await provision(leadId, profile.data);
  await advance(leadId, "ONBOARDED");
  return done(job.id);
}
