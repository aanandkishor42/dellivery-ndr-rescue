import { describe, expect, it } from "vitest";
import { AgentLlmClient } from "../../src/agent/llmClient.js";
import { GeminiLlmProvider } from "../../src/llm/gemini.js";
import { FakeLlmProvider, llmJson } from "../helpers/fakeLlm.js";

const sleep = async () => {};
const backoffMs = 0;

describe("AgentLlmClient", () => {
  it("repairs invalid JSON once with a repair prompt", async () => {
    const provider = new FakeLlmProvider(["not json", llmJson({ intent: "reattempt" })]);
    const llm = new AgentLlmClient({ provider, primaryModel: "model-a", backoffMs, sleep });
    const res = await llm.run("system", "user");

    expect(provider.requests.length).toBe(2);
    expect(provider.requests[1].userPrompt).toContain("not valid JSON");
    expect(res.output?.intent).toBe("reattempt");
    expect(res.modelUsed).toBe("model-a");
    expect(res.usage.totalTokens).toBe(40);
    expect(res.fallbackUsed).toBe(false);
    expect(res.needsHumanTakeover).toBe(false);
  });

  it("triggers repair on schema violations and falls back to takeover after two failures", async () => {
    const provider = new FakeLlmProvider([
      JSON.stringify({ detected_language: "en" }),
      llmJson({ extra_field: true }), // .strict() rejects this
    ]);
    const llm = new AgentLlmClient({ provider, primaryModel: "model-a", backoffMs, sleep });
    const res = await llm.run("system", "user");

    expect(provider.requests.length).toBe(2);
    expect(provider.requests[1].userPrompt).toContain("required");
    expect(res.output).toBeNull();
    expect(res.needsHumanTakeover).toBe(true);
  });

  it.each([429, 500, 503])("backs off once and retries on fallback model for primary %i", async (status) => {
    const provider = new FakeLlmProvider([
      { status },
      llmJson({ detected_language: "ta", intent: "opt_out" }),
    ]);
    const logs: Array<{ model: string; ok: boolean; usage: { totalTokens: number } }> = [];
    const sleeps: number[] = [];
    const llm = new AgentLlmClient({
      provider,
      primaryModel: "model-primary",
      fallbackModel: "model-fallback",
      backoffMs: 250,
      sleep: async (ms) => { sleeps.push(ms); },
      logger: (entry) => logs.push(entry),
    });
    const res = await llm.run("system", "user");

    expect(sleeps).toEqual([250]);
    expect(provider.requests.map((r) => r.model)).toEqual(["model-primary", "model-fallback"]);
    expect(res.modelUsed).toBe("model-fallback");
    expect(res.fallbackUsed).toBe(true);
    expect(res.output?.detected_language).toBe("ta");
    expect(res.needsHumanTakeover).toBe(false);
    expect(logs.map((l) => l.model)).toEqual(["model-primary", "model-fallback"]);
    // Only model names and token counts are present in log entries.
    expect(JSON.stringify(logs)).not.toContain("user");
  });

  it("flags human takeover when both primary and fallback fail", async () => {
    const provider = new FakeLlmProvider([{ status: 429 }, { status: 503 }]);
    const llm = new AgentLlmClient({
      provider,
      primaryModel: "model-primary",
      fallbackModel: "model-fallback",
      backoffMs,
      sleep,
    });
    const res = await llm.run("system", "user");
    expect(res.output).toBeNull();
    expect(res.modelUsed).toBeNull();
    expect(res.fallbackUsed).toBe(true);
    expect(res.needsHumanTakeover).toBe(true);
  });

  it("retries on repair with the same model when the fallback supplied the first response", async () => {
    const provider = new FakeLlmProvider([
      { status: 429 },
      "{broken",
      llmJson({ intent: "prepaid" }),
    ]);
    const llm = new AgentLlmClient({
      provider,
      primaryModel: "model-primary",
      fallbackModel: "model-fallback",
      backoffMs,
      sleep,
    });
    const res = await llm.run("system", "user");
    expect(res.output?.intent).toBe("prepaid");
    expect(provider.requests.map((r) => r.model)).toEqual([
      "model-primary",
      "model-fallback",
      "model-fallback",
    ]);
  });

  it("Gemini provider surfaces 429 as a transient status without leaking the key", async () => {
    const provider = new GeminiLlmProvider({
      apiKey: "never-print-this-key",
      fetchFn: async () => new Response(JSON.stringify({ error: "rate limited" }), { status: 429 }),
    });
    await expect(provider.complete({ systemPrompt: "s", userPrompt: "u", model: "model-x" }))
      .rejects.toMatchObject({ status: 429 });
    try {
      await provider.complete({ systemPrompt: "s", userPrompt: "u", model: "model-x" });
    } catch (err) {
      expect(String(err)).not.toContain("never-print-this-key");
    }
  });
});
