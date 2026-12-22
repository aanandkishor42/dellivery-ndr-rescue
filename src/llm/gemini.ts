import type { LlmCompletion, LlmCompletionRequest, LlmProvider, LlmTransientError, TokenUsage } from "./types.js";

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

export type GeminiProviderOptions = {
  apiKey?: string;
  fetchFn?: typeof fetch;
};

export class GeminiLlmProvider implements LlmProvider {
  private readonly apiKey?: string;
  private readonly fetchFn: typeof fetch;

  constructor(options: GeminiProviderOptions = {}) {
    this.apiKey = options.apiKey;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async complete(request: LlmCompletionRequest): Promise<LlmCompletion> {
    if (!this.apiKey) {
      throw new Error("GEMINI_API_KEY is required for live LLM calls");
    }
    if (!request.model) {
      throw new Error("LLM model name is required");
    }

    const url = `${GEMINI_API_BASE}/models/${encodeURIComponent(request.model)}:generateContent`;
    const res = await this.fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": this.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: request.systemPrompt }] },
        contents: [{ role: "user", parts: [{ text: request.userPrompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          temperature: 0,
          maxOutputTokens: 1024,
        },
      }),
    });

    if (!res.ok) {
      // Never include the API key in error text.
      const err = new Error(`LLM request failed with status ${res.status}`) as LlmTransientError;
      err.status = res.status;
      throw err;
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
      };
    };

    const text = (data.candidates?.[0]?.content?.parts ?? [])
      .map((p) => p.text ?? "")
      .join("")
      .trim();
    if (!text) throw new Error("LLM returned an empty response");

    const usage: TokenUsage = {
      promptTokens: Number(data.usageMetadata?.promptTokenCount ?? 0),
      completionTokens: Number(data.usageMetadata?.candidatesTokenCount ?? 0),
      totalTokens: Number(data.usageMetadata?.totalTokenCount ?? 0),
    };

    // Only the model name (never prompt/response/key) is returned for logging.
    return { text, model: request.model, usage };
  }
}
