/**
 * Orchestrates writing webhook results to Supabase, via the
 * record_post_call_result RPC (20260808140000 and predecessors) which
 * atomically writes calls/callers/leads/notifications:
 *   - processPostCallTranscription: extracts/validates a
 *     post_call_transcription payload via src/lib/postCallExtraction.ts
 *     (pure, unit-tested) and records the full structured result.
 *   - processCallInitiationFailure: records a minimal calls row
 *     (call_outcome "error") plus notifications for a
 *     call_initiation_failure event, so a failed call attempt is visible
 *     to the business — not only in webhook_events, which authenticated
 *     business users deliberately cannot read.
 *
 * Called from src/routes/webhooks.ts's route handler, via dynamic
 * require(), the same deferred-load pattern that file already uses for
 * src/lib/supabase.ts and src/lib/elevenlabsWebhookAuth.ts — this module
 * imports src/config/config.ts (it reads config.notifications
 * .notifyOnCategories and .urgentCategories for the notification decision,
 * and config.buyerQualification/.sellerQualification for lead
 * qualification), which validates the entire deployment environment
 * eagerly at import time. A static top-level import here would crash the
 * whole process before main() gets a chance to run, not just fail this
 * one route.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { config } from "../config/config";
import { normalizeBudget, normalizeCallerName, normalizePropertyRequirements } from "./answerNormalization";
import type { Database, NotificationType, CallsInsert, CallersInsert, LeadsInsert } from "./supabase";
import {
  extractDataCollectionResults,
  extractCallMetadata,
  extractTranscript,
  extractSummary,
  resolveCallerCategory,
  resolveCallbackReason,
  resolveConfidence,
  extractBuyerAnswers,
  extractSellerAnswers,
  extractExistingClientAnswers,
  extractVendorAnswers,
  extractSharedAnswers,
  detectPossibleMisclassification,
  extractCallbackPermissionWithdrawn,
  resolveCallOutcome,
  normalizePhoneNumber,
  isBuyerQualified,
  isSellerQualified,
  resolveLeadUrgency,
  reconcileBuyerSellerField,
  shouldNotifyForCall,
  transcriptShowsCallerNeverSpoke,
  extractConfirmedBooking,
  isCallerCategory,
  isCallbackReason,
  type CallerCategory,
  extractLeadFieldProvenance,
} from "./postCallExtraction";
import {
  composeCallNotificationMessage,
  composeCallFailureNotificationMessage,
} from "./notificationMessage";

// record_post_call_result (20260808120000) takes business_id and
// call_id/conversation_id as their own top-level RPC parameters
// (p_business_id, p_conversation_id) — it never reads them out of
// p_call/p_caller/p_lead's jsonb bodies (see that migration's SQL: each
// INSERT selects `p_business_id`/`v_call_id` directly, not
// `p_call->>'business_id'` etc.). These local types reflect exactly what
// the RPC actually reads from each jsonb argument, rather than reusing
// CallsInsert/CallersInsert/LeadsInsert wholesale — those types require
// business_id/call_id (and, for leads, a real call_id that doesn't exist
// yet at the time this object is built, since the RPC derives it from the
// calls insert it performs first).
type CallFieldsForRpc = Omit<CallsInsert, "business_id" | "elevenlabs_conversation_id" | "call_id" | "created_at">;
type CallerFieldsForRpc = Omit<CallersInsert, "business_id" | "created_at">;
type LeadFieldsForRpc = Omit<LeadsInsert, "business_id" | "call_id" | "lead_id" | "created_at">;
// One outbox entry: recipient plus the FROZEN message content
// (20260808180000) composed at queue time by notificationMessage.ts.
type NotificationForRpc = {
  type: NotificationType;
  recipient: string;
  message_body: string;
  message_subject: string;
};

export type ResolvedBusinessForPostCall = {
  business_id: string;
  // The business's own current line (businesses.phone_number) — needed by
  // processCallInitiationFailure, whose payload carries no phone metadata
  // at all, to satisfy calls.called_phone (NOT NULL, validated against
  // business_phone_number_history). Nullable in the schema.
  phone_number: string | null;
  // The Google Voice front-door number (20260908180000) — the number a
  // caller actually dialed and knows; stating it as a callback reaches
  // the AI, exactly like the agent line (review pass 16, #8).
  frontdoor_number?: string | null;
  store_transcripts: boolean;
  store_recordings: boolean;
  store_summaries: boolean;
  notification_channels: NotificationType[];
  notification_recipient_phone: string;
  notification_recipient_email: string;
  // businesses.team_lead_name (20260908100000) — the per-tenant name the
  // callback_from_bo/bo_requested_transfer evidence check matches in
  // call summaries. null = urgent owner-callback claims cannot verify
  // for this tenant (fail-safe downgrade to unclear).
  team_lead_name: string | null;
};

type MinimalLogger = {
  warn: (obj: Record<string, unknown>, msg: string) => void;
};

export type ProcessPostCallTranscriptionParams = {
  supabase: SupabaseClient<Database>;
  business: ResolvedBusinessForPostCall;
  conversationId: string;
  rawBody: unknown;
  log: MinimalLogger;
};

export type ProcessPostCallTranscriptionResult =
  | { ok: true; callId: string; alreadyExisted: boolean }
  | { ok: false; reason: string };

// call_id/lead_type-agnostic "what qualification detail do we have" bundle,
// used to build leads' free-text columns per caller type. Kept local to
// this function rather than exported — it's an internal shaping step, not
// a reusable concept.
function buildLeadFollowUpAction(
  category: CallerCategory,
  buyer: ReturnType<typeof extractBuyerAnswers>,
  seller: ReturnType<typeof extractSellerAnswers>,
  existingClient: ReturnType<typeof extractExistingClientAnswers>,
  vendor: ReturnType<typeof extractVendorAnswers>,
  shared: ReturnType<typeof extractSharedAnswers>,
  // Review pass 20 #1: shared.summary is the MODEL-WRITTEN caller_summary
  // — summary content, so it follows the business's store_summaries flag
  // exactly like calls.summary does. With summaries off it never reaches
  // leads.follow_up_action or the frozen notification body; the
  // caller's own structured answers (buyer reason, existing-client
  // urgency, vendor company) are not summaries and are unaffected.
  storeSummaries: boolean
): string | null {
  const summary = storeSummaries ? shared.summary : null;
  switch (category) {
    case "buyer":
      return buyer.reasonForCalling;
    case "seller":
      return null; // seller.reasonOrTimeline already carries this into leads.timeline below.
    case "existing_client":
      return existingClient.expressedUrgency;
    case "vendor":
      // No dedicated leads column for the vendor's company (unlike
      // buyer/seller's structured fields) — folded into this free-text
      // column rather than dropped, since it's the one piece of §9.1's
      // vendor-specific extraction leads has anywhere to put.
      return vendor.company !== null
        ? `Company: ${vendor.company}${summary !== null ? ` — ${summary}` : ""}`
        : summary;
    case "unclear":
      return summary;
    default:
      return null;
  }
}

export async function processPostCallTranscription(
  params: ProcessPostCallTranscriptionParams
): Promise<ProcessPostCallTranscriptionResult> {
  const { supabase, business, conversationId, rawBody, log } = params;

  const dataCollectionResults = extractDataCollectionResults(rawBody);
  const metadata = extractCallMetadata(rawBody);

  const { category, wasValidExtraction: categoryWasValid } = resolveCallerCategory(dataCollectionResults);
  const confidence = resolveConfidence(dataCollectionResults);

  if (!categoryWasValid) {
    log.warn(
      { businessId: business.business_id, conversationId },
      "post_call_transcription: caller_category missing or not in the fixed allowlist — failing safe to 'unclear'"
    );
  }

  if (metadata.startTime === null) {
    // start_time is NOT NULL on calls — a payload with no usable timestamp
    // cannot be written at all, and a fabricated "now()" would corrupt
    // calls_called_phone_check's history lookup (validated against the
    // call's actual start_time, not insert time). Fail the whole webhook
    // rather than guess a timestamp.
    return { ok: false, reason: "missing or invalid data.metadata.start_time_unix_secs" };
  }

  // Normalized ONCE at the extraction boundary (2026-08-29) so the lead
  // row, the SMS, the dashboard, and the qualification check all see the
  // identical value. Deterministic regex rules only — never a model; a
  // non-matching answer passes through verbatim. See answerNormalization.ts.
  const buyerRaw = extractBuyerAnswers(dataCollectionResults);
  const buyer = {
    ...buyerRaw,
    propertyRequirements: normalizePropertyRequirements(buyerRaw.propertyRequirements),
    budget: normalizeBudget(buyerRaw.budget),
  };
  const seller = extractSellerAnswers(dataCollectionResults);
  const existingClient = extractExistingClientAnswers(dataCollectionResults);
  const vendor = extractVendorAnswers(dataCollectionResults);
  const shared = extractSharedAnswers(dataCollectionResults);

  // Read unconditionally (not gated by business.store_summaries) — this is
  // a transient, in-memory signal for the checks below, never persisted
  // anywhere itself; only their resulting booleans/values are stored.
  // callInsert.summary further below still respects store_summaries for
  // the actual persisted column.
  const transcriptSummary = extractSummary(rawBody);

  // Computed unconditionally (cheap, pure) so resolveCallbackReason below
  // can reconcile a claimed qualified_buyer/qualified_seller against the
  // SAME calculation leadInsert uses further down — one source of truth,
  // not two independently-derived qualification judgments that could
  // silently disagree.
  const isQualifiedBuyerResult = isBuyerQualified(config.buyerQualification.qualifiedLeadRule, buyer);
  const isQualifiedSellerResult = isSellerQualified(config.sellerQualification.qualifiedLeadRule, seller);

  const { callbackReason, wasValidExtraction: callbackReasonWasValid } = resolveCallbackReason(
    dataCollectionResults,
    category,
    {
      isQualifiedBuyer: isQualifiedBuyerResult,
      isQualifiedSeller: isQualifiedSellerResult,
      transcriptSummary,
      sharedSummary: shared.summary,
      expressedUrgency: existingClient.expressedUrgency,
      teamLeadName: business.team_lead_name,
    }
  );
  if (!callbackReasonWasValid) {
    log.warn(
      { businessId: business.business_id, conversationId },
      "post_call_transcription: callback_reason missing, not in the fixed allowlist, inconsistent with caller_category, contradicted by the calculated qualification result, unsupported by independent transcript evidence, or an existing_client_urgent label with no explicit urgency/deadline language in the caller's own captured words — failing safe to 'unclear'"
    );
  }

  // Twilio-reported caller ID (via ElevenLabs' metadata.phone_call) — an
  // objective telecom fact about which line the call came FROM, kept
  // separately as calls.caller_phone below. It is NOT a substitute for a
  // callback number: system-prompt.md §2/§4/§5.1 has the agent explicitly
  // ask for, confirm, and only promise a callback against a number the
  // caller actually gave — precisely because a caller may be calling from
  // one line (an office, a forwarded/shared number) while wanting to be
  // reached on another. Treating caller ID as an interchangeable fallback
  // for "the callback number" would silently substitute a number the
  // caller never consented to be called back on, and would also make a
  // call where the caller explicitly declined to give a number (§5.1: "do
  // not make that promise") look identical to one where they did — caller
  // ID is present either way. usablePhoneNumber below is therefore built
  // from the caller-stated (agent-confirmed) number ONLY.
  const verifiedCallerPhone = metadata.callerPhone !== null ? normalizePhoneNumber(metadata.callerPhone) : null;

  // called_phone gets the SAME validated normalization as every other
  // phone number in this pipeline — it was previously persisted verbatim,
  // and calls_called_phone_check compares it exactly against the
  // (normalized, E.164) business_phone_number_history: a semantically
  // identical "(555) 555-0100" or "1-555-555-0100" from the provider
  // would fail that exact comparison and block the entire call/lead from
  // being recorded. Missing or unnormalizable → reject before the RPC
  // (the column is NOT NULL and history-validated; sending "" just moves
  // the same failure into a database trigger known to reject it).
  const normalizedCalledPhone =
    metadata.calledPhone !== null ? normalizePhoneNumber(metadata.calledPhone) : null;
  if (normalizedCalledPhone === null) {
    log.warn(
      { businessId: business.business_id, conversationId },
      "post_call_transcription: metadata.phone_call.agent_number missing, not inbound, or not normalizable to E.164 — called_phone is required and validated against assignment history"
    );
    return { ok: false, reason: "missing or unnormalizable metadata.phone_call.agent_number" };
  }

  // Cross-category contact-field recovery: whenever caller_category
  // resolves to "unclear" — whether because the raw value failed
  // validation (categoryWasValid=false, e.g. the model output "Buyer" with
  // a capital B) or because the model genuinely classified the call as
  // unclear (categoryWasValid=true) — buyer_*/seller_* fields may still be
  // fully populated and correct even though neither is the trusted
  // category label. Only ever consulted for the "unclear" branch below;
  // existing_client/vendor are confidently their own category and don't
  // get this fallback. reconcileBuyerSellerField refuses to guess when
  // buyer and seller each independently give a DIFFERENT non-null value
  // for the same field — that's flagged via hasCrossCategoryFieldConflict
  // below, not silently resolved by picking one.
  const crossCategoryPhone =
    category === "unclear" ? reconcileBuyerSellerField(buyer.phoneNumber, seller.phoneNumber) : { value: null, conflict: false };
  const crossCategoryName =
    category === "unclear" ? reconcileBuyerSellerField(buyer.name, seller.name) : { value: null, conflict: false };
  const hasCrossCategoryFieldConflict = crossCategoryPhone.conflict || crossCategoryName.conflict;
  if (hasCrossCategoryFieldConflict) {
    log.warn(
      { businessId: business.business_id, conversationId },
      "post_call_transcription: caller_category is unclear and buyer/seller fields disagree with each other — not guessing, flagging for review"
    );
  }

  const llmExtractedPhone =
    category === "buyer"
      ? buyer.phoneNumber
      : category === "seller"
        ? seller.phoneNumber
        : category === "existing_client" || category === "vendor"
          ? shared.phoneNumber
          : category === "unclear"
            ? (shared.phoneNumber ?? crossCategoryPhone.value)
            : null;
  // wrong_number/spam never get a caller/lead row regardless of what a
  // (should-never-happen) LLM extraction produced — system-prompt.md
  // §4.5/4.6/5.3 forbid collecting information for these caller types at
  // all, so this project's own backend must not act on it even if present.
  // No caller-ID fallback here either, for the same reason as above — a
  // caller who declined to give a number, or whose extraction genuinely has
  // none, must not be silently "reachable" via a number they never gave.
  //
  // Withdrawn callback consent nulls the number the same way: the agent
  // told this caller "no one will call you" (§5.1's withdrawal rule), so
  // storing or surfacing the number as actionable would have the backend
  // contradict the agent's own promise — the exact failure this flag
  // exists to prevent. The call is also flagged for review below, so a
  // hallucinated withdrawal (extraction said true but the caller never
  // withdrew) is human-recoverable instead of a silently lost lead.
  const callbackPermissionWithdrawn = extractCallbackPermissionWithdrawn(dataCollectionResults);
  if (callbackPermissionWithdrawn) {
    log.warn(
      { businessId: business.business_id, conversationId },
      "post_call_transcription: caller withdrew callback permission — dropping the callback number and marking the notification do-not-call"
    );
  }
  const usablePhoneNumber =
    category === "wrong_number" || category === "spam" || callbackPermissionWithdrawn ? null : llmExtractedPhone;
  // A validated email is a real contact method too — a vendor or unclear
  // caller who declined a number but gave an email must still get a
  // caller/lead record, not be silently dropped from structured records
  // entirely. Same wrong_number/spam gate as the phone above — AND the
  // same withdrawal gate (audit #4, 2026-08-13 fourth pass): "no one
  // will call you" means no follow-up contact, not "no phone calls but
  // email is fine" — retaining and surfacing the email as actionable
  // would enforce the withdrawal for one contact path while handing Bo
  // the other.
  const usableEmail =
    category === "wrong_number" || category === "spam" || callbackPermissionWithdrawn ? null : shared.email;

  const misclassified = detectPossibleMisclassification(category, dataCollectionResults, transcriptSummary);

  const callOutcome = resolveCallOutcome(category, usablePhoneNumber !== null || usableEmail !== null);
  // A failed-validation extraction is itself a review trigger (twelfth
  // pass): when caller_category or callback_reason failed the strict
  // allowlist (e.g. the model output "Buyer" instead of "buyer"), the
  // fallback silently DOWNGRADED the call — buyer/seller detail,
  // qualification, and urgency all discarded into an unreviewed
  // "unclear" record with no signal anything went wrong. The downgrade
  // itself stays (fail-closed extraction is correct); what changes is
  // that a human now gets told: the call is flagged and the notification
  // routes through the flagged path instead of vanishing as a plain
  // unclear lead.
  // What flags for review here (twelfth/thirteenth pass), and what
  // deliberately doesn't:
  //   FLAGS — a PRESENT value that is not even a known label (malformed
  //   casing, invented value): real detail was discarded because the
  //   model's output was garbled.
  //   FLAGS — a MISSING caller_category WITH populated buyer/seller
  //   fields: same silent-loss path, different entry point — the model
  //   collected real buyer/seller data but never emitted the category
  //   that would have routed it.
  //   FLAGS — a recognized URGENT label (callback_from_bo,
  //   bo_requested_transfer, existing_client_urgent) downgraded because
  //   its evidence check found no supporting text: the downgrade stands
  //   (fail-closed), but a claimed-urgent call must never vanish into an
  //   unreviewed low-urgency record.
  //   DOESN'T — a bare missing field with no collected signal (dropped
  //   call, terse hangup): ordinary partial answer, flagging it would
  //   bury the queue.
  //   DOESN'T — qualified_buyer/qualified_seller downgraded by the
  //   calculated qualification result: while the qualification rule
  //   awaits Bo's sign-off that downgrade fires on EVERY such call by
  //   design; the buyer/seller still notifies through its category.
  const rawCategory = dataCollectionResults.caller_category?.value;
  const rawCallbackReason = dataCollectionResults.callback_reason?.value;
  const categoryPresent = rawCategory != null && String(rawCategory).trim() !== "";
  const categoryMalformed = categoryPresent && !isCallerCategory(rawCategory);
  const callbackReasonPresent = rawCallbackReason != null && String(rawCallbackReason).trim() !== "";
  const callbackReasonMalformed = callbackReasonPresent && !isCallbackReason(rawCallbackReason);
  const buyerSellerSignalPresent = [
    buyer.name,
    buyer.phoneNumber,
    buyer.alreadyWorkingWithAgent,
    buyer.preapprovalStatus,
    buyer.area,
    buyer.budget,
    buyer.reasonForCalling,
    buyer.timeline,
    buyer.financingType,
    buyer.specificPropertyInterest,
    seller.name,
    seller.phoneNumber,
    seller.propertyAddress,
    seller.reasonOrTimeline,
    seller.alreadyListedWithAgent,
  ].some((value) => value !== null);
  const categoryMissingWithSignal = !categoryPresent && buyerSellerSignalPresent;
  const URGENT_CLAIM_LABELS: readonly string[] = [
    "callback_from_bo",
    "bo_requested_transfer",
    "existing_client_urgent",
  ];
  const urgentClaimDowngraded =
    typeof rawCallbackReason === "string" &&
    URGENT_CLAIM_LABELS.includes(rawCallbackReason) &&
    !callbackReasonWasValid;
  const extractionInvalid =
    categoryMalformed || callbackReasonMalformed || categoryMissingWithSignal || urgentClaimDowngraded;
  // Self-number guard (2026-08-30, operator-requested after a live troll
  // call): a caller who states the business's OWN line as their callback
  // number gave a number that can never reach them — calling it back
  // reaches this AI. The number validated as real E.164 and the caller
  // confirmed it, so nothing upstream catches this; flag the call for a
  // human look instead of silently minting an uncallable lead. The
  // number stays stored (the record shows what was said) — this is a
  // flag, not a drop. Compared against the line actually dialed
  // (normalizedCalledPhone), which the DB's history check pins to the
  // business's own assigned number.
  const selfNumberCallback =
    usablePhoneNumber !== null &&
    (usablePhoneNumber === normalizedCalledPhone ||
      (typeof business.frontdoor_number === "string" && usablePhoneNumber === business.frontdoor_number.trim()));
  // review_status covers the safety nets that all land on the same
  // column: the spam/wrong_number misclassification check
  // (ARCHITECTURE.md's "Requirements carried into implementation" item 3),
  // an unresolved buyer/seller field conflict during unclear-category
  // recovery just above, withdrawn callback consent, a failed-validation
  // extraction, and a self-number callback — none is a general urgency
  // flag; see calls.review_status's migration comment.
  const reviewStatus =
    misclassified ||
    hasCrossCategoryFieldConflict ||
    callbackPermissionWithdrawn ||
    extractionInvalid ||
    selfNumberCallback
      ? "flagged"
      : "unreviewed";

  const durationSeconds = metadata.durationSeconds;
  // Unreachable under the current extraction bounds (max operational
  // start ≈ 4.1e12 ms plus max integer duration ≈ 2.1e12 ms is far inside
  // ECMAScript's ±8.64e15 ms Date range) — kept as one line of cheap
  // insurance so that if either bound is ever widened, an overflowed sum
  // degrades to a null end_time instead of an Invalid Date whose
  // toISOString() throws uncaught. end_time is nullable, and the DB's
  // duration/end-time consistency check only applies when both are
  // present.
  const endTimeCandidate =
    durationSeconds !== null ? new Date(metadata.startTime.getTime() + durationSeconds * 1000) : null;
  const endTime = endTimeCandidate !== null && !Number.isNaN(endTimeCandidate.getTime()) ? endTimeCandidate : null;

  const callInsert: CallFieldsForRpc = {
    elevenlabs_call_sid: null,
    // Never set from this webhook path — recording delivery is
    // post_call_audio, which this project deliberately does not process
    // yet (see src/routes/webhooks.ts's header comment). Not this
    // function's job to guess a recording_url into existence.
    recording_url: null,
    start_time: metadata.startTime.toISOString(),
    end_time: endTime?.toISOString() ?? null,
    duration_seconds: durationSeconds,
    caller_phone: verifiedCallerPhone,
    // Normalized above (and non-null past the early return) — must
    // exactly match a business_phone_number_history entry valid at
    // start_time (calls_called_phone_check, 20260805140000), enforced by
    // the database; a mismatch after normalization means the resolved
    // business's phone_number configuration genuinely doesn't match what
    // ElevenLabs actually dialed, a data problem this function cannot
    // resolve itself.
    called_phone: normalizedCalledPhone,
    caller_category: category,
    confidence,
    call_outcome: callOutcome,
    review_status: reviewStatus,
    // Stored on the call so every view hides the number and shows the
    // do-not-contact marker (review pass 17, #7).
    callback_permission_withdrawn: callbackPermissionWithdrawn,
    // calls_storage_preference_check (20260805130000) rejects a non-null
    // transcript/summary when the business's store_transcripts/
    // store_summaries flag is disabled — gated here too, not just relied
    // on as a DB-level backstop, so a disabled business never even attempts
    // to send content the trigger would reject.
    transcript: business.store_transcripts ? extractTranscript(rawBody) : null,
    summary: business.store_summaries ? transcriptSummary : null,
  };
  // Built whenever ANY usable contact method exists — phone, or (as of
  // 20260808130000, which made callers.phone nullable) a validated email
  // alone. record_post_call_result upserts phone-keyed profiles on
  // (business_id, phone) and email-only profiles on (business_id, email),
  // and links the resulting caller_id onto the calls row it inserts in
  // the same transaction.
  // Hoisted from callerInsert (2026-08-26): the extracted name must
  // survive even when NO valid contact method exists — a caller who
  // gave a name plus a 7-digit (unusable) phone number previously
  // produced an SMS saying "name not given", because the message
  // sourced the name only from the caller row, which requires a valid
  // contact to exist at all. The name is not a contact method; showing
  // it costs nothing and telling the business WHO called with a bad
  // number is strictly more actionable than an anonymous alert.
  // normalizeCallerName: the spelled-name read-back makes the extraction
  // model join letters into ALL CAPS ("T-A-R-I-K" -> "TARIK", observed
  // live 2026-08-29); title-cased here once, so the caller row and the
  // SMS both get it. Mixed-case names pass through untouched.
  const extractedCallerName = normalizeCallerName(
    category === "buyer"
      ? buyer.name
      : category === "seller"
        ? seller.name
        : category === "existing_client" || category === "vendor"
          ? shared.name
          : (shared.name ?? crossCategoryName.value)
  );
  const callerInsert: CallerFieldsForRpc | null =
    usablePhoneNumber !== null || usableEmail !== null
      ? {
          phone: usablePhoneNumber,
          name: extractedCallerName,
          email: usableEmail,
          preferred_contact_time: null,
          existing_or_new: category === "existing_client" ? "existing" : null,
        }
      : null;

  const qualified =
    category === "buyer" ? isQualifiedBuyerResult : category === "seller" ? isQualifiedSellerResult : false;
  // The buyer/seller's own free-text words, for the explicit-urgency
  // check: a buyer's reason + timeline, a seller's reason/timeline. Only
  // the caller's OWN captured answers — never the model's summary.
  const buyerSellerOwnWords =
    category === "buyer"
      ? // Review pass 20 #3: two separate answers, joined as two
        // sentences — with a bare space, a "not" ending the reason fell
        // inside the timeline's negation lookback ("Not happy renting
        // anymore within 30 days" read as not-urgent).
        [buyer.reasonForCalling, buyer.timeline].filter((v): v is string => v !== null).join(". ") || null
      : category === "seller"
        ? seller.reasonOrTimeline
        : null;
  const leadUrgency = resolveLeadUrgency(
    category,
    callbackReason,
    qualified,
    existingClient.expressedUrgency,
    buyerSellerOwnWords
  );

  // The consultation the agent actually booked during the call, if any —
  // Cal.com's own success response out of the tool-call log (2026-09-04).
  // Deterministic; null for "no confirmed booking" including the
  // chose-a-time-but-no-email path where the tool never ran.
  const confirmedBooking = extractConfirmedBooking(rawBody);

  let leadInsert: LeadFieldsForRpc | null = null;
  if (category !== "wrong_number" && category !== "spam") {
    // A completely silent call keeps its lead row as the call's
    // placeholder record, labeled 'no_response' (20260808230000) rather
    // than the generic 'other' so it's distinguishable in the leads
    // table. Three conditions, all required:
    //   - category "unclear" (a confidently-classified call with no
    //     collected fields — e.g. a seller who disconnected early —
    //     keeps its real category label);
    //   - every extracted caller field null;
    //   - the RAW TRANSCRIPT positively shows no nonblank caller turn.
    // The transcript check is what distinguishes "caller genuinely never
    // spoke" from "caller spoke but extraction failed or returned
    // malformed data" — empty structured fields alone cannot tell those
    // apart, and an extraction failure must keep the generic label, not
    // acquire a false "caller never spoke" description.
    const allValuesNull = (obj: Record<string, unknown>): boolean =>
      Object.values(obj).every((value) => value === null);
    const nothingCollected =
      allValuesNull(buyer) &&
      allValuesNull(seller) &&
      allValuesNull(existingClient) &&
      allValuesNull(vendor) &&
      allValuesNull(shared);
    const callerNeverSpoke = nothingCollected && transcriptShowsCallerNeverSpoke(extractTranscript(rawBody));
    const leadType =
      category === "buyer"
        ? "buyer"
        : category === "seller"
          ? "seller"
          : category === "unclear" && callerNeverSpoke
            ? "no_response"
            : "other";

    leadInsert = {
      lead_type: leadType,
      // §9.1's buyer_area_or_price_range was split into independent
      // buyer_area/buyer_budget fields, matching Section 4.1's spoken
      // prompt (which already asks these as two separate questions) —
      // areas_of_interest and budget are now genuinely independently
      // sourced, not a duplicated/guessed split of one combined value.
      // Three-column reuse (2026-09-02): "Areas of interest", "Budget",
      // and "Looking for" are generic labels, not buy-specific — an
      // unclear-category RENTAL inquiry fills them too (the extraction
      // model populates the buyer_* source fields for rental inquiries
      // per their amended descriptions). Ordinary unclear callers have
      // these empty and stay all-null exactly as before. Deliberately
      // NOT seller/vendor: those categories have their own columns.
      areas_of_interest: category === "buyer" || category === "unclear" ? buyer.area : null,
      budget: category === "buyer" || category === "unclear" ? buyer.budget : null,
      timeline: category === "buyer" ? buyer.timeline : category === "seller" ? seller.reasonOrTimeline : null,
      preapproval_status: category === "buyer" ? buyer.preapprovalStatus : null,
      property_address: category === "seller" ? seller.propertyAddress : null,
      listing_status:
        category === "seller"
          ? seller.alreadyListedWithAgent === true
            ? "already listed with another agent"
            : seller.alreadyListedWithAgent === false
              ? "not already listed"
              : null
          : null,
      urgency: leadUrgency,
      callback_reason: callbackReason,
      // A no_response placeholder must say what it is, not sit blank —
      // buildLeadFollowUpAction would return null here (shared.summary
      // is null by the nothingCollected definition).
      follow_up_action:
        leadType === "no_response"
          ? "No response from caller — the call connected but the caller never spoke and no information was collected."
          : buildLeadFollowUpAction(category, buyer, seller, existingClient, vendor, shared, business.store_summaries),
      // Buyer property requirements (2026-08-29, the open-house caller gap) —
      // beds/baths/type/must-haves in the caller's own words.
      property_requirements:
        category === "buyer" || category === "unclear" ? buyer.propertyRequirements : null,
      // Caller-volunteered details that fit no other field — any lead-
      // bearing category. Empty is the normal case.
      notes: shared.notes,
      // Tool-confirmed booking (2026-09-04): parsed from the transcript's
      // book_meeting tool result, deliberately NOT gated on category —
      // a booking that actually happened is a fact about the call even
      // if classification wobbled; extractConfirmedBooking fails toward
      // null everywhere else.
      booked_consultation_at: confirmedBooking?.startIso ?? null,
      booking_uid: confirmedBooking?.uid ?? null,
      // Answer-state provenance (2026-08-25): why the null fields above
      // are null — "declined" vs "not_asked". Answered fields carry
      // their value and are omitted. Only meaningful for buyer/seller
      // categories; empty object otherwise.
      field_provenance: extractLeadFieldProvenance(dataCollectionResults, category),
    };
  }

  // Three independent sufficient reasons to notify — category match,
  // misclassification safety net, or an urgent (evidence-backed)
  // callback_reason that NOTIFY_ON_CATEGORIES must not be able to
  // suppress — see shouldNotifyForCall's comment for the reasoning
  // behind each.
  const shouldNotify = shouldNotifyForCall({
    notifyOnCategories: config.notifications.notifyOnCategories,
    urgentCategories: config.notifications.urgentCategories,
    category,
    callbackReason,
    // The force-notify safety net covers BOTH flag sources (twelfth
    // pass): a suspected misclassification and a failed-validation
    // extraction each mean "a human must see this call even if its
    // (fallback) category isn't in the notify list."
    misclassified: misclassified || extractionInvalid,
  });
  // The message content is composed HERE and frozen into the outbox row
  // (record_post_call_result stores it in the same transaction as the
  // call/lead insert) — never re-derived at send time from mutable rows.
  const composedMessage = shouldNotify
    ? composeCallNotificationMessage({
        category,
        urgency: leadUrgency,
        callbackReason,
        qualified,
        flaggedForReview: misclassified || hasCrossCategoryFieldConflict || extractionInvalid,
        // Distinct from flaggedForReview (which means "classification
        // suspect"): here the problem is the number itself, so the
        // composer prints its own warning and never recommends calling
        // the business's own line back.
        selfNumberCallback,
        // The misclassification safety net's recovered contact (audit
        // #16): spam/wrong_number categories null usablePhoneNumber by
        // design, so the extracted-but-unstored contact rides ONLY in
        // this notification — otherwise the "possible real lead" alert
        // destroys the very information needed to act on it. EXCEPT when
        // the caller withdrew callback permission (audit #3, fourth
        // pass): withdrawal outranks recovery — surfacing the contact
        // "in case it's a real lead" would hand Bo exactly the number
        // the agent promised no one would use.
        misclassifiedExtractedPhone:
          misclassified && !callbackPermissionWithdrawn
            ? (buyer.phoneNumber ?? seller.phoneNumber ?? shared.phoneNumber)
            : null,
        misclassifiedExtractedEmail: misclassified && !callbackPermissionWithdrawn ? shared.email : null,
        callbackPermissionWithdrawn,
        // The extracted name directly, NOT via callerInsert — see the
        // hoist comment above; an invalid phone number must not make a
        // named caller anonymous in the notification.
        callerName: extractedCallerName,
        callerPhone: usablePhoneNumber,
        callerEmail: usableEmail,
        buyerArea: category === "buyer" || category === "unclear" ? buyer.area : null,
        buyerBudget: category === "buyer" || category === "unclear" ? buyer.budget : null,
        buyerTimeline: category === "buyer" ? buyer.timeline : null,
        buyerPreapproval: category === "buyer" ? buyer.preapprovalStatus : null,
        buyerPropertyRequirements:
          category === "buyer" || category === "unclear" ? buyer.propertyRequirements : null,
        sellerPropertyAddress: category === "seller" ? seller.propertyAddress : null,
        sellerListingStatus: category === "seller" ? (leadInsert?.listing_status ?? null) : null,
        sellerReasonOrTimeline: category === "seller" ? seller.reasonOrTimeline : null,
        reasonForCalling: buildLeadFollowUpAction(category, buyer, seller, existingClient, vendor, shared, business.store_summaries),
        callerNotes: shared.notes,
        // Same source as leadInsert's booked_consultation_at — the
        // composer formats it and adjusts the Next recommendation.
        bookedConsultationAt: confirmedBooking?.startIso ?? null,
      })
    : null;
  const notifications: NotificationForRpc[] =
    shouldNotify && composedMessage !== null
      ? business.notification_channels.map((channel) => ({
          type: channel,
          recipient:
            channel === "sms" ? business.notification_recipient_phone : business.notification_recipient_email,
          // SMS gets the short GSM-safe alert; email keeps the full body
          // (2026-09-11 carrier-filter incident — see the composer).
          message_body: channel === "sms" ? composedMessage.smsBody : composedMessage.body,
          message_subject: composedMessage.subject,
        }))
      : [];

  const { data, error } = await supabase.rpc("record_post_call_result", {
    p_business_id: business.business_id,
    p_conversation_id: conversationId,
    p_call: callInsert,
    p_caller: callerInsert,
    p_lead: leadInsert,
    p_notifications: notifications,
  });

  if (error) {
    return { ok: false, reason: error.message };
  }
  const row = data?.[0];
  if (!row) {
    return { ok: false, reason: "record_post_call_result returned no row" };
  }

  return { ok: true, callId: row.call_id, alreadyExisted: row.already_existed };
}

export type ProcessCallInitiationFailureParams = {
  supabase: SupabaseClient<Database>;
  business: ResolvedBusinessForPostCall;
  conversationId: string;
  // Guaranteed non-empty by webhooks.ts, which rejects (400) a
  // call_initiation_failure with no failure_reason before recording it.
  failureReason: string;
  log: MinimalLogger;
};

// A call_initiation_failure previously left no trace outside
// webhook_events — a table authenticated business users deliberately
// cannot read (auth_rls_policies) — so a failed attempt from a real buyer
// or seller was permanently invisible to the business. This gives it a
// real footprint: a calls row (call_outcome "error") the business CAN
// see, plus notification rows queued the same way as for any qualified/
// urgent lead, so the not-yet-built delivery worker will surface it.
//
// The event's allowlisted payload carries only agent_id/conversation_id/
// failure_reason (see webhooks.ts's buildCallInitiationFailureAllowlist)
// — no caller number, no timestamps. So: caller_category "unclear" (the
// honest value — the caller was never classified because the call never
// started), caller_phone null, start_time = processing time (the closest
// available approximation of when the failure happened; failures deliver
// immediately, and calls_called_phone_check validates called_phone
// against the assignment history at this timestamp, for which "now" is
// correct), and called_phone from the business's own configured line —
// the one thing about a failed inbound call that IS known.
export async function processCallInitiationFailure(
  params: ProcessCallInitiationFailureParams
): Promise<ProcessPostCallTranscriptionResult> {
  const { supabase, business, conversationId, failureReason, log } = params;

  if (business.phone_number === null) {
    // calls.called_phone is NOT NULL and history-validated — with no
    // number on the business row there is nothing valid to record. Fail
    // (marking the webhook event 'failed', keeping it retryable) rather
    // than fabricate one.
    return {
      ok: false,
      reason: "business has no phone_number configured — cannot record a calls row for this failure",
    };
  }

  const callInsert: CallFieldsForRpc = {
    elevenlabs_call_sid: null,
    recording_url: null,
    start_time: new Date().toISOString(),
    end_time: null,
    duration_seconds: null,
    caller_phone: null,
    called_phone: business.phone_number,
    caller_category: "unclear",
    confidence: null,
    call_outcome: "error",
    review_status: "unreviewed",
    callback_permission_withdrawn: false,
    transcript: null,
    // The failure reason is this "call"'s entire story — recorded as its
    // summary so it's visible where the business already looks, but still
    // gated by store_summaries: calls_storage_preference_check would
    // reject a non-null summary otherwise, and the full reason always
    // remains in webhook_events.raw_payload for operators either way.
    summary: business.store_summaries ? `Call initiation failed: ${failureReason}` : null,
  };

  // Deliberately unconditional — not gated by NOTIFY_ON_CATEGORIES. A
  // failed call attempt is an operational error, not a classified caller
  // type; "unclear" is only this row's category because the caller was
  // never classified, and a business that excluded unclear from its
  // notify list has made a decision about ambiguous callers, not about
  // being told its phone line is failing.
  const failureMessage = composeCallFailureNotificationMessage(failureReason);
  const notifications: NotificationForRpc[] = business.notification_channels.map((channel) => ({
    type: channel,
    recipient: channel === "sms" ? business.notification_recipient_phone : business.notification_recipient_email,
    message_body: channel === "sms" ? failureMessage.smsBody : failureMessage.body,
    message_subject: failureMessage.subject,
  }));

  log.warn(
    { businessId: business.business_id, conversationId },
    "call_initiation_failure: recording an error calls row and queueing notifications"
  );

  const { data, error } = await supabase.rpc("record_post_call_result", {
    p_business_id: business.business_id,
    p_conversation_id: conversationId,
    p_call: callInsert,
    p_caller: null,
    p_lead: null,
    p_notifications: notifications,
  });

  if (error) {
    return { ok: false, reason: error.message };
  }
  const row = data?.[0];
  if (!row) {
    return { ok: false, reason: "record_post_call_result returned no row" };
  }

  return { ok: true, callId: row.call_id, alreadyExisted: row.already_existed };
}
