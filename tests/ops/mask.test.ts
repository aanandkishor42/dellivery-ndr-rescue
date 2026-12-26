import { describe, expect, it } from "vitest";
import { getOpeningMessage } from "../../src/conversations/opening.js";
import { ledgerForOps, maskMessageText, maskPhoneLike, maskPreview, nameFromGreeting } from "../../src/ops/mask.js";

describe("ops console masking", () => {
  it("masks the customer name in every opening message, in every language", () => {
    for (const lang of ["en", "hi", "hinglish", "ta"]) {
      for (const reasonCode of ["CUSTOMER_NOT_REACHABLE", "ADDRESS_ISSUE", "FUTURE_DELIVERY_REQUESTED", "CUSTOMER_REFUSED", "COD_NOT_READY"]) {
        const { text } = getOpeningMessage({ reasonCode, preferredLanguage: lang, customerName: "Ganesh Reddy", awb: "DLVED9C100008" });
        expect(nameFromGreeting(text), `${lang}/${reasonCode}`).toBe("Ganesh Reddy");
        const masked = maskMessageText(text);
        expect(masked).not.toContain("Ganesh");
        expect(masked).not.toContain("Reddy");
        expect(masked).toContain("DLVED9C100008");
      }
    }
  });

  it("masks phones but keeps dates readable", () => {
    expect(maskPhoneLike("call 9167021521")).toBe("call ******21");
    expect(maskPhoneLike("call +91 91670 21521")).toBe("call ******21");
    expect(maskPhoneLike("Shall I schedule 2026-12-28 (morning)?")).toContain("2026-12-28");
  });

  it("masks known address parts wherever they appear", () => {
    const known = { address: ["Flat 302, Shanti Apartments", "near SBI ATM"] };
    const out = maskMessageText("flat 302, shanti apartments, Near SBI ATM, Bengaluru 560038", known);
    expect(out).toBe("******, ******, Bengaluru 560038");
  });

  it("hides list previews that contain a pincode", () => {
    expect(maskPreview("Flat 9, MG Road 560038")).toBe("[message contains an address]");
    expect(maskPreview("Your request has been confirmed.")).toBe("Your request has been confirmed.");
    expect(maskPreview(null)).toBeNull();
  });

  it("never exposes the tenant key, street address or TMS response in the ledger", () => {
    const row = ledgerForOps({ id: "k", tenantKey: "secret-tenant", actionType: "address_update", status: "succeeded", normalizedPayload: { line1: "Flat 302", landmark: "SBI ATM", city: "Bengaluru", pincode: "560038" }, tmsResponse: { customer: { name: "Kavya" } } });
    const raw = JSON.stringify(row);
    for (const hidden of ["secret-tenant", "Flat 302", "SBI ATM", "Kavya"]) expect(raw).not.toContain(hidden);
    expect(row.summary).toEqual({ city: "Bengaluru", pincode: "560038" });
  });
});
