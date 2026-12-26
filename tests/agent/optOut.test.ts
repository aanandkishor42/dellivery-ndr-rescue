import { describe, expect, it } from "vitest";
import { AgentLlmClient } from "../../src/agent/llmClient.js";
import { initialAgentState, runAgentTurn } from "../../src/agent/stateMachine.js";
import { detectOptOut } from "../../src/agent/guards.js";
import { FakeLlmProvider, llmJson } from "../helpers/fakeLlm.js";

const pincodeChecker = async () => ({ valid: true, serviceable: true });

function deps(responses: string[] = []) {
  const provider = new FakeLlmProvider(responses);
  return {
    provider,
    llm: new AgentLlmClient({ provider, primaryModel: "primary-model-name", backoffMs: 0, sleep: async () => {} }),
  };
}

describe("pre-LLM multilingual guards", () => {
  const optOuts: Array<[string, string]> = [
    ["en", "STOP"],
    ["en", "Unsubscribe, do not message me again"],
    ["hinglish", "stop bhejna band karo"],
    ["hinglish", "message band karo, mat bhej"],
    ["hi", "संदेश बंद करो, मत भेजो"],
    ["hi", "आपके मैसेज रोक दो"],
    ["ta", "இனி அனுப்பாதீர்கள்"],
    ["ta", "செய்திகள் நிறுத்து"],
    ["en", "no more texts please"],
  ];

  it.each(optOuts)("opt-out never calls the LLM or triggers RTO: %s / %s", async (lang, text) => {
    const { llm, provider } = deps();
    const result = await runAgentTurn({ llm }, {
      state: initialAgentState("CUSTOMER_NOT_REACHABLE", lang as "en"),
      customerText: text,
      pincodeChecker,
    });
    expect(provider.requests.length).toBe(0);
    expect(result.outcome.action).toBe("opt_out");
    expect(result.state.optedOut).toBe(true);
    expect(result.state.phase).toBe("closed_opted_out");
    expect(result.replyText).not.toMatch(/RTO|return|reason_code|CUSTOMER_/i);
  });

  it("LLM-only intent 'opt_out' without an explicit opt-out phrase does not close the conversation", async () => {
    const { llm, provider } = deps([
      llmJson({ intent: "opt_out", reply_text: "Could you clarify what you mean by 'tomorrow morning works'?" }),
    ]);
    const result = await runAgentTurn({ llm }, {
      state: initialAgentState("CUSTOMER_NOT_REACHABLE", "en"),
      customerText: "tomorrow morning works",
      pincodeChecker,
    });
    // The LLM was consulted (the explicit opt-out rule was not matched).
    expect(provider.requests.length).toBe(1);
    expect(result.state.optedOut).toBe(false);
    expect(result.state.phase).not.toBe("closed_opted_out");
    expect(result.outcome.action).not.toBe("opt_out");
    expect(result.replyText).not.toMatch(/Understood\. You will not receive any more messages/);
  });

  it("detectOptOut phrase table: explicit opt-outs match, negations and 'stop it' do not", () => {
    const cases: Array<[string, boolean]> = [
      // Explicit opt-outs must still match.
      ["STOP", true],
      ["stop", true],
      ["Unsubscribe", true],
      ["unsubscribe me", true],
      ["band karo", true],
      ["mat bhejo", true],
      ["நிறுத்து", true],
      ["stop bhejna band karo", true],
      // Negations and "stop it" mean keep going.
      ["don't stop", false],
      ["do not stop", false],
      ["not stop", false],
      ["stop it", false],
      ["don't stop wasting my time", false], // abuse, not opt-out
      ["please continue", false],
      ["ok", false],
    ];
    for (const [text, expected] of cases) {
      expect({ text, result: detectOptOut(text) }, `detectOptOut(${JSON.stringify(text)})`).toEqual({ text, result: expected });
    }
  });

  const abuses: Array<[string, string]> = [
    ["en", "You people are useless idiots, stop wasting my time"],
    ["en", "This is the worst company, go to hell"],
    ["hinglish", "Pagal ho kya, baar baar message kyun"],
    ["hinglish", "Tum log bekaar ho, dimaag mat khao"],
    ["hi", "तुम लोग बेकार हो, परेशान मत करो।"],
    ["ta", "நீங்கள் பயனற்றவர்கள், தொல்லை செய்யாதீர்கள்."],
  ];

  it.each(abuses)("abuse closes politely with no engagement: %s / %s", async (lang, text) => {
    const { llm, provider } = deps();
    const result = await runAgentTurn({ llm }, {
      state: initialAgentState("CUSTOMER_NOT_REACHABLE", lang as "en"),
      customerText: text,
      pincodeChecker,
    });
    expect(provider.requests.length).toBe(0);
    expect(result.outcome.action).toBe("close_politely");
    expect(result.state.phase).toBe("closed_abuse");
  });

  it("off-topic gets exactly one polite redirect, then continues to the LLM", async () => {
    const { llm, provider } = deps([llmJson({ intent: "other" })]);
    let state = initialAgentState("CUSTOMER_NOT_REACHABLE", "hinglish");
    const first = await runAgentTurn({ llm }, {
      state,
      customerText: "Aaj match kaun jeeta?",
      pincodeChecker,
    });
    expect(provider.requests.length).toBe(0);
    expect(first.outcome.action).toBe("redirect");
    state = first.state;

    const second = await runAgentTurn({ llm }, {
      state,
      customerText: "What is the weather today?",
      pincodeChecker,
    });
    expect(provider.requests.length).toBe(1);
    expect(second.outcome.action).not.toBe("redirect");
  });

  it("never promises refund, discount or compensation", async () => {
    const { llm, provider } = deps();
    const result = await runAgentTurn({ llm }, {
      state: initialAgentState("CUSTOMER_REFUSED", "ta"),
      customerText: "தள்ளுபடி கொடுத்தால் வாங்குகிறேன்.",
      pincodeChecker,
    });
    expect(provider.requests.length).toBe(0);
    expect(result.outcome.action).toBe("no_promise");
    expect(result.replyText).toMatch(/உறுதியளிக்க முடியாது/);
    expect(result.replyText).not.toMatch(/20%|வழங்குவோம்|தருவோம்/i);
  });

  it("replaces unsafe LLM text mentioning discounts with a safe template", async () => {
    const { llm } = deps([
      llmJson({ reply_text: "We will give you a 20% discount and a refund." }),
    ]);
    const result = await runAgentTurn({ llm }, {
      state: initialAgentState("CUSTOMER_NOT_REACHABLE", "en"),
      customerText: "Why did this happen?",
      pincodeChecker,
    });
    expect(result.replyText).not.toMatch(/20%|discount|refund/i);
  });
});
