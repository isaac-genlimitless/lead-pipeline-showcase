// A controllable clock so tests and the demo can jump forward in time
// ("it's now 2 days later") without waiting.
let fixed: number | null = null;

export const now = (): Date => new Date(fixed ?? Date.now());
export const nowIso = (): string => now().toISOString();
export const setClock = (d: Date | string | null) => { fixed = d === null ? null : new Date(d).getTime(); };
export const advanceClock = (ms: number) => { fixed = (fixed ?? Date.now()) + ms; };

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
