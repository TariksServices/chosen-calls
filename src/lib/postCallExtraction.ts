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
import { hasUnguardedMatch, indicatesExplicitShortWindow, statesNonUrgency } from "./answerNormalization";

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

// Extracts the data-collection results as a map of
// {fieldId: {value, rationale}}, tolerating any level of the path being
// missing, non-object, or malformed — returns an empty map rather than
// throwing, since a missing/malformed analysis block is exactly the
// "malformed classification" case this module's callers must fail safe on,
// not a reason to crash the webhook handler.
//
// Two payload shapes (observed live 2026-08-25): ElevenLabs' webhook now
// delivers data.analysis.data_collection_results_list — an ARRAY of
// {data_collection_id, value, rationale, json_schema} — alongside the
// original data.analysis.data_collection_results map. The two are MERGED
// (review fix, 2026-08-25): map entries fill first, then list entries
// overwrite — the list wins on conflicts as the newer shape, but a field
// id present only in the map is never silently dropped if ElevenLabs'
// rollout ever makes the shapes diverge. Older payloads and the
// GET /conversations API response (which reconciliation wraps into this
// same shape) carry only the map and keep working unchanged.
export function extractDataCollectionResults(rawBody: unknown): Record<string, DataCollectionEntry> {
  const body = asRecord(rawBody);
  const data = asRecord(body?.data);
  const analysis = asRecord(data?.analysis);

  const out: Record<string, DataCollectionEntry> = {};

  const results = asRecord(analysis?.data_collection_results);
  if (results !== null) {
    for (const [fieldId, entryRaw] of Object.entries(results)) {
      const entry = asRecord(entryRaw);
      out[fieldId] = {
        value: entry ? entry.value : undefined,
        rationale: entry && typeof entry.rationale === "string" ? entry.rationale : null,
      };
    }
  }

  const list = analysis?.data_collection_results_list;
  if (Array.isArray(list)) {
    for (const entryRaw of list) {
      const entry = asRecord(entryRaw);
      if (entry === null) {
        continue;
      }
      const fieldId = entry.data_collection_id;
      if (typeof fieldId !== "string" || fieldId === "") {
        continue;
      }
      out[fieldId] = {
        value: entry.value,
        rationale: typeof entry.rationale === "string" ? entry.rationale : null,
      };
    }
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
//
// Same dual shape as data collection (2026-08-25): the webhook's
// evaluation_criteria_results_list is an ARRAY of {criteria_id, result,
// rationale, score, max_score, scoring_mode}. Merged the same way
// (review fix): map fills first, list overwrites, nothing map-only is
// dropped.
export function extractEvaluationCriteriaResults(
  rawBody: unknown
): Record<string, EvaluationCriteriaEntry> {
  const body = asRecord(rawBody);
  const data = asRecord(body?.data);
  const analysis = asRecord(data?.analysis);

  const toEntry = (entry: JsonRecord | null): EvaluationCriteriaEntry => {
    const result = entry?.result;
    return {
      result: result === "success" || result === "failure" || result === "unknown" ? result : null,
      rationale: entry && typeof entry.rationale === "string" ? entry.rationale : null,
    };
  };

  const out: Record<string, EvaluationCriteriaEntry> = {};

  const results = asRecord(analysis?.evaluation_criteria_results);
  if (results !== null) {
    for (const [criteriaId, entryRaw] of Object.entries(results)) {
      out[criteriaId] = toEntry(asRecord(entryRaw));
    }
  }

  const list = analysis?.evaluation_criteria_results_list;
  if (Array.isArray(list)) {
    for (const entryRaw of list) {
      const entry = asRecord(entryRaw);
      const criteriaId = entry?.criteria_id;
      if (typeof criteriaId !== "string" || criteriaId === "") {
        continue;
      }
      out[criteriaId] = toEntry(entry);
    }
  }

  return out;
}

export type CallMetadata = {
  startTime: Date | null;
  durationSeconds: number | null;
  callerPhone: string | null;
  calledPhone: string | null;
};

// Operational plausibility bounds for start_time_unix_secs — see the
// comment on startTime inside extractCallMetadata for the full reasoning
// (JS Date range vs. Postgres timestamptz range vs. fabricated-timestamp
// plausibility). Inclusive on both ends. Exported for tests.
export const MIN_OPERATIONAL_START_TIME_SECS = 1_577_836_800; // 2020-01-01T00:00:00Z
export const MAX_OPERATIONAL_START_TIME_SECS = 4_102_444_800; // 2100-01-01T00:00:00Z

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
    // Range-checked against an OPERATIONAL window, not just JavaScript's
    // valid Date range. Two failure layers motivated this:
    //   1. An out-of-JS-range value constructs an *Invalid Date* — a real
    //      Date object that passes any null check but whose toISOString()
    //      throws a RangeError later, turning a malformed payload into an
    //      uncaught crash mid-processing (a webhook event permanently
    //      stuck retrying that crash) instead of the normal {ok:false} →
    //      'failed' path a missing timestamp already takes.
    //   2. JavaScript's range (±100,000,000 days, back to ~271821 BC) is
    //      far wider than PostgreSQL timestamptz's (4713 BC floor), so a
    //      JS-valid extreme value still throws at the RPC's ::timestamptz
    //      cast — the same permanent retry loop, one layer down.
    // The window (2020-01-01 .. 2100-01-01 UTC, inclusive) is deliberately
    // generous — years of margin in both directions, so a legitimately
    // delayed redelivery or a future reconciliation-worker backfill of an
    // old call can never be rejected by it — while still excluding every
    // value that would fail either the JS Date or Postgres cast, and any
    // grossly fabricated timestamp (a call "from 1970" or "in 2450" would
    // otherwise sail into retention math and the phone-assignment history
    // check as if real). Not a tight now-relative window on purpose:
    // rejecting genuinely delayed deliveries would be worse than the
    // fabrication it would catch.
    startTime:
      typeof startSecs === "number" &&
      Number.isFinite(startSecs) &&
      startSecs >= MIN_OPERATIONAL_START_TIME_SECS &&
      startSecs <= MAX_OPERATIONAL_START_TIME_SECS
        ? new Date(startSecs * 1000)
        : null,
    // Accepted only as a non-negative integer within PostgreSQL's signed
    // integer range (0..2_147_483_647) — the calls.duration_seconds
    // column is `integer` with a non-negative CHECK, and the RPC casts
    // this value with `::integer`, so anything outside that shape throws
    // in the database and wedges the webhook event in a permanent retry
    // loop (the same crash class as the Date-range check on startTime
    // above, one layer down). Number.isInteger also rejects NaN and the
    // infinities. Deliberately nulled, never rounded or clamped: a
    // rounded 90.5 or a clamped 2^31 would be silently fabricated
    // duration data, and null ("no usable duration") is the honest value.
    durationSeconds:
      typeof durationSecs === "number" && Number.isInteger(durationSecs) && durationSecs >= 0 && durationSecs <= 2_147_483_647
        ? durationSecs
        : null,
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

// The consultation the agent booked DURING the call, if any — parsed
// deterministically from the transcript's book_meeting TOOL RESULT
// (2026-09-04). This is Cal.com's own success response captured in the
// tool-call log, NOT model output: no data-collection field is spent,
// and a booking cannot be hallucinated into existence — every guard
// fails toward null ("no confirmed booking"), which is also the correct
// answer for the caller who chose a time but had no email (the tool was
// never called, nothing was booked). If several bookings somehow
// succeed on one call, the LAST one wins (matches what the caller was
// last told). Shape verified against a live conversation (2026-09-04):
// transcript[].tool_results[] entries carry tool_name, is_error, and
// result_value (a JSON string) whose body is {status:"success",
// data:{start:<UTC ISO>, uid:<string>, ...}}.
export type ConfirmedBooking = { startIso: string; uid: string };

export function extractConfirmedBooking(rawBody: unknown): ConfirmedBooking | null {
  const transcript = extractTranscript(rawBody);
  if (!Array.isArray(transcript)) {
    return null;
  }
  let booking: ConfirmedBooking | null = null;
  for (const turnRaw of transcript) {
    const turn = asRecord(turnRaw);
    const results = turn?.tool_results;
    if (!Array.isArray(results)) {
      continue;
    }
    for (const resultRaw of results) {
      const result = asRecord(resultRaw);
      if (result === null || result.tool_name !== "book_meeting" || result.is_error === true) {
        continue;
      }
      if (typeof result.result_value !== "string") {
        continue;
      }
      let inner: unknown;
      try {
        inner = JSON.parse(result.result_value);
      } catch {
        continue;
      }
      const innerRecord = asRecord(inner);
      if (innerRecord?.status !== "success") {
        continue;
      }
      const data = asRecord(innerRecord.data);
      const start = data?.start;
      const uid = data?.uid;
      if (
        typeof start !== "string" ||
        Number.isNaN(Date.parse(start)) ||
        typeof uid !== "string" ||
        uid.trim() === ""
      ) {
        continue;
      }
      booking = { startIso: start, uid };
    }
  }
  return booking;
}

// True only when the transcript POSITIVELY shows the caller never spoke:
// a NON-EMPTY turns array in which EVERY turn is a well-formed agent
// turn CARRYING a nonblank string message. Everything else fails toward
// "may have spoken" — a missing/non-array transcript, an EMPTY array (no
// evidence either way, not positive proof of silence), a malformed turn,
// any non-agent turn AT ALL regardless of its message content (a caller
// turn whose message is null, undefined, or blank still records that the
// caller's side produced a turn — enough uncertainty to refuse the
// claim), and an agent turn whose own message is missing/null/blank (a
// transcript that malformed on the AGENT side is not trustworthy
// evidence about the caller side either). The asymmetry is deliberate:
// wrongly labeling a speaking caller's lead "caller never spoke" (a
// false silence claim over what was actually an extraction or
// transcription artifact) is the harm this guards against; wrongly
// falling back to the generic label for a genuinely silent call costs
// nothing. Roles other than exactly "agent" are all treated as potential
// caller turns rather than assuming ElevenLabs' exact role vocabulary.
export function transcriptShowsCallerNeverSpoke(transcript: unknown): boolean {
  if (!Array.isArray(transcript) || transcript.length === 0) {
    return false;
  }
  for (const turnRaw of transcript) {
    const turn = asRecord(turnRaw);
    if (turn === null || turn.role !== "agent") {
      return false;
    }
    if (typeof turn.message !== "string" || turn.message.trim() === "") {
      return false;
    }
  }
  return true;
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
// existing_client_urgent asserts two things at once: the category (checked
// one-to-one) and urgency. Urgency has exactly one independent evidence
// source — the caller's own words, captured verbatim in
// existing_client_expressed_urgency (system-prompt.md §9.1's extraction
// only captures words; it does not decide urgency). The label alone is
// therefore not evidence of urgency: it must be backed by
// expressedUrgencyIndicatesUrgent's explicit rule below, the same way
// qualified_buyer must be backed by the calculated qualification result.
// "unclear" is always consistent, by construction.
// Audit #10 (2026-08-12 second batch): the bare token `\bbo\b` accepted
// negations and unrelated mentions ("I don't know Bo", "asked if Bo was
// available") as evidence for the privileged high-urgency reasons. The
// evidence must now be REQUEST-SHAPED — the team lead as the actor of a
// request or contact, a call/message FROM them, or the caller acting on
// their behalf — within a single sentence (the bounded [^.!?] gaps).
// Same keyword-heuristic class as EXPLICIT_URGENCY_LANGUAGE with the
// same documented, accepted false-positive/false-negative limits; and it
// remains only a RESTRICTION on top of the model's own self-assigned
// label — matching text alone never creates the classification.
//
// Review pass 13 (2026-09-08): the name was previously the HARDCODED
// literal "bo" — dead since the 2026-08-24 identity change, making a
// verified urgent owner-callback structurally impossible for every
// current tenant ("Sabrina asked me to call" could never match "bo").
// The name now comes from businesses.team_lead_name (20260908100000),
// per tenant. A business with NO configured name gets null here, and the
// evidence check below then fails the privileged claim — the same
// fail-safe downgrade-to-unclear as unsupported evidence, never a match
// against a stale name.
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const teamLeadEvidenceRegexCache = new Map<string, RegExp>();

export function buildTeamLeadEvidenceRegex(teamLeadName: string | null): RegExp | null {
  const name = teamLeadName?.trim() ?? "";
  if (name === "") {
    return null;
  }
  const cacheKey = name.toLowerCase();
  const cached = teamLeadEvidenceRegexCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const n = escapeRegExp(name);
  // The name is bounded with lookarounds, NOT \b (review pass 14): \b
  // after a name ending in a non-word character ("Bo Jr.", "A.J.")
  // demands a word character next, so "Bo Jr. asked me to call" could
  // never match and the urgent-callback path was structurally dead for
  // such a name. (?<!\w)…(?!\w) means "not glued to another word".
  const regex = new RegExp(
    [
      // The lead as the actor: "<name> asked/told/called ... me/them/the
      // caller (to call back)". Review pass 19 (#2): the span between the
      // name and the verb may not contain a negation ("Alex never called
      // them back" is a complaint, not a request), and the verb needs a
      // person object or a "to call" purpose — "asked whether Alex called
      // yesterday" and "Alex was available and wanted a callback" (the
      // caller wanted it) are not the lead asking anyone to call.
      String.raw`(?<!\w)${n}(?!\w)(?:(?!\b(?:never|not|no|didn'?t|hasn'?t|hadn'?t|doesn'?t|wasn'?t|isn'?t|won'?t|couldn'?t)\b)[^.!?]){0,60}\b(asked|asking|requested|requesting|told|said to call|wants|wanted|left|calls?|called|calling|texted|messaged|instructed|reached out)\b[^.!?]{0,20}\b(?:me|us|them|him|her|you|the caller|caller|to call|for (?:me|us|them|him|her) to call)\b`,
      // Returning their call: "returning <name>'s call", "returning a call from <name>"
      String.raw`\breturn(?:s|ed|ing)?\b[^.!?]{0,40}(?<!\w)${n}(?:'s)?(?!\w)`,
      // A call/callback/message/voicemail/request FROM the lead
      String.raw`\b(calls?|callback|call back|message|voicemail|request)\b[^.!?]{0,40}\bfrom\b[^.!?]{0,20}(?<!\w)${n}(?!\w)`,
      // The lead's call/request/message/voicemail; on their behalf
      String.raw`(?<!\w)${n}'?s(?!\w)[^.!?]{0,20}\b(calls?|callback|request|message|voicemail|behalf|instructions?)\b`,
      // Passive: "was asked/told/requested/instructed by <name>"
      String.raw`\b(asked|told|requested|instructed)\b[^.!?]{0,30}\bby\b[^.!?]{0,10}(?<!\w)${n}(?!\w)`,
      String.raw`\bon behalf of\b[^.!?]{0,10}(?<!\w)${n}(?!\w)`,
    ].join("|"),
    "i"
  );
  teamLeadEvidenceRegexCache.set(cacheKey, regex);
  return regex;
}

// What counts as "urgent" in an existing client's own captured words — a
// fixed, explicit rule, deliberately not left to the live extraction's
// judgment. Exactly two things count:
//   1. explicit urgency language — the caller literally says it is urgent
//      ("urgent", "emergency", "ASAP", "immediately", "right away", "as
//      soon as possible", "time-sensitive", "can't wait"), or
//   2. explicit deadline language — the caller names a concrete near-term
//      deadline ("today", "tonight", "tomorrow", "this week", "by/before
//      Friday", "deadline", "expires", "closing").
// Anything else — a stressed tone, general unhappiness, or the mere fact
// that the call was classified existing_client — is NOT urgent. This is
// the same class of keyword heuristic as buildTeamLeadEvidenceRegex /
// BUYER_SELLER_KEYWORDS and shares their documented, accepted
// false-positive/false-negative limits (see PILOT_CONFIG.md's known
// limitations — no further keyword tuning is planned for this class of
// check).
//
// Review pass 19 (2026-09-19, #1): every detector below is evaluated
// per match through hasUnguardedMatch (negation before the token cancels
// it; for day tokens, a past/observation verb cancels it too), and a
// caller who literally states non-urgency ("no rush", "not urgent", "no
// deadline") is never urgent. "by/before/until the end of" now needs a
// near-term noun (day/week/month) — "by the end of next year" is not a
// deadline. The regexes carry the global flag for the per-match scan.
const EXPLICIT_URGENCY_LANGUAGE =
  /\b(urgent(?:ly)?|emergenc(?:y|ies)|asap|a\.s\.a\.p\.?|immediately|right away|as soon as possible|time[- ]sensitive|(?:cannot|can'?t) wait)\b/gi;
// Day-anchored deadline forms: guarded for negation AND past context.
const DAY_DEADLINE_LANGUAGE =
  /\b(today|tonight|tomorrow|this (?:morning|afternoon|evening|week(?:end)?)|(?:by|before|until) (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|(?:the )?end of (?:the |this )?(?:day|week|month)|end of day|eod|cob))\b/gi;
// Existing-client-only deadline nouns (ordinary vocabulary for buyers
// and sellers — see BUYER_SELLER_DEADLINE_LANGUAGE): negation-guarded.
const EXISTING_CLIENT_DEADLINE_NOUNS = /\b(deadline|expir(?:es?|ing|ed)|closing)\b/gi;

export function expressedUrgencyIndicatesUrgent(expressedUrgency: string | null): boolean {
  if (expressedUrgency === null) {
    return false;
  }
  if (statesNonUrgency(expressedUrgency)) return false;
  return (
    hasUnguardedMatch(EXPLICIT_URGENCY_LANGUAGE, expressedUrgency) ||
    hasUnguardedMatch(DAY_DEADLINE_LANGUAGE, expressedUrgency, true) ||
    hasUnguardedMatch(EXISTING_CLIENT_DEADLINE_NOUNS, expressedUrgency)
  );
}

// Buyer/seller variant (2026-08-26): same explicit-urgency detector, but
// WITHOUT the bare "closing"/"deadline"/"expires" deadline tokens — in
// buyer/seller free text those words are ordinary real-estate vocabulary
// ("asking about closing costs", "when is the offer deadline?") and would
// mint false HIGH-urgency alerts. The day-anchored deadline forms
// ("before Friday", "by the end of", "today"/"tomorrow"/"this week") and
// every explicit urgency word still count.
//
// Extended 2026-08-29 (operator-approved): an explicit short window WITH
// a number in it — "30 days", "in 3 weeks", "within a month" — also
// reads as urgent. A buyer with a one-month move window is a hot lead
// even without an urgency word; keeping the number requirement holds the
// line against the loose-word false positives the 2026-08-26 narrowing
// removed. See indicatesExplicitShortWindow for the exact scope.
// (The day-anchored forms are DAY_DEADLINE_LANGUAGE above, shared with
// the existing-client detector; only the bare nouns differ.)
export function buyerSellerWordsIndicateUrgent(ownWords: string | null): boolean {
  if (ownWords === null) {
    return false;
  }
  if (statesNonUrgency(ownWords)) return false;
  return (
    hasUnguardedMatch(EXPLICIT_URGENCY_LANGUAGE, ownWords) ||
    hasUnguardedMatch(DAY_DEADLINE_LANGUAGE, ownWords, true) ||
    indicatesExplicitShortWindow(ownWords)
  );
}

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
  // The caller's own words from existing_client_expressed_urgency, verbatim
  // — the only independent evidence source for an existing_client_urgent
  // claim (see expressedUrgencyIndicatesUrgent above for what in it counts).
  expressedUrgency: string | null;
  // businesses.team_lead_name — the name the callback_from_bo/
  // bo_requested_transfer evidence check looks for in the summaries
  // (buildTeamLeadEvidenceRegex above). null = no name configured for
  // this tenant: the privileged claims can never verify (fail-safe).
  teamLeadName: string | null;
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
      return category === "existing_client" && expressedUrgencyIndicatesUrgent(evidence.expressedUrgency);
    case "callback_from_bo":
    case "bo_requested_transfer": {
      if (category === "wrong_number" || category === "spam") {
        return false;
      }
      const teamLeadEvidence = buildTeamLeadEvidenceRegex(evidence.teamLeadName);
      if (teamLeadEvidence === null) {
        return false;
      }
      return (
        (evidence.transcriptSummary !== null && teamLeadEvidence.test(evidence.transcriptSummary)) ||
        (evidence.sharedSummary !== null && teamLeadEvidence.test(evidence.sharedSummary))
      );
    }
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
// demo identity: Northern Virginia / DC metro service area, per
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

// The extraction model's answer-state convention (2026-08-25, see
// scripts/update-agent-extraction.ts): empty = the question was never
// asked; the literal sentinel below = asked and the caller declined;
// anything else = the caller's answer (clean value or their own words
// verbatim). The sentinel never reaches a lead column as a value.
//
// Matched CASE-SENSITIVELY on the exact token (review fix, 2026-08-25):
// "declined" is a plausible real answer — a buyer whose preapproval
// application was denied — and mislabeling that as "caller declined to
// say" silently destroys a lead detail. The convention instructs the
// model to output exactly the uppercase token, so a lowercase miss
// surfaces as a visible literal string (recoverable by eye) instead of
// a false refusal (invisible).
export const DECLINED_SENTINEL = "DECLINED";

function stringField(dataCollectionResults: Record<string, DataCollectionEntry>, fieldId: string): string | null {
  const value = dataCollectionResults[fieldId]?.value;
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === DECLINED_SENTINEL) {
    return null;
  }
  return trimmed;
}

// Answer-state provenance for the qualitative lead fields, keyed by the
// LEADS column each one feeds (display-ready for the dashboard). Only
// null-valued states are recorded — a field with a value is answered by
// definition. Fields outside a call's category simply come back
// not_asked, which the caller of this function filters by category.
export type FieldProvenanceStatus = "declined" | "not_asked";

const PROVENANCE_FIELD_TO_LEAD_COLUMN: Record<string, string> = {
  buyer_preapproval_status: "preapproval_status",
  buyer_area: "areas_of_interest",
  buyer_budget: "budget",
  buyer_timeline: "timeline",
  buyer_reason_for_calling: "follow_up_action",
  buyer_property_requirements: "property_requirements",
  seller_property_address: "property_address",
  seller_reason_or_timeline: "timeline",
};

export function extractLeadFieldProvenance(
  dataCollectionResults: Record<string, DataCollectionEntry>,
  category: string
): Record<string, FieldProvenanceStatus> {
  const prefix = category === "buyer" ? "buyer_" : category === "seller" ? "seller_" : null;
  const provenance: Record<string, FieldProvenanceStatus> = {};
  if (prefix === null) return provenance;
  for (const [fieldId, leadColumn] of Object.entries(PROVENANCE_FIELD_TO_LEAD_COLUMN)) {
    if (!fieldId.startsWith(prefix)) continue;
    const raw = dataCollectionResults[fieldId]?.value;
    // A non-string, non-null value (extraction is not schema-enforced —
    // a budget can arrive as the number 300000) means the question WAS
    // answered; stringField drops the value, but claiming "not asked"
    // here would be a false statement to the client. Omit instead — the
    // dashboard degrades to its honest dash (review fix, 2026-08-25).
    if (raw !== undefined && raw !== null && typeof raw !== "string") {
      continue;
    }
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (trimmed === DECLINED_SENTINEL) {
      // Exact-token, case-sensitive — see DECLINED_SENTINEL's comment.
      provenance[leadColumn] = "declined";
    } else if (trimmed === "") {
      provenance[leadColumn] = "not_asked";
    }
    // non-empty, non-sentinel: answered — carried by the value itself.
  }
  return provenance;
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
  // What they're looking for — beds/baths/type/must-haves, caller's own
  // words (2026-08-29, the open-house caller gap).
  propertyRequirements: string | null;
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
    propertyRequirements: stringField(dataCollectionResults, "buyer_property_requirements"),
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

// True ONLY when the extraction explicitly reports the caller withdrew
// callback permission (callback_permission_withdrawn === true / "true").
// Everything else — absent, false, malformed — is false: the field's own
// §9.1 description already restricts true to an explicit withdrawal
// statement in the transcript, and this side deliberately adds no
// keyword inference of its own (a hallucinated withdrawal is recoverable
// because processing flags the call for review; an inferred one from
// loose keywords would silently discard real leads). Consent asymmetry
// note: when this IS true, the number is dropped even though that may
// cost a lead — calling someone who said "don't call me" is the worse
// failure.
export function extractCallbackPermissionWithdrawn(
  dataCollectionResults: Record<string, DataCollectionEntry>
): boolean {
  return booleanField(dataCollectionResults, "callback_permission_withdrawn") === true;
}

export type SharedAnswers = {
  name: string | null;
  phoneNumber: string | null;
  email: string | null;
  summary: string | null;
  // Caller-volunteered details that fit no other field (2026-08-29).
  // Empty is the normal case; absence carries no answer-state meaning.
  notes: string | null;
};

export function extractSharedAnswers(dataCollectionResults: Record<string, DataCollectionEntry>): SharedAnswers {
  return {
    name: stringField(dataCollectionResults, "caller_name"),
    phoneNumber: normalizePhoneNumber(dataCollectionResults.caller_phone_number?.value),
    email: normalizeEmail(dataCollectionResults.caller_email?.value),
    summary: stringField(dataCollectionResults, "caller_summary"),
    // Caller-volunteered details that fit no other field (2026-08-29).
    // Empty is the normal case — see the caller_notes field description.
    notes: stringField(dataCollectionResults, "caller_notes"),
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
  qualified: boolean,
  existingClientExpressedUrgency: string | null,
  // The buyer/seller's OWN captured words (reason/timeline free text),
  // for the explicit-urgency check below (2026-08-26). Optional so
  // existing call sites without the concept keep compiling.
  buyerSellerOwnWords: string | null = null
): LeadUrgency {
  if (callbackReason === "callback_from_bo" || callbackReason === "bo_requested_transfer") {
    return "high";
  }
  // Existing-client urgency is decided here, from the caller's own captured
  // words — never from the model's existing_client_urgent label. The label
  // alone proves nothing about urgency (resolveCallbackReason downgrades an
  // unsupported one to "unclear" for the same reason), and the reverse also
  // holds: a genuinely urgent existing client whose call the model failed
  // to label urgent should still surface as high.
  if (category === "existing_client" && expressedUrgencyIndicatesUrgent(existingClientExpressedUrgency)) {
    return "high";
  }
  // Buyer/seller explicit urgency (2026-08-26): "I need to move before
  // Friday" is high regardless of category — same own-words evidence
  // standard as existing clients, with the narrower real-estate-safe
  // deadline detector (see buyerSellerWordsIndicateUrgent).
  if ((category === "buyer" || category === "seller") && buyerSellerWordsIndicateUrgent(buyerSellerOwnWords)) {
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

// hasUsableContact covers phone OR validated email: an email-only caller
// (vendor/unclear who declined a number but gave an address) is genuinely
// reachable, so their message was taken — "incomplete" is reserved for a
// caller with no way to reach them at all.
export function resolveCallOutcome(category: CallerCategory, hasUsableContact: boolean): CallOutcome {
  if (category === "wrong_number" || category === "spam") {
    return "no_action_needed";
  }
  return hasUsableContact ? "message_taken" : "incomplete";
}

// ---------------------------------------------------------------------------
// Notification decision
// ---------------------------------------------------------------------------

export type NotificationDecisionInputs = {
  notifyOnCategories: readonly string[];
  urgentCategories: readonly string[];
  category: CallerCategory;
  callbackReason: CallbackReason;
  misclassified: boolean;
};

// Three independent reasons to notify, each of which alone is sufficient:
//   1. The caller_category is in the business's notify list (the normal
//      path).
//   2. The spam/wrong_number misclassification safety net fired — a
//      possibly-real lead must never be silently suppressed by its own
//      (suspect) category.
//   3. The callback_reason is one URGENT_CATEGORIES marks urgent
//      (existing_client_urgent/callback_from_bo). A callback_reason only
//      survives resolveCallbackReason with independent supporting
//      evidence, so an urgent one represents a verified urgent claim —
//      NOTIFY_ON_CATEGORIES excluding the call's category must not be
//      able to silently suppress it. Urgency overrides category-based
//      suppression, never the reverse.
export function shouldNotifyForCall(inputs: NotificationDecisionInputs): boolean {
  return (
    inputs.notifyOnCategories.includes(inputs.category) ||
    inputs.misclassified ||
    inputs.urgentCategories.includes(inputs.callbackReason)
  );
}
