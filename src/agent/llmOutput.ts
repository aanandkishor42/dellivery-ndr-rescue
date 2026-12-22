import { z } from "zod";

export const LLM_INTENTS = [
  "reattempt",
  "address_update",
  "prepaid",
  "rto",
  "not_ordered",
  "confirm",
  "correction",
  "decline",
  "opt_out",
  "abuse",
  "off_topic",
  "no_promise",
  "other",
] as const;

export const llmOutputSchema = z
  .object({
    detected_language: z.enum(["en", "hi", "hinglish", "ta"]),
    intent: z.enum(LLM_INTENTS),
    extracted: z
      .object({
        slot: z.string().max(40).nullable().optional(),
        date: z.string().max(40).nullable().optional(),
        address_line1: z.string().max(300).nullable().optional(),
        landmark: z.string().max(200).nullable().optional(),
        city: z.string().max(100).nullable().optional(),
        pincode: z.string().max(40).nullable().optional(),
        payment_switch: z.boolean().nullable().optional(),
      })
      .strict(),
    abuse: z.boolean(),
    reply_text: z.string().min(1).max(1000),
  })
  .strict();

export type LlmOutput = z.infer<typeof llmOutputSchema>;

export type LlmParseResult =
  | { ok: true; data: LlmOutput }
  | { ok: false; issues: string[] };

export function parseLlmJson(raw: string): LlmParseResult {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return { ok: false, issues: ["invalid JSON"] };
  }
  const result = llmOutputSchema.safeParse(parsed);
  if (!result.success) {
    return {
      ok: false,
      issues: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    };
  }
  return { ok: true, data: result.data };
}
