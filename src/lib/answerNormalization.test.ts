import { describe, expect, it } from "vitest";
import {
  indicatesExplicitShortWindow,
  normalizeBudget,
  normalizeCallerName,
  normalizePropertyRequirements,
} from "./answerNormalization";
import { buyerSellerWordsIndicateUrgent, resolveLeadUrgency } from "./postCallExtraction";

describe("normalizePropertyRequirements", () => {
  it("passes null through", () => {
    expect(normalizePropertyRequirements(null)).toBeNull();
  });

  it("converts the Sam Rivera opener — spelled numbers and a spoken half, unit words kept", () => {
    expect(normalizePropertyRequirements("a three bedroom, two and a half bath home")).toBe(
      "a 3 bedroom, 2.5 bath home"
    );
  });

  it("converts digits with a spoken half", () => {
    expect(normalizePropertyRequirements("3 and a half bath")).toBe("3.5 bath");
  });

  it("handles hyphenated forms, keeping the hyphen", () => {
    expect(normalizePropertyRequirements("a three-bedroom house")).toBe("a 3-bedroom house");
  });

  it("handles car garages, teens, and compound tens", () => {
    expect(normalizePropertyRequirements("two car garage")).toBe("2 car garage");
    expect(normalizePropertyRequirements("ten acres")).toBe("10 acres");
    expect(normalizePropertyRequirements("twenty-one units")).toBe("21 units");
  });

  it("never touches numbers that are not glued to a feature word", () => {
    const input = "we're a family of four and want to be near two schools";
    expect(normalizePropertyRequirements(input)).toBe(input);
  });

  it("never touches names or non-matching text (the Tarik->Tariq class)", () => {
    const input = "Tarik wants a home office and a fenced yard for the dog";
    expect(normalizePropertyRequirements(input)).toBe(input);
  });

  it("leaves the real-estate term 'half bath' alone when no number precedes it", () => {
    const input = "a half bath on the main floor";
    expect(normalizePropertyRequirements(input)).toBe(input);
  });
});

describe("normalizeBudget", () => {
  it("passes null through", () => {
    expect(normalizeBudget(null)).toBeNull();
  });

  it("infers K on bare hundreds — the proof-call case", () => {
    expect(normalizeBudget("300 to 350")).toBe("$300K to $350K");
  });

  it("keeps an existing dollar sign without doubling it", () => {
    expect(normalizeBudget("$450")).toBe("$450K");
  });

  it("converts spelled thousands", () => {
    expect(normalizeBudget("three hundred thousand")).toBe("$300K");
    expect(normalizeBudget("three hundred and fifty thousand")).toBe("$350K");
  });

  it("converts explicit k/grand suffixes", () => {
    expect(normalizeBudget("450k")).toBe("$450K");
    expect(normalizeBudget("around 500 grand")).toBe("around $500K");
  });

  it("converts 'half a million' to $500K, never 'half $1M' (review pass 7)", () => {
    expect(normalizeBudget("half a million")).toBe("$500K");
    expect(normalizeBudget("around half a million")).toBe("around $500K");
  });

  it("garbles space-separated thousands — pinned as the accepted cost of keeping spoken ranges working", () => {
    // Guarding "150 000" would break "300 350" below; see rule 4's comment.
    expect(normalizeBudget("150 000")).toBe("$150K 000");
    expect(normalizeBudget("300 350")).toBe("$300K $350K");
  });

  it("converts millions, including 'a million' and small decimals", () => {
    expect(normalizeBudget("a million")).toBe("$1M");
    expect(normalizeBudget("1.2 million")).toBe("$1.2M");
    expect(normalizeBudget("1.2")).toBe("$1.2M");
  });

  it("never touches monthly amounts (rent, not purchase budget)", () => {
    expect(normalizeBudget("2000 a month")).toBe("2000 a month");
    expect(normalizeBudget("about 900 per month")).toBe("about 900 per month");
  });

  it("compacts complete figures of 10,000+ into the same K/M shape (2026-08-30)", () => {
    expect(normalizeBudget("150,000")).toBe("$150K");
    expect(normalizeBudget("$425,000 tops")).toBe("$425K tops");
    expect(normalizeBudget("350000")).toBe("$350K");
    expect(normalizeBudget("152,500")).toBe("$152.5K");
    expect(normalizeBudget("1,200,000")).toBe("$1.2M");
    expect(normalizeBudget("1,000,000")).toBe("$1M");
    expect(normalizeBudget("150,000 to 200,000")).toBe("$150K to $200K");
  });

  it("leaves complete figures verbatim when compacting would need rounding (fail-open)", () => {
    expect(normalizeBudget("152,345")).toBe("152,345");
    expect(normalizeBudget("1,234,567")).toBe("1,234,567");
  });

  it("does not compact figures under 10,000", () => {
    expect(normalizeBudget("2,000")).toBe("2,000");
  });

  it("never touches a 401k", () => {
    expect(normalizeBudget("pulling from my 401k")).toBe("pulling from my 401k");
  });

  it("leaves unconfidently-matched spans verbatim (fail-open)", () => {
    // "three fifty" (ones then tens) is not a grammatical cardinal —
    // stays as spoken rather than guessing 350.
    expect(normalizeBudget("three fifty")).toBe("three fifty");
  });
});

describe("normalizeCallerName", () => {
  it("passes null through", () => {
    expect(normalizeCallerName(null)).toBeNull();
  });

  it("title-cases an all-caps spelled-name reconstruction", () => {
    expect(normalizeCallerName("TARIK")).toBe("Tarik");
    expect(normalizeCallerName("TARIK CIL")).toBe("Tarik Cil");
  });

  it("handles apostrophes, hyphens, and accents", () => {
    expect(normalizeCallerName("O'BRIEN")).toBe("O'Brien");
    expect(normalizeCallerName("MARY-JANE")).toBe("Mary-Jane");
    expect(normalizeCallerName("JOSÉ")).toBe("José");
  });

  it("never touches a name containing any lowercase letter", () => {
    expect(normalizeCallerName("McDonald")).toBe("McDonald");
    expect(normalizeCallerName("Sam Rivera")).toBe("Sam Rivera");
    expect(normalizeCallerName("DiCaprio")).toBe("DiCaprio");
  });

  it("keeps 1-2 letter all-caps runs as-is (initials, TJ, JR)", () => {
    expect(normalizeCallerName("TJ")).toBe("TJ");
    expect(normalizeCallerName("J R SMITH")).toBe("J R Smith");
  });
});

describe("indicatesExplicitShortWindow", () => {
  it("is false for null and for text with no window", () => {
    expect(indicatesExplicitShortWindow(null)).toBe(false);
    expect(indicatesExplicitShortWindow("just starting to look")).toBe(false);
  });

  it("fires on day windows of a month or less, digits or spelled", () => {
    expect(indicatesExplicitShortWindow("I need to move within 30 days")).toBe(true);
    expect(indicatesExplicitShortWindow("thirty days")).toBe(true);
    expect(indicatesExplicitShortWindow("my lease is up in 21 days")).toBe(true);
  });

  it("fires on week windows up to four weeks", () => {
    expect(indicatesExplicitShortWindow("in 3 weeks")).toBe(true);
    expect(indicatesExplicitShortWindow("two weeks")).toBe(true);
  });

  it("fires on explicit one-month forms", () => {
    expect(indicatesExplicitShortWindow("within a month")).toBe(true);
    expect(indicatesExplicitShortWindow("we want to close this month")).toBe(true);
  });

  it("stays false for longer or vaguer windows", () => {
    expect(indicatesExplicitShortWindow("60 days")).toBe(false);
    expect(indicatesExplicitShortWindow("in a couple months")).toBe(false);
    expect(indicatesExplicitShortWindow("6 weeks out")).toBe(false);
    expect(indicatesExplicitShortWindow("by spring")).toBe(false);
  });

  it("stays false for past references ('ago')", () => {
    expect(indicatesExplicitShortWindow("we sold our old place 2 weeks ago")).toBe(false);
    expect(indicatesExplicitShortWindow("toured it 3 days ago")).toBe(false);
  });

  it("stays false for a range whose end exceeds a month", () => {
    // Neither "30" (not directly before "days") nor "60 days" (> 31)
    // matches — the range naturally reads as not-short.
    expect(indicatesExplicitShortWindow("30 to 60 days")).toBe(false);
  });
});

describe("urgency integration — short windows read high", () => {
  it("buyerSellerWordsIndicateUrgent accepts a 30-day window", () => {
    expect(buyerSellerWordsIndicateUrgent("I need to move within 30 days")).toBe(true);
  });

  it("resolveLeadUrgency returns high for a buyer with a stated short window", () => {
    expect(resolveLeadUrgency("buyer", "unclear", false, null, "moving in 30 days")).toBe("high");
  });

  it("resolveLeadUrgency keeps a 60-day buyer at qualification-driven medium", () => {
    expect(resolveLeadUrgency("buyer", "unclear", true, null, "moving in about 60 days")).toBe("medium");
  });
});
