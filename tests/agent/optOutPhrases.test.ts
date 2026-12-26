import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detectOptOut } from "../../src/agent/guards.js";

const STOP = [
  "STOP", "stop.", "Stop messaging me", "please stop", "stop it", "unsubscribe", "opt out",
  "don't message me", "don’t text me", "dont contact me again", "do not message me again", "please don't send me any more messages",
  "remove my number", "leave me alone", "no more messages",
  "band karo", "message band karo", "messages band kar do", "mujhe message mat karo", "mujhe contact mat karo", "dobara message mat karna", "mat bhejo", "mujhe koi message nahi chahiye",
  "बंद करो", "मैसेज बंद करो", "मैसेज बंद कर दो", "संदेश बंद करें", "मुझे मैसेज मत करो", "संदेश मत भेजिए", "मुझे मैसेज न भेजें", "स्टॉप", "मुझे मैसेज नहीं चाहिए",
  "நிறுத்து", "நிறுத்துங்கள்", "மெசேஜ் அனுப்பாதீங்க", "செய்தி அனுப்ப வேண்டாம்", "மெசேஜ் வேண்டாம்", "தொடர்பு கொள்ள வேண்டாம்", "message anuppadheenga",
];

const NOT_STOP = [
  "don't stop", "do not stop", "yes", "haan bhejo",
  // Landmarks and addresses
  "near bus stop, MG Road", "Flat 2, opposite Bus Stop, Pune 411001", "bus stop ke paas", "House 4, Gandhi stop, Pune 411001", "बस स्टॉप के पास",
  // Another day, or something else being closed
  "kal mat bhejo, parso bhejo", "aaj mat bhejo", "आज मत भेजो, सोमवार को भेजो", "இன்று வேண்டாம், நாளை அனுப்புங்கள்",
  "phone band tha", "फ़ोन बंद था", "office band hai", "दुकान बंद है", "please stop by tomorrow morning",
  // Refusing the order is not the same as opting out
  "order nahi chahiye", "ऑर्डर मत भेजो", "ஆர்டர் வேண்டாம்", "cancel the order", "stop the delivery", "non-stop kaam", "message mil gaya",
];

describe("STOP phrases", () => {
  it.each(STOP)("opts out: %s", (text) => expect(detectOptOut(text)).toBe(true));
  it.each(NOT_STOP)("does not opt out: %s", (text) => expect(detectOptOut(text)).toBe(false));

  it("matches the gold label for every official sample message", () => {
    const lines = readFileSync(new URL("../../docs/source/sample_conversations.jsonl", import.meta.url), "utf8").trim().split("\n");
    const wrong = lines.map((l) => JSON.parse(l)).filter((c) => c.customer_turns.some(detectOptOut) !== (c.gold.action === "opt_out"));
    expect(wrong.map((c) => c.conversation_id)).toEqual([]);
  });

  it("stays fast on very long input", () => {
    const started = Date.now();
    for (const part of ["message ", "mat ", "band ", "stop ", "मैसेज "]) detectOptOut(part.repeat(5000));
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
