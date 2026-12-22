export type TokenUsage = {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
};

export type LlmCompletionRequest = {
  systemPrompt: string;
  userPrompt: string;
  model: string;
};

export type LlmCompletion = {
  text: string;
  model: string;
  usage: TokenUsage;
};

export type LlmTransientError = Error & { status: number };

export function isTransientLlmError(err: unknown): err is LlmTransientError {
  return err instanceof Error && "status" in err &&
    [429, 500, 503].includes(Number((err as { status?: unknown }).status));
}

export interface LlmProvider {
  complete(request: LlmCompletionRequest): Promise<LlmCompletion>;
}

export function emptyUsage(): TokenUsage {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}
