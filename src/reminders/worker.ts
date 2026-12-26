import type { ConversationRepo } from "../db/repo.js";
import { getReminderTemplate } from "./templates.js";
import { normalizeLanguage } from "../conversations/opening.js";

export type ReminderWorkerDeps = {
  repo: ConversationRepo;
  intervalMs?: number;
  batchSize?: number;
  now?: () => Date;
  logger?: { info: (obj: unknown, msg: string) => void; error: (obj: unknown, msg: string) => void };
};

// Conversation/agent-state conditions under which a claimed reminder must not be sent.
const SKIP_CONVERSATION_STATUSES = new Set([
  "resolved",
  "closed",
  "handed_over",
  "opted_out",
  "ops_followup",
]);

export function startReminderWorker(deps: ReminderWorkerDeps): { stop: () => Promise<void> } {
  const intervalMs = deps.intervalMs ?? 30_000;
  const batchSize = deps.batchSize ?? 20;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> | null = null;

  const tick = async () => {
    if (stopped) return;
    try {
      const nowIso = (deps.now?.() ?? new Date()).toISOString();
      const due = await deps.repo.claimDueReminders(nowIso, batchSize);
      // Once rows are claimed they MUST be drained even if stop() was called while
      // claim was in flight; otherwise claimed reminders are silently dropped.
      for (const r of due) {
        try {
          // Defense in depth: opt-out may have arrived after claim but before send.
          if (r.customerHash && (await deps.repo.isOptedOut(r.tenantKey, r.customerHash))) {
            await deps.repo.cancelReminder(r.conversationId);
            continue;
          }
          // Re-load the conversation and agent state: the conversation may have
          // been resolved/closed/handed over/opt-out/ops-paused after the claim.
          const conv = await deps.repo.getConversation(r.conversationId, r.tenantKey);
          const agentState = await deps.repo.getAgentState(r.conversationId);
          if (
            !conv ||
            SKIP_CONVERSATION_STATUSES.has(conv.status) ||
            agentState?.optedOut === true ||
            agentState?.handedOver === true ||
            agentState?.opsPaused === true
          ) {
            await deps.repo.cancelReminder(r.conversationId);
            continue;
          }
          const lang = normalizeLanguage(r.language ?? "en");
          const text = getReminderTemplate(lang);
          await deps.repo.appendMessage({
            conversationId: r.conversationId,
            tenantKey: r.tenantKey,
            role: "agent",
            text,
            language: lang,
          });
          await deps.repo.appendTimelineEvent({
            tenantKey: r.tenantKey,
            conversationId: r.conversationId,
            awb: r.awb,
            eventType: "reminder_sent",
            detail: { reminder_id: r.id },
          });
          await deps.repo.markReminderSent(r.id, (deps.now?.() ?? new Date()).toISOString());
          // Mark case for ops follow-up; customer may still reply and resume normal flow.
          await deps.repo.markConversationOpsFollowup({
            conversationId: r.conversationId,
            tenantKey: r.tenantKey,
            reason: "reminder_sent_ops_followup",
          });
          // cancel any other pending reminder state (defensive; only one exists)
          await deps.repo.cancelReminder(r.conversationId);
          deps.logger?.info({ reminder_id: r.id, conversation_id: r.conversationId }, "reminder sent");
        } catch (err) {
          deps.logger?.error({ err, reminder_id: r.id }, "reminder send failed");
        }
      }
    } catch (err) {
      deps.logger?.error({ err }, "reminder worker tick failed");
    }
  };

  const runTick = () => {
    if (inFlight) return; // avoid overlapping ticks
    inFlight = tick().finally(() => {
      inFlight = null;
    });
  };

  timer = setInterval(() => {
    void runTick();
  }, intervalMs);
  // don't keep process alive just for reminders in tests
  (timer as unknown as { unref?: () => void }).unref?.();

  return {
    stop: async () => {
      stopped = true;
      if (timer) clearInterval(timer);
      // Wait for any in-flight tick to finish draining claimed reminders.
      if (inFlight) await inFlight;
    },
  };
}
