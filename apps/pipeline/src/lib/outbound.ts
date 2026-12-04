// Every outbound webhook goes through signedPost. In showcase mode nothing leaves the
// process: the call is written to the outbox table and the event log instead.
import { env, isShowcase } from "../config";
import { getDb } from "../db";
import { nowIso } from "./clock";
import { emit } from "./events";
import { hmac } from "./sign";

/** notify = the team's alert webhook (Slack, the CRM, ...), where the assistant posts new insights. */
export type Target = "crm" | "aop" | "sms" | "notify";
/** `body` is the response text, for calls that read an answer back (the CRM contact lookup). */
export type PostResult = { ok: boolean; status: number; dryRun: boolean; body?: string };

export async function signedPost(target: Target, url: string, payload: object, summary: string, leadId?: string): Promise<PostResult> {
  const body = JSON.stringify(payload);
  const dryRun = isShowcase() || !url;
  emit({ dir: "out", source: target, leadId, summary, data: payload });

  let status = 202, ok = true, text: string | undefined;
  if (!dryRun) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-signature": hmac(body, env.OUTBOUND_SIGNING_SECRET) },
        body,
        signal: AbortSignal.timeout(10_000),
      });
      status = res.status; ok = res.ok;
      text = await res.text();
    } catch {
      status = 0; ok = false;
    }
    if (!ok) emit({ dir: "out", source: target, leadId, summary: `FAILED (${status}) ${summary}` });
  }
  getDb().prepare("INSERT INTO outbox (target, payload, dry_run, status, at) VALUES (?, ?, ?, ?, ?)")
    .run(target, body, dryRun ? 1 : 0, status, nowIso());
  return { ok, status, dryRun, body: text };
}

/** Test/demo helper: what was sent, oldest first. */
export const outbox = (target?: Target) =>
  (getDb().prepare(`SELECT target, payload FROM outbox ${target ? "WHERE target = ?" : ""} ORDER BY id`)
    .all(...(target ? [target] : [])) as { target: Target; payload: string }[])
    .map((r) => ({ target: r.target, ...JSON.parse(r.payload) }));
