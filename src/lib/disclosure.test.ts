import { describe, it, expect } from "vitest";
import { containsDisclosurePhrase, containsNegatedDisclosurePhrase } from "./disclosure";

const PHRASE = "automated assistant";

describe("containsNegatedDisclosurePhrase (audit #4, fifth pass)", () => {
  it("catches the negation forms that satisfied the old substring check", () => {
    for (const text of [
      "This is not an automated assistant.",
      "You are NOT talking to an automated assistant.",
      "This isn't an automated assistant.",
      "I am never an automated assistant.",
      "There is no automated assistant here.",
      "This is not really an automated assistant.",
    ]) {
      expect(containsNegatedDisclosurePhrase(text, PHRASE), text).toBe(true);
      // ...and each of these DOES pass the plain substring check — the
      // exact gap being closed.
      expect(containsDisclosurePhrase(text, PHRASE), text).toBe(true);
    }
  });

  it("does not flag genuine affirmative disclosures", () => {
    for (const text of [
      "Thank you for calling Checkmate Group, this is an automated assistant. How can I help you today?",
      "This is an automated assistant — note we do not share your data.", // negation elsewhere, not of the phrase
      "No problem! You're speaking with an automated assistant.", // "No" too far from the phrase
    ]) {
      expect(containsNegatedDisclosurePhrase(text, PHRASE), text).toBe(false);
    }
  });

  it("an empty phrase never matches anything (mirrors the SQL constraint's empty-phrase guard)", () => {
    expect(containsNegatedDisclosurePhrase("not an automated assistant", "")).toBe(false);
    expect(containsDisclosurePhrase("anything", " ")).toBe(false);
  });
});
