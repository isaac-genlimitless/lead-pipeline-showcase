// PLACEHOLDER — replaced by the ai-agents branch. Keeps the exported signatures stable
// so the webhook branches can build against them.
import type { Message } from "../core/leads";
import type { IntakeProfile, ReplyDraft, Turn } from "./schemas";

/** Reply setter: reads the DM thread, writes the next message, pulls out any contact details. */
export async function draftReply(_thread: Message[], _ctx: { first_name?: string | null; booking_url: string }): Promise<ReplyDraft> {
  return { message: "Thanks for getting back to me!", intent: "question", handoff_to_human: false };
}

/** Intake agent: onboarding chat transcript in, IntakeProfile out. */
export async function extractIntake(_transcript: Turn[]): Promise<IntakeProfile> {
  throw new Error("extractIntake not implemented yet");
}
