// Rule-based insights: what the assistant raises on its own, from the snapshot alone. They are
// cheap, so they are re-checked whenever something happens in the pipeline. Each has a stable key,
// so the same problem stays one insight while it lasts instead of a new alert every time.
import type { Stage } from "../core/stages";
import type { LeadRef, Snapshot } from "./metrics";
import { CALL_NO_CLOSE_HOURS, STUCK_AFTER_HOURS } from "./metrics";
import type { Insight } from "./types";

/** Patterns are only claimed from at least this many leads; fewer is noise. */
export const MIN_SAMPLE = 5;

const STAGE_LABEL: Record<Stage, string> = {
  OUTREACH_SENT: "Opener sent", REPLIED: "Replied", CONTACT_CAPTURED: "Contact captured",
  CALL_BOOKED: "Call booked", CUSTOMER: "Paid", ONBOARDED: "Onboarded",
};
export const stageLabel = (s: Stage) => STAGE_LABEL[s];

const names = (refs: LeadRef[], max = 4) => {
  const shown = refs.slice(0, max).map((r) => r.first_name ? `${r.first_name} (${r.handle})` : r.handle);
  return shown.join(", ") + (refs.length > max ? ` and ${refs.length - max} more` : "");
};
const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const hrs = (h: number) => (h >= 48 ? `${Math.round(h / 24)} days` : `${Math.round(h)}h`);

/** What to do about the biggest drop-off, per step. */
const DROP_FIX: Partial<Record<Stage, string>> = {
  OUTREACH_SENT: "Few people answer the opener. Test a shorter, more personal opener that asks one question, and compare reply rates per platform before scaling volume.",
  REPLIED: "People reply but don't hand over an email or phone. Have the setter ask for contact details earlier, or send the booking link sooner so Calendly captures them.",
  CONTACT_CAPTURED: "Leads with contact details aren't booking. Start a short 'pick a time' email + SMS nudge at the moment contact is captured (scheduled at that trigger, cancelled when they book).",
  CALL_BOOKED: "Calls aren't turning into payments. Send the checkout link during or right after the call, and log each call's outcome in the CRM so the post-call sequence can be tuned.",
  CUSTOMER: "Customers pay but don't finish onboarding. Shorten the onboarding chat, and text the link again the same day if it isn't done.",
};

export function detect(s: Snapshot): Insight[] {
  const out: Insight[] = [];
  const add = (i: Omit<Insight, "source">) => out.push({ ...i, source: "rules" });

  // ---- Challenges: something needs a person now ----
  if (s.unanswered.length) {
    const oldest = s.unanswered[0];
    add({
      key: "unanswered", kind: "challenge", severity: oldest.hours >= 1 ? "high" : "medium",
      title: `${plural(s.unanswered.length, "prospect")} waiting for a reply`,
      detail: `Nobody has answered ${names(s.unanswered)}. The longest has waited ${hrs(oldest.hours)}. These were handed to the team (the setter wasn't sure, the lead is already a customer, or the CRM says do-not-contact).`,
      suggestion: "Answer them in the outreach inbox now: reply speed is the biggest driver of booking. If the same question keeps getting handed off, add the answer to the setter prompt so it can handle it next time.",
      lead_ids: s.unanswered.map((u) => u.id),
    });
  }

  for (const f of s.outbound_failures) {
    add({
      key: `outbound-failing:${f.target}`, kind: "challenge", severity: "high",
      title: `${f.target.toUpperCase()} calls are failing (${f.count} in 24h)`,
      detail: `The last failure was at ${f.last_at} with status ${f.last_status || "no response"}. Providers retry the webhooks behind these, but messages and stage updates are held until the ${f.target.toUpperCase()} accepts them.`,
      suggestion: `Check the ${f.target.toUpperCase()} webhook URL and credentials, and whether the service is up. Once it answers again, the next provider retry catches up on its own.`,
      lead_ids: [],
    });
  }

  for (const [stage, refs] of Object.entries(s.stuck) as [Stage, LeadRef[]][]) {
    const limit = STUCK_AFTER_HOURS[stage]!;
    const fix: Partial<Record<Stage, string>> = {
      REPLIED: "Send a follow-up DM that asks for the best email to send times to, or drop the booking link straight in.",
      CONTACT_CAPTURED: "Text or email them the booking link with two suggested times. A 'pick a time' nudge sequence started at contact capture would catch these automatically.",
      CUSTOMER: "These people have paid. Call or text them today with the onboarding link; a stalled paid customer is the most expensive lead to lose.",
    };
    add({
      key: `stuck:${stage}`, kind: "challenge", severity: stage === "CUSTOMER" ? "high" : "medium",
      title: `${plural(refs.length, "lead")} stuck at "${stageLabel(stage)}" for over ${hrs(limit)}`,
      detail: `${names(refs)}. The longest has been there ${hrs(refs[0].hours)}.`,
      suggestion: fix[stage]!,
      lead_ids: refs.map((r) => r.id),
    });
  }

  if (s.calls_no_close.length) {
    add({
      key: "calls-no-close", kind: "challenge", severity: "medium",
      title: `${plural(s.calls_no_close.length, "call")} happened but hasn't paid`,
      detail: `${names(s.calls_no_close)} had their call over ${CALL_NO_CLOSE_HOURS}h ago and there is no payment yet.`,
      suggestion: "Find out what happened on each call (no-show, not a fit, thinking it over) and log it in the CRM. Send the checkout link personally to anyone still interested.",
      lead_ids: s.calls_no_close.map((r) => r.id),
    });
  }

  // ---- Patterns: what the numbers say, once there are enough of them ----
  // Only leads that have had time to move on count, so a fresh batch doesn't look like a drop-off.
  const measurable = s.steps.filter((st) => st.decided >= MIN_SAMPLE && st.decided_rate !== null && st.from !== "OUTREACH_SENT");
  const worst = measurable.sort((a, b) => a.decided_rate! - b.decided_rate!)[0];
  if (worst && worst.decided_rate! < 70) {
    add({
      key: `dropoff:${worst.from}`, kind: "pattern", severity: worst.decided_rate! < 35 ? "high" : "medium",
      title: `Biggest drop-off: ${stageLabel(worst.from)} → ${stageLabel(worst.to)} (${worst.decided_rate}% move on)`,
      detail: `Of ${worst.decided} leads that reached "${stageLabel(worst.from)}" and had time to move on, ${worst.advanced} did.` +
        (worst.median_hours !== null ? ` Those that did took a median of ${hrs(worst.median_hours)}.` : ""),
      suggestion: DROP_FIX[worst.from]!,
      lead_ids: [],
    });
  }

  const opener = s.steps[0];
  if (opener.decided >= MIN_SAMPLE * 4 && opener.decided_rate !== null && opener.decided_rate < 10) {
    add({
      key: "low-reply-rate", kind: "pattern", severity: "medium",
      title: `Only ${opener.decided_rate}% reply to the opener`,
      detail: `${opener.advanced} of ${opener.decided} people answered the first DM within 3 days.`,
      suggestion: DROP_FIX.OUTREACH_SENT!,
      lead_ids: [],
    });
  }

  const comparable = s.platforms.filter((p) => p.replied >= MIN_SAMPLE && p.booking_rate !== null);
  if (comparable.length >= 2) {
    const sorted = [...comparable].sort((a, b) => b.booking_rate! - a.booking_rate!);
    const best = sorted[0], low = sorted[sorted.length - 1];
    if (best.booking_rate! - low.booking_rate! >= 15) {
      add({
        key: `platform-gap:${best.platform}:${low.platform}`, kind: "pattern", severity: "medium",
        title: `${cap(best.platform)} books ${best.booking_rate}% of replies; ${cap(low.platform)} only ${low.booking_rate}%`,
        detail: `${cap(best.platform)}: ${best.booked} booked from ${best.replied} replies. ${cap(low.platform)}: ${low.booked} from ${low.replied}.`,
        suggestion: `Move outreach volume toward ${cap(best.platform)}, and compare the ${cap(low.platform)} opener and audience with what works on ${cap(best.platform)}.`,
        lead_ids: [],
      });
    }
  }

  const toBook = s.steps.find((st) => st.from === "CONTACT_CAPTURED");
  if (toBook && toBook.advanced >= MIN_SAMPLE && toBook.median_hours !== null && toBook.median_hours > 24) {
    add({
      key: "slow-to-book", kind: "pattern", severity: "low",
      title: `Booking takes a median of ${hrs(toBook.median_hours)} after contact capture`,
      detail: "The longer the gap between handing over contact details and booking, the more leads go cold.",
      suggestion: "Offer two specific times in the same message as the booking link, and send the link by SMS as well as DM.",
      lead_ids: [],
    });
  }

  if (s.reached.CALL_BOOKED >= MIN_SAMPLE && s.booking_cancellations / s.reached.CALL_BOOKED >= 0.25) {
    add({
      key: "cancellations", kind: "pattern", severity: "medium",
      title: `${Math.round((s.booking_cancellations / s.reached.CALL_BOOKED) * 100)}% of booked calls get cancelled or moved`,
      detail: `${s.booking_cancellations} cancellations against ${s.reached.CALL_BOOKED} bookings.`,
      suggestion: "Ask for a quick confirmation reply in the 24h reminder, and keep calls within 48h of booking: far-off calls are cancelled more.",
      lead_ids: [],
    });
  }

  if (s.reached.REPLIED >= MIN_SAMPLE && s.opt_outs / s.reached.REPLIED >= 0.15) {
    add({
      key: "opt-outs", kind: "pattern", severity: "medium",
      title: `${Math.round((s.opt_outs / s.reached.REPLIED) * 100)}% of people who reply ask to stop`,
      detail: `${s.opt_outs} opt-outs from ${s.reached.REPLIED} replies.`,
      suggestion: "Tighten who gets the opener (niche, location, follower range) and make it less salesy; a high opt-out rate also risks the outreach accounts.",
      lead_ids: [],
    });
  }

  // ---- Suggestions: ways to make the workflow itself work better ----
  if (s.replies_total >= MIN_SAMPLE && s.handoffs.total / s.replies_total >= 0.3) {
    add({
      key: "handoff-rate", kind: "suggestion", severity: "low",
      title: `The setter hands off ${Math.round((s.handoffs.total / s.replies_total) * 100)}% of replies to a person`,
      detail: `${s.handoffs.total} hand-offs from ${s.replies_total} prospect messages. Each one waits for someone on the team.`,
      suggestion: "Read the handed-off threads, find the questions that come up repeatedly (pricing, results, how it works) and add approved answers to the setter prompt.",
      lead_ids: [],
    });
  }

  if (s.upcoming_calls.length) {
    const soon = s.upcoming_calls.filter((c) => c.hours > -24);
    if (soon.length) {
      add({
        key: "calls-next-24h", kind: "suggestion", severity: "low",
        title: `${plural(soon.length, "call")} in the next 24 hours`,
        detail: soon.map((c) => `${c.first_name ?? c.handle} at ${c.call_at}`).join("; "),
        suggestion: "Read each lead's thread and CRM record before the call (ask me for a call brief on any of them).",
        lead_ids: soon.map((c) => c.id),
      });
    }
  }

  return out;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Order for display: challenges first, then by severity. */
export function rank(list: Insight[]) {
  const k = { challenge: 0, pattern: 1, suggestion: 2 }, v = { high: 0, medium: 1, low: 2 };
  return [...list].sort((a, b) => k[a.kind] - k[b.kind] || v[a.severity] - v[b.severity]);
}
