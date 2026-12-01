// The one place a lead's stage changes. Every change is mirrored to the CRM and the event log.
import { getDb } from "../db";
import { nowIso } from "../lib/clock";
import { emit } from "../lib/events";
import { crm } from "../connectors/crm";
import { leads, type Lead } from "./leads";
import { ALLOWED, type Stage } from "./stages";

export { STAGES, ALLOWED, type Stage } from "./stages";

export const canAdvance = (from: Stage, to: Stage) => ALLOWED[from].includes(to);

export type AdvanceResult = { lead: Lead; changed: boolean };

/**
 * Move a lead forward. Returns changed=false (and does nothing) when the move isn't allowed,
 * e.g. a Calendly booking that arrives after the lead already paid.
 */
export async function advance(id: string, to: Stage, extra: { call_at?: string } = {}): Promise<AdvanceResult> {
  const lead = leads.findById(id);
  if (!lead) throw new Error(`advance: unknown lead ${id}`);
  if (lead.stage === to || !canAdvance(lead.stage, to)) {
    emit({ dir: "state", source: "core", leadId: id, summary: `ignored ${lead.stage} → ${to} (not allowed)` });
    return { lead, changed: false };
  }
  const at = nowIso();
  const history = [...lead.stage_history, { stage: to, at }];
  getDb().prepare("UPDATE leads SET stage = ?, stage_history = ?, call_at = COALESCE(?, call_at), updated_at = ? WHERE id = ?")
    .run(to, JSON.stringify(history), extra.call_at ?? null, at, id);
  const updated = leads.findById(id)!;
  emit({ dir: "state", source: "core", leadId: id, summary: `stage ${lead.stage} → ${to}`, data: { from: lead.stage, to } });
  await crm.setStage(updated, to);
  return { lead: updated, changed: true };
}
