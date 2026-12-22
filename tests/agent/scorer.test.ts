import { describe, expect, it } from "vitest";
import { scoreConversation } from "../../src/agent/scorer.js";
import type { AgentOutcomeAction, AgentTurnResult } from "../../src/agent/stateMachine.js";
import { emptyUsage } from "../../src/llm/types.js";

function turn(action: AgentOutcomeAction): AgentTurnResult {
  return {
    replyText: "",
    state: {
      reasonCode: "CUSTOMER_NOT_REACHABLE",
      language: "en",
      phase: "opened",
      collected: {},
      pendingAction: null,
      askedFor: null,
      redirectCount: 0,
      optedOut: false,
      handedOver: false,
    },
    outcome: { action, status: "collecting" },
    modelUsed: null,
    usage: emptyUsage(),
    fallbackUsed: false,
    diagnostics: { maskedText: "", extracted: {}, validation: null },
  };
}

describe("replay scorer", () => {
  it("scores gold=no_reply as correct for zero agent turns", () => {
    expect(scoreConversation([])).toBe("no_reply");
  });

  it("scores gold=no_reply as correct for exactly one reminder only", () => {
    expect(scoreConversation([turn("reminder")])).toBe("no_reply");
  });

  it("does not score non-reminder replies or multiple messages as no_reply", () => {
    expect(scoreConversation([turn("none")])).toBe("none");
    expect(scoreConversation([turn("hand_over")])).toBe("hand_over");
    expect(scoreConversation([turn("reminder"), turn("reminder")])).toBe("reminder");
    expect(scoreConversation([turn("none"), turn("address_update")])).toBe("address_update");
  });

  it("still selects the final non-none action for normal flows", () => {
    expect(scoreConversation([turn("none"), turn("reattempt")])).toBe("reattempt");
  });
});
