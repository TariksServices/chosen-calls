import { indicatesExplicitShortWindow } from "./answerNormalization";
import { describe, it, expect } from "vitest";
import {
  isCallerCategory,
  isCallbackReason,
  extractDataCollectionResults,
  extractEvaluationCriteriaResults,
  extractCallMetadata,
  MIN_OPERATIONAL_START_TIME_SECS,
  MAX_OPERATIONAL_START_TIME_SECS,
  extractTranscript,
  extractConfirmedBooking,
  extractSummary,
  resolveCallerCategory,
  resolveCallbackReason,
  resolveConfidence,
  normalizePhoneNumber,
  normalizeEmail,
  extractBuyerAnswers,
  extractSellerAnswers,
  extractExistingClientAnswers,
  extractVendorAnswers,
  extractSharedAnswers,
  detectPossibleMisclassification,
  resolveCallOutcome,
  shouldNotifyForCall,
  isBuyerQualified,
  isSellerQualified,
  resolveLeadUrgency,
  expressedUrgencyIndicatesUrgent,
  buyerSellerWordsIndicateUrgent,
  reconcileBuyerSellerField,
  transcriptShowsCallerNeverSpoke,
  extractCallbackPermissionWithdrawn,
  extractLeadFieldProvenance,
  type QualificationRule,
} from "./postCallExtraction";

// Builds a minimal post_call_transcription-shaped payload with the given
// data_collection_results values, matching ElevenLabs' documented shape
// (each entry: {data_collection_id, rationale, value, json_schema}).
function payloadWithDataCollection(values: Record<string, unknown>): unknown {
  const data_collection_results: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    data_collection_results[key] = { data_collection_id: key, rationale: "because", value };
  }
  return {
    type: "post_call_transcription",
    data: { analysis: { data_collection_results } },
  };
}

describe("isCallerCategory / isCallbackReason", () => {
  it("accepts every allowlisted value", () => {
    for (const category of ["buyer", "seller", "existing_client", "vendor", "wrong_number", "spam", "unclear"]) {
      expect(isCallerCategory(category)).toBe(true);
    }
  });
  it("rejects unknown strings, numbers, null, undefined", () => {
    expect(isCallerCategory("prospect")).toBe(false);
    expect(isCallerCategory(42)).toBe(false);
    expect(isCallerCategory(null)).toBe(false);
    expect(isCallerCategory(undefined)).toBe(false);
  });
  it("accepts every allowlisted callback reason and rejects anything else", () => {
    for (const reason of [
      "qualified_buyer",
      "qualified_seller",
      "existing_client_urgent",
      "callback_from_bo",
      "bo_requested_transfer",
      "unclear",
    ]) {
      expect(isCallbackReason(reason)).toBe(true);
    }
    expect(isCallbackReason("maybe_qualified")).toBe(false);
    expect(isCallbackReason(true)).toBe(false);
  });
});

describe("extractDataCollectionResults", () => {
  it("returns an empty map when data/analysis/data_collection_results is missing at any depth", () => {
    expect(extractDataCollectionResults(null)).toEqual({});
    expect(extractDataCollectionResults({})).toEqual({});
    expect(extractDataCollectionResults({ data: {} })).toEqual({});
    expect(extractDataCollectionResults({ data: { analysis: {} } })).toEqual({});
    expect(extractDataCollectionResults({ data: { analysis: { data_collection_results: null } } })).toEqual({});
  });

  it("extracts value and rationale per field, tolerating malformed entries", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ caller_category: "buyer", buyer_name: "Tyrone" })
    );
    expect(results.caller_category.value).toBe("buyer");
    expect(results.caller_category.rationale).toBe("because");
    expect(results.buyer_name.value).toBe("Tyrone");
  });

  it("does not throw on a non-object entry for a field", () => {
    const raw = { data: { analysis: { data_collection_results: { caller_category: "not an object" } } } };
    const results = extractDataCollectionResults(raw);
    expect(results.caller_category.value).toBeUndefined();
    expect(results.caller_category.rationale).toBeNull();
  });
});

describe("extractEvaluationCriteriaResults", () => {
  it("returns an empty map when missing (expected — Success Evaluation is unapproved/draft)", () => {
    expect(extractEvaluationCriteriaResults({ data: { analysis: {} } })).toEqual({});
  });

  it("only accepts the three documented result values", () => {
    const raw = {
      data: {
        analysis: {
          evaluation_criteria_results: {
            no_transfer_offered: { criteria_id: "no_transfer_offered", result: "success", rationale: "ok" },
            disclosed_automated: { criteria_id: "disclosed_automated", result: "bogus_value", rationale: "ok" },
          },
        },
      },
    };
    const results = extractEvaluationCriteriaResults(raw);
    expect(results.no_transfer_offered.result).toBe("success");
    expect(results.disclosed_automated.result).toBeNull();
  });
});

describe("extractCallMetadata", () => {
  it("extracts start time, duration, and inbound phone_call fields", () => {
    const raw = {
      data: {
        metadata: {
          start_time_unix_secs: 1700000000,
          call_duration_secs: 125,
          phone_call: { agent_number: "+15555550100", external_number: "+15555550199", direction: "inbound" },
        },
      },
    };
    const metadata = extractCallMetadata(raw);
    expect(metadata.startTime).toEqual(new Date(1700000000 * 1000));
    expect(metadata.durationSeconds).toBe(125);
    expect(metadata.callerPhone).toBe("+15555550199");
    expect(metadata.calledPhone).toBe("+15555550100");
  });

  it("does not trust phone_call fields on an outbound call", () => {
    const raw = {
      data: {
        metadata: {
          phone_call: { agent_number: "+15555550100", external_number: "+15555550199", direction: "outbound" },
        },
      },
    };
    const metadata = extractCallMetadata(raw);
    expect(metadata.callerPhone).toBeNull();
    expect(metadata.calledPhone).toBeNull();
  });

  it("degrades every field independently to null rather than discarding the whole block", () => {
    const metadata = extractCallMetadata({ data: { metadata: { start_time_unix_secs: "not a number" } } });
    expect(metadata.startTime).toBeNull();
    expect(metadata.durationSeconds).toBeNull();
    expect(metadata.callerPhone).toBeNull();
  });

  it("accepts a timestamp only within the operational window (2020..2100), rejecting JS-valid values that would still fail Postgres or plausibility", () => {
    const startOf = (value: unknown) =>
      extractCallMetadata({ data: { metadata: { start_time_unix_secs: value } } }).startTime;

    // Far outside JavaScript's Date range — previously an Invalid Date
    // whose toISOString() threw uncaught later in processing.
    expect(startOf(9e15)).toBeNull();
    expect(startOf(-9e15)).toBeNull();
    // JS-valid but implausible/Postgres-hostile values: a deeply negative
    // timestamp (JS goes to ~271821 BC; timestamptz stops at 4713 BC)
    // would throw at the RPC's ::timestamptz cast, and epoch-adjacent or
    // far-future values are fabricated, not real calls.
    expect(startOf(-8e12)).toBeNull();
    expect(startOf(0)).toBeNull();
    expect(startOf(8.64e12)).toBeNull(); // year ~275760 — JS-valid, rejected

    // Inclusive operational boundaries.
    expect(startOf(MIN_OPERATIONAL_START_TIME_SECS)).toEqual(new Date(MIN_OPERATIONAL_START_TIME_SECS * 1000));
    expect(startOf(MAX_OPERATIONAL_START_TIME_SECS)).toEqual(new Date(MAX_OPERATIONAL_START_TIME_SECS * 1000));
    expect(startOf(MIN_OPERATIONAL_START_TIME_SECS - 1)).toBeNull();
    expect(startOf(MAX_OPERATIONAL_START_TIME_SECS + 1)).toBeNull();
  });

  it("accepts a duration only as a non-negative integer within PostgreSQL's signed integer range", () => {
    const durationOf = (value: unknown) =>
      extractCallMetadata({ data: { metadata: { call_duration_secs: value } } }).durationSeconds;

    // Valid: zero and the exact PostgreSQL integer maximum.
    expect(durationOf(0)).toBe(0);
    expect(durationOf(2_147_483_647)).toBe(2_147_483_647);

    // One past the column's maximum — the RPC's ::integer cast would
    // throw and wedge the event in a permanent retry loop.
    expect(durationOf(2_147_483_648)).toBeNull();
    // Non-integral — Postgres does not coerce "90.5"::integer; nulled,
    // never rounded (rounding would silently fabricate duration data).
    expect(durationOf(90.5)).toBeNull();
    // Negative — would violate calls_duration_non_negative.
    expect(durationOf(-1)).toBeNull();
    // NaN and the infinities.
    expect(durationOf(Number.NaN)).toBeNull();
    expect(durationOf(Number.POSITIVE_INFINITY)).toBeNull();
    expect(durationOf(Number.NEGATIVE_INFINITY)).toBeNull();
  });
});

describe("extractTranscript / extractSummary", () => {
  it("extracts transcript as an array and summary as a string", () => {
    const raw = { data: { transcript: [{ role: "agent", message: "hi" }], analysis: { transcript_summary: "A call." } } };
    expect(extractTranscript(raw)).toEqual([{ role: "agent", message: "hi" }]);
    expect(extractSummary(raw)).toBe("A call.");
  });

  it("returns null for a missing or malformed transcript/summary", () => {
    expect(extractTranscript({ data: { transcript: "not an array" } })).toBeNull();
    expect(extractSummary({ data: { analysis: { transcript_summary: "" } } })).toBeNull();
    expect(extractSummary({})).toBeNull();
  });
});

describe("resolveCallerCategory — fail safe to unclear", () => {
  it("returns the valid extracted category", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ caller_category: "seller" }));
    expect(resolveCallerCategory(results)).toEqual({ category: "seller", wasValidExtraction: true });
  });

  it("falls back to unclear when the field is missing entirely (null case)", () => {
    expect(resolveCallerCategory({})).toEqual({ category: "unclear", wasValidExtraction: false });
  });

  it("falls back to unclear when the value is not in the allowlist (malformed case)", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ caller_category: "prospective_buyer" }));
    expect(resolveCallerCategory(results)).toEqual({ category: "unclear", wasValidExtraction: false });
  });

  it("falls back to unclear when the value is the wrong JS type (e.g. a number)", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ caller_category: 7 }));
    expect(resolveCallerCategory(results)).toEqual({ category: "unclear", wasValidExtraction: false });
  });
});

describe("resolveCallbackReason — fail safe to unclear", () => {
  const noEvidence = {
    isQualifiedBuyer: false,
    isQualifiedSeller: false,
    transcriptSummary: null,
    sharedSummary: null,
    expressedUrgency: null,
    // The per-tenant name (20260908100000) the callback_from_bo evidence
    // check matches — "Bo" here keeps the historical fixtures meaningful.
    teamLeadName: "Bo",
  };
  const boEvidenceInTranscript = { ...noEvidence, transcriptSummary: "Caller says they're returning Bo's call." };
  const boEvidenceInSharedSummary = { ...noEvidence, sharedSummary: "returning a call from Bo" };
  const urgentClientEvidence = { ...noEvidence, expressedUrgency: "the inspection is tomorrow and this is urgent" };

  it("falls back to unclear when missing (partial answer case)", () => {
    expect(resolveCallbackReason({}, "buyer", noEvidence)).toEqual({
      callbackReason: "unclear",
      wasValidExtraction: false,
    });
  });

  it("rejects existing_client_urgent for a non-existing_client category", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ callback_reason: "existing_client_urgent" })
    );
    expect(resolveCallbackReason(results, "vendor", urgentClientEvidence).wasValidExtraction).toBe(false);
  });

  it("rejects existing_client_urgent when the caller's captured words contain no explicit urgency/deadline language", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ callback_reason: "existing_client_urgent" })
    );
    // The category label alone is not evidence of urgency — without
    // supporting language in existing_client_expressed_urgency, the
    // "_urgent" claim is unsupported.
    expect(resolveCallbackReason(results, "existing_client", noEvidence).wasValidExtraction).toBe(false);
    expect(
      resolveCallbackReason(results, "existing_client", {
        ...noEvidence,
        expressedUrgency: "just wanted an update on my paperwork, no rush",
      }).wasValidExtraction
    ).toBe(false);
  });

  it("accepts existing_client_urgent for existing_client when the caller's own words support it", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ callback_reason: "existing_client_urgent" })
    );
    expect(resolveCallbackReason(results, "existing_client", urgentClientEvidence)).toEqual({
      callbackReason: "existing_client_urgent",
      wasValidExtraction: true,
    });
  });

  it("always accepts unclear regardless of category or evidence", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "unclear" }));
    expect(resolveCallbackReason(results, "spam", noEvidence)).toEqual({
      callbackReason: "unclear",
      wasValidExtraction: true,
    });
  });

  describe("qualified_buyer / qualified_seller — reconciled against the calculated qualification result", () => {
    it("accepts qualified_buyer when category matches AND the calculated result says qualified", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "qualified_buyer" }));
      expect(
        resolveCallbackReason(results, "buyer", { ...noEvidence, isQualifiedBuyer: true })
      ).toEqual({ callbackReason: "qualified_buyer", wasValidExtraction: true });
    });

    it("downgrades qualified_buyer to unclear when the calculated result contradicts it (self-contradictory record)", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "qualified_buyer" }));
      // category matches, but isQualifiedBuyer is false — the calculated
      // result must win over the model's self-reported label.
      expect(resolveCallbackReason(results, "buyer", { ...noEvidence, isQualifiedBuyer: false }).wasValidExtraction).toBe(
        false
      );
    });

    it("downgrades qualified_buyer to unclear when category doesn't even match, regardless of the calculated result", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "qualified_buyer" }));
      expect(
        resolveCallbackReason(results, "seller", { ...noEvidence, isQualifiedBuyer: true }).wasValidExtraction
      ).toBe(false);
    });

    it("accepts qualified_seller only when category matches AND the calculated result says qualified", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "qualified_seller" }));
      expect(
        resolveCallbackReason(results, "seller", { ...noEvidence, isQualifiedSeller: true })
      ).toEqual({ callbackReason: "qualified_seller", wasValidExtraction: true });
      expect(
        resolveCallbackReason(results, "seller", { ...noEvidence, isQualifiedSeller: false }).wasValidExtraction
      ).toBe(false);
    });
  });

  describe("callback_from_bo / bo_requested_transfer — require independent transcript evidence", () => {
    it("rejects the claim with no supporting evidence anywhere, even for an otherwise-valid category", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      expect(resolveCallbackReason(results, "buyer", noEvidence).wasValidExtraction).toBe(false);
    });

    it("accepts the claim when transcript_summary independently mentions Bo", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      expect(resolveCallbackReason(results, "buyer", boEvidenceInTranscript)).toEqual({
        callbackReason: "callback_from_bo",
        wasValidExtraction: true,
      });
    });

    it("accepts the claim when only caller_summary (shared field) mentions Bo", () => {
      const results = extractDataCollectionResults(
        payloadWithDataCollection({ callback_reason: "bo_requested_transfer" })
      );
      expect(resolveCallbackReason(results, "vendor", boEvidenceInSharedSummary).wasValidExtraction).toBe(true);
    });

    it("rejects the claim for wrong_number/spam even with supporting evidence text present", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      expect(resolveCallbackReason(results, "spam", boEvidenceInTranscript).wasValidExtraction).toBe(false);
      expect(resolveCallbackReason(results, "wrong_number", boEvidenceInTranscript).wasValidExtraction).toBe(false);
    });

    it("accepts the claim for any other category (buyer/seller/existing_client/vendor/unclear) given evidence", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      for (const category of ["buyer", "seller", "existing_client", "vendor", "unclear"] as const) {
        expect(resolveCallbackReason(results, category, boEvidenceInTranscript).wasValidExtraction).toBe(true);
      }
    });

    it("rejects a bare/negated/unrelated mention of Bo — evidence must be request-shaped (audit #10)", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      for (const summary of [
        "Caller said they don't know Bo.",
        "Caller asked if Bo was available.",
        "Caller asked to speak with Bo about a listing.",
        "Bo", // the bare token that used to pass
        "Caller mentioned a friend named Bo recommended the area.",
      ]) {
        expect(
          resolveCallbackReason(results, "buyer", { ...noEvidence, transcriptSummary: summary }).wasValidExtraction
        ).toBe(false);
      }
    });

    // Review pass 19 (#2): a negated or unrelated mention with a
    // request verb nearby is still not a request from the lead.
    it("rejects negated/unrelated mentions that merely contain a request verb (review pass 19, #2)", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      for (const summary of [
        "Caller said Bo never called them back and asked about a condo.",
        "The caller asked whether Bo called yesterday.",
        "Caller asked if Bo was available and wanted a callback about a new listing.",
        "Caller wanted to know if Bo had left for the day.",
      ]) {
        expect(
          resolveCallbackReason(results, "buyer", { ...noEvidence, transcriptSummary: summary }).wasValidExtraction
        ).toBe(false);
      }
      for (const summary of ["Bo left me a voicemail asking me to call.", "Bo told the caller to call this number.", "Bo wants them to call back."]) {
        expect(
          resolveCallbackReason(results, "buyer", { ...noEvidence, transcriptSummary: summary }).wasValidExtraction
        ).toBe(true);
      }
    });

    it("accepts the natural request-shaped phrasings", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      for (const summary of [
        "Caller says Bo asked them to call back today.",
        "Caller is returning Bo's call.",
        "Caller received a voicemail from Bo yesterday.",
        "Caller was told by Bo to call this number.",
        "Caller is following up on Bo's request.",
        "Calling on behalf of Bo.",
      ]) {
        expect(
          resolveCallbackReason(results, "vendor", { ...noEvidence, transcriptSummary: summary }).wasValidExtraction
        ).toBe(true);
      }
    });

    // Review pass 13 (2026-09-08): the name was previously the hardcoded
    // literal "bo" — dead for every tenant after the identity change.
    // The check now matches whatever businesses.team_lead_name holds.
    it("matches the TENANT'S configured team-lead name, not a hardcoded one", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      expect(
        resolveCallbackReason(results, "buyer", {
          ...noEvidence,
          teamLeadName: "Sabrina",
          transcriptSummary: "Caller says Sabrina asked them to call her back today.",
        }).wasValidExtraction
      ).toBe(true);
      // The same summary against a DIFFERENT tenant's name is not evidence.
      expect(
        resolveCallbackReason(results, "buyer", {
          ...noEvidence,
          teamLeadName: "Alex",
          transcriptSummary: "Caller says Sabrina asked them to call her back today.",
        }).wasValidExtraction
      ).toBe(false);
    });

    it("fails safe when the tenant has NO configured team-lead name — the claim can never verify", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      for (const teamLeadName of [null, "", "   "]) {
        expect(
          resolveCallbackReason(results, "buyer", {
            ...noEvidence,
            teamLeadName,
            transcriptSummary: "Caller says Bo asked them to call back today.",
          }).wasValidExtraction
        ).toBe(false);
      }
    });

    it("regex metacharacters in a configured name are escaped — never a thrown regex or a widened match", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      // "J(ay" is an implausible name chosen because an unescaped "(" is
      // a SyntaxError inside new RegExp — this proves the escape runs.
      expect(
        resolveCallbackReason(results, "buyer", {
          ...noEvidence,
          teamLeadName: "J(ay",
          transcriptSummary: "Caller says J(ay asked them to call back.",
        }).wasValidExtraction
      ).toBe(true);
      // An unescaped "." in a name would match any character — "AxJ" must
      // not satisfy a configured "A.J" name.
      expect(
        resolveCallbackReason(results, "buyer", {
          ...noEvidence,
          teamLeadName: "A.J",
          transcriptSummary: "Caller says AxJ asked them to call back.",
        }).wasValidExtraction
      ).toBe(false);
    });

    it("a name ending in punctuation still matches — lookarounds, not \\b (review pass 14)", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ callback_reason: "callback_from_bo" }));
      for (const [teamLeadName, summary] of [
        ["Bo Jr.", "Caller says Bo Jr. asked them to call back today."],
        ["A.J.", "Caller is returning A.J.'s call from this morning."],
        ["Sabrina", "Caller was told by Sabrina to call back."],
      ] as const) {
        expect(
          resolveCallbackReason(results, "buyer", { ...noEvidence, teamLeadName, transcriptSummary: summary }).wasValidExtraction,
          `${teamLeadName}: ${summary}`
        ).toBe(true);
      }
      // Still not glued to a longer word: "Bo" must not match "Bob".
      expect(
        resolveCallbackReason(results, "buyer", {
          ...noEvidence,
          teamLeadName: "Bo",
          transcriptSummary: "Caller says Bob asked them to call back.",
        }).wasValidExtraction
      ).toBe(false);
    });
  });
});

describe("resolveConfidence", () => {
  it("returns null when no confidence-shaped field exists (the documented ElevenLabs shape has none)", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ caller_category: "buyer" }));
    expect(resolveConfidence(results)).toBeNull();
  });

  it("accepts a numeric confidence in [0,1] if one is ever present, defensively", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ caller_category: "buyer" }));
    (results.caller_category as unknown as { confidence: number }).confidence = 0.87;
    expect(resolveConfidence(results)).toBe(0.87);
  });

  it("rejects an out-of-range or non-numeric confidence value", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ caller_category: "buyer" }));
    (results.caller_category as unknown as { confidence: number }).confidence = 1.5;
    expect(resolveConfidence(results)).toBeNull();
  });
});

describe("normalizePhoneNumber", () => {
  it("normalizes a plain 10-digit US number to E.164", () => {
    expect(normalizePhoneNumber("(555) 123-4567")).toBe("+15551234567");
  });
  it("normalizes an 11-digit number already carrying a leading 1", () => {
    expect(normalizePhoneNumber("1-555-123-4567")).toBe("+15551234567");
  });
  it("accepts an already-E.164 value", () => {
    expect(normalizePhoneNumber("+15551234567")).toBe("+15551234567");
  });
  it("rejects a garbled/short transcription, e.g. the real 9-digit misread from a live test call", () => {
    expect(normalizePhoneNumber("436-891-234")).toBeNull();
  });
  it("rejects too many digits, non-string input, and empty string", () => {
    expect(normalizePhoneNumber("155512345678901")).toBeNull();
    expect(normalizePhoneNumber(null)).toBeNull();
    expect(normalizePhoneNumber(undefined)).toBeNull();
    expect(normalizePhoneNumber("")).toBeNull();
  });
});

describe("normalizeEmail", () => {
  it("accepts a well-formed email, trimmed", () => {
    expect(normalizeEmail("  tyrone@example.com  ")).toBe("tyrone@example.com");
  });
  it("rejects malformed input and non-strings", () => {
    expect(normalizeEmail("not-an-email")).toBeNull();
    expect(normalizeEmail(null)).toBeNull();
  });
});

describe("extractBuyerAnswers / extractSellerAnswers — null, partial, and full", () => {
  it("extracts a fully-populated buyer answer set", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({
        buyer_name: "Tyrone",
        buyer_phone_number: "436-891-234", // matches the real test-call transcript's garbled number
        buyer_already_working_with_agent: false,
        buyer_preapproval_status: "preapproved",
        buyer_area: "Fairfax",
        buyer_budget: "~$1M",
        buyer_reason_for_calling: "wants to buy a home",
        buyer_timeline: "3 months",
      })
    );
    const buyer = extractBuyerAnswers(results);
    expect(buyer.name).toBe("Tyrone");
    // Garbled/short number fails format validation — treated as no usable
    // phone number, not passed through as-is.
    expect(buyer.phoneNumber).toBeNull();
    expect(buyer.alreadyWorkingWithAgent).toBe(false);
    expect(buyer.area).toBe("Fairfax");
    expect(buyer.budget).toBe("~$1M");
  });

  it("returns all-null for a completely empty extraction (null case)", () => {
    const buyer = extractBuyerAnswers({});
    expect(buyer).toEqual({
      name: null,
      phoneNumber: null,
      alreadyWorkingWithAgent: null,
      preapprovalStatus: null,
      area: null,
      budget: null,
      reasonForCalling: null,
      timeline: null,
      financingType: null,
      specificPropertyInterest: null,
      propertyRequirements: null,
    });
  });

  describe("buyer_area / buyer_budget — independently sourced, either/both/neither may be present", () => {
    it("extracts both when both are given", () => {
      const results = extractDataCollectionResults(
        payloadWithDataCollection({ buyer_area: "Fairfax", buyer_budget: "~$1M" })
      );
      const buyer = extractBuyerAnswers(results);
      expect(buyer.area).toBe("Fairfax");
      expect(buyer.budget).toBe("~$1M");
    });

    it("extracts area alone when only area is given", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ buyer_area: "Fairfax" }));
      const buyer = extractBuyerAnswers(results);
      expect(buyer.area).toBe("Fairfax");
      expect(buyer.budget).toBeNull();
    });

    it("extracts budget alone when only budget is given", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ buyer_budget: "~$1M" }));
      const buyer = extractBuyerAnswers(results);
      expect(buyer.area).toBeNull();
      expect(buyer.budget).toBe("~$1M");
    });

    it("extracts neither as null when neither is given", () => {
      const results = extractDataCollectionResults(payloadWithDataCollection({ buyer_name: "Tyrone" }));
      const buyer = extractBuyerAnswers(results);
      expect(buyer.area).toBeNull();
      expect(buyer.budget).toBeNull();
    });
  });

  it("handles a partial answer set (some fields present, others missing) independently per field", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ buyer_name: "Tyrone" }));
    const buyer = extractBuyerAnswers(results);
    expect(buyer.name).toBe("Tyrone");
    expect(buyer.phoneNumber).toBeNull();
    expect(buyer.reasonForCalling).toBeNull();
  });

  it("accepts a Boolean field returned as the string 'true'/'false' (ElevenLabs has no enforced type)", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ buyer_already_working_with_agent: "true" }));
    expect(extractBuyerAnswers(results).alreadyWorkingWithAgent).toBe(true);
  });

  it("maps seller_reason_or_timeline (the real §9.1 field id) into reasonOrTimeline", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ seller_reason_or_timeline: "relocating in 2 months" })
    );
    expect(extractSellerAnswers(results).reasonOrTimeline).toBe("relocating in 2 months");
  });
});

describe("extractExistingClientAnswers / extractVendorAnswers / extractSharedAnswers", () => {
  it("extracts existing_client_expressed_urgency verbatim, without judging it", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ existing_client_expressed_urgency: "needs this resolved before Friday" })
    );
    expect(extractExistingClientAnswers(results).expressedUrgency).toBe("needs this resolved before Friday");
  });

  it("extracts vendor_company", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ vendor_company: "Acme Title Co." }));
    expect(extractVendorAnswers(results).company).toBe("Acme Title Co.");
  });

  it("extracts shared fields and normalizes caller_phone_number/caller_email", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({
        caller_name: "Pat",
        caller_phone_number: "(555) 987-6543",
        caller_email: "pat@example.com",
        caller_summary: "Wants a callback from Bo.",
      })
    );
    const shared = extractSharedAnswers(results);
    expect(shared.name).toBe("Pat");
    expect(shared.phoneNumber).toBe("+15559876543");
    expect(shared.email).toBe("pat@example.com");
    expect(shared.summary).toBe("Wants a callback from Bo.");
  });
});

describe("reconcileBuyerSellerField — refuses to guess between conflicting buyer/seller values", () => {
  it("returns null with no conflict when neither side has a value", () => {
    expect(reconcileBuyerSellerField(null, null)).toEqual({ value: null, conflict: false });
  });

  it("returns the buyer value when only buyer has one", () => {
    expect(reconcileBuyerSellerField("+15551234567", null)).toEqual({ value: "+15551234567", conflict: false });
  });

  it("returns the seller value when only seller has one", () => {
    expect(reconcileBuyerSellerField(null, "+15559876543")).toEqual({ value: "+15559876543", conflict: false });
  });

  it("returns the shared value, no conflict, when both sides agree", () => {
    expect(reconcileBuyerSellerField("Tyrone", "Tyrone")).toEqual({ value: "Tyrone", conflict: false });
  });

  it("returns null WITH conflict=true when both sides disagree — does not guess which is correct", () => {
    expect(reconcileBuyerSellerField("+15551234567", "+15559876543")).toEqual({ value: null, conflict: true });
    expect(reconcileBuyerSellerField("Tyrone", "Pat")).toEqual({ value: null, conflict: true });
  });
});

describe("detectPossibleMisclassification — the spam/wrong_number safety net", () => {
  it("flags spam/wrong_number when buyer-shaped structured signal is present (contradictory extraction case)", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({
        caller_category: "spam",
        buyer_name: "Tyrone",
        buyer_area: "Fairfax",
      })
    );
    expect(detectPossibleMisclassification("spam", results, null)).toBe(true);
    expect(detectPossibleMisclassification("wrong_number", results, null)).toBe(true);
  });

  it("flags on buyer_budget alone, independent of buyer_area", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ caller_category: "wrong_number", buyer_budget: "~$1M" })
    );
    expect(detectPossibleMisclassification("wrong_number", results, null)).toBe(true);
  });

  it("does not flag spam/wrong_number with no buyer/seller signal anywhere", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ caller_category: "spam" }));
    expect(detectPossibleMisclassification("spam", results, null)).toBe(false);
    expect(detectPossibleMisclassification("spam", results, "Caller hung up quickly.")).toBe(false);
  });

  it("never flags a caller_category that isn't spam/wrong_number, regardless of content", () => {
    const results = extractDataCollectionResults(payloadWithDataCollection({ buyer_name: "Tyrone" }));
    expect(detectPossibleMisclassification("buyer", results, null)).toBe(false);
  });

  it("uses keyword matching, not an arbitrary length floor, for caller_summary", () => {
    // Short but clearly buyer-shaped — previously missed by the old >=20-char rule.
    const shortButClear = extractDataCollectionResults(payloadWithDataCollection({ caller_summary: "wants to buy" }));
    expect(detectPossibleMisclassification("wrong_number", shortButClear, null)).toBe(true);

    // Long but genuinely just a wrong-number explanation, no real-estate content —
    // previously flagged by the old >=20-char rule regardless of content.
    const longButIrrelevant = extractDataCollectionResults(
      payloadWithDataCollection({ caller_summary: "Caller said they dialed the wrong number by mistake, apologized, and hung up." })
    );
    expect(detectPossibleMisclassification("wrong_number", longButIrrelevant, null)).toBe(false);
  });

  it("catches an internally-CONSISTENT misclassification via transcript_summary alone, when every caller-type field is correctly left empty per §9.1's own conditional-population guidance", () => {
    // No buyer_*/seller_*/caller_summary populated at all — exactly what
    // §9.1 instructs the extraction model to do when it's confident about
    // (a wrong) spam/wrong_number classification. Only transcript_summary,
    // which isn't gated the same way, carries the signal.
    const results = extractDataCollectionResults(payloadWithDataCollection({ caller_category: "spam" }));
    expect(detectPossibleMisclassification("spam", results, "Caller wants to buy a three bedroom house in Fairfax")).toBe(
      true
    );
  });
});

describe("resolveCallOutcome", () => {
  it("wrong_number/spam are always no_action_needed, regardless of phone number", () => {
    expect(resolveCallOutcome("wrong_number", true)).toBe("no_action_needed");
    expect(resolveCallOutcome("spam", false)).toBe("no_action_needed");
  });
  it("other categories are message_taken with a usable number, incomplete without one", () => {
    expect(resolveCallOutcome("buyer", true)).toBe("message_taken");
    expect(resolveCallOutcome("buyer", false)).toBe("incomplete");
    expect(resolveCallOutcome("unclear", false)).toBe("incomplete");
  });
});

describe("isBuyerQualified / isSellerQualified", () => {
  const approvedBuyerRule: QualificationRule = {
    approved: true,
    disqualifyIfAlreadyWorkingWithAgent: true,
    requiredForQualification: ["name", "phone_number"],
    requiresAtLeastOneOf: ["preapproval_status", "timeline"],
  };
  const approvedSellerRule: QualificationRule = {
    approved: true,
    disqualifyIfAlreadyListedWithAgent: true,
    requiredForQualification: ["name", "phone_number", "property_address"],
  };

  it("qualifies a buyer with all required fields and at least one of the optional set", () => {
    const buyer = extractBuyerAnswers(
      extractDataCollectionResults(
        payloadWithDataCollection({
          buyer_name: "Tyrone",
          buyer_phone_number: "(555) 123-4567",
          buyer_preapproval_status: "preapproved",
        })
      )
    );
    expect(isBuyerQualified(approvedBuyerRule, buyer)).toBe(true);
  });

  it("never qualifies against an unapproved rule, even with perfect answers", () => {
    const buyer = extractBuyerAnswers(
      extractDataCollectionResults(
        payloadWithDataCollection({
          buyer_name: "Tyrone",
          buyer_phone_number: "(555) 123-4567",
          buyer_timeline: "soon",
        })
      )
    );
    expect(isBuyerQualified({ ...approvedBuyerRule, approved: false }, buyer)).toBe(false);
  });

  it("disqualifies a buyer already working with an agent even if everything else is present", () => {
    const buyer = extractBuyerAnswers(
      extractDataCollectionResults(
        payloadWithDataCollection({
          buyer_name: "Tyrone",
          buyer_phone_number: "(555) 123-4567",
          buyer_already_working_with_agent: true,
          buyer_timeline: "soon",
        })
      )
    );
    expect(isBuyerQualified(approvedBuyerRule, buyer)).toBe(false);
  });

  it("does not qualify a buyer missing a required field (partial answer case)", () => {
    const buyer = extractBuyerAnswers(
      extractDataCollectionResults(payloadWithDataCollection({ buyer_name: "Tyrone" }))
    );
    expect(isBuyerQualified(approvedBuyerRule, buyer)).toBe(false);
  });

  it("qualifies a seller with all three required fields, disqualifies if already listed", () => {
    const seller = extractSellerAnswers(
      extractDataCollectionResults(
        payloadWithDataCollection({
          seller_name: "Pat",
          seller_phone_number: "(555) 123-4567",
          seller_property_address: "123 Main St",
        })
      )
    );
    expect(isSellerQualified(approvedSellerRule, seller)).toBe(true);

    const alreadyListed = extractSellerAnswers(
      extractDataCollectionResults(
        payloadWithDataCollection({
          seller_name: "Pat",
          seller_phone_number: "(555) 123-4567",
          seller_property_address: "123 Main St",
          seller_already_listed_with_agent: true,
        })
      )
    );
    expect(isSellerQualified(approvedSellerRule, alreadyListed)).toBe(false);
  });
});

describe("resolveLeadUrgency", () => {
  it("is high for a Bo-related callback_reason, regardless of category/qualification", () => {
    expect(resolveLeadUrgency("unclear", "callback_from_bo", false, null)).toBe("high");
    expect(resolveLeadUrgency("unclear", "bo_requested_transfer", false, null)).toBe("high");
  });
  it("is high for an existing client whose own captured words contain explicit urgency/deadline language, even without an existing_client_urgent label", () => {
    expect(resolveLeadUrgency("existing_client", "unclear", false, "this is urgent, please")).toBe("high");
    expect(resolveLeadUrgency("existing_client", "unclear", false, "needs an answer before Friday")).toBe("high");
  });
  it("is NOT high on the existing_client_urgent label alone — the caller's captured words decide, not the label", () => {
    expect(resolveLeadUrgency("existing_client", "existing_client_urgent", false, null)).toBe("low");
    expect(
      resolveLeadUrgency("existing_client", "existing_client_urgent", false, "just checking in on my file, no rush")
    ).toBe("low");
  });
  it("does not apply the expressed-urgency elevation to non-existing_client categories", () => {
    expect(resolveLeadUrgency("vendor", "unclear", false, "this is urgent")).toBe("low");
  });
  it("is medium for a qualified buyer/seller lead", () => {
    expect(resolveLeadUrgency("buyer", "qualified_buyer", true, null)).toBe("medium");
    expect(resolveLeadUrgency("seller", "qualified_seller", true, null)).toBe("medium");
  });
  it("is low otherwise, including an unqualified buyer/seller", () => {
    expect(resolveLeadUrgency("buyer", "unclear", false, null)).toBe("low");
    expect(resolveLeadUrgency("vendor", "unclear", false, null)).toBe("low");
  });
});

describe("expressedUrgencyIndicatesUrgent — the explicit rule for what counts as urgent", () => {
  it("is false for null or empty captured text", () => {
    expect(expressedUrgencyIndicatesUrgent(null)).toBe(false);
    expect(expressedUrgencyIndicatesUrgent("")).toBe(false);
  });
  it("is false for text with neither explicit urgency nor explicit deadline language", () => {
    expect(expressedUrgencyIndicatesUrgent("wanted an update on my paperwork")).toBe(false);
    expect(expressedUrgencyIndicatesUrgent("had a question about the offer letter, no rush")).toBe(false);
    // A stressed/unhappy tone with no explicit urgency or deadline words
    // does not count — the rule requires explicit language, deliberately.
    expect(expressedUrgencyIndicatesUrgent("pretty frustrated about the delays on my file")).toBe(false);
  });
  it("is true for explicit urgency language", () => {
    expect(expressedUrgencyIndicatesUrgent("this is urgent")).toBe(true);
    expect(expressedUrgencyIndicatesUrgent("need this handled ASAP")).toBe(true);
    expect(expressedUrgencyIndicatesUrgent("please call me back immediately")).toBe(true);
    expect(expressedUrgencyIndicatesUrgent("it's an emergency with the water heater at the listing")).toBe(true);
    expect(expressedUrgencyIndicatesUrgent("this cannot wait until next week")).toBe(true);
    expect(expressedUrgencyIndicatesUrgent("it's time-sensitive")).toBe(true);
  });
  it("is true for explicit deadline language", () => {
    // The real captured text from an earlier live test call round.
    expect(expressedUrgencyIndicatesUrgent("needs this resolved before Friday")).toBe(true);
    expect(expressedUrgencyIndicatesUrgent("the inspection is tomorrow")).toBe(true);
    expect(expressedUrgencyIndicatesUrgent("our closing is at risk")).toBe(true);
    expect(expressedUrgencyIndicatesUrgent("the deadline is this week")).toBe(true);
    expect(expressedUrgencyIndicatesUrgent("my rate lock expires soon")).toBe(true);
    expect(expressedUrgencyIndicatesUrgent("needs a callback today")).toBe(true);
  });
});

describe("shouldNotifyForCall — urgent callback_reason overrides category-based suppression", () => {
  const base = {
    notifyOnCategories: ["buyer", "seller"] as readonly string[],
    urgentCategories: ["existing_client_urgent", "callback_from_bo"] as readonly string[],
    misclassified: false,
  };

  it("notifies when the category is in the notify list (the normal path)", () => {
    expect(shouldNotifyForCall({ ...base, category: "buyer", callbackReason: "unclear" })).toBe(true);
  });

  it("does not notify for an excluded category with no urgent reason and no misclassification signal", () => {
    expect(shouldNotifyForCall({ ...base, category: "vendor", callbackReason: "unclear" })).toBe(false);
    expect(shouldNotifyForCall({ ...base, category: "spam", callbackReason: "unclear" })).toBe(false);
  });

  it("notifies for an excluded category when the callback_reason is marked urgent — urgency overrides category suppression", () => {
    // existing_client is NOT in this notify list, but the (already
    // evidence-validated) urgent callback_reason must not be silently
    // suppressible by that exclusion.
    expect(
      shouldNotifyForCall({ ...base, category: "existing_client", callbackReason: "existing_client_urgent" })
    ).toBe(true);
    expect(shouldNotifyForCall({ ...base, category: "vendor", callbackReason: "callback_from_bo" })).toBe(true);
  });

  it("does not treat a non-urgent callback_reason as an override", () => {
    expect(shouldNotifyForCall({ ...base, category: "existing_client", callbackReason: "unclear" })).toBe(false);
    // bo_requested_transfer is a real callback_reason but not in this
    // configured urgent list — the config decides what is urgent, not the
    // reason's name.
    expect(shouldNotifyForCall({ ...base, category: "vendor", callbackReason: "bo_requested_transfer" })).toBe(
      false
    );
  });

  it("still notifies on the misclassification safety net regardless of category and reason", () => {
    expect(
      shouldNotifyForCall({ ...base, misclassified: true, category: "spam", callbackReason: "unclear" })
    ).toBe(true);
  });
});

describe("transcriptShowsCallerNeverSpoke — silence must be proven, never inferred", () => {
  it("verifies silence only from a non-empty, all-agent transcript", () => {
    expect(transcriptShowsCallerNeverSpoke([{ role: "agent", message: "Hello?" }])).toBe(true);
    expect(
      transcriptShowsCallerNeverSpoke([
        { role: "agent", message: "Thanks for calling Checkmate Group, how can I help you today?" },
        { role: "agent", message: "Hello — are you still there?" },
        { role: "agent", message: "It seems we may have been disconnected. Goodbye." },
      ])
    ).toBe(true);
  });

  it("an empty transcript array is unverifiable, not positive proof of silence", () => {
    expect(transcriptShowsCallerNeverSpoke([])).toBe(false);
  });

  it("agent turns with a missing/null/blank message are malformed evidence, not proof of silence", () => {
    expect(transcriptShowsCallerNeverSpoke([{ role: "agent" }])).toBe(false);
    expect(transcriptShowsCallerNeverSpoke([{ role: "agent", message: null }])).toBe(false);
    expect(transcriptShowsCallerNeverSpoke([{ role: "agent", message: "   " }])).toBe(false);
    // One malformed agent turn taints an otherwise-real agent transcript.
    expect(
      transcriptShowsCallerNeverSpoke([{ role: "agent", message: "Hello — are you still there?" }, { role: "agent", message: null }])
    ).toBe(false);
  });

  it("ANY non-agent turn defeats the silence claim, regardless of message content", () => {
    // A caller turn with actual speech.
    expect(
      transcriptShowsCallerNeverSpoke([
        { role: "agent", message: "Hello?" },
        { role: "user", message: "Hi, I want to sell my house." },
      ])
    ).toBe(false);
    // A caller turn whose message is exactly null.
    expect(transcriptShowsCallerNeverSpoke([{ role: "user", message: null }])).toBe(false);
    // A caller turn whose message is a blank string.
    expect(transcriptShowsCallerNeverSpoke([{ role: "user", message: "   " }])).toBe(false);
    // A caller turn with no message property at all.
    expect(transcriptShowsCallerNeverSpoke([{ role: "agent", message: "Hello?" }, { role: "user" }])).toBe(false);
    // Unrecognized roles are treated as potential caller turns, not
    // assumed to be non-caller.
    expect(transcriptShowsCallerNeverSpoke([{ role: "caller", message: "Hello?" }])).toBe(false);
  });

  it("fails toward 'may have spoken' on anything unverifiable", () => {
    expect(transcriptShowsCallerNeverSpoke(null)).toBe(false);
    expect(transcriptShowsCallerNeverSpoke(undefined)).toBe(false);
    expect(transcriptShowsCallerNeverSpoke("not an array")).toBe(false);
    expect(transcriptShowsCallerNeverSpoke([{ role: "user", message: 42 }])).toBe(false);
    expect(transcriptShowsCallerNeverSpoke(["not a turn object"])).toBe(false);
    // A malformed turn hiding among agent turns is still unverifiable.
    expect(transcriptShowsCallerNeverSpoke([{ role: "agent", message: "Hello?" }, "garbage"])).toBe(false);
  });
});

describe("extractCallbackPermissionWithdrawn — explicit true only", () => {
  const withField = (value: unknown) => ({
    callback_permission_withdrawn: { value, rationale: "r" },
  });

  it("true only for boolean true or the string 'true'", () => {
    expect(extractCallbackPermissionWithdrawn(withField(true))).toBe(true);
    expect(extractCallbackPermissionWithdrawn(withField("true"))).toBe(true);
  });

  it("false for absent, false, or malformed values — never inferred", () => {
    expect(extractCallbackPermissionWithdrawn({})).toBe(false);
    expect(extractCallbackPermissionWithdrawn(withField(false))).toBe(false);
    expect(extractCallbackPermissionWithdrawn(withField("false"))).toBe(false);
    expect(extractCallbackPermissionWithdrawn(withField("yes"))).toBe(false);
    expect(extractCallbackPermissionWithdrawn(withField(1))).toBe(false);
    expect(extractCallbackPermissionWithdrawn(withField(null))).toBe(false);
  });
});

describe("DECLINED sentinel — never reaches a lead column as a value", () => {
  it("nulls the exact uppercase token only — a lowercase 'declined' is a real answer (e.g. a denied preapproval), kept verbatim", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({
        buyer_timeline: "DECLINED",
        buyer_budget: "declined",
        buyer_preapproval_status: "Declined",
      })
    );
    const buyer = extractBuyerAnswers(results);
    expect(buyer.timeline).toBeNull();
    expect(buyer.budget).toBe("declined");
    expect(buyer.preapprovalStatus).toBe("Declined");
  });

  it("verbatim answers that merely contain unusual wording still pass through", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ buyer_timeline: "maybe four weeks" })
    );
    expect(extractBuyerAnswers(results).timeline).toBe("maybe four weeks");
  });
});

describe("extractLeadFieldProvenance — answer state per lead column", () => {
  it("buyer: answered fields are omitted, DECLINED maps to declined, missing/empty to not_asked", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({
        buyer_area: "Fairfax", // answered — carried by the value, omitted here
        buyer_budget: "DECLINED",
        buyer_timeline: "", // asked-tracking can't distinguish empty from absent — both not_asked
        // buyer_preapproval_status and buyer_reason_for_calling absent entirely
      })
    );
    expect(extractLeadFieldProvenance(results, "buyer")).toEqual({
      budget: "declined",
      timeline: "not_asked",
      preapproval_status: "not_asked",
      follow_up_action: "not_asked",
      property_requirements: "not_asked",
    });
  });

  it("buyer: seller-prefixed fields never leak into a buyer's provenance map", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ seller_property_address: "DECLINED" })
    );
    const provenance = extractLeadFieldProvenance(results, "buyer");
    expect(provenance.property_address).toBeUndefined();
  });

  it("seller: maps seller_property_address and seller_reason_or_timeline to their lead columns", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({
        seller_property_address: "DECLINED", // exact token only
        // seller_reason_or_timeline absent
      })
    );
    expect(extractLeadFieldProvenance(results, "seller")).toEqual({
      property_address: "declined",
      timeline: "not_asked",
    });
  });

  it("a lowercase 'declined' counts as an answered value, never a refusal", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ seller_property_address: "declined" })
    );
    const provenance = extractLeadFieldProvenance(results, "seller");
    expect(provenance.property_address).toBeUndefined();
  });

  it("non-string values count as answered (omitted), never 'not asked' — extraction is not schema-enforced", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({
        buyer_budget: 300000,
        buyer_timeline: false,
        // buyer_area genuinely absent
      })
    );
    const provenance = extractLeadFieldProvenance(results, "buyer");
    // The values themselves still drop at stringField (typed columns),
    // but the provenance map must not claim these were never asked.
    expect(provenance.budget).toBeUndefined();
    expect(provenance.timeline).toBeUndefined();
    expect(provenance.areas_of_interest).toBe("not_asked");
  });

  it("returns an empty map for categories that carry no qualitative lead fields", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ buyer_budget: "DECLINED" })
    );
    for (const category of ["existing_client", "vendor", "wrong_number", "spam", "unclear"]) {
      expect(extractLeadFieldProvenance(results, category)).toEqual({});
    }
  });

  it("a verbatim non-fitting answer counts as answered, not declined or not_asked", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({ buyer_timeline: "maybe four weeks" })
    );
    const provenance = extractLeadFieldProvenance(results, "buyer");
    expect(provenance.timeline).toBeUndefined();
  });
});

describe("list-shaped analysis payloads (ElevenLabs schema change, 2026-08-25)", () => {
  function payloadWithLists(opts: {
    dcList?: unknown;
    dcMap?: Record<string, unknown>;
    evalList?: unknown;
    evalMap?: Record<string, unknown>;
  }): unknown {
    const analysis: Record<string, unknown> = {};
    if (opts.dcList !== undefined) analysis.data_collection_results_list = opts.dcList;
    if (opts.evalList !== undefined) analysis.evaluation_criteria_results_list = opts.evalList;
    if (opts.dcMap !== undefined) {
      const map: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(opts.dcMap)) {
        map[key] = { data_collection_id: key, rationale: "map-rationale", value };
      }
      analysis.data_collection_results = map;
    }
    if (opts.evalMap !== undefined) analysis.evaluation_criteria_results = opts.evalMap;
    return { type: "post_call_transcription", data: { analysis } };
  }

  it("reads data_collection_results_list entries keyed by data_collection_id", () => {
    const results = extractDataCollectionResults(
      payloadWithLists({
        dcList: [
          { data_collection_id: "caller_category", value: "buyer", rationale: "said so", json_schema: {} },
          { data_collection_id: "buyer_budget", value: "around 300K", rationale: "stated" },
        ],
      })
    );
    expect(results.caller_category.value).toBe("buyer");
    expect(results.caller_category.rationale).toBe("said so");
    expect(results.buyer_budget.value).toBe("around 300K");
  });

  it("prefers the list over the map when both are present", () => {
    const results = extractDataCollectionResults(
      payloadWithLists({
        dcList: [{ data_collection_id: "buyer_budget", value: "from-list", rationale: "r" }],
        dcMap: { buyer_budget: "from-map" },
      })
    );
    expect(results.buyer_budget.value).toBe("from-list");
  });

  it("merges disjoint shapes — a field id present only in the map is never dropped", () => {
    const results = extractDataCollectionResults(
      payloadWithLists({
        dcList: [{ data_collection_id: "buyer_area", value: "Fairfax", rationale: "r" }],
        dcMap: { buyer_budget: "~$1M" },
      })
    );
    expect(results.buyer_area.value).toBe("Fairfax");
    expect(results.buyer_budget.value).toBe("~$1M");
  });

  it("skips malformed list entries; map entries survive the merge regardless", () => {
    const withGarbage = extractDataCollectionResults(
      payloadWithLists({
        dcList: [null, "not-an-object", { value: "no id" }, { data_collection_id: "", value: "empty id" }],
        dcMap: { buyer_area: "Fairfax" },
      })
    );
    expect(withGarbage.buyer_area.value).toBe("Fairfax");

    const emptyList = extractDataCollectionResults(
      payloadWithLists({ dcList: [], dcMap: { buyer_area: "Fairfax" } })
    );
    expect(emptyList.buyer_area.value).toBe("Fairfax");

    const listOnlyGarbage = extractDataCollectionResults(payloadWithLists({ dcList: [null] }));
    expect(listOnlyGarbage).toEqual({});
  });

  it("a non-array data_collection_results_list is ignored in favor of the map", () => {
    const results = extractDataCollectionResults(
      payloadWithLists({ dcList: { not: "an array" }, dcMap: { buyer_area: "Vienna" } })
    );
    expect(results.buyer_area.value).toBe("Vienna");
  });

  it("reads evaluation_criteria_results_list entries keyed by criteria_id", () => {
    const results = extractEvaluationCriteriaResults(
      payloadWithLists({
        evalList: [
          { criteria_id: "greeting_given", result: "success", rationale: "greeted", score: 1, max_score: 1 },
          { criteria_id: "odd_one", result: "sideways", rationale: 42 },
        ],
      })
    );
    expect(results.greeting_given).toEqual({ result: "success", rationale: "greeted" });
    // Unknown result strings and non-string rationales degrade to null,
    // same as the map path.
    expect(results.odd_one).toEqual({ result: null, rationale: null });
  });

  it("evaluation list falls back to the map when empty or garbage", () => {
    const results = extractEvaluationCriteriaResults(
      payloadWithLists({
        evalList: [{ result: "success" }],
        evalMap: { greeting_given: { result: "failure", rationale: "missed it" } },
      })
    );
    expect(results.greeting_given).toEqual({ result: "failure", rationale: "missed it" });
  });

  it("the full-payload extraction path (list shape) drives buyer answers end to end", () => {
    const results = extractDataCollectionResults(
      payloadWithLists({
        dcList: [
          { data_collection_id: "buyer_name", value: "Tyrone", rationale: "r" },
          { data_collection_id: "buyer_timeline", value: "maybe four weeks", rationale: "r" },
          { data_collection_id: "buyer_budget", value: "DECLINED", rationale: "r" },
        ],
      })
    );
    const buyer = extractBuyerAnswers(results);
    expect(buyer.name).toBe("Tyrone");
    expect(buyer.timeline).toBe("maybe four weeks");
    expect(buyer.budget).toBeNull(); // DECLINED sentinel
    expect(extractLeadFieldProvenance(results, "buyer")).toMatchObject({ budget: "declined" });
  });
});

describe("buyer/seller explicit urgency — high regardless of category (2026-08-26)", () => {
  it("a buyer saying 'I need to move before Friday' reads high", () => {
    expect(resolveLeadUrgency("buyer", "unclear", false, null, "I need to move before Friday")).toBe("high");
  });

  it("urgency words work for sellers too", () => {
    expect(resolveLeadUrgency("seller", "unclear", false, null, "relocating asap for a new job")).toBe("high");
  });

  it("ordinary real-estate vocabulary is NOT urgency — closing costs, offer deadlines", () => {
    expect(resolveLeadUrgency("buyer", "unclear", true, null, "asking about closing costs")).toBe("medium");
    expect(resolveLeadUrgency("seller", "unclear", false, null, "wondering when the offer deadline usually is")).toBe("low");
  });

  it("qualified without urgency stays medium; unqualified without urgency stays low", () => {
    expect(resolveLeadUrgency("buyer", "unclear", true, null, "looking in Fairfax")).toBe("medium");
    expect(resolveLeadUrgency("buyer", "unclear", false, null, "looking in Fairfax")).toBe("low");
  });

  it("existing-client urgency detection is unchanged, including bare 'closing'", () => {
    expect(resolveLeadUrgency("existing_client", "unclear", false, "our closing is at risk")).toBe("high");
  });

  // Review pass 19 (2026-09-19, #1): negation, past context, and
  // far-horizon "end of" no longer mint HIGH.
  describe("negated or non-urgent wording is not urgency (review pass 19, #1)", () => {
    it("a caller who says it is not urgent stays medium/low", () => {
      expect(resolveLeadUrgency("buyer", "qualified_buyer", true, null, "no rush, by the end of next year")).toBe("medium");
      expect(resolveLeadUrgency("buyer", "qualified_buyer", true, null, "not urgent at all")).toBe("medium");
      expect(resolveLeadUrgency("buyer", "unclear", false, null, "nothing urgent, just browsing")).toBe("low");
      expect(resolveLeadUrgency("existing_client", "unclear", false, "no deadline, whenever", null)).toBe("low");
      expect(resolveLeadUrgency("existing_client", "unclear", false, "it isn't time-sensitive", null)).toBe("low");
    });
    it("a day word in past context is an observation, not a deadline", () => {
      expect(
        resolveLeadUrgency("seller", "qualified_seller", true, null, "saw your sign today, thinking about selling in a year or two")
      ).toBe("medium");
      expect(resolveLeadUrgency("buyer", "unclear", false, null, "drove by the listing this morning")).toBe("low");
    });
    it("'by the end of' needs a near-term noun", () => {
      expect(resolveLeadUrgency("buyer", "unclear", false, null, "hoping to buy by the end of next year")).toBe("low");
      expect(resolveLeadUrgency("buyer", "unclear", false, null, "we have to be out by the end of the month")).toBe("high");
    });
    it("a negated window is not a window", () => {
      expect(indicatesExplicitShortWindow("not in the next 30 days, more like 6 months")).toBe(false);
      expect(indicatesExplicitShortWindow("in the next 30 days")).toBe(true);
    });
    it("a contrast after the negation keeps the second token", () => {
      expect(resolveLeadUrgency("buyer", "unclear", false, null, "not an emergency but urgent")).toBe("high");
    });
    it("genuine urgency still reads high", () => {
      expect(resolveLeadUrgency("buyer", "unclear", false, null, "I need to move before Friday")).toBe("high");
      expect(resolveLeadUrgency("existing_client", "unclear", false, "the inspection is tomorrow", null)).toBe("high");
      expect(resolveLeadUrgency("existing_client", "unclear", false, "this cannot wait until next week", null)).toBe("high");
    });
  });

  // Review pass 20 (2026-10-03, #2): a negation or past verb in a
  // DIFFERENT clause must not cancel a real deadline, "got to" is an
  // obligation, and a later "but ..." overrides an earlier "no rush".
  describe("a negation in another clause does not cancel real urgency (review pass 20, #2)", () => {
    it("existing clients with a problem phrased negatively still read urgent", () => {
      expect(expressedUrgencyIndicatesUrgent("The seller won't sign and closing is tomorrow")).toBe(true);
      expect(expressedUrgencyIndicatesUrgent("I don't have the keys and we close tomorrow")).toBe(true);
      expect(expressedUrgencyIndicatesUrgent("The lockbox doesn't work and the showing is today")).toBe(true);
      expect(expressedUrgencyIndicatesUrgent("Not sure who to call, I need help ASAP")).toBe(true);
      expect(expressedUrgencyIndicatesUrgent("No I need help today")).toBe(true);
    });
    it("buyers/sellers with a negatively phrased reason still read urgent", () => {
      expect(buyerSellerWordsIndicateUrgent("Our offer fell through and we didn't get the house, need to be out by Friday")).toBe(true);
      expect(buyerSellerWordsIndicateUrgent("Lease isn't renewing, need something in 3 weeks")).toBe(true);
      expect(buyerSellerWordsIndicateUrgent("We've got to be out by Friday")).toBe(true);
      expect(buyerSellerWordsIndicateUrgent("Not happy renting anymore. within 30 days")).toBe(true);
    });
    it("a correction after 'but' overrides an earlier 'no rush'", () => {
      expect(buyerSellerWordsIndicateUrgent("No rush on the search, but we need to be out by Friday")).toBe(true);
      // ...and the reverse: ending on non-urgency still wins.
      expect(buyerSellerWordsIndicateUrgent("We could do Friday, but honestly no rush")).toBe(false);
      expect(expressedUrgencyIndicatesUrgent("Not urgent, though I'd like a call back")).toBe(false);
    });
    it("a negation in the SAME clause still cancels", () => {
      expect(expressedUrgencyIndicatesUrgent("the inspection isn't tomorrow")).toBe(false);
      expect(buyerSellerWordsIndicateUrgent("not so urgent")).toBe(false);
      expect(buyerSellerWordsIndicateUrgent("we don't need to move by Friday")).toBe(false);
      expect(buyerSellerWordsIndicateUrgent("I got the keys today")).toBe(false);
    });
  });
});

describe("property requirements + caller notes (2026-08-29, the open-house caller gap)", () => {
  it("extracts buyer_property_requirements and caller_notes verbatim", () => {
    const results = extractDataCollectionResults(
      payloadWithDataCollection({
        buyer_property_requirements: "a three bedroom, two and a half bath home",
        caller_notes: "relocating for a new job at Fort Meade",
      })
    );
    expect(extractBuyerAnswers(results).propertyRequirements).toBe("a three bedroom, two and a half bath home");
    expect(extractSharedAnswers(results).notes).toBe("relocating for a new job at Fort Meade");
  });

  it("property requirements participate in the answer-state convention; notes do NOT get provenance", () => {
    const declined = extractDataCollectionResults(
      payloadWithDataCollection({ buyer_property_requirements: "DECLINED" })
    );
    expect(extractBuyerAnswers(declined).propertyRequirements).toBeNull();
    expect(extractLeadFieldProvenance(declined, "buyer").property_requirements).toBe("declined");

    const absent = extractDataCollectionResults(payloadWithDataCollection({ buyer_area: "Severn" }));
    expect(extractLeadFieldProvenance(absent, "buyer").property_requirements).toBe("not_asked");
    // notes never appear in the provenance map — empty is the normal case.
    expect(Object.values(extractLeadFieldProvenance(absent, "buyer"))).not.toContain("notes");
  });
});

describe("extractConfirmedBooking — tool-confirmed Cal.com booking (2026-09-04)", () => {
  // Mirrors the REAL captured shape from conv_6101m1pb4mshe7p8pr4q8hk9dy7s:
  // result_value is a JSON *string*; the booking's start is UTC ISO.
  const successTurn = {
    role: "agent",
    tool_results: [
      {
        tool_name: "book_meeting",
        is_error: false,
        result_value: JSON.stringify({
          status: "success",
          data: { id: 24796429, uid: "iu9QJwSkeSEVdGVXc1nZZ6", start: "2026-09-07T21:00:00.000Z" },
        }),
      },
    ],
  };
  const wrap = (turns: unknown[]): unknown => ({ data: { transcript: turns } });

  it("extracts start + uid from a successful booking result", () => {
    expect(extractConfirmedBooking(wrap([{ role: "user" }, successTurn]))).toEqual({
      startIso: "2026-09-07T21:00:00.000Z",
      uid: "iu9QJwSkeSEVdGVXc1nZZ6",
    });
  });

  it("returns null when there is no transcript, no tool results, or only other tools", () => {
    expect(extractConfirmedBooking(null)).toBeNull();
    expect(extractConfirmedBooking(wrap([]))).toBeNull();
    expect(
      extractConfirmedBooking(
        wrap([{ role: "agent", tool_results: [{ tool_name: "get_available_slots", result_value: "{}" }] }])
      )
    ).toBeNull();
  });

  it("ignores errored, failed-status, malformed-JSON, and incomplete results — fails toward null", () => {
    const errored = { ...successTurn, tool_results: [{ ...successTurn.tool_results[0], is_error: true }] };
    const failedStatus = {
      role: "agent",
      tool_results: [
        { tool_name: "book_meeting", result_value: JSON.stringify({ status: "error", data: {} }) },
      ],
    };
    const malformed = {
      role: "agent",
      tool_results: [{ tool_name: "book_meeting", result_value: "{not json" }],
    };
    const noStart = {
      role: "agent",
      tool_results: [
        { tool_name: "book_meeting", result_value: JSON.stringify({ status: "success", data: { uid: "x" } }) },
      ],
    };
    const badDate = {
      role: "agent",
      tool_results: [
        {
          tool_name: "book_meeting",
          result_value: JSON.stringify({ status: "success", data: { uid: "x", start: "soonish" } }),
        },
      ],
    };
    for (const turn of [errored, failedStatus, malformed, noStart, badDate]) {
      expect(extractConfirmedBooking(wrap([turn]))).toBeNull();
    }
  });

  it("last successful booking wins when a retry booked a different slot", () => {
    const second = {
      role: "agent",
      tool_results: [
        {
          tool_name: "book_meeting",
          result_value: JSON.stringify({
            status: "success",
            data: { uid: "second-uid", start: "2026-09-07T21:30:00.000Z" },
          }),
        },
      ],
    };
    expect(extractConfirmedBooking(wrap([successTurn, second]))).toEqual({
      startIso: "2026-09-07T21:30:00.000Z",
      uid: "second-uid",
    });
  });
});
