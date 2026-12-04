// The pipeline assistant. It answers questions (POST /assistant/chat) and watches the pipeline on
// its own: whenever something happens (a webhook, a stage change, a failed call) it re-checks the
// rules, announces anything new, and when something serious opens it asks Claude for a deeper look.
// Trigger-based: nothing runs on a timer.
import { subscribe, type PipelineEvent } from "../lib/events";
import { review, shouldAutoReview } from "./agent";
import { refreshRules } from "./store";

export { chat, review } from "./agent";
export { snapshot } from "./metrics";
export { insights, refreshRules } from "./store";

/** Events that can change what the assistant would say. Its own events never trigger it. */
const relevant = (e: PipelineEvent) => e.source !== "assistant" && e.source !== "notify" && e.dir !== "ai";

let pending: Promise<void> | null = null;
let again = false;

/**
 * One check per burst of events: a webhook emits several events in a row, and they all land in
 * the same check. A check already running finishes first, then one more runs for what came in.
 */
function schedule(trigger: string) {
  if (pending) { again = true; return; }
  pending = new Promise<void>((resolve) => setImmediate(resolve))
    .then(async () => {
      const { opened } = await refreshRules(trigger);
      if (shouldAutoReview(opened)) await review(trigger);
    })
    .catch((e) => console.error("assistant check failed:", e))
    .finally(() => {
      pending = null;
      if (again) { again = false; schedule("follow-up"); }
    });
}

/** Called once at startup. Returns a function that stops watching. */
export function startAssistant() {
  schedule("startup");
  return subscribe((e) => { if (relevant(e)) schedule(`${e.source}: ${e.summary}`); });
}

/** Tests: wait for the check the last events triggered. */
export const settled = async () => { while (pending) await pending; };
