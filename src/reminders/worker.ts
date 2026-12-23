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

export function startReminderWorker(deps: ReminderWorkerDeps): { stop: () => void } {
  const intervalMs = deps.intervalMs ?? 30_000;
  const batchSize = deps.batchSize ?? 20;
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;

  const tick = async () => {
    if (stopped) return;
    try {
      const nowIso = (deps.now?.() ?? new Date()).toISOString();
      const due = await deps.repo.claimDueReminders(nowIso, batchSize);
      for (const r of due) {
        if (stopped) return;
        try {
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
          await deps.repo.appendTimelineEvent({
            tenantKey: r.tenantKey,
            conversationId: r.conversationId,
            awb: r.awb,
            eventType: "takeover",
            detail: { reason: "reminder_sent_ops_followup" },
          });
          // Mark case for ops follow-up; no further messages.
          await deps.repo.markConversationHandedOver({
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

  timer = setInterval(() => { void tick(); }, intervalMs);
  // don't keep process alive just for reminders in tests
  (timer as unknown as { unref?: () => void }).unref?.();

  return {
    stop: () => {
      stopped = true;
      if (timer) clearInterval(timer);
    },
  };
}
