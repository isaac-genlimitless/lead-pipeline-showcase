// What the assistant raises: a challenge (needs a person now), a pattern (what the numbers say)
// or a suggestion (a way to make the workflow work better). Rules and Claude fill the same shape.
import { z } from "zod";

export const InsightKind = z.enum(["challenge", "pattern", "suggestion"]);
export const Severity = z.enum(["high", "medium", "low"]);

/** The part Claude writes in a review; the pipeline adds the key and the source. */
export const InsightDraft = z.object({
  kind: InsightKind,
  severity: Severity,
  title: z.string().min(1).max(140),
  detail: z.string().min(1).max(1200),
  suggestion: z.string().min(1).max(1200),
  lead_ids: z.array(z.string()).max(50),
});
export type InsightDraft = z.infer<typeof InsightDraft>;

export type Insight = InsightDraft & {
  /** Stable while the same problem lasts, so it stays one insight instead of a new alert each time. */
  key: string;
  source: "rules" | "claude";
};

export type StoredInsight = Insight & {
  status: "open" | "resolved" | "dismissed";
  first_seen: string;
  last_seen: string;
};
