import { describe, expect, it } from "vitest";
import { detectConfirmation } from "../../src/agent/guards.js";

describe("detectConfirmation (exact old accepted language, linear)", () => {
  const accepted = [
    "yes",
    "Yes!",
    "ok ok",
    "haan.",
    "sahi hai",
    "सही है",
    "हाँ",
    "ஆம்",
    "சரி",
    "confirm",
  ];

  const rejected = [
    "hai",
    "है",
    "sahi",
    "सही",
    "yes?",
    "ok?",
    "confirm?",
    "haan?",
    "yes-no",
    "no",
    "yes but kal nahi",
    "",
  ];

  it.each(accepted)("accepts %j", (text) => {
    expect(detectConfirmation(text)).toBe(true);
  });

  it.each(rejected)("rejects %j", (text) => {
    expect(detectConfirmation(text)).toBe(false);
  });
});
