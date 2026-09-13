/**
 * Reconciliation worker core — the backstop for dropped webhook
 * deliveries that ARCHITECTURE.md ("Reconciliation worker — … a required
 * component") has required since the transfer-free redesign: with no
 * mid-call data source, a lost post_call_transcription delivery means a
 * real call silently produces no lead and no notification. This module
 * periodically asks ElevenLabs which conversations actually completed
 * and recovers any that this backend never successfully processed.
 *
 * Flow, per business with a configured agent_id:
 *   1. GET /v1/convai/conversations?agent_id=…&call_successful/status
 *      filters — list conversations with status "done" inside the
 *      lookback window (cursor-paginated). ARCHITECTURE.md confirmed
 *      this endpoint and that conversation details carry the SAME
 *      analysis (data_collection_results etc.) the webhook delivers.
 *   2. For each conversation_id: skip if webhook_events already has a
 *      PROCESSED post_call_transcription row for this business —
 *      checked cheaply BEFORE fetching details, so the API details call
 *      happens only for genuinely missing/unfinished conversations.
 *   3. Otherwise GET /v1/convai/conversations/{id}, wrap the response as
 *      a post_call_transcription-shaped body ({type, data: <details>}),
 *      and push it through the SAME pipeline a real delivery takes:
 *      record_webhook_event (atomic insert-or-reclaim; a concurrent real
 *      delivery being processed right now safely wins the claim race) →
 *      processPostCallTranscription (idempotent record_post_call_result)
 *      → mark processed/failed with the same fencing-token guard
 *      src/routes/webhooks.ts uses.
 *
 * Deliberate differences from the webhook route, stated rather than
 * hidden:
 *   - No signature verification — the data comes from ElevenLabs' API
 *     over an authenticated request WE make (xi-api-key), not from an
 *     inbound request claiming to be ElevenLabs.
 *   - The agent version/environment approval gate IS enforced, fail
 *     closed, exactly like the webhook route: a conversation is only
 *     recovered when the business has approval values set AND the
 *     fetched details carry version_id/environment matching them. A
 *     details response missing either field is SKIPPED (counted and
 *     warned), not recovered — whether the conversations API actually
 *     returns these fields has never been confirmed against a real
 *     response, and recovering unverifiable data would let a call made
 *     under an unreviewed prompt/classifier/recording configuration
 *     create leads and notifications merely because its webhook was
 *     missed. If real responses turn out to omit the fields, that
 *     surfaces as a loud skippedUnapproved count, not silent
 *     acceptance.
 *
 * Requires ELEVENLABS_API_KEY — which does NOT exist in this
 * environment yet (only ELEVENLABS_WEBHOOK_SECRET does; verified before
 * this module was written). The worker refuses to run without it.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import type { ResolvedBusinessForPostCall } from "./postCallProcessing";
import { processPostCallTranscription } from "./postCallProcessing";
import { evaluateDeploymentApproval } from "./approvalGate";
import type { SignatureVerdict, SignedBusinessRow } from "./approvedConfigSignature";

const ELEVENLABS_API_BASE = "https://api.elevenlabs.io";

// Every ElevenLabs request is bounded (audit #17-adjacent): an unbounded
// fetch could hang a whole cron run indefinitely — the same discipline
// the notification sender applies to provider calls.
const REQUEST_TIMEOUT_MS = 30_000;

// Safety margin subtracted from the durable watermark when computing the
// lookback start, covering clock skew and conversations that finished
// right around the previous pass's start.
const WATERMARK_MARGIN_SECONDS = 3600;

type MinimalLogger = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
};

export type ReconcileParams = {
  supabase: SupabaseClient<Database>;
  apiKey: string;
  claimant: string;
  log: MinimalLogger;
  lookbackHours?: number;
  // Injectable for tests; defaults to global fetch.
  fetchImpl?: typeof fetch;
  // The env-approved configuration snapshot (audit #1, eleventh pass):
  // when provided, each business row's storage flags, channels, and
  // recipients — the fields this worker actually CONSUMES — are compared
  // against it immediately before that business's conversations are
  // processed, not only at worker startup. A drifted business is skipped
  // for the pass (watermark untouched) with a field-names-only log.
  // Optional so tests and the future per-business configuration can omit
  // it; the production worker always passes it.
  // Per-business approval verifier (multi-tenant gate, 20260825100000):
  // given the business row, returns whether its signed approved config
  // verifies. undefined skips the check (unit tests exercising other
  // mechanics); production workers always pass the real verifier.
  verifyBusinessApproval?: (row: SignedBusinessRow & { approved_config_signature: string | null }) => SignatureVerdict;
};

export type ReconcileResult = {
  businessesChecked: number;
  conversationsListed: number;
  alreadyProcessed: number;
  skippedUnapproved: number;
  recovered: number;
  failed: number;
  // Another processor (a live webhook delivery, or another reconciliation
  // run) holds an active claim on the event — NOT proof it will finish.
  // Counted separately from alreadyProcessed (seventh pass): only a
  // confirmed 'processed' status may let the watermark advance past a
  // conversation; a claim whose owner crashes would otherwise be
  // permanently skipped.
  claimedElsewhere: number;
};

// Same strict extraction the webhook route applies to data.version_id /
// data.environment (src/routes/webhooks.ts's extractStrictDataField).
function strictStringField(record: Record<string, unknown>, field: string): string | null {
  const value = record[field];
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

// The conversation's own start moment, from the details payload's
// documented metadata shape — used to anchor the watermark at (before)
// a skipped-unapproved conversation. Returns null when the field is
// missing/malformed, which callers must treat as "unknown" (block
// watermark advancement), never as "now" or "zero".
function conversationStartUnix(details: Record<string, unknown>): number | null {
  const metadata = details.metadata;
  if (typeof metadata === "object" && metadata !== null) {
    const value = (metadata as Record<string, unknown>).start_time_unix_secs;
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

type ListedConversation = { conversation_id: string };

type ListingResult = { conversations: ListedConversation[]; complete: boolean };

async function listDoneConversations(
  fetchImpl: typeof fetch,
  apiKey: string,
  agentId: string,
  callStartAfterUnix: number,
  log: MinimalLogger
): Promise<ListingResult | null> {
  const conversations: ListedConversation[] = [];
  let cursor: string | null = null;

  // Hard page cap so a bad cursor loop can never spin forever. complete:
  // false tells the caller the listing was truncated — the caller then
  // refuses to advance the durable watermark, so the same window is
  // retried next run instead of silently skipping past unseen pages
  // (the old behavior logged "picked up next run" while restarting from
  // page one every time — a false promise; audit #17).
  for (let page = 0; page < 200; page++) {
    const url = new URL("/v1/convai/conversations", ELEVENLABS_API_BASE);
    url.searchParams.set("agent_id", agentId);
    url.searchParams.set("call_start_after_unix", String(callStartAfterUnix));
    url.searchParams.set("page_size", "100");
    if (cursor !== null) url.searchParams.set("cursor", cursor);

    const response = await fetchImpl(url.toString(), { headers: { "xi-api-key": apiKey }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!response.ok) {
      log.error({ agentId, status: response.status }, "ElevenLabs conversations list request failed");
      return null;
    }
    const body = (await response.json()) as {
      conversations?: { conversation_id?: unknown; status?: unknown }[];
      has_more?: unknown;
      next_cursor?: unknown;
    };
    for (const entry of body.conversations ?? []) {
      // Only fully finished conversations are recoverable — an
      // in-progress/processing one will produce its own webhook (or be
      // picked up by a later reconciliation run once done).
      if (typeof entry.conversation_id === "string" && entry.status === "done") {
        conversations.push({ conversation_id: entry.conversation_id });
      }
    }
    if (body.has_more !== true || typeof body.next_cursor !== "string" || body.next_cursor === "") {
      return { conversations, complete: true };
    }
    cursor = body.next_cursor;
  }
  log.warn(
    { agentId },
    "conversation listing stopped at the page cap — watermark NOT advanced; the same window is retried next run"
  );
  return { conversations, complete: false };
}

export type BusinessForReconciliation = ResolvedBusinessForPostCall & {
  agent_id: string;
  approved_agent_version_id: string | null;
  approved_agent_environment: string | null;
  previous_approved_agent_version_id?: string | null;
  approved_agent_version_armed_at?: string | null;
  data_retention_days?: number | null;
};

export async function reconcileMissedConversations(params: ReconcileParams): Promise<ReconcileResult> {
  const { supabase, apiKey, claimant, log, lookbackHours = 24, fetchImpl = fetch, verifyBusinessApproval } = params;
  const result: ReconcileResult = {
    businessesChecked: 0,
    conversationsListed: 0,
    alreadyProcessed: 0,
    skippedUnapproved: 0,
    recovered: 0,
    failed: 0,
    claimedElsewhere: 0,
  };

  const { data: businesses, error: businessesError } = await supabase
    .from("businesses")
    .select(
      "business_id, agent_id, approved_agent_version_id, approved_agent_environment, phone_number, greeting, store_transcripts, store_recordings, store_summaries, data_retention_days, identifies_as_automated_assistant, required_automated_disclosure_phrase, calls_recorded, recording_legal_review_confirmed, notification_channels, notification_recipient_phone, notification_recipient_email, approved_config_signature, team_lead_name, frontdoor_number, previous_approved_agent_version_id, approved_agent_version_armed_at"
    )
    .not("agent_id", "is", null);
  if (businessesError) {
    log.error({ err: businessesError.message }, "reconciliation: businesses lookup failed");
    return result;
  }

  // Durable watermarks (audit #17): the lookback stretches to cover the
  // full gap since each business's last successful pass, so an outage of
  // any length — worker, credentials, ElevenLabs, or database — is
  // recovered from on the next successful run instead of silently
  // truncated at the fixed window. A missing/errored read degrades to
  // the fixed lookback (the pre-watermark behavior), never a crash.
  const watermarkByBusiness = new Map<string, number>();
  // When the watermark READ fails, this pass must not WRITE watermarks
  // either: it fell back to the fixed 24h window without knowing whether
  // an older watermark exists, and writing "now" on top of an unseen
  // older value would permanently hide every conversation between that
  // old watermark and the fixed window — the exact outage the watermark
  // exists to recover from. Read failure therefore degrades the whole
  // pass to the pre-watermark behavior: fixed lookback, no advancement.
  let watermarkWritesAllowed = true;
  {
    const { data: stateRows, error: stateError } = await supabase
      .from("reconciliation_state")
      .select("business_id, last_success_at");
    if (stateError) {
      watermarkWritesAllowed = false;
      log.warn(
        { err: stateError.message },
        "reconciliation: watermark read failed — using the fixed lookback only and NOT advancing any watermark this pass"
      );
    } else {
      for (const row of stateRows ?? []) {
        const unix = Math.floor(Date.parse(row.last_success_at) / 1000);
        if (Number.isFinite(unix)) watermarkByBusiness.set(row.business_id, unix);
      }
    }
  }

  const passStartUnix = Math.floor(Date.now() / 1000);
  const fixedLookbackStartUnix = passStartUnix - lookbackHours * 3600;

  for (const business of (businesses ?? []) as unknown as BusinessForReconciliation[]) {
    result.businessesChecked += 1;
    const watermark = watermarkByBusiness.get(business.business_id);
    // Never look back past this business's retention period (review pass
    // 17, #2): a parked watermark or a long outage could otherwise reach
    // conversations whose calls AND webhook_events the nightly purge has
    // already deleted — they would be re-recorded (transcript, caller
    // details) and re-texted as new leads. Anything older than retention
    // is, by policy, gone.
    const retentionDays = typeof business.data_retention_days === "number" && business.data_retention_days > 0 ? business.data_retention_days : 90;
    const retentionFloorUnix = passStartUnix - retentionDays * 86_400;
    const callStartAfterUnix = Math.max(
      retentionFloorUnix,
      watermark !== undefined ? Math.min(fixedLookbackStartUnix, watermark - WATERMARK_MARGIN_SECONDS) : fixedLookbackStartUnix
    );
    const failedBeforeBusiness = result.failed;
    const claimedBeforeBusiness = result.claimedElsewhere;
    // Skipped-unapproved conversations must stay INSIDE the recovery
    // window until an operator resolves them: they're skipped fail-closed
    // today, but approving the version later (the normal prompt-publish →
    // re-arm flow has exactly this gap) should still recover them. So the
    // watermark may only advance to just before the OLDEST skipped
    // conversation, never past it. A skipped conversation whose start
    // time can't be read blocks advancement entirely (conservative).
    let oldestSkippedStartUnix: number | null = null;
    let skippedStartUnknown = false;

    // Same fail-closed rule as the webhook route: nothing is approved
    // until an operator explicitly approved something — a business with
    // no approval values recorded gets nothing recovered.
    if (business.approved_agent_version_id === null || business.approved_agent_environment === null) {
      log.warn(
        { businessId: business.business_id },
        "reconciliation: business has no approved agent version/environment — skipping (nothing is approved until an operator sets one)"
      );
      continue;
    }

    // Use-time approval check (multi-tenant gate, 20260825100000): the
    // business's signed approved config must verify NOW, on the row this
    // pass is about to consume — an unsigned or tampered business
    // fail-closes ALONE (watermark untouched, other tenants continue).
    // Replaces the single-tenant env<->row drift comparison.
    if (verifyBusinessApproval !== undefined) {
      const verdict = verifyBusinessApproval(business as never);
      if (!verdict.ok) {
        log.error(
          { businessId: business.business_id, reason: verdict.reason },
          "reconciliation: business approved-config signature did not verify — skipping this business for the pass (watermark untouched)"
        );
        continue;
      }
    }

    // A thrown fetch/JSON error (timeout, DNS, truncated body) must cost
    // this one business's pass, never abort recovery for every remaining
    // business.
    let listing: ListingResult | null;
    try {
      listing = await listDoneConversations(fetchImpl, apiKey, business.agent_id, callStartAfterUnix, log);
    } catch (err) {
      log.error(
        { businessId: business.business_id, err: err instanceof Error ? err.message : String(err) },
        "reconciliation: conversation listing threw — skipping this business for this pass"
      );
      continue;
    }
    if (listing === null) continue; // non-2xx — logged; other businesses still proceed
    const listed = listing.conversations;
    result.conversationsListed += listed.length;

    for (const conversation of listed) {
      // Cheap pre-check before any details fetch: a conversation whose
      // webhook delivery already fully succeeded needs nothing from us.
      const { data: existing, error: existingError } = await supabase
        .from("webhook_events")
        .select("webhook_event_id, processing_status")
        .eq("business_id", business.business_id)
        .eq("elevenlabs_conversation_id", conversation.conversation_id)
        .eq("event_type", "post_call_transcription")
        .maybeSingle();
      if (existingError) {
        log.error(
          { conversationId: conversation.conversation_id, err: existingError.message },
          "reconciliation: webhook_events pre-check failed — skipping this conversation"
        );
        result.failed += 1;
        continue;
      }
      if (existing?.processing_status === "processed") {
        result.alreadyProcessed += 1;
        continue;
      }

      // Per-conversation exception isolation — one timeout or malformed
      // JSON body costs this conversation, not the rest of the pass.
      let details: Record<string, unknown>;
      try {
        const detailsResponse = await fetchImpl(
          new URL(`/v1/convai/conversations/${encodeURIComponent(conversation.conversation_id)}`, ELEVENLABS_API_BASE).toString(),
          { headers: { "xi-api-key": apiKey }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }
        );
        if (!detailsResponse.ok) {
          log.error(
            { conversationId: conversation.conversation_id, status: detailsResponse.status },
            "reconciliation: conversation details request failed"
          );
          result.failed += 1;
          continue;
        }
        const parsed = (await detailsResponse.json()) as unknown;
        if (typeof parsed !== "object" || parsed === null) {
          log.error(
            { conversationId: conversation.conversation_id },
            "reconciliation: conversation details response is not a JSON object"
          );
          result.failed += 1;
          continue;
        }
        details = parsed as Record<string, unknown>;
      } catch (err) {
        log.error(
          { conversationId: conversation.conversation_id, err: err instanceof Error ? err.message : String(err) },
          "reconciliation: conversation details fetch/decode threw — skipping this conversation"
        );
        result.failed += 1;
        continue;
      }

      // Tenant-identity check BEFORE anything else about the payload is
      // trusted: the webhook route derives the business from the
      // authoritative payload's own agent_id; here the association came
      // from which list request returned the conversation — so the
      // fetched details must confirm both that they describe the
      // conversation we asked for AND that it belongs to this business's
      // agent. An API inconsistency, stale pagination result, or wrong
      // response body must never persist one agent's caller data under
      // another business or notify the wrong recipient.
      const detailsAgentId = strictStringField(details, "agent_id");
      const detailsConversationId = strictStringField(details, "conversation_id");
      if (detailsAgentId !== business.agent_id || detailsConversationId !== conversation.conversation_id) {
        log.error(
          {
            businessId: business.business_id,
            requestedConversationId: conversation.conversation_id,
            detailsAgentIdMatches: detailsAgentId === business.agent_id,
            detailsConversationIdMatches: detailsConversationId === conversation.conversation_id,
          },
          "reconciliation: fetched details do not confirm the requested conversation/agent identity — not recovered"
        );
        result.failed += 1;
        continue;
      }

      // The approval gate, applied to the fetched data exactly as the
      // webhook route applies it to a delivered payload (fail closed —
      // see this file's header): version_id/environment must be present
      // AND match the operator-approved values.
      const detailsVersionId = strictStringField(details, "version_id");
      const detailsEnvironment = strictStringField(details, "environment");
      const approval = evaluateDeploymentApproval(business, {
        versionId: detailsVersionId,
        environment: detailsEnvironment,
        startTimeUnixSecs: conversationStartUnix(details),
      });
      if (!approval.ok) {
        result.skippedUnapproved += 1;
        const skippedStartUnix = conversationStartUnix(details);
        if (skippedStartUnix === null) {
          skippedStartUnknown = true;
        } else {
          oldestSkippedStartUnix =
            oldestSkippedStartUnix === null ? skippedStartUnix : Math.min(oldestSkippedStartUnix, skippedStartUnix);
        }
        log.warn(
          {
            businessId: business.business_id,
            conversationId: conversation.conversation_id,
            versionPresent: detailsVersionId !== null,
            environmentPresent: detailsEnvironment !== null,
          },
          "reconciliation: conversation's agent version/environment is missing or not the approved one — not recovered (fail closed)"
        );
        continue;
      }

      // Same envelope shape the real webhook delivers (ARCHITECTURE.md
      // §5a confirmed details carry the same analysis/transcript/metadata
      // content under the conversation object itself).
      const syntheticBody = { type: "post_call_transcription", data: details };

      // Same atomic insert-or-reclaim the webhook route uses. An empty
      // array back means another processor (a real delivery, or another
      // reconciliation run) owns it or already finished — never race it.
      const { data: recorded, error: recordError } = await supabase.rpc("record_webhook_event", {
        p_business_id: business.business_id,
        p_event_type: "post_call_transcription",
        p_conversation_id: conversation.conversation_id,
        p_raw_payload: syntheticBody,
        p_claimant: claimant,
      });
      if (recordError) {
        log.error(
          { conversationId: conversation.conversation_id, err: recordError.message },
          "reconciliation: record_webhook_event failed"
        );
        result.failed += 1;
        continue;
      }
      if (!recorded || recorded.length === 0) {
        // Empty means processed OR actively claimed — same ambiguity the
        // webhook route resolves (audit #6, second batch); reconciliation
        // must too (seventh pass): counting a mere claim as "processed"
        // would advance the watermark past a conversation whose claiming
        // worker may have crashed, permanently dropping it. Only a
        // confirmed 'processed' status counts; anything else (claimed,
        // or the status read failing) holds the watermark this pass.
        const { data: statusRow, error: statusError } = await supabase
          .from("webhook_events")
          .select("processing_status")
          .eq("business_id", business.business_id)
          .eq("elevenlabs_conversation_id", conversation.conversation_id)
          .eq("event_type", "post_call_transcription")
          .maybeSingle();
        if (!statusError && statusRow?.processing_status === "processed") {
          result.alreadyProcessed += 1;
        } else {
          result.claimedElsewhere += 1;
          log.info(
            {
              businessId: business.business_id,
              conversationId: conversation.conversation_id,
              statusReadFailed: Boolean(statusError),
            },
            "reconciliation: event has an active claim (or unreadable status) — not counted processed; watermark held this pass"
          );
        }
        continue;
      }

      const processing = await processPostCallTranscription({
        supabase,
        business,
        conversationId: conversation.conversation_id,
        rawBody: syntheticBody,
        log,
      });

      if (processing.ok) {
        const { data: marked, error: markError } = await supabase
          .from("webhook_events")
          .update({
            processing_status: "processed",
            processed_at: new Date().toISOString(),
            processing_claimed_at: null,
            processing_claimed_by: null,
          })
          .eq("webhook_event_id", recorded[0].webhook_event_id)
          .eq("processing_claimed_by", claimant)
          .select("webhook_event_id");
        if (markError || !marked || marked.length === 0) {
          log.error(
            { conversationId: conversation.conversation_id, err: markError?.message ?? "zero rows (claim lost)" },
            "reconciliation: recovered but could not mark processed — a later run will safely redo it"
          );
          result.failed += 1;
        } else {
          result.recovered += 1;
          log.info(
            { businessId: business.business_id, conversationId: conversation.conversation_id, callId: processing.callId },
            "reconciliation: recovered a dropped conversation"
          );
        }
      } else {
        // Fenced conclusively, same as the processed transition above: a
        // zero-row update means this run's claim was lost — the event is
        // someone else's now (or stuck `received` until its lease
        // expires), and claiming it was "marked failed" would be false.
        const { data: markedFailed, error: markFailedError } = await supabase
          .from("webhook_events")
          .update({ processing_status: "failed", processing_claimed_at: null, processing_claimed_by: null })
          .eq("webhook_event_id", recorded[0].webhook_event_id)
          .eq("processing_claimed_by", claimant)
          .select("webhook_event_id");
        if (markFailedError || !markedFailed || markedFailed.length === 0) {
          log.error(
            {
              conversationId: conversation.conversation_id,
              processingErr: processing.reason,
              markFailedErr: markFailedError?.message ?? "zero rows (claim lost) — event may sit `received` until its lease expires",
            },
            "reconciliation: processing failed AND the failed transition did not land"
          );
        } else {
          log.error(
            { conversationId: conversation.conversation_id, err: processing.reason },
            "reconciliation: recovered conversation failed processing — marked failed for a later retry"
          );
        }
        result.failed += 1;
      }
    }

    // Advance the durable watermark only after a COMPLETE listing and a
    // fully clean pass for this business — a truncated listing or any
    // per-conversation failure leaves the watermark alone, so the same
    // window is retried next run instead of being skipped past. Two
    // additional holds:
    //   - a failed watermark READ blocks all writes this pass (see above);
    //   - skipped-unapproved conversations cap the advancement at just
    //     before the oldest of them (or block it when a skipped
    //     conversation's start time is unknown), so approving the version
    //     later can still recover them. A PERMANENTLY unapproved
    //     conversation therefore holds the watermark at its start time —
    //     deliberate: the skippedUnapproved warning stays loud every run
    //     until an operator either approves that version or accepts the
    //     re-listing cost; silently advancing past it was audit #4's bug.
    if (
      listing.complete &&
      result.failed === failedBeforeBusiness &&
      // A merely-claimed event is not done — its worker may crash and the
      // event then needs THIS backstop; the watermark must not advance
      // past it (seventh pass).
      result.claimedElsewhere === claimedBeforeBusiness &&
      watermarkWritesAllowed &&
      !skippedStartUnknown
    ) {
      const watermarkTargetUnix =
        oldestSkippedStartUnix === null ? passStartUnix : Math.min(passStartUnix, oldestSkippedStartUnix - 1);
      const { error: stateWriteError } = await supabase.from("reconciliation_state").upsert({
        business_id: business.business_id,
        last_success_at: new Date(watermarkTargetUnix * 1000).toISOString(),
        updated_at: new Date().toISOString(),
      });
      if (stateWriteError) {
        log.warn(
          { businessId: business.business_id, err: stateWriteError.message },
          "reconciliation: watermark write failed — the lookback simply re-covers this window next run"
        );
      }
    }
  }

  return result;
}
