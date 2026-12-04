// What the assistant can look at. Every tool only reads: it can't send a message, move a stage or
// change a record. Outputs are capped so one big answer can't crowd out the conversation.
import { getDb } from "../db";
import { leads, type Lead } from "../core/leads";
import { recent } from "../lib/events";
import { snapshot } from "./metrics";
import { insights } from "./store";

const MAX_ROWS = 200;
const MAX_OUT = 40_000;

/** Run one read-only SELECT. SQLite's query_only pragma refuses any write even if the check is fooled. */
export function readQuery(sql: string) {
  const q = sql.trim().replace(/;+\s*$/, "");
  if (!/^(select|with)\b/i.test(q)) throw new Error("Only SELECT (or WITH ... SELECT) queries are allowed.");
  if (q.includes(";")) throw new Error("Send one statement at a time.");
  // The query runs on the server's only database connection, synchronously: a runaway recursive
  // query would stall every webhook, so those are refused.
  if (/\brecursive\b/i.test(q)) throw new Error("Recursive queries are not allowed.");
  const db = getDb();
  db.exec("PRAGMA query_only = ON");
  try {
    const rows: unknown[] = [];
    let total = 0;
    for (const r of db.prepare(q).iterate()) {
      if (rows.length < MAX_ROWS) rows.push({ ...(r as object) });
      if (++total > 10_000) break;
    }
    return { rows, row_count: total, truncated: total > MAX_ROWS };
  } finally {
    db.exec("PRAGMA query_only = OFF");
  }
}

/** Find a lead by id, handle, email, phone or first name. */
export function findLeads(query: string): Lead[] {
  const q = query.trim();
  if (!q) return [];
  const direct = leads.findById(q) ?? leads.findByEmail(q);
  if (direct) return [direct];
  const like = `%${q.replace(/^@/, "").toLowerCase()}%`;
  const ids = getDb().prepare(`SELECT id FROM leads WHERE lower(handle) LIKE ? OR lower(coalesce(email,'')) LIKE ?
      OR coalesce(phone,'') LIKE ? OR lower(coalesce(first_name,'')) LIKE ? OR lower(coalesce(profile_json,'')) LIKE ?
      ORDER BY updated_at DESC LIMIT 10`).all(like, like, like, like, like) as { id: string }[];
  return ids.map((r) => leads.findById(r.id)!).filter(Boolean);
}

/** Everything the pipeline knows about one lead. */
export function leadDossier(l: Lead) {
  const db = getDb();
  const outbox = (db.prepare("SELECT target, payload, status, dry_run, at FROM outbox WHERE payload LIKE ? ORDER BY id DESC LIMIT 40")
    .all(`%${l.id}%`) as { target: string; payload: string; status: number; dry_run: number; at: string }[])
    .map((r) => ({ ...r, payload: JSON.parse(r.payload) })).reverse();
  return {
    lead: l,
    conversation: leads.thread(l.id),
    sends: db.prepare("SELECT channel, template, at FROM sends WHERE lead_id = ? ORDER BY at").all(l.id),
    crm_commands: db.prepare("SELECT command, at FROM crm_commands WHERE lead_id = ? ORDER BY at").all(l.id),
    outbound_calls: outbox,
    recent_events: recent().filter((e) => e.leadId === l.id).slice(-30),
    open_insights: insights.open().filter((i) => i.lead_ids.includes(l.id)).map((i) => i.title),
  };
}

export const SCHEMA_NOTES = `SQLite tables (read-only to you):
- leads(id, platform [facebook|instagram|linkedin], handle, conversation_id, first_name, email, phone, stage, stage_history JSON [{stage, at}], call_at, call_uri, call_booked_at, profile_json JSON (outreach platform profile), crm_contact_id, sms_opt_out 0/1, business_json JSON (onboarding intake), created_at, updated_at)
- messages(id, lead_id, role [prospect|setter], text, at): the DM conversation, oldest first by id
- sends(lead_id, channel [email|sms], template, at): messages sent right away
- crm_commands(lead_id, command, at): one-time CRM commands, e.g. start:call-reminders:<uri>, start:post-call:<uri>, cancel-call:<uri> (a booking cancelled or moved), cancel-sales, start:onboarding, cancel-sms:opted-out
- outbox(id, target [crm|aop|sms|notify], payload JSON, dry_run 0/1, status (HTTP status, 0 = no response), at): every outbound call. payload.event is the CRM event (contact.upsert, conversation.log, pipeline.stage, email.send, sequence.start, sequence.cancel, contact.lookup)
- provision_jobs(id, lead_id, status, created_at): account builds after onboarding
- insights(key, source, kind, severity, title, detail, suggestion, lead_ids JSON, status [open|resolved|dismissed], first_seen, last_seen)
- seen_events(source, event_id, at): every webhook received
Stages, in order: OUTREACH_SENT (opener sent) → REPLIED → CONTACT_CAPTURED (have email/phone) → CALL_BOOKED → CUSTOMER (paid) → ONBOARDED. Stages only move forward; a lead can skip one. Times are ISO 8601 UTC; use julianday() for durations.`;

type ToolDef = { name: string; description: string; input_schema: { type: "object"; properties: Record<string, unknown>; required: string[]; additionalProperties: false }; run: (input: any) => unknown };

export const TOOLS: ToolDef[] = [
  {
    name: "pipeline_overview",
    description: "The pipeline right now: leads per stage, step-by-step conversion and timing, per-platform numbers, prospects waiting for a reply, stuck leads, calls that didn't close, upcoming calls, hand-offs, opt-outs, cancellations, failing outbound calls, and the open insights (challenges, patterns, suggestions). Start here for any question about how the pipeline is doing.",
    input_schema: { type: "object", properties: {}, required: [], additionalProperties: false },
    run: () => ({ snapshot: snapshot(), open_insights: insights.open() }),
  },
  {
    name: "find_lead",
    description: "Look up leads by id, social handle, email, phone, first name or any text in their outreach profile. One match returns the full record: lead, DM conversation, emails/SMS sent, CRM commands, outbound calls, recent events and open insights. Several matches return short summaries.",
    input_schema: { type: "object", properties: { query: { type: "string", description: "id, @handle, email, phone, name or profile text" } }, required: ["query"], additionalProperties: false },
    run: ({ query }: { query: string }) => {
      const found = findLeads(String(query ?? ""));
      if (!found.length) return { matches: 0 };
      if (found.length === 1) return leadDossier(found[0]);
      return { matches: found.length, leads: found.map((l) => ({ id: l.id, handle: l.handle, platform: l.platform, first_name: l.first_name, email: l.email, stage: l.stage, updated_at: l.updated_at })) };
    },
  },
  {
    name: "query_database",
    description: `Run one read-only SQLite SELECT for anything the other tools don't answer (counts, lists, trends by day, text search in conversations). At most ${MAX_ROWS} rows come back.\n\n${SCHEMA_NOTES}`,
    input_schema: { type: "object", properties: { sql: { type: "string", description: "One SELECT or WITH ... SELECT statement" } }, required: ["sql"], additionalProperties: false },
    run: ({ sql }: { sql: string }) => readQuery(String(sql ?? "")),
  },
  {
    name: "recent_events",
    description: "The pipeline's event log (newest last): webhooks in, calls out, AI results, stage changes and insights. Kept in memory, so it covers recent activity since the last restart only; the database covers everything.",
    input_schema: {
      type: "object",
      properties: { lead_id: { type: "string", description: "Only this lead's events" }, limit: { type: "integer", description: "How many, default 50, max 200" } },
      required: [], additionalProperties: false,
    },
    run: ({ lead_id, limit }: { lead_id?: string; limit?: number }) => {
      const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return recent().filter((e) => !lead_id || e.leadId === lead_id).slice(-n);
    },
  },
];

/** Run a tool by name. Errors come back as text so the model can correct itself. */
export function runTool(name: string, input: unknown): { content: string; is_error: boolean } {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { content: `Unknown tool ${name}`, is_error: true };
  try {
    let text = JSON.stringify(tool.run(input ?? {}));
    if (text.length > MAX_OUT) text = text.slice(0, MAX_OUT) + `…[cut: ${text.length - MAX_OUT} more characters; narrow the question]`;
    return { content: text, is_error: false };
  } catch (e) {
    return { content: e instanceof Error ? e.message : String(e), is_error: true };
  }
}
