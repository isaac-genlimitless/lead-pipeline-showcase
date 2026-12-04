// The numbers behind the assistant: funnel, timings, platform split and the leads that need
// someone. All of it is read straight from the database, so it is true at the moment it is asked.
import { getDb } from "../db";
import { leads, type Lead } from "../core/leads";
import { STAGES, type Stage } from "../core/stages";
import { HOUR, now } from "../lib/clock";

/** How long a lead may sit in a stage before the assistant calls it stuck. */
export const STUCK_AFTER_HOURS: Partial<Record<Stage, number>> = {
  REPLIED: 24,          // they answered the opener, but gave no contact details since
  CONTACT_CAPTURED: 48, // we have their email or phone, but no call booked
  CUSTOMER: 72,         // paid, but onboarding not finished
};
/** How long a lead gets in a stage before not moving on counts as dropping off. */
const DECIDED_AFTER_HOURS: Record<Stage, number> = { OUTREACH_SENT: 72, REPLIED: 24, CONTACT_CAPTURED: 48, CALL_BOOKED: 0, CUSTOMER: 72, ONBOARDED: 0 };
/** A booked call this long in the past with no payment is a call that didn't close. */
export const CALL_NO_CLOSE_HOURS = 24;
/** A prospect message left unanswered this long is waiting on a person. */
export const UNANSWERED_AFTER_MINUTES = 15;

export type LeadRef = { id: string; handle: string; platform: string; first_name: string | null; stage: Stage; since: string; hours: number };
export type StepRate = {
  from: Stage; to: Stage; entered: number; advanced: number; rate: number | null; median_hours: number | null;
  /** Leads that have had time to move on: advanced, or sat in `from` past its waiting time. */
  decided: number;
  /** advanced / decided: the drop-off without counting leads that simply haven't had time yet. */
  decided_rate: number | null;
};
export type PlatformRow = { platform: string; leads: number; replied: number; booked: number; customers: number; reply_rate: number | null; booking_rate: number | null };

export type Snapshot = {
  at: string;
  total_leads: number;
  by_stage: Record<Stage, number>;
  /** How many leads ever got at least this far. Stages only move forward, so current stage = furthest. */
  reached: Record<Stage, number>;
  steps: StepRate[];
  platforms: PlatformRow[];
  unanswered: (LeadRef & { last_message: string })[];
  stuck: Partial<Record<Stage, LeadRef[]>>;
  calls_no_close: LeadRef[];
  upcoming_calls: (LeadRef & { call_at: string })[];
  handoffs: { total: number; last_7_days: number };
  replies_total: number;
  booking_cancellations: number;
  opt_outs: number;
  outbound_failures: { target: string; count: number; last_at: string; last_status: number }[];
};

const idx = (s: Stage) => STAGES.indexOf(s);
const hoursSince = (iso: string) => (now().getTime() - new Date(iso).getTime()) / HOUR;
const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (a: number, b: number) => (b ? Math.round((a / b) * 1000) / 10 : null);

function median(xs: number[]) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return round1(s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2);
}

const ref = (l: Lead, since: string): LeadRef => ({
  id: l.id, handle: l.handle, platform: l.platform, first_name: l.first_name, stage: l.stage, since, hours: round1(hoursSince(since)),
});
const enteredAt = (l: Lead, s: Stage) => leads.stageAt(l, s);

export function snapshot(): Snapshot {
  const db = getDb();
  const all = leads.all();
  const by_stage = Object.fromEntries(STAGES.map((s) => [s, 0])) as Record<Stage, number>;
  const reached = { ...by_stage };
  for (const l of all) {
    by_stage[l.stage]++;
    for (const s of STAGES) if (idx(l.stage) >= idx(s)) reached[s]++;
  }

  // Step to step: of the leads that entered `from`, how many went on, and how long it took.
  // A lead can skip a stage (paid from a forwarded link), so "went on" means reached a later stage.
  const steps: StepRate[] = STAGES.slice(0, -1).map((from, i) => {
    const to = STAGES[i + 1];
    const durations: number[] = [];
    for (const l of all) {
      const a = enteredAt(l, from), b = enteredAt(l, to);
      if (a && b) durations.push((new Date(b).getTime() - new Date(a).getTime()) / HOUR);
    }
    let decided = 0;
    for (const l of all) {
      if (idx(l.stage) >= idx(to)) decided++;
      else if (l.stage === from) {
        // A booked call is decided a day after the call itself; the other stages after their wait.
        const since = from === "CALL_BOOKED" ? l.call_at : enteredAt(l, from);
        const wait = from === "CALL_BOOKED" ? CALL_NO_CLOSE_HOURS : DECIDED_AFTER_HOURS[from];
        if (since && hoursSince(since) >= wait) decided++;
      }
    }
    return {
      from, to, entered: reached[from], advanced: reached[to], rate: pct(reached[to], reached[from]), median_hours: median(durations),
      decided, decided_rate: pct(reached[to], decided),
    };
  });

  const platforms: PlatformRow[] = [...new Set(all.map((l) => l.platform))].sort().map((platform) => {
    const ls = all.filter((l) => l.platform === platform);
    const at = (s: Stage) => ls.filter((l) => idx(l.stage) >= idx(s)).length;
    const replied = at("REPLIED"), booked = at("CALL_BOOKED");
    return { platform, leads: ls.length, replied, booked, customers: at("CUSTOMER"), reply_rate: pct(replied, ls.length), booking_rate: pct(booked, replied) };
  });

  // The newest message per lead. If it came from the prospect, nobody has answered it yet:
  // the setter handed it off, the lead is a customer, or the CRM says do-not-contact.
  const lastMsgs = db.prepare(`
    SELECT m.lead_id, m.role, m.text, m.at FROM messages m
    JOIN (SELECT lead_id, max(id) AS id FROM messages GROUP BY lead_id) x ON x.id = m.id`).all() as { lead_id: string; role: string; text: string; at: string }[];
  const byId = new Map(all.map((l) => [l.id, l]));
  const unanswered = lastMsgs
    .filter((m) => m.role === "prospect" && hoursSince(m.at) * 60 >= UNANSWERED_AFTER_MINUTES && byId.has(m.lead_id))
    .map((m) => ({ ...ref(byId.get(m.lead_id)!, m.at), last_message: m.text.slice(0, 200) }))
    .sort((a, b) => b.hours - a.hours);
  const waitingOnUs = new Set(unanswered.map((u) => u.id));

  const stuck: Snapshot["stuck"] = {};
  for (const [stage, limit] of Object.entries(STUCK_AFTER_HOURS) as [Stage, number][]) {
    const list = all
      .filter((l) => l.stage === stage && !waitingOnUs.has(l.id) && !(stage === "REPLIED" && l.sms_opt_out))
      .map((l) => ref(l, enteredAt(l, stage) ?? l.updated_at))
      .filter((r) => r.hours >= limit)
      .sort((a, b) => b.hours - a.hours);
    if (list.length) stuck[stage] = list;
  }

  const calls_no_close = all
    .filter((l) => l.stage === "CALL_BOOKED" && l.call_at && hoursSince(l.call_at) >= CALL_NO_CLOSE_HOURS)
    .map((l) => ref(l, l.call_at!))
    .sort((a, b) => b.hours - a.hours);
  const upcoming_calls = all
    .filter((l) => l.stage === "CALL_BOOKED" && l.call_at && hoursSince(l.call_at) < 0)
    .map((l) => ({ ...ref(l, l.call_at!), call_at: l.call_at! }))
    .sort((a, b) => a.call_at.localeCompare(b.call_at));

  // A hand-off is logged to the CRM as a conversation whose outbound side is a [bracketed note].
  const logs = db.prepare("SELECT payload, at FROM outbox WHERE target = 'crm' AND payload LIKE '%\"conversation.log\"%'").all() as { payload: string; at: string }[];
  const handoffAts = logs.filter((r) => String(JSON.parse(r.payload).data?.outbound ?? "").startsWith("[")).map((r) => r.at);
  const replies_total = (db.prepare("SELECT count(*) AS n FROM messages WHERE role = 'prospect'").get() as { n: number }).n;

  const outbound_failures = db.prepare(`
    SELECT target, count(*) AS count, max(at) AS last_at,
           (SELECT status FROM outbox o2 WHERE o2.target = o.target AND o2.dry_run = 0 AND (o2.status = 0 OR o2.status >= 400) ORDER BY id DESC LIMIT 1) AS last_status
    FROM outbox o WHERE dry_run = 0 AND (status = 0 OR status >= 400) AND at >= ?
    GROUP BY target`).all(new Date(now().getTime() - 24 * HOUR).toISOString()) as Snapshot["outbound_failures"];

  return {
    at: now().toISOString(),
    total_leads: all.length,
    by_stage, reached, steps, platforms, unanswered, stuck, calls_no_close, upcoming_calls,
    handoffs: { total: handoffAts.length, last_7_days: handoffAts.filter((at) => hoursSince(at) <= 7 * 24).length },
    replies_total,
    booking_cancellations: (db.prepare("SELECT count(*) AS n FROM crm_commands WHERE command LIKE 'cancel-call:%'").get() as { n: number }).n,
    opt_outs: all.filter((l) => l.sms_opt_out).length,
    outbound_failures,
  };
}
