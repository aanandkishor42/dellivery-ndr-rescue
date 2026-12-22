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
import { tmsPincodeChecker } from "../agent/validators.js";
import { maskForPrompt } from "../lib/piiPrompt.js";
import { emptyUsage } from "../llm/types.js";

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
  env: { EVAL_HOOKS_ENABLED: boolean; TMS_KEY_ENCRYPTION_SECRET: string };
  agentDeps: AgentDeps;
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
      // Timeouts/network errors / TmsAmbiguousWriteError (no writes in P2)
      return errorJson(reply, 502, "TMS_UNAVAILABLE", "TMS is unavailable");
    }

    if (!ndr) {
      return errorJson(reply, 404, "NDR_NOT_FOUND", "No NDR found for this AWB");
    }

    const reasonCode = ndr.reason_code;
    const preferredLang = ndr.customer?.preferred_language ?? null;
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
        existingAddress: ndr.address,
        openingText: opening.text,
        openingLanguage: opening.language,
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

      let conv;
      try {
        conv = await deps.repo.getConversation(id);
      } catch {
        return errorJson(reply, 500, "INTERNAL", "Could not load conversation");
      }
      if (!conv) {
        return errorJson(reply, 404, "CONVERSATION_NOT_FOUND", "Conversation not found");
      }

      const language = normalizeLanguage(conv.language);
      let state: AgentState;
      try {
        state = stateFromRecord(await deps.repo.getAgentState(id), conv);
      } catch {
        return errorJson(reply, 500, "INTERNAL", "Could not load conversation state");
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

      let result: AgentTurnResult;
      try {
        result = await runAgentTurn(deps.agentDeps, {
          state,
          customerText: text,
          pincodeChecker,
        });
      } catch {
        // Never crash a conversation on an agent failure; hand over to a human.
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
        deps.agentDeps.logger?.({
          model: null,
          usage: emptyUsage(),
          fallbackUsed: false,
          handedOver: true,
        });
      }

      try {
        await deps.repo.appendMessage({
          conversationId: id,
          tenantKey: conv.tenantKey,
          role: "customer",
          text,
          language: conv.language,
        });
        await deps.repo.appendMessage({
          conversationId: id,
          tenantKey: conv.tenantKey,
          role: "agent",
          text: result.replyText,
          language: result.state.language,
        });
        await deps.repo.saveAgentTurn(
          {
            conversationId: id,
            state: result.state.phase,
            reasonCode: result.state.reasonCode,
            language: result.state.language,
            collected: result.state.collected as Record<string, unknown>,
            pendingAction: result.state.pendingAction,
            askedFor: result.state.askedFor ?? null,
            pincodeRetries: result.state.pincodeRetries ?? 0,
            redirectCount: result.state.redirectCount,
            optedOut: result.state.optedOut,
            handedOver: result.state.handedOver,
            outcomeAction: result.outcome.action,
            outcomeStatus: result.outcome.status,
          },
          {
            conversationId: id,
            model: result.modelUsed,
            promptTokens: result.usage.promptTokens,
            completionTokens: result.usage.completionTokens,
            totalTokens: result.usage.totalTokens,
            fallbackUsed: result.fallbackUsed,
            handedOver: result.state.handedOver,
            outcomeAction: result.outcome.action,
          },
        );
      } catch {
        return errorJson(reply, 500, "INTERNAL", "Could not save message");
      }

      return reply.code(200).send({ messages: [{ text: result.replyText }] });
    },
  );
}
