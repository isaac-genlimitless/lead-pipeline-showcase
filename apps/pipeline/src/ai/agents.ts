// The two AI agents. With an ANTHROPIC_API_KEY they call Claude through forced tool use, so the
// model can only answer in the shape of our zod schemas. Without one (the public demo) or when
// the call fails, the deterministic versions in showcase.ts answer instead.
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { env } from "../config";
import type { Message } from "../core/leads";
import { emit } from "../lib/events";
import { INTAKE_PROMPT, SETTER_PROMPT } from "./prompts";
import { IntakeProfile, ReplyDraft, type Turn } from "./schemas";
import { showcaseIntake, showcaseReply } from "./showcase";

type ToolClient = { messages: { create(params: Anthropic.MessageCreateParamsNonStreaming): Promise<Anthropic.Message> } };

/** Where the client comes from. Tests replace `make` so no request ever leaves the process. */
export const live = {
  make: (): ToolClient => new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, timeout: 20_000, maxRetries: 1 }),
};

/** Ask Claude to answer by calling one tool, then validate its input against the schema. */
async function callTool<T extends z.ZodType>(opts: {
  system: string;
  prompt: string;
  tool: string;
  description: string;
  schema: T;
}): Promise<z.infer<T>> {
  const { $schema: _omit, ...input_schema } = z.toJSONSchema(opts.schema) as Record<string, unknown>;
  const res = await live.make().messages.create({
    model: env.AI_MODEL,
    max_tokens: 1024,
    system: opts.system,
    messages: [{ role: "user", content: opts.prompt }],
    tools: [{ name: opts.tool, description: opts.description, input_schema: input_schema as Anthropic.Tool.InputSchema }],
    tool_choice: { type: "tool", name: opts.tool },
  });
  const block = res.content.find((b) => b.type === "tool_use");
  if (!block || block.type !== "tool_use") throw new Error("model did not call the tool");
  return opts.schema.parse(block.input);
}

const contactLabel = (c: ReplyDraft["contact"]) => [c?.email && "email", c?.phone && "phone"].filter(Boolean).join("+") || "none";
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Reply setter: reads the DM thread, writes the next message, pulls out any contact details. */
export async function draftReply(thread: Message[], ctx: { first_name?: string | null; booking_url: string }): Promise<ReplyDraft> {
  let draft: ReplyDraft;
  let via = "showcase";
  let error: string | undefined;

  if (env.ANTHROPIC_API_KEY) {
    try {
      const transcript = thread.map((m) => `${m.role}: ${m.text}`).join("\n");
      draft = await callTool({
        system: SETTER_PROMPT,
        prompt: `Prospect first name: ${ctx.first_name ?? "unknown"}\nBooking link: ${ctx.booking_url}\n\nConversation so far:\n${transcript}\n\nWrite the next reply.`,
        tool: "reply",
        description: "Send the next reply to the prospect.",
        schema: ReplyDraft,
      });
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

  emit({ dir: "ai", source: "ai", summary: `ReplyDraft intent=${draft.intent} contact=${contactLabel(draft.contact)}`, data: { via, error, draft } });
  return draft;
}

/** Intake agent: onboarding chat transcript in, IntakeProfile out. */
export async function extractIntake(transcript: Turn[]): Promise<IntakeProfile> {
  let profile: IntakeProfile;
  let via = "showcase";
  let error: string | undefined;

  if (env.ANTHROPIC_API_KEY) {
    try {
      profile = await callTool({
        system: INTAKE_PROMPT,
        prompt: transcript.map((t) => `${t.role}: ${t.text}`).join("\n"),
        tool: "intake",
        description: "Record the customer's business profile.",
        schema: IntakeProfile,
      });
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
