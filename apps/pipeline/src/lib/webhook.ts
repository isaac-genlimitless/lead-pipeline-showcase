// The steps every inbound webhook shares: check the signature against the exact bytes received,
// parse, validate, and run the handler once per provider event id.
import type { Context } from "hono";
import type { z } from "zod";
import { getDb } from "../db";
import { nowIso } from "./clock";

type Verify = (raw: string, c: Context) => boolean;

/** The validated body, or the error response to send back. */
export async function readSigned<T extends z.ZodType>(c: Context, verify: Verify, schema: T): Promise<z.infer<T> | Response> {
  const raw = await c.req.text();
  if (!verify(raw, c)) return c.json({ error: "invalid signature" }, 401);

  let json: unknown;
  try { json = JSON.parse(raw); } catch { return c.json({ error: "body is not JSON" }, 400); }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return c.json({ error: `${issue.path.join(".") || "body"}: ${issue.message}` }, 400);
  }
  return parsed.data;
}

/**
 * Providers retry, so each event id is handled once; a repeat answers { duplicate: true }.
 * If the handler throws, the id is released so the provider's retry gets a real second attempt
 * instead of being swallowed as a duplicate of the one that failed.
 */
export async function once(c: Context, source: string, eventId: string, handle: () => Promise<Response>): Promise<Response> {
  const db = getDb();
  const claimed = db.prepare("INSERT OR IGNORE INTO seen_events (source, event_id, at) VALUES (?, ?, ?)")
    .run(source, eventId, nowIso()).changes > 0;
  if (!claimed) return c.json({ ok: true, duplicate: true });
  try {
    return await handle();
  } catch (e) {
    db.prepare("DELETE FROM seen_events WHERE source = ? AND event_id = ?").run(source, eventId);
    throw e;
  }
}
