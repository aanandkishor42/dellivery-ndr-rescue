import type { LlmCompletion, LlmCompletionRequest, LlmProvider, LlmTransientError } from "../../src/llm/types.js";

export type FakeLlmResponse = string | { text?: string; status?: number; error?: Error };

export function transientError(status: number): LlmTransientError {
  const err = new Error(`LLM status ${status}`) as LlmTransientError;
  err.status = status;
  return err;
}

export class FakeLlmProvider implements LlmProvider {
  readonly requests: LlmCompletionRequest[] = [];
  private readonly responses: FakeLlmResponse[];

  constructor(responses: FakeLlmResponse[] = []) {
    this.responses = responses;
  }

  push(response: FakeLlmResponse): void {
    this.responses.push(response);
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletion> {
    this.requests.push(request);
    const next = this.responses.shift() ?? "{}";
    if (typeof next === "object" && "status" in next && next.status) {
      throw transientError(next.status);
    }
    if (typeof next === "object" && "error" in next && next.error) {
      throw next.error;
    }
    const text = typeof next === "string" ? next : next.text ?? "{}";
    return {
      text,
      model: request.model,
      usage: { promptTokens: 12, completionTokens: 8, totalTokens: 20 },
    };
  }
}

export function llmJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    detected_language: "en",
    intent: "other",
    extracted: {
      slot: null,
      date: null,
      address_line1: null,
      landmark: null,
      city: null,
      pincode: null,
      payment_switch: null,
    },
    abuse: false,
    reply_text: "Thank you, could you share more details?",
    ...overrides,
  });
}
