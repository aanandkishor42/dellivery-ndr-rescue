import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { ConversationRepo, HealthChecker } from "../db/repo.js";
import { encryptTmsKeyForConversation } from "../lib/tmsKeyStore.js";
import { TmsClientRegistry, TmsHttpError } from "../tms/index.js";
import { getOpeningMessage, normalizeLanguage } from "../conversations/opening.js";
import type { TmsNdrItem } from "../tms/types.js";
import { loadConversationTmsKey } from "../lib/tmsKeyStore.js";
import {
  initialAgentState,
  runAgentTurn,
  type AgentDeps,
  type AgentOutcomeAction,
  type AgentPhase,
  type AgentState,
  type AgentTurnResult,
  type CollectedFields,
} from "../agent/stateMachine.js";
import { TEMPLATES, type AddressField } from "../agent/templates.js";
import { guardOutbound } from "../agent/guards.js";
import { tmsPincodeChecker } from "../agent/validators.js";
import { maskForPrompt } from "../lib/piiPrompt.js";
import { customerHashFromNdrItem } from "../lib/optOut.js";
import { emptyUsage } from "../llm/types.js";
import { executeWriteback, isTerminalConversationStatus, alreadyHandledReply, honestUnknownReply } from "../writeback/execute.js";
import { handleLateStop } from "../writeback/lateStop.js";

const startSchema = z.object({
  awb: z.string().min(1).max(64),
  tms_api_key: z.string().min(1).max(256),
});

const messageSchema = z.object({
  text: z.string().min(1),
});

type EvalDeps = {
  tmsRegistry: TmsClientRegistry;
  repo: ConversationRepo & HealthChecker;
  env: {
    EVAL_HOOKS_ENABLED: boolean;
    TMS_KEY_ENCRYPTION_SECRET: string;
    OPT_OUT_HASH_SECRET: string;
    REMINDER_DELAY_MINUTES_DEFAULT: number;
    REMINDER_DELAY_SECONDS_OVERRIDE?: number;
  };
  agentDeps: AgentDeps;
  now?: () => Date;
};

function errorJson(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message } });
}

function stateFromRecord(
  record: Awaited<ReturnType<ConversationRepo["getAgentState"]>>,
  conv: { reasonCode: string; language?: string | null },
): AgentState {
  if (!record) {
    return initialAgentState(conv.reasonCode, normalizeLanguage(conv.language));
  }
  return {
    reasonCode: record.reasonCode,
    language: normalizeLanguage(record.language ?? conv.language),
    phase: record.state as AgentPhase,
    collected: (record.collected ?? {}) as CollectedFields,
    pendingAction: (record.pendingAction as AgentOutcomeAction | null) ?? null,
    askedFor: (record.askedFor as AddressField | null) ?? null,
    pincodeRetries: record.pincodeRetries ?? 0,
    redirectCount: record.redirectCount,
    optedOut: record.optedOut,
    handedOver: record.handedOver,
  };
}

// Per-conversation in-process lock/queue to prevent concurrent/out-of-order double writes.
const conversationLocks = new Map<string, Promise<void>>();
async function withConversationLock<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
  const prev = conversationLocks.get(conversationId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => current);
  conversationLocks.set(conversationId, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (conversationLocks.get(conversationId) === tail) {
      conversationLocks.delete(conversationId);
    }
  }
}

function reminderDueAtIso(env: EvalDeps["env"], now: Date): string {
  const ms = env.REMINDER_DELAY_SECONDS_OVERRIDE
    ? env.REMINDER_DELAY_SECONDS_OVERRIDE * 1000
    : env.REMINDER_DELAY_MINUTES_DEFAULT * 60 * 1000;
  return new Date(now.getTime() + ms).toISOString();
}

function shouldScheduleReminder(result: AgentTurnResult, convStatus: string): boolean {
  if (isTerminalConversationStatus(convStatus)) return false;
  if (result.state.handedOver || result.state.optedOut) return false;
  if (result.outcome.status === "ready_to_write") return false;
  if (result.outcome.action === "opt_out") return false;
  return true;
}

function safeTimelineTextMasked(text: string, known: { line1?: string; landmark?: string; city?: string; pincode?: string }): string {
  // Store only masked text in timeline; never plaintext PII.
  return maskForPrompt(text, {
    addressLine1: known.line1,
    landmark: known.landmark,
    city: known.city,
    pincode: known.pincode,
  }).text;
}

export function registerEvalRoutes(app: FastifyInstance, deps: EvalDeps): void {
  if (!deps.env.EVAL_HOOKS_ENABLED) return; // exact paths return 404 when disabled

  app.post("/api/eval/conversations", async (request, reply) => {
    const parsed = startSchema.safeParse(request.body);
    if (!parsed.success) {
      return errorJson(reply, 400, "BAD_BODY", "awb and tms_api_key are required");
    }

    const { awb, tms_api_key: apiKey } = parsed.data;
    const { tenantKey, tmsKeyEncrypted } = encryptTmsKeyForConversation(
      apiKey,
      deps.env.TMS_KEY_ENCRYPTION_SECRET,
    );

    let ndr: TmsNdrItem | undefined;
    try {
      const tms = deps.tmsRegistry.forApiKey(apiKey);
      const res = await tms.listNdr({ awb });
      ndr = res.data[0];
    } catch (err) {
      if (err instanceof TmsHttpError) {
        if (err.status === 401) {
          return errorJson(reply, 401, "TMS_UNAUTHORIZED", "TMS rejected the API key");
        }
        if (err.status === 404) {
          return errorJson(reply, 404, "TMS_NOT_FOUND", "TMS could not find the shipment");
        }
        if (err.status === 429) {
          return errorJson(reply, 502, "TMS_UNAVAILABLE", "TMS is rate limiting requests");
        }
        if (err.status >= 500) {
          return errorJson(reply, 502, "TMS_UNAVAILABLE", "TMS is unavailable");
        }
        return errorJson(reply, 400, "TMS_BAD_REQUEST", "TMS rejected the request");
      }
      return errorJson(reply, 502, "TMS_UNAVAILABLE", "TMS is unavailable");
    }

    if (!ndr) {
      return errorJson(reply, 404, "NDR_NOT_FOUND", "No NDR found for this AWB");
    }

    const reasonCode = ndr.reason_code;
    const preferredLang = ndr.customer?.preferred_language ?? null;
    const customerHash = customerHashFromNdrItem(ndr, deps.env.OPT_OUT_HASH_SECRET);

    // A shipment whose TMS record has opted_out=true, or a customer in the durable
    // opt-out registry, must never receive an opening message.
    try {
      const tms = deps.tmsRegistry.forApiKey(apiKey);
      const shipment = await tms.getShipment(ndr.awb ?? awb);
      if (shipment.opted_out === true || (ndr as { opted_out?: boolean }).opted_out === true) {
        if (customerHash) {
          await deps.repo.registerOptOut({
            tenantKey,
            customerHash,
            awb: ndr.awb ?? awb,
            sourceConversationId: null,
            source: "tms_opted_out",
          });
        }
      }
    } catch {
      // If shipment read is unavailable, still consult the durable registry below.
    }

    const optedOut = Boolean(customerHash)
      ? await deps.repo.isOptedOut(tenantKey, customerHash!)
      : (ndr as { opted_out?: boolean }).opted_out === true;

    if (optedOut) {
      try {
        const now = deps.now?.() ?? new Date();
        const conv = await deps.repo.createConversation({
          tenantKey,
          tmsKeyEncrypted,
          awb: ndr.awb ?? awb,
          ndrId: ndr.ndr_id ?? null,
          brand: ndr.brand ?? null,
          reasonCode,
          language: null,
          customerHash,
          existingAddress: ndr.address,
          attemptedAt: ndr.attempted_at ?? null,
          openingText: "",
        });
        await deps.repo.markConversationOptedOut({
          conversationId: conv.id,
          tenantKey,
          at: now.toISOString(),
          source: "registry",
        });
        await deps.repo.cancelReminder(conv.id);
        return reply.code(200).send({ conversation_id: conv.id, messages: [] });
      } catch {
        return errorJson(reply, 500, "INTERNAL", "Could not create conversation");
      }
    }

    const opening = getOpeningMessage({
      reasonCode,
      preferredLanguage: preferredLang,
      customerName: ndr.customer?.name,
      awb: ndr.awb ?? awb,
    });

    try {
      const conv = await deps.repo.createConversation({
        tenantKey,
        tmsKeyEncrypted,
        awb: ndr.awb ?? awb,
        ndrId: ndr.ndr_id ?? null,
        brand: ndr.brand ?? null,
        reasonCode,
        language: opening.language,
        customerHash,
        existingAddress: ndr.address,
        attemptedAt: ndr.attempted_at ?? null,
        openingText: opening.text,
        openingLanguage: opening.language,
      });

      const now = deps.now?.() ?? new Date();
      await deps.repo.appendTimelineEvent({
        tenantKey,
        conversationId: conv.id,
        awb: conv.awb,
        eventType: "conversation_started",
        detail: { reason_code: reasonCode, language: opening.language, ndr_id: ndr.ndr_id ?? null },
      });
      await deps.repo.appendTimelineEvent({
        tenantKey,
        conversationId: conv.id,
        awb: conv.awb,
        eventType: "agent_message",
        detail: { kind: "opening", language: opening.language },
      });
      // Schedule exactly-one reminder (eval endpoints never wait for it).
      await deps.repo.scheduleReminder({
        conversationId: conv.id,
        tenantKey,
        awb: conv.awb,
        dueAt: reminderDueAtIso(deps.env, now),
      });

      return reply.code(200).send({
        conversation_id: conv.id,
        messages: [{ text: opening.text }],
      });
    } catch {
      return errorJson(reply, 500, "INTERNAL", "Could not create conversation");
    }
  });

  app.post<{ Params: { id: string } }>(
    "/api/eval/conversations/:id/messages",
    async (request, reply) => {
      const parsed = messageSchema.safeParse(request.body);
      if (!parsed.success) {
        return errorJson(reply, 400, "BAD_BODY", "text is required");
      }

      const { id } = request.params;
      const { text } = parsed.data;

      return withConversationLock(id, async () => {
        let conv;
        try {
          conv = await deps.repo.getConversation(id);
        } catch {
          return errorJson(reply, 500, "INTERNAL", "Could not load conversation");
        }
        if (!conv) {
          return errorJson(reply, 404, "CONVERSATION_NOT_FOUND", "Conversation not found");
        }

        // Durable opt-out: no agent reply whatsoever after STOP.
        if (conv.status === "opted_out" || (await deps.repo.isOptedOut(conv.tenantKey, conv.customerHash ?? ""))) {
          try {
            await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "customer", text, language: conv.language });
            await deps.repo.markConversationOptedOut({
              conversationId: id,
              tenantKey: conv.tenantKey,
              at: (deps.now?.() ?? new Date()).toISOString(),
              source: "registry",
            });
            await deps.repo.cancelReminder(id);
          } catch { /* still return no messages */ }
          return reply.code(200).send({ messages: [] });
        }

        // STOP is honoured before any "already handled" or takeover-silence branch.
        let stopReply: string | null;
        try {
          stopReply = await handleLateStop(
            {
              repo: deps.repo,
              tmsRegistry: deps.tmsRegistry,
              encryptionSecret: deps.env.TMS_KEY_ENCRYPTION_SECRET,
              optOutHashSecret: deps.env.OPT_OUT_HASH_SECRET,
              now: () => deps.now?.() ?? new Date(),
            },
            conv,
            stateFromRecord(await deps.repo.getAgentState(id), conv),
            text,
          );
        } catch {
          return errorJson(reply, 500, "INTERNAL", "Could not process the opt-out");
        }
        if (stopReply !== null) return reply.code(200).send({ messages: [{ text: stopReply }] });

        const language = normalizeLanguage(conv.language);

        // Closed/resolved/handed-over conversations: polite reply, no LLM, no second write.
        if (isTerminalConversationStatus(conv.status)) {
          const st = await deps.repo.getAgentState(id).catch(() => null);
          const terminalLang = normalizeLanguage(st?.language ?? conv.language);
          // Ops takeover pause: store the customer message but do not reply (and never auto-reply as agent).
          if (conv.status === "handed_over") {
            if (st?.opsPaused) {
              try {
                await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "customer", text, language: conv.language });
                await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "customer_message", detail: { masked: safeTimelineTextMasked(text, {}), ops_paused: true } });
              } catch { /* ignore */ }
              return reply.code(200).send({ messages: [] });
            }
          }
          const replyText = alreadyHandledReply(terminalLang);
          try {
            await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "customer", text, language: conv.language });
            await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "agent", text: replyText, language: terminalLang });
            await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "customer_message", detail: { masked: safeTimelineTextMasked(text, {}) } });
            await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "agent_message", detail: { kind: "already_handled" } });
          } catch {
            // still return polite reply
          }
          return reply.code(200).send({ messages: [{ text: replyText }] });
        }

        let stateRecord;
        let state: AgentState;
        try {
          stateRecord = await deps.repo.getAgentState(id);
          state = stateFromRecord(stateRecord, conv);
        } catch {
          return errorJson(reply, 500, "INTERNAL", "Could not load conversation state");
        }

        // If state is terminal but conversation status wasn't (e.g. restart), be safe.
        if (state.phase === "ready_to_write" || state.optedOut || state.handedOver || state.phase === "closed_opted_out" || state.phase === "closed_abuse" || state.phase === "handed_over") {
          // Allow ready_to_write to fall through only if not already resolved/handed_over by status; status check above covers that.
          if (state.handedOver || state.optedOut || state.phase === "closed_opted_out" || state.phase === "closed_abuse" || state.phase === "handed_over") {
            if (state.optedOut || state.phase === "closed_opted_out") {
              try {
                await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "customer", text, language: conv.language });
                await deps.repo.cancelReminder(id);
              } catch { /* ignore */ }
              return reply.code(200).send({ messages: [] });
            }
            if (stateRecord?.opsPaused) {
              try {
                await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "customer", text, language: conv.language });
                await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "customer_message", detail: { masked: safeTimelineTextMasked(text, {}), ops_paused: true } });
              } catch { /* ignore */ }
              return reply.code(200).send({ messages: [] });
            }
            const handledLang = normalizeLanguage(state.language ?? conv.language);
            const replyText = alreadyHandledReply(handledLang);
            try {
              await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "customer", text, language: conv.language });
              await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "agent", text: replyText, language: handledLang });
            } catch { /* ignore */ }
            return reply.code(200).send({ messages: [{ text: replyText }] });
          }
        }

        // Decrypt the conversation's TMS key only inside this TMS read path (pincode lookup).
        const pincodeChecker = async (pincode: string) => {
          try {
            const apiKey = await loadConversationTmsKey(
              deps.repo,
              id,
              deps.env.TMS_KEY_ENCRYPTION_SECRET,
            );
            return await tmsPincodeChecker(deps.tmsRegistry.forApiKey(apiKey))(pincode);
          } catch {
            return { valid: false, serviceable: false };
          }
        };

        const now = deps.now?.() ?? new Date();
        let result: AgentTurnResult;
        try {
          result = await runAgentTurn(deps.agentDeps, {
            state,
            customerText: text,
            pincodeChecker,
            now,
          });
        } catch {
          const safe = state;
          safe.handedOver = true;
          safe.phase = "handed_over";
          result = {
            replyText: TEMPLATES[language].humanTakeover,
            state: safe,
            outcome: { action: "hand_over", status: "closed", needsHumanTakeover: true },
            modelUsed: null,
            usage: emptyUsage(),
            fallbackUsed: false,
            diagnostics: {
              maskedText: maskForPrompt(text, {
                addressLine1: safe.collected.line1,
                landmark: safe.collected.landmark,
                city: safe.collected.city,
                pincode: safe.collected.pincode,
              }).text,
              extracted: {},
              validation: null,
            },
          };
          deps.agentDeps.logger?.({ model: null, usage: emptyUsage(), fallbackUsed: false, handedOver: true });
        }

        let finalReply = result.replyText;
        let finalOutcome = result.outcome;
        let finalState = result.state;
        let writebackStatus: string | null = null;
        let lastActionType: string | null = null;
        let lastActionIdempotencyKey: string | null = null;
        let writeSucceeded = false;

        // Execute write-back only from ready_to_write outcomes, and opt_out action (opt-out ONLY).
        const shouldWriteback =
          result.outcome.status === "ready_to_write" ||
          result.outcome.action === "opt_out";
        if (shouldWriteback) {
          try {
            const wb = await executeWriteback(
              {
                repo: deps.repo,
                tmsRegistry: deps.tmsRegistry,
                encryptionSecret: deps.env.TMS_KEY_ENCRYPTION_SECRET,
                optOutHashSecret: deps.env.OPT_OUT_HASH_SECRET,
                now: () => deps.now?.() ?? new Date(),
              },
              {
                conversation: conv,
                state: result.state,
                outcomeAction: result.outcome.action,
                collected: result.state.collected,
              },
            );
            if (wb) {
              finalReply = wb.replyText;
              writebackStatus = wb.ledgerStatus;
              lastActionType = wb.actionType;
              lastActionIdempotencyKey = wb.idempotencyKey || null;
              if (wb.status === "succeeded" || wb.status === "already_succeeded") {
                writeSucceeded = true;
                finalState = { ...finalState, phase: "closed_opted_out" as AgentPhase, optedOut: result.outcome.action === "opt_out" ? true : finalState.optedOut };
                if (result.outcome.action !== "opt_out") {
                  finalState = { ...finalState, phase: "ready_to_write" as AgentPhase }; // resolved is tracked on conversation
                }
                // conversation is marked resolved by writeback; keep state consistent
                finalState = { ...finalState, handedOver: false };
                finalOutcome = { ...finalOutcome, status: "closed" };
              } else if (
                wb.status === "failed" &&
                wb.actionType === "reattempt" &&
                wb.customerSafeDetail === "reattempt_date_invalid_at_write_time"
              ) {
                // Invalid reattempt date/slot at write time: re-ask, keep collecting. Do NOT hand over.
                finalState = { ...finalState, handedOver: false, phase: "collecting" as AgentPhase, pendingAction: null, collected: { ...finalState.collected, date: undefined, slot: undefined } };
                finalOutcome = { ...finalOutcome, action: "none", status: "collecting", needsHumanTakeover: false };
              } else {
                // unknown/failed - never claim success
                finalState = { ...finalState, handedOver: true, phase: "handed_over" as AgentPhase };
                finalOutcome = { ...finalOutcome, status: "closed", needsHumanTakeover: true };
              }
            }
          } catch {
            // Writeback threw unexpectedly - never claim success.
            const errLang = normalizeLanguage(finalState.language ?? state.language ?? conv.language);
            finalReply = honestUnknownReply(errLang);
            finalState = { ...finalState, handedOver: true, phase: "handed_over" as AgentPhase };
            finalOutcome = { ...finalOutcome, status: "closed", needsHumanTakeover: true };
            writebackStatus = "unknown";
            try {
              await deps.repo.markConversationHandedOver({ conversationId: id, tenantKey: conv.tenantKey, reason: "writeback_exception" });
              await deps.repo.cancelReminder(id);
              await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "takeover", detail: { reason: "writeback_exception" } });
            } catch { /* ignore */ }
          }
        }

        // General guard: no outbound may claim confirmation unless a write actually succeeded.
        finalReply = guardOutbound(
          finalReply,
          normalizeLanguage(finalState.language ?? state.language ?? conv.language),
          finalState.reasonCode === "CUSTOMER_REFUSED" ? "refused" : "cod",
          { allowConfirmationClaim: writeSucceeded },
        ).text;

        try {
          await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "customer", text, language: conv.language });
          await deps.repo.appendMessage({ conversationId: id, tenantKey: conv.tenantKey, role: "agent", text: finalReply, language: finalState.language });
          await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "customer_message", detail: { masked: safeTimelineTextMasked(text, finalState.collected) } });
          await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "state_transition", detail: { from: state.phase, to: finalState.phase, action: finalOutcome.action, status: finalOutcome.status } });
          await deps.repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: id, awb: conv.awb, eventType: "agent_message", detail: { kind: "reply", action: finalOutcome.action } });

          await deps.repo.saveAgentTurn(
            {
              conversationId: id,
              state: finalState.phase,
              reasonCode: finalState.reasonCode,
              language: finalState.language,
              collected: finalState.collected as Record<string, unknown>,
              pendingAction: finalState.pendingAction,
              askedFor: finalState.askedFor ?? null,
              pincodeRetries: finalState.pincodeRetries ?? 0,
              redirectCount: finalState.redirectCount,
              optedOut: finalState.optedOut,
              handedOver: finalState.handedOver,
              outcomeAction: finalOutcome.action,
              outcomeStatus: finalOutcome.status,
              writebackStatus,
              lastActionType,
              lastActionIdempotencyKey,
            },
            {
              conversationId: id,
              model: result.modelUsed,
              promptTokens: result.usage.promptTokens,
              completionTokens: result.usage.completionTokens,
              totalTokens: result.usage.totalTokens,
              fallbackUsed: result.fallbackUsed,
              handedOver: finalState.handedOver,
              outcomeAction: finalOutcome.action,
            },
          );

          // Reminder scheduling/cancellation.
          const convAfter = await deps.repo.getConversation(id, conv.tenantKey);
          const statusAfter = convAfter?.status ?? conv.status;
          if (isTerminalConversationStatus(statusAfter) || finalState.handedOver || finalState.optedOut || finalOutcome.status === "ready_to_write" || finalOutcome.status === "closed") {
            await deps.repo.cancelReminder(id);
          } else if (shouldScheduleReminder({ ...result, outcome: finalOutcome, state: finalState }, statusAfter)) {
            await deps.repo.scheduleReminder({ conversationId: id, tenantKey: conv.tenantKey, awb: conv.awb, dueAt: reminderDueAtIso(deps.env, deps.now?.() ?? new Date()) });
          }
        } catch {
          return errorJson(reply, 500, "INTERNAL", "Could not save message");
        }

        return reply.code(200).send({ messages: [{ text: finalReply }] });
      });
    },
  );
}
