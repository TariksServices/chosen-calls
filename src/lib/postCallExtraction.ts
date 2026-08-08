/**
 * Pure extraction, validation, and business-logic functions for turning an
 * ElevenLabs `post_call_transcription` webhook payload's Data Collection /
 * Success Evaluation results into the values src/lib/postCallProcessing.ts
 * writes to Supabase.
 *
 * Deliberately has NO Supabase/Fastify/I-O dependency of any kind — every
 * export here is a plain function of its inputs, so it can be unit tested
 * directly with mock payload fragments (src/lib/postCallExtraction.test.ts)
 * without mocking a database client. src/lib/postCallProcessing.ts is the
 * thin orchestration layer that calls these functions and then performs the
 * actual Supabase write.
 *
 * Payload shape grounded in ElevenLabs' public API reference for
 * "Get conversation details" (`GET /v1/convai/conversations/:conversation_id`),
 * which ARCHITECTURE.md §5a's reconciliation-worker section confirms
 * returns the SAME `analysis.data_collection_results`/
 * `analysis.evaluation_criteria_results`/metadata shape the post-call
 * webhook itself delivers — not a lesser summary. That reference documents:
 *   - `data.analysis.data_collection_results`: a map keyed by data
 *     collection field identifier, each entry `{data_collection_id,
 *     rationale, value, json_schema}` — `value` is untyped (`any`).
 *   - `data.analysis.evaluation_criteria_results`: a map keyed by criteria
 *     identifier, each entry `{criteria_id, result: "success"|"failure"|
 *     "unknown", rationale, scoring_mode?, score?, max_score?}`.
 *   - `data.metadata.start_time_unix_secs`, `data.metadata.call_duration_secs`.
 *   - `data.metadata.phone_call`: `{agent_number, external_number,
 *     direction: "inbound"|"outbound", ...provider fields}`.
 * ARCHITECTURE.md §5a itself (the project's own primary source) confirms
 * `data_collection_results`/`evaluation_criteria_results` exist at that path
 * and explicitly documents "Data Collection has no enum type" — every field
 * here is treated as untrusted LLM output, validated against config.ts's
 * fixed allowlists, never trusted or written through blind. Unlike
 * `post_call_audio`'s field path (this project's one prior, costly guess —
 * see src/routes/webhooks.ts's header comment), this shape comes from
 * ElevenLabs' own API reference documentation, not an unconfirmed
 * assumption — but it has still never been exercised against a real
 * delivery in this project, so every extraction below is defensive:
 * missing/malformed input degrades to a safe fallback, never a thrown
 * error and never a guess.
 */

import {
  ALLOWED_CALLBACK_REASONS,
  ALLOWED_CALLER_CATEGORIES,
  isValidEmailAddress,
  isValidE164PhoneNumber,
} from "../config/fixedAllowlists";

export type CallerCategory = (typeof ALLOWED_CALLER_CATEGORIES)[number];
export type CallbackReason = (typeof ALLOWED_CALLBACK_REASONS)[number];

export function isCallerCategory(value: unknown): value is CallerCategory {
  return (
    typeof value === "string" &&
    (ALLOWED_CALLER_CATEGORIES as readonly string[]).includes(value)
  );
}

export function isCallbackReason(value: unknown): value is CallbackReason {
  return (
    typeof value === "string" &&
    (ALLOWED_CALLBACK_REASONS as readonly string[]).includes(value)
  );
}

// ---------------------------------------------------------------------------
// Raw payload navigation
// ---------------------------------------------------------------------------

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

// One entry of data_collection_results, per ElevenLabs' documented shape.
// `value` is deliberately `unknown` — Data Collection has no enum/schema
// enforcement on ElevenLabs' side (§5a), so this project cannot assume it's
// even the right JS type for the field's configured type (String/Boolean).
type DataCollectionEntry = {
  value: unknown;
  rationale: string | null;
};

// Extracts data.analysis.data_collection_results as a map of
// {fieldId: {value, rationale}}, tolerating any level of the path being
// missing, non-object, or malformed — returns an empty map rather than
// throwing, since a missing/malformed analysis block is exactly the
// "malformed classification" case this module's callers must fail safe on,
// not a reason to crash the webhook handler.
export function extractDataCollectionResults(rawBody: unknown): Record<string, DataCollectionEntry> {
  const body = asRecord(rawBody);
  const data = asRecord(body?.data);
  const analysis = asRecord(data?.analysis);
  const results = asRecord(analysis?.data_collection_results);
  if (results === null) {
    return {};
  }

  const out: Record<string, DataCollectionEntry> = {};
  for (const [fieldId, entryRaw] of Object.entries(results)) {
    const entry = asRecord(entryRaw);
    out[fieldId] = {
      value: entry ? entry.value : undefined,
      rationale: entry && typeof entry.rationale === "string" ? entry.rationale : null,
    };
  }
  return out;
}

export type EvaluationResult = "success" | "failure" | "unknown";

type EvaluationCriteriaEntry = {
  result: EvaluationResult | null;
  rationale: string | null;
};

// Same tolerance as extractDataCollectionResults — Success Evaluation
// criteria are explicitly "draft suggestions only, not yet approved by Bo"
// (system-prompt.md §9.2), so a payload missing this block entirely is an
// expected, unremarkable case, not malformed.
export function extractEvaluationCriteriaResults(
  rawBody: unknown
): Record<string, EvaluationCriteriaEntry> {
  const body = asRecord(rawBody);
  const data = asRecord(body?.data);
  const analysis = asRecord(data?.analysis);
  const results = asRecord(analysis?.evaluation_criteria_results);
  if (results === null) {
    return {};
  }

  const out: Record<string, EvaluationCriteriaEntry> = {};
  for (const [criteriaId, entryRaw] of Object.entries(results)) {
    const entry = asRecord(entryRaw);
    const result = entry?.result;
    out[criteriaId] = {
      result: result === "success" || result === "failure" || result === "unknown" ? result : null,
      rationale: entry && typeof entry.rationale === "string" ? entry.rationale : null,
    };
  }
  return out;
}

export type CallMetadata = {
  startTime: Date | null;
  durationSeconds: number | null;
  callerPhone: string | null;
  calledPhone: string | null;
};

// data.metadata.{start_time_unix_secs, call_duration_secs, phone_call.
// {agent_number, external_number, direction}} — every field independently
// optional; a missing/malformed one degrades that one field to null rather
// than discarding the whole metadata block.
export function extractCallMetadata(rawBody: unknown): CallMetadata {
  const body = asRecord(rawBody);
  const data = asRecord(body?.data);
  const metadata = asRecord(data?.metadata);
  const phoneCall = asRecord(metadata?.phone_call);

  const startSecs = metadata?.start_time_unix_secs;
  const durationSecs = metadata?.call_duration_secs;

  return {
    startTime:
      typeof startSecs === "number" && Number.isFinite(startSecs)
        ? new Date(startSecs * 1000)
        : null,
    durationSeconds:
      typeof durationSecs === "number" && Number.isFinite(durationSecs) ? durationSecs : null,
    // Only trust phone_call fields when direction is confirmed inbound —
    // an outbound test/reconciliation call (if this project ever makes one)
    // has agent_number/external_number reversed relative to what
    // calls.called_phone/caller_phone mean here.
    callerPhone:
      phoneCall?.direction === "inbound" && typeof phoneCall.external_number === "string"
        ? phoneCall.external_number
        : null,
    calledPhone:
      phoneCall?.direction === "inbound" && typeof phoneCall.agent_number === "string"
        ? phoneCall.agent_number
        : null,
  };
}

// data.transcript (array of turns) and data.analysis.transcript_summary —
// per ElevenLabs' "Get conversation details" API reference (`transcript` at
// the top of the `data` object, `transcript_summary` inside `analysis`),
// which ARCHITECTURE.md §5a's reconciliation-worker section confirms
// returns the same shape the webhook itself delivers. Only ever read by
// postCallProcessing.ts when the resolved business's store_transcripts/
// store_summaries flag is true — calls_storage_preference_check
// (20260805130000) rejects the insert otherwise, but that check should
// never even be reached with a populated value it would have to reject.
export function extractTranscript(rawBody: unknown): unknown | null {
  const body = asRecord(rawBody);
  const data = asRecord(body?.data);
  const transcript = data?.transcript;
  return Array.isArray(transcript) ? transcript : null;
}

export function extractSummary(rawBody: unknown): string | null {
  const body = asRecord(rawBody);
  const data = asRecord(body?.data);
  const analysis = asRecord(data?.analysis);
  const summary = analysis?.transcript_summary;
  return typeof summary === "string" && summary.trim() !== "" ? summary : null;
}

// ---------------------------------------------------------------------------
// caller_category / callback_reason resolution — fail safe to "unclear"
// ---------------------------------------------------------------------------

export type CategoryResolution = {
  category: CallerCategory;
  // False whenever the raw extracted value was missing, non-string, or not
  // in ALLOWED_CALLER_CATEGORIES — i.e. whenever `category` is "unclear" by
  // fallback rather than because ElevenLabs actually said so. Distinct from
  // ElevenLabs' own "unclear" classification (§3 of the system prompt),
  // which also resolves here but with wasValidExtraction: true.
  wasValidExtraction: boolean;
};

export function resolveCallerCategory(
  dataCollectionResults: Record<string, DataCollectionEntry>
): CategoryResolution {
  const raw = dataCollectionResults.caller_category?.value;
  if (isCallerCategory(raw)) {
    return { category: raw, wasValidExtraction: true };
  }
  return { category: "unclear", wasValidExtraction: false };
}

export type CallbackReasonResolution = {
  callbackReason: CallbackReason;
  wasValidExtraction: boolean;
};

// callback_reason's allowlist is a fixed vocabulary, but the vocabulary
// alone doesn't rule out a nonsensical or unsupported value: enum
// membership only checks "is this one of the six known strings," not
// "does anything independently verifiable actually back this claim up."
// Without further checks, a contradictory or unsupported pairing (e.g.
// category=buyer with callback_reason=existing_client_urgent, or a
// callback_from_bo claim with nothing in the transcript to support it)
// would be trusted at face value and feed straight into resolveLeadUrgency,
// which treats existing_client_urgent/callback_from_bo/bo_requested_transfer
// as automatically high-urgency, and qualified_buyer/qualified_seller as an
// automatic qualification signal — regardless of whether anything else
// backs the claim up. Two different kinds of independent check apply here,
// not just category matching:
//   - qualified_buyer/qualified_seller are reconciled against this same
//     extraction's own isBuyerQualified/isSellerQualified result (computed
//     from the SAME structured answers, independently of what the model
//     labeled callback_reason as) — if the calculated result says "not
//     qualified," the claimed label doesn't get to override it.
//   - callback_from_bo/bo_requested_transfer require some independent,
//     transcript-derived evidence (the same kind of keyword check
//     detectPossibleMisclassification already uses for the spam/
//     wrong_number safety net below) rather than trusting the model's own
//     self-assigned label with nothing else to back it up — system-
//     prompt.md §9.1 itself says these require "real, explicit evidence in
//     the transcript," so a category/label pairing that's merely allowed
//     is not the same as one that's actually supported.
// existing_client_urgent is tied one-to-one to its matching category — the
// value literally asserts that category, and there's no independent
// evidence source for "urgency" beyond what's already captured verbatim in
// existing_client_expressed_urgency, which this function doesn't have
// access to re-derive here. "unclear" is always consistent, by
// construction.
const BO_EVIDENCE_KEYWORDS = /\bbo\b/i;

export type CallbackReasonEvidence = {
  isQualifiedBuyer: boolean;
  isQualifiedSeller: boolean;
  // Two independent text sources, checked separately (same reasoning as
  // detectPossibleMisclassification's structuredFieldSignal/
  // transcriptSummarySignal split): transcriptSummary
  // (data.analysis.transcript_summary) is never gated by caller_category,
  // sharedSummary (caller_summary) is §9.1-conditioned the same way
  // buyer_*/seller_* fields are, but is checked too since it's free once
  // already extracted.
  transcriptSummary: string | null;
  sharedSummary: string | null;
};

function isCallbackReasonConsistentWithCategory(
  category: CallerCategory,
  callbackReason: CallbackReason,
  evidence: CallbackReasonEvidence
): boolean {
  switch (callbackReason) {
    case "qualified_buyer":
      return category === "buyer" && evidence.isQualifiedBuyer;
    case "qualified_seller":
      return category === "seller" && evidence.isQualifiedSeller;
    case "existing_client_urgent":
      return category === "existing_client";
    case "callback_from_bo":
    case "bo_requested_transfer":
      if (category === "wrong_number" || category === "spam") {
        return false;
      }
      return (
        (evidence.transcriptSummary !== null && BO_EVIDENCE_KEYWORDS.test(evidence.transcriptSummary)) ||
        (evidence.sharedSummary !== null && BO_EVIDENCE_KEYWORDS.test(evidence.sharedSummary))
      );
    case "unclear":
      return true;
  }
}

export function resolveCallbackReason(
  dataCollectionResults: Record<string, DataCollectionEntry>,
  category: CallerCategory,
  evidence: CallbackReasonEvidence
): CallbackReasonResolution {
  const raw = dataCollectionResults.callback_reason?.value;
  if (isCallbackReason(raw) && isCallbackReasonConsistentWithCategory(category, raw, evidence)) {
    return { callbackReason: raw, wasValidExtraction: true };
  }
  return { callbackReason: "unclear", wasValidExtraction: false };
}

// No numeric per-field confidence score exists anywhere in ElevenLabs'
// documented Data Collection result shape (checked directly against the API
// reference — each entry is {data_collection_id, rationale, value,
// json_schema}, nothing resembling a confidence number). calls.confidence
// is nullable specifically for this reason ("this signal may not exist yet
// at insert time until Phase 8/9 defines exactly where it comes from" — its
// own migration comment). Rather than fabricate a number under a column
// name that implies a genuine model confidence score, this returns null
// unless a real numeric field ever appears on the entry — defensive, in
// case ElevenLabs adds one later, but never invented from validation
// pass/fail (that would conflate "we validated the value" with "the model
// was confident," two different things a human reviewing this column later
// would have no way to tell apart).
export function resolveConfidence(dataCollectionResults: Record<string, DataCollectionEntry>): number | null {
  const entry = dataCollectionResults.caller_category as (DataCollectionEntry & { confidence?: unknown }) | undefined;
  const raw = entry?.confidence;
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1 ? raw : null;
}

// ---------------------------------------------------------------------------
// Phone number / email normalization — never trust LLM-transcribed contact
// info at face value
// ---------------------------------------------------------------------------

// Best-effort, deliberately US-centric normalizer (matches Checkmate
// Group's actual service area — Fairfax, VA / DC metro, per
// system-prompt.md §6's approved service-areas answer): strips everything
// but digits, then accepts exactly a 10-digit NANP number (assumes +1) or
// an 11-digit number already carrying a leading 1. Anything else — too
// short, too long, a caller who gave a non-US number, a garbled
// transcription like the real "436-891-234" (9 digits) seen in a live test
// call this session — is rejected outright rather than guessed at. Callers
// of this function must treat a null return as "no usable phone number,"
// not retry with a looser rule.
export function normalizePhoneNumber(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const digits = raw.replace(/\D/g, "");
  let candidate: string | null = null;
  if (digits.length === 10) {
    candidate = `+1${digits}`;
  } else if (digits.length === 11 && digits.startsWith("1")) {
    candidate = `+${digits}`;
  } else if (raw.trim().startsWith("+")) {
    // Already-E.164-shaped input (e.g. a future non-US business) — validate
    // as given rather than force the US-only digit-count rule onto it.
    candidate = raw.trim();
  }
  return candidate !== null && isValidE164PhoneNumber(candidate) ? candidate : null;
}

export function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  return isValidEmailAddress(trimmed) ? trimmed : null;
}

// ---------------------------------------------------------------------------
// Caller-type-specific field extraction — system-prompt.md §9.1's exact
// field identifiers
// ---------------------------------------------------------------------------

function stringField(dataCollectionResults: Record<string, DataCollectionEntry>, fieldId: string): string | null {
  const value = dataCollectionResults[fieldId]?.value;
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function booleanField(
  dataCollectionResults: Record<string, DataCollectionEntry>,
  fieldId: string
): boolean | null {
  const value = dataCollectionResults[fieldId]?.value;
  // ElevenLabs' Data Collection has no enforced type despite the
  // dashboard's Boolean field-type selector (§5a: "no enum type... every
  // field it returns is LLM-produced text/number/boolean, not schema-
  // enforced") — a Boolean-configured field can still come back as the
  // string "true"/"false" rather than a real JS boolean. Both accepted;
  // anything else (including a genuinely ambiguous string) is null, not a
  // guess.
  if (typeof value === "boolean") {
    return value;
  }
  if (value === "true") {
    return true;
  }
  if (value === "false") {
    return false;
  }
  return null;
}

export type BuyerAnswers = {
  name: string | null;
  phoneNumber: string | null;
  alreadyWorkingWithAgent: boolean | null;
  preapprovalStatus: string | null;
  // area and budget are two independent §9.1 Data Collection fields
  // (buyer_area / buyer_budget) — split from a single combined
  // buyer_area_or_price_range field so extraction matches Section 4.1's
  // spoken prompt, which already asks these as two separate questions.
  // Each is independently nullable: the caller may give one, both, or
  // neither (Section 4.1 asks once for whichever is still missing and
  // doesn't force a repeat).
  area: string | null;
  budget: string | null;
  reasonForCalling: string | null;
  timeline: string | null;
  financingType: string | null;
  specificPropertyInterest: string | null;
};

export function extractBuyerAnswers(dataCollectionResults: Record<string, DataCollectionEntry>): BuyerAnswers {
  return {
    name: stringField(dataCollectionResults, "buyer_name"),
    phoneNumber: normalizePhoneNumber(dataCollectionResults.buyer_phone_number?.value),
    alreadyWorkingWithAgent: booleanField(dataCollectionResults, "buyer_already_working_with_agent"),
    preapprovalStatus: stringField(dataCollectionResults, "buyer_preapproval_status"),
    area: stringField(dataCollectionResults, "buyer_area"),
    budget: stringField(dataCollectionResults, "buyer_budget"),
    reasonForCalling: stringField(dataCollectionResults, "buyer_reason_for_calling"),
    timeline: stringField(dataCollectionResults, "buyer_timeline"),
    financingType: stringField(dataCollectionResults, "buyer_financing_type"),
    specificPropertyInterest: stringField(dataCollectionResults, "buyer_specific_property_interest"),
  };
}

export type SellerAnswers = {
  name: string | null;
  phoneNumber: string | null;
  propertyAddress: string | null;
  reasonOrTimeline: string | null;
  alreadyListedWithAgent: boolean | null;
};

export function extractSellerAnswers(dataCollectionResults: Record<string, DataCollectionEntry>): SellerAnswers {
  return {
    name: stringField(dataCollectionResults, "seller_name"),
    phoneNumber: normalizePhoneNumber(dataCollectionResults.seller_phone_number?.value),
    propertyAddress: stringField(dataCollectionResults, "seller_property_address"),
    // §9.1's field identifier is `seller_reason_or_timeline` — NOT the same
    // string as config.ts's ALLOWED_SELLER_QUESTIONS key
    // "reason_for_selling_or_timeline". The buyer field set happens to map
    // 1:1 onto config.ts's question keys by stripping a "buyer_" prefix;
    // this one field does not, and silently prefix-stripping it would
    // produce "reason_or_timeline", not the real key. Mapped explicitly
    // here rather than by a shared string-transform rule, specifically so
    // this mismatch can't regress silently if someone "simplifies" this
    // later by switching to a generic prefix-strip helper.
    reasonOrTimeline: stringField(dataCollectionResults, "seller_reason_or_timeline"),
    alreadyListedWithAgent: booleanField(dataCollectionResults, "seller_already_listed_with_agent"),
  };
}

export type ExistingClientAnswers = {
  expressedUrgency: string | null;
};

export function extractExistingClientAnswers(
  dataCollectionResults: Record<string, DataCollectionEntry>
): ExistingClientAnswers {
  return {
    expressedUrgency: stringField(dataCollectionResults, "existing_client_expressed_urgency"),
  };
}

export type VendorAnswers = {
  company: string | null;
};

export function extractVendorAnswers(dataCollectionResults: Record<string, DataCollectionEntry>): VendorAnswers {
  return { company: stringField(dataCollectionResults, "vendor_company") };
}

export type SharedAnswers = {
  name: string | null;
  phoneNumber: string | null;
  email: string | null;
  summary: string | null;
};

export function extractSharedAnswers(dataCollectionResults: Record<string, DataCollectionEntry>): SharedAnswers {
  return {
    name: stringField(dataCollectionResults, "caller_name"),
    phoneNumber: normalizePhoneNumber(dataCollectionResults.caller_phone_number?.value),
    email: normalizeEmail(dataCollectionResults.caller_email?.value),
    summary: stringField(dataCollectionResults, "caller_summary"),
  };
}

// ---------------------------------------------------------------------------
// Cross-category field reconciliation — used when caller_category resolves
// to "unclear" (whether from a failed validation or a genuine unclear
// classification) but buyer_*/seller_* fields are independently populated.
// A plain `buyerValue ?? sellerValue` would silently prefer buyer whenever
// both happen to be non-null, which is a guess dressed up as a fallback —
// if buyer and seller each independently gave a DIFFERENT non-null value
// for the same underlying field (name, phone), that's a genuine ambiguity
// this code has no basis to resolve by picking one arbitrarily. Recovering
// neither, and letting the caller flag the call for review, is safer than
// guessing which one is correct. Equal values (or only one side populated)
// are not a conflict — recovered normally.
// ---------------------------------------------------------------------------

export type FieldReconciliation<T> = {
  value: T | null;
  conflict: boolean;
};

export function reconcileBuyerSellerField<T>(buyerValue: T | null, sellerValue: T | null): FieldReconciliation<T> {
  if (buyerValue !== null && sellerValue !== null && buyerValue !== sellerValue) {
    return { value: null, conflict: true };
  }
  return { value: buyerValue ?? sellerValue, conflict: false };
}

// ---------------------------------------------------------------------------
// Misclassification safety net (ARCHITECTURE.md's "Requirements carried
// into implementation" item 3 — calls.review_status exists specifically for
// this)
// ---------------------------------------------------------------------------

// Real-estate signal words, deliberately broad. This heuristic exists to
// catch a confidently-WRONG spam/wrong_number classification, so a false
// positive (an extra call flagged for human review that turns out to be
// nothing) is far cheaper than a false negative (a real buyer/seller
// silently and permanently suppressed) — the asymmetry favors casting a
// wide net over a precise one.
const BUYER_SELLER_KEYWORDS =
  /\b(buy|buying|purchase|purchasing|sell|selling|sale|listing|list(?:ing)? my|home|house|condo|townhouse|property|properties|real estate|realtor)\b/i;

// True when caller_category resolved to spam/wrong_number (which, per
// system-prompt.md §4.5/4.6, means the agent was never even supposed to ask
// qualifying questions) but something about the call nonetheless looks
// buyer/seller-shaped — a signal the classification itself, not just this
// data, is probably wrong. This function does NOT override the
// classification (this module has no authority or reliable basis to
// second-guess the model), it only flags the call for human review
// (calls.review_status = 'flagged') and forces a notification that would
// otherwise be suppressed for spam/wrong_number — "some secondary safety
// net... not silent unrecoverable suppression," not a silent correction.
//
// Two independent signals, checked separately, because they can fail
// independently:
//   1. Populated buyer_*/seller_* Data Collection fields. Weak by
//      construction against the MOST LIKELY failure mode: system-prompt.md
//      §9.1 explicitly instructs the extraction model to populate these
//      fields only "when caller_category is buyer/seller" — a confidently
//      wrong spam/wrong_number classification is exactly the case where the
//      model's own guidance tells it to leave these fields empty, even for
//      a real buyer/seller call. This signal only catches an
//      internally-INCONSISTENT extraction (category says spam, but the
//      type-specific fields disagree anyway), not a consistently-wrong one.
//   2. transcriptSummary (data.analysis.transcript_summary) — a
//      whole-call description ElevenLabs produces independent of
//      caller_category, not gated by the same "populate only when X"
//      guidance as the structured fields above. Checked for the same
//      keywords so an internally-CONSISTENT misclassification (every
//      caller-type field correctly left empty, per the model's own
//      guidance, because it was confident about the wrong category) can
//      still be caught from the one text source that isn't conditioned on
//      the classification decision itself.
export function detectPossibleMisclassification(
  category: CallerCategory,
  dataCollectionResults: Record<string, DataCollectionEntry>,
  transcriptSummary: string | null
): boolean {
  if (category !== "spam" && category !== "wrong_number") {
    return false;
  }
  const buyer = extractBuyerAnswers(dataCollectionResults);
  const seller = extractSellerAnswers(dataCollectionResults);
  const shared = extractSharedAnswers(dataCollectionResults);

  const structuredFieldSignal =
    buyer.name !== null ||
    buyer.phoneNumber !== null ||
    buyer.area !== null ||
    buyer.budget !== null ||
    seller.name !== null ||
    seller.phoneNumber !== null ||
    seller.propertyAddress !== null ||
    (shared.summary !== null && BUYER_SELLER_KEYWORDS.test(shared.summary));

  const transcriptSummarySignal = transcriptSummary !== null && BUYER_SELLER_KEYWORDS.test(transcriptSummary);

  return structuredFieldSignal || transcriptSummarySignal;
}

// ---------------------------------------------------------------------------
// Qualified-lead determination — reuses config.ts's existing
// buyerQualification/sellerQualification.qualifiedLeadRule shape (this
// module takes the rule as a parameter rather than importing config.ts
// itself, to stay free of config.ts's eager env validation — see this
// file's header comment). Field-key mapping from §9.1's Data Collection
// identifiers to the rule's keys ("name", "phone_number",
// "already_working_with_agent", "preapproval_status", "area", "budget",
// "reason_for_calling", "timeline") is exact for the buyer fields this
// applies to (verified 1:1 against config.ts's ALLOWED_BUYER_QUESTIONS —
// stripping the "buyer_" prefix from each §9.1 identifier lands exactly on
// the matching rule key; buyer_area_or_price_range/area_or_price_range were
// both split into area+budget together, in the same change, so this still
// holds). The seller rule's three required keys ("name", "phone_number",
// "property_address") are similarly exact for seller fields, even though
// seller_reason_or_timeline is NOT used here (it isn't part of either
// seller rule's requiredForQualification) and does NOT map cleanly onto
// config.ts's "reason_for_selling_or_timeline" key elsewhere (see
// extractSellerAnswers's comment) — irrelevant to qualification, only
// relevant to what gets stored in leads.timeline.
export type QualificationRule = {
  approved: boolean;
  requiredForQualification: readonly string[];
  requiresAtLeastOneOf?: readonly string[];
  disqualifyIfAlreadyWorkingWithAgent?: boolean;
  disqualifyIfAlreadyListedWithAgent?: boolean;
};

function hasValue(value: unknown): boolean {
  return value !== null && value !== undefined && value !== "";
}

// Unapproved rule (Bo hasn't signed off yet — BUYER_QUALIFICATION_RULE_APPROVED/
// SELLER_QUALIFICATION_RULE_APPROVED) always resolves to "not qualified,"
// the same fail-closed default this project uses for every other
// not-yet-approved business rule (readiness gate, FAQ approval) — a lead
// should never be labeled "qualified" against a rule nobody has actually
// confirmed yet.
export function isBuyerQualified(rule: QualificationRule, buyer: BuyerAnswers): boolean {
  if (!rule.approved) {
    return false;
  }
  if (rule.disqualifyIfAlreadyWorkingWithAgent && buyer.alreadyWorkingWithAgent === true) {
    return false;
  }
  const answersByKey: Record<string, unknown> = {
    name: buyer.name,
    phone_number: buyer.phoneNumber,
    already_working_with_agent: buyer.alreadyWorkingWithAgent,
    preapproval_status: buyer.preapprovalStatus,
    area: buyer.area,
    budget: buyer.budget,
    reason_for_calling: buyer.reasonForCalling,
    timeline: buyer.timeline,
  };
  const hasAllRequired = rule.requiredForQualification.every((key) => hasValue(answersByKey[key]));
  if (!hasAllRequired) {
    return false;
  }
  if (!rule.requiresAtLeastOneOf || rule.requiresAtLeastOneOf.length === 0) {
    return true;
  }
  return rule.requiresAtLeastOneOf.some((key) => hasValue(answersByKey[key]));
}

export function isSellerQualified(rule: QualificationRule, seller: SellerAnswers): boolean {
  if (!rule.approved) {
    return false;
  }
  if (rule.disqualifyIfAlreadyListedWithAgent && seller.alreadyListedWithAgent === true) {
    return false;
  }
  const answersByKey: Record<string, unknown> = {
    name: seller.name,
    phone_number: seller.phoneNumber,
    property_address: seller.propertyAddress,
  };
  return rule.requiredForQualification.every((key) => hasValue(answersByKey[key]));
}

export type LeadUrgency = "low" | "medium" | "high";

// Distinct from URGENT_CATEGORIES (config.notifications.urgentCategories),
// which flags a *notification* as high-priority — this is the lead's own
// general follow-up urgency (leads.urgency), a separate concept per the
// initial schema migration's comment on that column.
export function resolveLeadUrgency(
  category: CallerCategory,
  callbackReason: CallbackReason,
  qualified: boolean
): LeadUrgency {
  if (
    callbackReason === "existing_client_urgent" ||
    callbackReason === "callback_from_bo" ||
    callbackReason === "bo_requested_transfer"
  ) {
    return "high";
  }
  if ((category === "buyer" || category === "seller") && qualified) {
    return "medium";
  }
  return "low";
}

// ---------------------------------------------------------------------------
// call_outcome
// ---------------------------------------------------------------------------

export type CallOutcome = "message_taken" | "no_action_needed" | "incomplete" | "error";

export function resolveCallOutcome(category: CallerCategory, hasUsablePhoneNumber: boolean): CallOutcome {
  if (category === "wrong_number" || category === "spam") {
    return "no_action_needed";
  }
  return hasUsablePhoneNumber ? "message_taken" : "incomplete";
}
