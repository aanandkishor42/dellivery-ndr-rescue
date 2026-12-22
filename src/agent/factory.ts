import type { Env } from "../env.js";
import { GeminiLlmProvider } from "../llm/gemini.js";
import { AgentLlmClient } from "./llmClient.js";
import type { AgentDeps } from "./stateMachine.js";

type SafeLogger = { info: (obj: unknown, msg: string) => void };

export function createAgentDeps(env: Env, log: SafeLogger): AgentDeps {
  if (env.LLM_PROVIDER.toLowerCase() !== "gemini") {
    throw new Error("Unsupported LLM_PROVIDER; expected gemini");
  }

  const llm = new AgentLlmClient({
    provider: new GeminiLlmProvider({ apiKey: env.GEMINI_API_KEY }),
    primaryModel: env.LLM_MODEL,
    fallbackModel: env.LLM_FALLBACK_MODEL,
    // Only the model name and token counts are logged; never prompts, replies or keys.
    logger: ({ model, usage, fallbackUsed, ok }) => {
      log.info({ llm_turn: { model, usage, fallbackUsed, ok } }, "agent llm turn");
    },
  });

  return {
    llm,
    logger: ({ model, usage, fallbackUsed, handedOver }) => {
      log.info({ agent_turn: { model, usage, fallbackUsed, handedOver } }, "agent turn");
    },
  };
}
