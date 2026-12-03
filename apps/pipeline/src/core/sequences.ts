// Timed messages, decided the moment something happens. Nothing in the pipeline polls or
// keeps a clock: when a trigger fires, it works out when each later message is due and hands
// the CRM a sequence with those exact send times. The CRM sends each step at its time, and a
// later trigger (a reschedule, a cancellation, a payment) cancels what no longer applies.
import { DAY, HOUR, MINUTE } from "../lib/clock";
import type { Lead } from "./leads";

export const TIMING = {
  reminder24hBefore: DAY,
  reminder1hBefore: HOUR,
  callLength: 45 * MINUTE, // follow-ups start this long after the call starts
  followUpEvery: DAY,
  checkInAfter: 2 * DAY, // after the purchase
} as const;

export const FOLLOW_UPS = ["post-call-day-1", "post-call-day-2", "post-call-day-3", "post-call-day-4"] as const;

/** The sequences that belong to one booked call; a reschedule or cancellation stops both. */
export const CALL_SEQUENCES = ["call-reminders", "post-call"] as const;

export type Channel = "email" | "sms";
export type Step = { channel: Channel; template: string; send_at: string };

const at = (ms: number) => new Date(ms).toISOString();
const canText = (lead: Lead) => !!lead.phone && !lead.sms_opt_out;

/** Call booked: a day-before email, then an email and a text an hour before. */
export function callReminders(lead: Lead, callAt: string, bookedAt: Date): Step[] {
  const call = Date.parse(callAt), booked = bookedAt.getTime();
  const steps: Step[] = [];
  // Booked inside the last 24h: the confirmation just went out, so "see you tomorrow" would be noise.
  if (booked < call - TIMING.reminder24hBefore) {
    steps.push({ channel: "email", template: "reminder-24h", send_at: at(call - TIMING.reminder24hBefore) });
  }
  // Booked inside the last hour: the 1h reminder goes out straight away.
  const oneHour = at(Math.max(call - TIMING.reminder1hBefore, booked));
  steps.push({ channel: "email", template: "reminder-1h", send_at: oneHour });
  if (canText(lead)) steps.push({ channel: "sms", template: "reminder-1h", send_at: oneHour });
  return steps;
}

/** Call booked: four daily follow-ups once the call is over. Paying cancels whatever is left. */
export function postCall(callAt: string): Step[] {
  const first = Date.parse(callAt) + TIMING.callLength;
  return FOLLOW_UPS.map((template, i) => ({ channel: "email", template, send_at: at(first + i * TIMING.followUpEvery) }));
}

/** Paid: the check-in two days later. The welcome email and text go out immediately, not here. */
export function onboarding(paidAt: Date): Step[] {
  return [{ channel: "email", template: "welcome-check-in", send_at: at(paidAt.getTime() + TIMING.checkInAfter) }];
}
