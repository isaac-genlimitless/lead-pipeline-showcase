// Answers without Claude: the public demo (no API key) and the fallback when Claude fails. It
// recognises the common questions (a lead, problems, suggestions, numbers) and answers from the
// same data the tools read. Anything else gets the overview.
import { leads } from "../core/leads";
import { STAGES } from "../core/stages";
import { snapshot } from "./metrics";
import { stageLabel } from "./rules";
import { insights } from "./store";
import { findLeads, leadDossier } from "./tools";
import type { StoredInsight } from "./types";

const bullet = (i: StoredInsight) => `• ${i.title}\n  ${i.detail}\n  → ${i.suggestion}`;

function overview() {
  const s = snapshot();
  if (!s.total_leads) return "There are no leads in the pipeline yet. Once openers go out and people reply, I'll track every stage and flag anything that needs you.";
  const funnel = STAGES.map((st) => `${stageLabel(st)}: ${s.reached[st]}`).join(" → ");
  const lines = [`${s.total_leads} lead${s.total_leads === 1 ? "" : "s"} so far. Reached each stage: ${funnel}.`];
  const steps = s.steps.filter((st) => st.entered && st.rate !== null).map((st) => `${stageLabel(st.from)} → ${stageLabel(st.to)} ${st.rate}%` + (st.median_hours !== null ? ` (median ${st.median_hours}h)` : ""));
  if (steps.length) lines.push(`Step conversion: ${steps.join("; ")}.`);
  const open = insights.open();
  if (open.length) lines.push("", "Needs attention:", ...open.slice(0, 5).map(bullet));
  return lines.join("\n");
}

export function fallbackAnswer(question: string): string {
  const q = question.toLowerCase();
  const open = insights.open();
  const note = "\n\n(Answered by the built-in rules. With an ANTHROPIC_API_KEY set I can answer any question about the pipeline.)";

  // A specific person: try the words that look like a handle, email or name.
  const candidates = question.match(/@[\w.]+|[\w.+-]+@[\w-]+\.[\w.]+|lead_[\w]+|\b[A-Z][a-z]+\b/g) ?? [];
  for (const c of candidates) {
    // A capitalised word only counts as an exact first name, so "What" or "Stripe" don't match profiles.
    const found = /^[A-Z][a-z]+$/.test(c) ? leads.all().filter((l) => l.first_name?.toLowerCase() === c.toLowerCase()) : findLeads(c);
    if (found.length === 1) {
      const d = leadDossier(found[0]);
      const l = d.lead, last = d.conversation.at(-1);
      return [
        `${l.first_name ?? l.handle} (${l.handle} on ${l.platform}) is at "${stageLabel(l.stage)}".`,
        `Contact: ${l.email ?? "no email"}, ${l.phone ?? "no phone"}${l.sms_opt_out ? " (opted out of SMS)" : ""}.`,
        l.call_at ? `Call: ${l.call_at}.` : "",
        `History: ${l.stage_history.map((h) => `${stageLabel(h.stage)} ${h.at}`).join("; ")}.`,
        last ? `Last message (${last.role}, ${last.at}): "${last.text.slice(0, 200)}"` : "",
        d.open_insights.length ? `Flagged: ${d.open_insights.join("; ")}.` : "",
      ].filter(Boolean).join("\n") + note;
    }
  }

  const pick = (kinds: StoredInsight["kind"][]) => open.filter((i) => kinds.includes(i.kind));
  if (/(stuck|wait|problem|challenge|issue|wrong|attention|urgent|risk|fail)/.test(q)) {
    const c = pick(["challenge"]);
    return (c.length ? `${c.length} thing${c.length > 1 ? "s" : ""} need${c.length > 1 ? "" : "s"} attention:\n\n${c.map(bullet).join("\n\n")}` : "Nothing needs attention right now: no one is waiting for a reply, nothing is stuck and every integration is answering.") + note;
  }
  if (/(suggest|improve|better|increase|optimi|effective|faster|more (calls|sales|customers))/.test(q)) {
    const c = pick(["suggestion", "pattern"]);
    return (c.length ? `Here's what I'd change, from the numbers so far:\n\n${c.map(bullet).join("\n\n")}` : "Not enough data for solid suggestions yet: I need at least a handful of leads through each step before I call a pattern.") + note;
  }
  if (/(pattern|trend|platform|conversion|funnel|rate)/.test(q)) {
    const c = pick(["pattern"]);
    return overview() + (c.length ? `\n\nPatterns:\n${c.map(bullet).join("\n\n")}` : "") + note;
  }
  return overview() + note;
}
