// The two AI agents. With an ANTHROPIC_API_KEY they call Claude with structured output: the
// answer must be JSON in the shape of our zod schemas, and is validated again here. (Forced tool
// use, which this used before, is rejected by current models.) Without a key (the public demo) or
// when the call fails, the deterministic versions in showcase.ts answer instead.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { env } from "../config";
import type { Message } from "../core/leads";
import { emit } from "../lib/events";
import { setterPrompt, type ReplyContext } from "./context";
import { INTAKE_PROMPT, SETTER_PROMPT } from "./prompts";
import { IntakeProfile, ReplyDraft, type Turn } from "./schemas";
import { showcaseIntake, showcaseReply } from "./showcase";

type Client = { messages: { create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> } };

/** Where the client comes from. Tests replace `make` so no request ever leaves the process. */
export const live = {
  make: (): Client => new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, timeout: 60_000, maxRetries: 1 }),
};

/** Ask Claude for a JSON answer in the schema's shape, then validate it against the schema. */
async function callSchema<T extends z.ZodType>(opts: { system: string; prompt: string; schema: T }): Promise<z.infer<T>> {
  const res = await live.make().messages.create({
    model: env.AI_MODEL,
    // Room for the model's thinking as well as the answer: a cut-off answer isn't valid JSON.
    max_tokens: 16_000,
    system: opts.system,
    messages: [{ role: "user", content: opts.prompt }],
    output_config: { format: zodOutputFormat(opts.schema as z.ZodType<z.infer<T>>) },
  });
  if (res.stop_reason === "refusal") throw new Error("model refused");
  if (res.stop_reason === "max_tokens") throw new Error("answer was cut off (max_tokens)");
  const text = res.content.filter((b) => b.type === "text").map((b) => (b as Anthropic.TextBlock).text).join("");
  let json: unknown;
  try { json = JSON.parse(text); } catch { throw new Error("model answer was not JSON"); }
  return opts.schema.parse(json);
}

const contactLabel = (c: ReplyDraft["contact"]) => [c?.email && "email", c?.phone && "phone"].filter(Boolean).join("+") || "none";
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Reply setter: reads the DM thread and everything we know about the person (lead record, AOP
 * profile, CRM record), writes the next message and pulls out any contact details.
 */
export async function draftReply(thread: Message[], ctx: ReplyContext): Promise<ReplyDraft> {
  let draft: ReplyDraft;
  let via = "showcase";
  let error: string | undefined;

  if (env.ANTHROPIC_API_KEY) {
    try {
      draft = await callSchema({ system: SETTER_PROMPT, prompt: setterPrompt(thread, ctx), schema: ReplyDraft });
      via = "claude";
    } catch (e) {
      // A failed or malformed AI answer must never reach a prospect unreviewed: use the rules
      // and flag the thread for a person.
      error = errorText(e);
      draft = { ...showcaseReply(thread, ctx), handoff_to_human: true };
    }
  } else {
    draft = showcaseReply(thread, ctx);
  }

  emit({ dir: "ai", source: "ai", summary: `ReplyDraft intent=${draft.intent} contact=${contactLabel(draft.contact)}`, data: { via, error, draft, crm: ctx.crm ? (ctx.crm.found ? "found" : "not_found") : "not_checked" } });
  return draft;
}

/** Intake agent: onboarding chat transcript in, IntakeProfile out. */
export async function extractIntake(transcript: Turn[]): Promise<IntakeProfile> {
  let profile: IntakeProfile;
  let via = "showcase";
  let error: string | undefined;

  if (env.ANTHROPIC_API_KEY) {
    try {
      profile = await callSchema({ system: INTAKE_PROMPT, prompt: transcript.map((t) => `${t.role}: ${t.text}`).join("\n"), schema: IntakeProfile });
      via = "claude";
    } catch (e) {
      error = errorText(e);
      profile = showcaseIntake(transcript);
    }
  } else {
    profile = showcaseIntake(transcript);
  }

  emit({ dir: "ai", source: "ai", summary: `IntakeProfile ${profile.business_name}`, data: { via, error, profile } });
  return profile;
}
