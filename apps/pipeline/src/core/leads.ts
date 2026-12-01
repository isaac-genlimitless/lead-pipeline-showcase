// Lead records. One row per person, keyed by their social handle until we learn more.
import { randomUUID } from "node:crypto";
import { getDb } from "../db";
import { nowIso } from "../lib/clock";
import type { Stage } from "./stages";

export type StageEntry = { stage: Stage; at: string };
export type Lead = {
  id: string;
  platform: string;
  handle: string;
  conversation_id: string | null;
  first_name: string | null;
  email: string | null;
  phone: string | null;
  stage: Stage;
  stage_history: StageEntry[];
  call_at: string | null;
  sms_opt_out: boolean;
  business: Record<string, unknown> | null;
  created_at: string;
  updated_at: string;
};
export type Message = { role: "prospect" | "setter"; text: string; at: string };

type Row = Record<string, any>;
function toLead(r: Row | undefined): Lead | null {
  if (!r) return null;
  return {
    id: r.id, platform: r.platform, handle: r.handle, conversation_id: r.conversation_id ?? null,
    first_name: r.first_name ?? null, email: r.email ?? null, phone: r.phone ?? null,
    stage: r.stage, stage_history: JSON.parse(r.stage_history), call_at: r.call_at ?? null,
    sms_opt_out: !!r.sms_opt_out, business: r.business_json ? JSON.parse(r.business_json) : null,
    created_at: r.created_at, updated_at: r.updated_at,
  };
}

export const leads = {
  /** Find or create the lead for a social handle. New leads start at OUTREACH_SENT. */
  upsertByHandle(platform: string, handle: string, conversation_id?: string): Lead {
    const db = getDb();
    const existing = toLead(db.prepare("SELECT * FROM leads WHERE platform = ? AND handle = ?").get(platform, handle) as Row);
    if (existing) {
      if (conversation_id && existing.conversation_id !== conversation_id) leads.update(existing.id, { conversation_id });
      return leads.findById(existing.id)!;
    }
    const at = nowIso(), id = "lead_" + randomUUID().slice(0, 8);
    db.prepare(`INSERT INTO leads (id, platform, handle, conversation_id, stage, stage_history, created_at, updated_at)
                VALUES (?, ?, ?, ?, 'OUTREACH_SENT', ?, ?, ?)`)
      .run(id, platform, handle, conversation_id ?? null, JSON.stringify([{ stage: "OUTREACH_SENT", at }]), at, at);
    return leads.findById(id)!;
  },

  findById: (id: string) => toLead(getDb().prepare("SELECT * FROM leads WHERE id = ?").get(id) as Row),

  findByEmail: (email: string) =>
    toLead(getDb().prepare("SELECT * FROM leads WHERE lower(email) = lower(?) ORDER BY created_at DESC LIMIT 1").get(email) as Row),

  findByConversation: (conversation_id: string) =>
    toLead(getDb().prepare("SELECT * FROM leads WHERE conversation_id = ?").get(conversation_id) as Row),

  all: (): Lead[] => (getDb().prepare("SELECT * FROM leads ORDER BY created_at").all() as Row[]).map((r) => toLead(r)!),

  inStage: (stage: Stage): Lead[] =>
    (getDb().prepare("SELECT * FROM leads WHERE stage = ?").all(stage) as Row[]).map((r) => toLead(r)!),

  /** Patch plain fields. Stage changes must go through advance() in leadMachine.ts. */
  update(id: string, patch: Partial<Pick<Lead, "conversation_id" | "first_name" | "email" | "phone" | "call_at" | "sms_opt_out" | "business">>) {
    const cols: string[] = [], vals: any[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      if (k === "business") { cols.push("business_json = ?"); vals.push(v === null ? null : JSON.stringify(v)); }
      else if (k === "sms_opt_out") { cols.push("sms_opt_out = ?"); vals.push(v ? 1 : 0); }
      else { cols.push(`${k} = ?`); vals.push(v); }
    }
    if (!cols.length) return leads.findById(id);
    cols.push("updated_at = ?"); vals.push(nowIso());
    getDb().prepare(`UPDATE leads SET ${cols.join(", ")} WHERE id = ?`).run(...vals, id);
    return leads.findById(id);
  },

  appendMessage(lead_id: string, role: Message["role"], text: string) {
    getDb().prepare("INSERT INTO messages (lead_id, role, text, at) VALUES (?, ?, ?, ?)").run(lead_id, role, text, nowIso());
  },

  thread: (lead_id: string): Message[] =>
    getDb().prepare("SELECT role, text, at FROM messages WHERE lead_id = ? ORDER BY id").all(lead_id) as Message[],

  /** When did this lead enter `stage`? null if it never did. */
  stageAt: (lead: Lead, stage: Stage) => lead.stage_history.find((h) => h.stage === stage)?.at ?? null,
};

/** Returns true the first time an event id is seen, false on every retry after that. */
export function firstTime(source: string, event_id: string) {
  const r = getDb().prepare("INSERT OR IGNORE INTO seen_events (source, event_id, at) VALUES (?, ?, ?)").run(source, event_id, nowIso());
  return r.changes > 0;
}
