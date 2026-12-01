// Timed emails and texts. Runs every minute; the demo calls it after moving the clock.
// A lead's stage is the switch: each stage has its own sequence, so once someone pays
// (CUSTOMER) the sales sequences simply stop applying to them.
import { crm } from "../connectors/crm";
import { sendSms } from "../connectors/sms";
import { advance } from "../core/leadMachine";
import { leads, type Lead } from "../core/leads";
import { DAY, HOUR, MINUTE, now } from "../lib/clock";
import { emit } from "../lib/events";

/** The whole flow in one place: what goes out, and when. */
export const SEQUENCES = {
  // CALL_BOOKED: relative to the call time.
  reminder24h: { template: "reminder-24h", before: DAY },
  reminder1h: { template: "reminder-1h", before: HOUR }, // also sent as an SMS
  callDoneAfter: 45 * MINUTE, // the call is assumed finished this long after it starts

  // CALL_DONE: day 1 goes out right after the call, then one per day.
  followUps: { templates: ["post-call-day-1", "post-call-day-2", "post-call-day-3", "post-call-day-4"], every: DAY },

  // CUSTOMER / ONBOARDED: relative to the purchase.
  checkIn: { template: "welcome-check-in", after: 2 * DAY },
} as const;

type Did = (what: string) => void;

async function email(lead: Lead, template: string, did: Did) {
  if (await crm.sendEmail(lead, template)) did(`email ${template}`);
}

async function callBooked(lead: Lead, did: Did) {
  if (!lead.call_at) return;
  const callAt = Date.parse(lead.call_at), t = now().getTime();
  const { reminder24h, reminder1h, callDoneAfter } = SEQUENCES;

  if (t < callAt) {
    // A booking made inside the last 24h already got its confirmation; a "see you tomorrow" would be noise.
    // This is when the current booking was made, so a late reschedule counts as a fresh booking.
    const bookedAt = lead.call_booked_at ?? leads.stageAt(lead, "CALL_BOOKED");
    const bookedEarlyEnough = bookedAt !== null && Date.parse(bookedAt) < callAt - reminder24h.before;
    // Once the 1h window opens the 24h reminder is stale; sending both at once reads as spam.
    const in24hWindow = t >= callAt - reminder24h.before && t < callAt - reminder1h.before;
    if (bookedEarlyEnough && in24hWindow) await email(lead, reminder24h.template, did);
    if (t >= callAt - reminder1h.before) {
      await email(lead, reminder1h.template, did);
      if (await sendSms(lead, "reminder-1h")) did("sms reminder-1h");
    }
    return;
  }

  if (t >= callAt + callDoneAfter) {
    const { lead: updated, changed } = await advance(lead.id, "CALL_DONE");
    if (!changed) return;
    did("stage CALL_DONE");
    await callDone(updated, did); // day 1 can go out in the same tick
  }
}

async function callDone(lead: Lead, did: Did) {
  const doneAt = leads.stageAt(lead, "CALL_DONE");
  if (!doneAt) return;
  const { templates, every } = SEQUENCES.followUps;
  // Only the latest due day: after missed ticks we don't burst several emails, and earlier days are dropped.
  const dueDay = Math.min(Math.floor((now().getTime() - Date.parse(doneAt)) / every) + 1, templates.length);
  if (dueDay >= 1) await email(lead, templates[dueDay - 1], did);
}

async function customer(lead: Lead, did: Did) {
  const boughtAt = leads.stageAt(lead, "CUSTOMER");
  if (boughtAt && now().getTime() >= Date.parse(boughtAt) + SEQUENCES.checkIn.after) {
    await email(lead, SEQUENCES.checkIn.template, did);
  }
}

/** Runs every minute in production; the demo calls it after moving the clock. Returns what it did. */
export async function tick(): Promise<string[]> {
  const actions: string[] = [];
  for (const { id } of leads.all()) {
    // Re-read: a webhook may have moved this lead (e.g. to CUSTOMER) since the list was loaded.
    const lead = leads.findById(id);
    if (!lead) continue;
    const did: Did = (what) => {
      const summary = `${id} ${what}`;
      actions.push(summary);
      emit({ dir: "job", source: "jobs", leadId: id, summary });
    };
    try {
      if (lead.stage === "CALL_BOOKED") await callBooked(lead, did);
      else if (lead.stage === "CALL_DONE") await callDone(lead, did);
      else if (lead.stage === "CUSTOMER" || lead.stage === "ONBOARDED") await customer(lead, did);
    } catch (err) {
      // One bad lead must not stop everyone else's reminders.
      emit({ dir: "job", source: "jobs", leadId: id, summary: `sequence failed for ${id}: ${(err as Error).message}` });
    }
  }
  return actions;
}
