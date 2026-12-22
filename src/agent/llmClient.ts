import { addUsage, emptyUsage, isTransientLlmError, type LlmCompletion, type LlmProvider, type TokenUsage } from "../llm/types.js";
import { parseLlmJson, type LlmOutput } from "./llmOutput.js";

export type AgentLlmConfig = {
  provider: LlmProvider;
  primaryModel?: string;
  fallbackModel?: string;
  backoffMs?: number;
  sleep?: (ms: number) => Promise<void>;
  logger?: (entry: { model: string; usage: TokenUsage; fallbackUsed: boolean; ok: boolean }) => void;
};

export type AgentLlmResult = {
  output: LlmOutput | null;
  modelUsed: string | null;
  usage: TokenUsage;
  fallbackUsed: boolean;
  needsHumanTakeover: boolean;
};

const DEFAULT_SLEEP = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class AgentLlmClient {
  private readonly config: AgentLlmConfig;

  constructor(config: AgentLlmConfig) {
    this.config = config;
  }

  async run(systemPrompt: string, userPrompt: string): Promise<AgentLlmResult> {
    const sleep = this.config.sleep ?? DEFAULT_SLEEP;
    const backoffMs = this.config.backoffMs ?? 300;
    let usage = emptyUsage();
    let fallbackUsed = false;
    let completion: LlmCompletion | null = null;

    if (!this.config.primaryModel && !this.config.fallbackModel) {
      return { output: null, modelUsed: null, usage, fallbackUsed, needsHumanTakeover: true };
    }

    const call = async (model: string, prompt: string): Promise<LlmCompletion | null> => {
      try {
        const res = await this.config.provider.complete({ systemPrompt, userPrompt: prompt, model });
        usage = addUsage(usage, res.usage);
        this.config.logger?.({ model: res.model, usage: res.usage, fallbackUsed, ok: true });
        return res;
      } catch (err) {
        // Log model name only; never log the raw error (could contain a key) or prompt.
        this.config.logger?.({ model, usage: emptyUsage(), fallbackUsed, ok: false });
        if (isTransientLlmError(err)) return null;
        return null;
      }
    };

    if (this.config.primaryModel) {
      completion = await call(this.config.primaryModel, userPrompt);
      if (!completion && this.config.fallbackModel) {
        fallbackUsed = true;
        await sleep(backoffMs);
        completion = await call(this.config.fallbackModel, userPrompt);
      }
    } else if (this.config.fallbackModel) {
      fallbackUsed = true;
      completion = await call(this.config.fallbackModel, userPrompt);
    }

    if (!completion) {
      return { output: null, modelUsed: null, usage, fallbackUsed, needsHumanTakeover: true };
    }

    const first = parseLlmJson(completion.text);
    if (first.ok) {
      return { output: first.data, modelUsed: completion.model, usage, fallbackUsed, needsHumanTakeover: false };
    }

    // One repair attempt with validation issue paths only (no raw LLM output echoed).
    const repairPrompt = `${userPrompt}\n\nYour previous response was not valid JSON matching the required schema (${first.issues.join("; ")}). Return ONLY a corrected JSON object with all required fields.`;
    const repaired = await call(completion.model, repairPrompt);
    if (!repaired) {
      return { output: null, modelUsed: completion.model, usage, fallbackUsed, needsHumanTakeover: true };
    }
    const second = parseLlmJson(repaired.text);
    if (second.ok) {
      return { output: second.data, modelUsed: repaired.model, usage, fallbackUsed, needsHumanTakeover: false };
    }

    return { output: null, modelUsed: repaired.model, usage, fallbackUsed, needsHumanTakeover: true };
  }
}
