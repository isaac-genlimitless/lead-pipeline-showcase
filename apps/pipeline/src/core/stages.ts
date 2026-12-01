export const STAGES = [
  "OUTREACH_SENT", "REPLIED", "CONTACT_CAPTURED", "CALL_BOOKED",
  "CALL_DONE", "CUSTOMER", "ONBOARDED",
] as const;
export type Stage = (typeof STAGES)[number];

/** Stages only move forward. A late or repeated webhook can't restart a sequence. */
export const ALLOWED: Record<Stage, Stage[]> = {
  OUTREACH_SENT:    ["REPLIED"],
  REPLIED:          ["CONTACT_CAPTURED", "CALL_BOOKED", "CUSTOMER"], // booked or paid via a forwarded link
  CONTACT_CAPTURED: ["CALL_BOOKED", "CUSTOMER"],
  CALL_BOOKED:      ["CALL_DONE", "CUSTOMER"],
  CALL_DONE:        ["CUSTOMER"],
  CUSTOMER:         ["ONBOARDED"],
  ONBOARDED:        [],
};
