// Insights over time: which are open, which resolved themselves, which someone dismissed.
// A new one is announced once (event log + the team's notify webhook), not every time it's checked.
import { env } from "../config";
import { getDb } from "../db";
import { nowIso } from "../lib/clock";
import { emit } from "../lib/events";
import { signedPost } from "../lib/outbound";
import { snapshot } from "./metrics";
import { detect, rank } from "./rules";
import type { Insight, StoredInsight } from "./types";

type Row = Record<string, any>;
const toInsight = (r: Row): StoredInsight => ({
  key: r.key, source: r.source, kind: r.kind, severity: r.severity, title: r.title, detail: r.detail,
  suggestion: r.suggestion, lead_ids: JSON.parse(r.lead_ids), status: r.status, first_seen: r.first_seen, last_seen: r.last_seen,
});

export const insights = {
  open: (): StoredInsight[] => rank((getDb().prepare("SELECT * FROM insights WHERE status = 'open'").all() as Row[]).map(toInsight)) as StoredInsight[],
  get: (key: string) => {
    const r = getDb().prepare("SELECT * FROM insights WHERE key = ?").get(key) as Row | undefined;
    return r ? toInsight(r) : null;
  },
  /** Someone has seen it and doesn't want it again while it lasts. */
  dismiss(key: string) {
    return getDb().prepare("UPDATE insights SET status = 'dismissed', last_seen = ? WHERE key = ? AND status = 'open'").run(nowIso(), key).changes > 0;
  },
};

/**
 * Write a set of insights from one source. New ones (or ones that had resolved and came back) are
 * returned as opened; open ones from the same source that are no longer in the set are resolved.
 * A dismissed insight stays dismissed until it resolves, so it can't come straight back.
 */
export function sync(source: Insight["source"], current: Insight[]): { opened: StoredInsight[]; resolved: string[] } {
  const db = getDb(), at = nowIso();
  const existing = new Map((db.prepare("SELECT * FROM insights WHERE source = ?").all(source) as Row[]).map((r) => [r.key as string, toInsight(r)]));
  const opened: StoredInsight[] = [];
  const seen = new Set<string>();

  for (const i of current) {
    if (seen.has(i.key)) continue;
    seen.add(i.key);
    const before = existing.get(i.key);
    const fields = [i.source, i.kind, i.severity, i.title, i.detail, i.suggestion, JSON.stringify(i.lead_ids)];
    if (!before) {
      db.prepare(`INSERT INTO insights (key, source, kind, severity, title, detail, suggestion, lead_ids, status, first_seen, last_seen)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`).run(i.key, ...fields, at, at);
      opened.push(insights.get(i.key)!);
    } else if (before.status === "resolved") {
      db.prepare(`UPDATE insights SET source = ?, kind = ?, severity = ?, title = ?, detail = ?, suggestion = ?, lead_ids = ?,
                  status = 'open', first_seen = ?, last_seen = ? WHERE key = ?`).run(...fields, at, at, i.key);
      opened.push(insights.get(i.key)!);
    } else {
      // Still open (or dismissed): refresh the wording and the leads, keep its status and age.
      db.prepare(`UPDATE insights SET source = ?, kind = ?, severity = ?, title = ?, detail = ?, suggestion = ?, lead_ids = ?,
                  last_seen = ? WHERE key = ?`).run(...fields, at, i.key);
    }
  }

  const resolved: string[] = [];
  for (const [key, before] of existing) {
    if (seen.has(key) || before.status === "resolved") continue;
    db.prepare("UPDATE insights SET status = 'resolved', last_seen = ? WHERE key = ?").run(at, key);
    if (before.status === "open") resolved.push(key);
  }
  return { opened, resolved };
}

/** Tell the team about new insights: the event log always, the notify webhook for high/medium. */
export async function announce(opened: StoredInsight[], resolved: string[], trigger: string) {
  for (const i of opened) {
    emit({ dir: "insight", source: "assistant", summary: `${i.kind}: ${i.title}`, data: { trigger, insight: i } });
    if (env.ASSISTANT_NOTIFY_URL && i.severity !== "low") {
      // Best effort: an alert that fails to post must not fail the webhook that triggered it.
      await signedPost("notify", env.ASSISTANT_NOTIFY_URL, {
        event: "insight.opened", text: `[${i.severity}] ${i.title}\n${i.detail}\nSuggestion: ${i.suggestion}`, insight: i, sent_at: nowIso(),
      }, `notify insight.opened ${i.key}`).catch(() => undefined);
    }
  }
  if (resolved.length) emit({ dir: "insight", source: "assistant", summary: `resolved: ${resolved.join(", ")}`, data: { trigger, resolved } });
}

/** Re-check the rules against the pipeline as it is now. Cheap: a few queries, no AI. */
export async function refreshRules(trigger: string) {
  const { opened, resolved } = sync("rules", detect(snapshot()));
  await announce(opened, resolved, trigger);
  return { opened, resolved };
}
