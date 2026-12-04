// The pipeline's event log. Every webhook in, every call out, every AI result and every
// stage change is emitted here. The showcase page streams it over /events.
import { EventEmitter } from "node:events";
import { nowIso } from "./clock";

export type EventDir = "in" | "out" | "ai" | "state" | "job" | "insight";
export type PipelineEvent = {
  id: number;
  at: string;
  dir: EventDir;
  source: string;       // "aop", "crm", "stripe", "ai", "core", ...
  summary: string;      // one human-readable line
  leadId?: string;
  data?: unknown;
};

const bus = new EventEmitter();
bus.setMaxListeners(100);
const ring: PipelineEvent[] = [];
let seq = 0;

export function emit(e: Omit<PipelineEvent, "id" | "at">): PipelineEvent {
  const ev = { id: ++seq, at: nowIso(), ...e };
  ring.push(ev);
  if (ring.length > 500) ring.shift();
  bus.emit("event", ev);
  return ev;
}

export const recent = (sinceId = 0) => ring.filter((e) => e.id > sinceId);

export function subscribe(fn: (e: PipelineEvent) => void) {
  bus.on("event", fn);
  return () => { bus.off("event", fn); };
}

export function clearEvents() { ring.length = 0; }
