// Everything outside src/ai calls the AI through this object, so tests can swap in a fake:
//   ai.draftReply = async () => ({ message: "hi", intent: "interested", handoff_to_human: false });
// and restore it afterwards with resetAi().
import * as agents from "./agents";

export const ai = {
  draftReply: agents.draftReply,
  extractIntake: agents.extractIntake,
};

export function resetAi() {
  ai.draftReply = agents.draftReply;
  ai.extractIntake = agents.extractIntake;
}

export * from "./schemas";
export type { ReplyContext } from "./context";
