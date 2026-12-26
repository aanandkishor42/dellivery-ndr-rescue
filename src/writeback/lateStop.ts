import type { ConversationRecord } from "../db/repo.js";
import type { AgentState } from "../agent/stateMachine.js";
import { TEMPLATES } from "../agent/templates.js";
import { detectOptOut } from "../agent/guards.js";
import { normalizeLanguage } from "../conversations/opening.js";
import { executeWriteback, isTerminalConversationStatus, type WritebackDeps } from "./execute.js";

/**
 * STOP must work at any point, including after a booking, after a handover and
 * while the ops team has taken over. Open conversations handle STOP in the agent
 * turn; this covers the closed ones, which never reach the agent.
 *
 * Returns the reply to send, or null when this is not a late STOP.
 */
export async function handleLateStop(
  deps: WritebackDeps,
  conversation: ConversationRecord,
  state: AgentState,
  text: string,
): Promise<string | null> {
  const closed =
    isTerminalConversationStatus(conversation.status) ||
    state.handedOver ||
    state.phase === "handed_over" ||
    state.phase === "closed_abuse";
  if (!closed || !detectOptOut(text)) return null;

  const { repo } = deps;
  const base = { conversationId: conversation.id, tenantKey: conversation.tenantKey };
  const language = normalizeLanguage(state.language ?? conversation.language);
  const at = (deps.now?.() ?? new Date()).toISOString();

  await repo.appendMessage({ ...base, role: "customer", text, language: conversation.language });
  await repo.appendTimelineEvent({ ...base, awb: conversation.awb, eventType: "customer_message", detail: { kind: "stop" } });

  // Enforce locally first, so the customer is protected even if the TMS call fails.
  await repo.markConversationOptedOut({ ...base, at, source: "stop" });
  try {
    await executeWriteback(deps, { conversation, state, outcomeAction: "opt_out", collected: state.collected });
  } catch {
    // The local opt-out above already stands; the ledger row shows the TMS result.
  }

  const reply = TEMPLATES[language].optOut;
  await repo.appendMessage({ ...base, role: "agent", text: reply, language });
  await repo.appendTimelineEvent({ ...base, awb: conversation.awb, eventType: "agent_message", detail: { kind: "opt_out_confirmed", language } });
  return reply;
}
