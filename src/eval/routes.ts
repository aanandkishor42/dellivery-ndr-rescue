import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { ConversationRepo, HealthChecker } from "../db/repo.js";
import { encryptTmsKeyForConversation } from "../lib/tmsKeyStore.js";
import { TmsClientRegistry, TmsHttpError } from "../tms/index.js";
import { getOpeningMessage, normalizeLanguage } from "../conversations/opening.js";
import type { TmsNdrItem } from "../tms/types.js";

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
};

function errorJson(reply: FastifyReply, status: number, code: string, message: string) {
  return reply.code(status).send({ error: { code, message } });
}

function placeholderReply(language: string | null | undefined, reasonCode: string): string {
  const lang = normalizeLanguage(language);
  const texts: Record<typeof lang, string> = {
    en: `Thanks for your message about order (${reasonCode}). Our team will review the details and follow up on this delivery.`,
    hinglish: `Aapka message mil gaya hai (${reasonCode}). Hamari team details dekhegi aur is delivery par aage badhegi.`,
    hi: `आपका संदेश मिल गया है (${reasonCode})। हमारी टीम विवरण देखेगी और इस डिलीवरी पर आगे कार्रवाई करेगी।`,
    ta: `உங்கள் செய்தி கிடைத்தது (${reasonCode}). எங்கள் குழு விவரங்களைப் பார்த்து இந்த டெலிவரி தொடர்பாக நடவடிக்கை எடுக்கும்.`,
  };
  return texts[lang];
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

      const replyText = placeholderReply(conv.language, conv.reasonCode);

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
          text: replyText,
          language: conv.language,
        });
      } catch {
        return errorJson(reply, 500, "INTERNAL", "Could not save message");
      }

      return reply.code(200).send({ messages: [{ text: replyText }] });
    },
  );
}
