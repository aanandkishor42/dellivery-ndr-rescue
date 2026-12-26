import { describe, expect, it } from "vitest";
import { TEMPLATES } from "../../src/agent/templates.js";
import { getOpeningMessage } from "../../src/conversations/opening.js";
import { getReminderTemplate } from "../../src/reminders/templates.js";
import { alreadyHandledReply, honestUnknownReply, successReply } from "../../src/writeback/execute.js";

const DEVANAGARI = /[\u0900-\u097F]/;
const TAMIL = /[\u0B80-\u0BFF]/;

describe("reply sources: hi = Devanagari, hinglish = Roman", () => {
  it("write-back success, unknown/failed, already-handled and exception fallback", () => {
    for (const action of ["reattempt", "address_update", "prepaid", "opt_out"]) {
      const hi = successReply(action, "hi", "https://pay.example/1");
      expect(hi).toMatch(DEVANAGARI);
      const hinglish = successReply(action, "hinglish", "https://pay.example/1");
      expect(hinglish).toMatch(/[A-Za-z]/);
      expect(hinglish).not.toMatch(DEVANAGARI);
    }
    expect(honestUnknownReply("hi")).toMatch(DEVANAGARI);
    expect(honestUnknownReply("hinglish")).not.toMatch(DEVANAGARI);
    expect(alreadyHandledReply("hi")).toMatch(DEVANAGARI);
    expect(alreadyHandledReply("hinglish")).not.toMatch(DEVANAGARI);
    expect(honestUnknownReply("ta")).toMatch(TAMIL);
    expect(alreadyHandledReply("ta")).toMatch(TAMIL);
  });

  it("opt-out, agent templates, opening templates and reminders", () => {
    for (const lang of ["hi", "hinglish"] as const) {
      const t = TEMPLATES[lang];
      const dynamic = [
        t.optOut,
        t.abuseClose,
        t.offTopicRedirect,
        t.noPromise("cod"),
        t.noPromise("refused"),
        t.fallback,
        t.askReattempt,
        t.sundayProposal("2026-12-28", "afternoon"),
        t.askAddress,
        t.askAddressBeforeReattempt("2026-12-26", "morning"),
        t.askPincode,
        t.askField("line1"),
        t.askField("landmark"),
        t.askField("city"),
        t.askField("pincode"),
        t.reattemptConfirm("2026-12-26", "morning"),
        t.addressConfirm("Flat 302", "SBI ATM", "Delhi", "110001"),
        t.prepaidConfirm("https://pay.example/1"),
        t.rtoConfirm("not_ordered"),
        t.rtoConfirm("customer_refused"),
        t.processing("your request"),
        t.confirmed("your request"),
        t.humanTakeover,
        getReminderTemplate(lang),
      ];
      for (const text of dynamic) {
        if (lang === "hi") expect(text).toMatch(DEVANAGARI);
        else expect(text).not.toMatch(DEVANAGARI);
      }
    }

    for (const reason of ["CUSTOMER_NOT_REACHABLE", "ADDRESS_ISSUE", "FUTURE_DELIVERY_REQUESTED", "CUSTOMER_REFUSED", "COD_NOT_READY"]) {
      const hi = getOpeningMessage({ reasonCode: reason, preferredLanguage: "hi", awb: "AWB-1", customerName: "Kavya" }).text;
      const hinglish = getOpeningMessage({ reasonCode: reason, preferredLanguage: "hinglish", awb: "AWB-1", customerName: "Kavya" }).text;
      expect(hi).toMatch(DEVANAGARI);
      expect(hinglish).not.toMatch(DEVANAGARI);
    }
    expect(getReminderTemplate("ta")).toMatch(TAMIL);
  });
});
