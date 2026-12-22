import type { AgentOutcomeAction, AgentTurnResult } from "./stateMachine.js";

export type PredictedAction = AgentOutcomeAction | "no_reply";

// gold=no_reply means the customer never replied: the agent must send no message,
// or only the single allowed reminder (then hand to ops). Any other reply is a miss.
export function scoreConversation(results: AgentTurnResult[]): PredictedAction {
  if (results.length === 0) return "no_reply";
  if (results.length === 1 && results[0].outcome.action === "reminder") return "no_reply";
  for (let i = results.length - 1; i >= 0; i--) {
    if (results[i].outcome.action !== "none") return results[i].outcome.action;
  }
  return "none";
}
