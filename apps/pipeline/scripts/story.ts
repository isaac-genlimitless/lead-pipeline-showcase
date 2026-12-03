// One lead's full journey, replayed from the recorded fixtures with correctly signed
// webhooks. Every step is a trigger; timed messages are scheduled in the CRM by the trigger
// that makes them due, so there are no clock steps. Used by `npm run demo` and by the end-to-end test.
import { readFileSync } from "node:fs";
import { env } from "../src/config";
import { resetDb } from "../src/db";
import { leads } from "../src/core/leads";
import { setClock } from "../src/lib/clock";
import { clearEvents } from "../src/lib/events";
import { hmac, signTimestamped } from "../src/lib/sign";
import { app } from "../src/server";

type Source = "aop" | "calendly" | "stripe" | "onboarding";

const SIGNERS: Record<Source, (raw: string) => [string, string]> = {
  aop:        (raw) => ["x-aop-signature", hmac(raw, env.AOP_SECRET)],
  onboarding: (raw) => ["x-onboarding-signature", hmac(raw, env.ONBOARDING_SECRET)],
  calendly:   (raw) => ["calendly-webhook-signature", signTimestamped(raw, env.CALENDLY_SIGNING_KEY)],
  stripe:     (raw) => ["stripe-signature", signTimestamped(raw, env.STRIPE_WEBHOOK_SECRET)],
};

const fixture = (name: string, leadId = "") =>
  readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8").replaceAll("{{lead_id}}", leadId);

async function send(source: Source, raw: string) {
  const [header, signature] = SIGNERS[source](raw);
  const res = await app.request(`/webhooks/${source}`, {
    method: "POST",
    headers: { "content-type": "application/json", [header]: signature },
    body: raw,
  });
  if (!res.ok) throw new Error(`${source} webhook returned ${res.status}: ${await res.text()}`);
}

export type StoryStep = { at: string; label: string; run: (leadId: () => string) => Promise<unknown> };

export const STORY: StoryStep[] = [
  { at: "2026-12-01T09:00:00Z", label: "AOP sends the cold opener",       run: () => send("aop", fixture("aop-opener-sent.json")) },
  { at: "2026-12-01T15:04:00Z", label: "Prospect replies",                 run: () => send("aop", fixture("aop-reply-interested.json")) },
  { at: "2026-12-01T15:31:00Z", label: "Prospect shares email and phone",  run: () => send("aop", fixture("aop-reply-contact.json")) },
  { at: "2026-12-01T18:12:00Z", label: "Call booked on Calendly",          run: (id) => send("calendly", fixture("calendly-invitee-created.json", id())) },
  { at: "2026-12-05T14:20:00Z", label: "They buy (Stripe test mode)",      run: (id) => send("stripe", fixture("stripe-checkout-completed.json", id())) },
  { at: "2026-12-06T10:22:00Z", label: "Onboarding chat finished",         run: (id) => send("onboarding", fixture("onboarding-complete.json", id())) },
];

/** Runs the story from an empty database. `onStep` is called before each step. */
export async function runStory(onStep?: (step: StoryStep, index: number) => Promise<void> | void) {
  env.MODE = "showcase";
  resetDb();
  clearEvents();
  const leadId = () => {
    const lead = leads.all()[0];
    if (!lead) throw new Error("no lead yet");
    return lead.id;
  };
  for (const [i, step] of STORY.entries()) {
    setClock(step.at);
    await onStep?.(step, i);
    await step.run(leadId);
  }
  return leads.findById(leadId())!;
}
