/**
 * ElevenLabs webhook ingestion — ARCHITECTURE.md §5a.
 *
 * Only the post-call webhook is implemented. Mid-call tool calls are
 * explicitly eliminated from this design (ARCHITECTURE.md §3 — no
 * documented mechanism for ElevenLabs to cryptographically sign a
 * mid-call tool-call request, an unresolved auth gap; nothing mid-call
 * needs a tool call once live transfer is gone). If a future phase
 * reintroduces one, §3's findings need to be re-consulted first.
 *
 * ElevenLabs sends up to three event types to this one endpoint,
 * distinguished by the payload's top-level `type`: `post_call_transcription`
 * (the one this design depends on), `post_call_audio`, and
 * `call_initiation_failure` (§5a).
 *
 * Per-request flow, in order — each step can only run if the previous one
 * passed:
 *   1. Verify the ElevenLabs-Signature HMAC (src/lib/elevenlabsWebhookAuth.ts).
 *      A valid signature proves ElevenLabs sent this request. Nothing more.
 *   2. Resolve business_id from `data.agent_id` against businesses.agent_id
 *      — reject if no business recognizes this agent, rather than
 *      guessing or defaulting to any business.
 *   3. Validate `data.version_id` (present only on post_call_transcription
 *      per §5a's documented payload) against that business's
 *      approved_agent_version_id — a valid signature proves ElevenLabs
 *      sent it, not that it's the agent config version we've approved.
 *      Unset approved_agent_version_id fails closed (nothing is approved
 *      until an operator explicitly sets one) — see
 *      20260805192000_businesses_approved_agent_version.sql.
 *
 *      For post_call_transcription, `data.environment` is also required and
 *      compared with the business's explicitly approved environment.
 *      Missing either approval value, or either transcription payload value,
 *      fails closed. `call_initiation_failure` carries neither field and
 *      keeps this same "signature + recognized agent_id" authentication —
 *      it carries no audio/transcript/caller PII, only a failure_reason and
 *      SIP metadata (ARCHITECTURE.md §5a), and (see step 5) could never
 *      correlate with a transcription even if it were quarantined, since a
 *      call that failed to initiate never produces one. `post_call_audio`
 *      carries neither field either, but UNLIKE call_initiation_failure it
 *      carries the actual call audio — signature + recognized agent_id
 *      alone is not sufficient for it; see step 5 for how it's actually
 *      authenticated.
 *   4. Atomically record the event (src/lib/supabase.ts's
 *      record_webhook_event RPC — see that migration's comment for why a
 *      uniqueness conflict on retried delivery must NOT always mean
 *      "already processed, skip"). For `post_call_audio` specifically,
 *      the actual audio content (`data.full_audio`) is stripped out
 *      BEFORE this insert and passed as a separate
 *      `p_quarantined_audio_payload` argument (20260805197000) —
 *      raw_payload never holds the real audio bytes for an
 *      unauthenticated post_call_audio event, not even transiently; see
 *      step 5 for why quarantining by status alone wasn't sufficient.
 *   5. Log the outcome (resolved business_id, event type, conversation_id
 *      — never the full raw payload, which carries the transcript and
 *      caller PII), then finalize the event's authentication state and
 *      return 200 — but only once that finalization step is verified to
 *      have actually affected the claimed row (see below on why that
 *      verification is required, not optional). Finalization branches by
 *      event type:
 *      - `post_call_transcription` / `call_initiation_failure`: mark
 *        `processed` directly (both were already fully authenticated by
 *        step 3). For `post_call_transcription` specifically, also call
 *        `retry_correlate_post_call_audio` (20260805197000) afterward, to
 *        correlate any `post_call_audio` event already quarantined for
 *        this same conversation — non-fatal if it fails; the transcription
 *        itself is still processed regardless.
 *      - `post_call_audio`: call `correlate_or_quarantine_post_call_audio`
 *        (20260805196000, updated by 20260805197000) instead of marking
 *        `processed` directly. It looks for an already-`processed`
 *        `post_call_transcription` for this same `(business_id,
 *        conversation_id)` — which only reaches `processed` after passing
 *        step 3's version/environment check — and marks THIS row
 *        `processed` only if one exists, merging the quarantined audio
 *        content back into raw_payload at that point (and clearing it) —
 *        the row's audio only ever exists in raw_payload once genuinely
 *        authenticated. Otherwise this row moves to `awaiting_correlation`,
 *        not `processed`, WITHOUT its audio content ever having touched
 *        raw_payload: correlating with that verified sibling event is
 *        what actually authenticates the audio, proving it came from the
 *        same conversation as a call this project independently confirmed
 *        came from an approved agent deployment. An unmatched row ages
 *        out to `rejected` via `reject_stale_awaiting_correlation_webhook_events`
 *        (20260805197000: this also now deletes the quarantined audio
 *        content, not just the status label) — not invoked from this
 *        route; see scripts/reject-stale-webhook-audio.ts for why (same
 *        standing "no scheduled-worker infrastructure yet" gap as
 *        scripts/drain-recording-deletions.ts).
 *
 *        `webhook_events_quarantined_audio_lifecycle` (20260805197000)
 *        enforces this isn't just app-layer discipline: the database
 *        itself refuses to let quarantined_audio_payload be non-null on
 *        any row whose processing_status is `processed`, `failed`, or
 *        `rejected` — those three states are guaranteed to never be
 *        holding quarantined audio content.
 *
 *      Both finalization paths return 5xx (not 200) if their update
 *      doesn't verifiably affect the claimed row: Supabase does not
 *      surface a zero-row UPDATE as an error, so a lost claim (this
 *      request's lease lapsed and another request reclaimed the row
 *      before the UPDATE ran) would look identical to success unless the
 *      affected row is explicitly selected back and counted. A non-2xx
 *      gives the sender a reason to redeliver instead of silently
 *      dropping an event whose authentication outcome was never actually
 *      recorded.
 *
 *      A REDELIVERY of an already-recorded `post_call_transcription` or
 *      `post_call_audio` event (the "duplicate, skip" branch, before step
 *      4's record_webhook_event even reclaims anything) ALSO now calls
 *      `retry_correlate_post_call_audio` before returning
 *      (20260805197000) — not just on an event's first arrival. Without
 *      this, a transient failure in the original correlation attempt (in
 *      either direction) was a dead end: the generic "already recorded,
 *      duplicate, skip" short-circuit meant no later redelivery of either
 *      event type ever got a second chance to correlate, even though
 *      retrying is exactly what a redelivery is for.
 *
 * Step 5's "processed" transition is a stub-appropriate stand-in for real
 * downstream work, not a placeholder to skip: record_webhook_event leaves
 * every row `received` with an active claim, and nothing else in this
 * codebase ever advances that status. Without an explicit transition here,
 * every event — success or not — would sit `received` until its 300s lease
 * expires, at which point a genuine ElevenLabs redelivery becomes
 * indistinguishable from "still being processed" and gets silently
 * reclaimed and re-logged. Once real calls/leads/notifications writes
 * exist, that work and this status transition must happen together
 * (`processed` only once downstream writes actually succeed; `failed`
 * otherwise) — per this phase's explicit scope, there is no downstream
 * work yet, so logging IS the entire unit of work and can't itself fail,
 * making an immediate `processed` transition correct today. The one piece
 * of ARCHITECTURE.md's Phase 7 atomicity requirement (calls/leads/
 * notifications must all succeed or fail together with the webhook_events
 * write) that's actually relevant yet is record_webhook_event's own
 * atomicity — there's nothing else to wrap in the same transaction until
 * that processing exists.
 *
 * "Return fast (2xx) and process heavier work asynchronously" — not yet
 * applicable: everything this route currently does (one signature check,
 * one indexed lookup, one atomic upsert) is already fast. Deferred/async
 * processing becomes relevant once real downstream work (transcript
 * parsing, notification composition) exists to defer.
 *
 * Standing gap, not fixed here: correctness for an abandoned claim
 * (original request crashed after record_webhook_event but before the
 * `processed` transition) still depends on ElevenLabs eventually
 * redelivering the event — there is no internal worker that scans
 * `webhook_events` for stale `received` claims independent of an inbound
 * request, the same class of gap already accepted for
 * scripts/drain-recording-deletions.ts (see that script's own header
 * comment) pending a hosting decision (CLAUDE.md's "Decisions Already
 * Made" — hosting is still TBD, and a scheduled worker is exactly the
 * kind of infrastructure decision that needs discussing first, not
 * building silently). Today's 5xx-on-completion-failure response (see
 * step 5 above) closes the gap for the common case — a sender that
 * retries on a non-2xx will succeed once the original claim's lease
 * expires — but not for a sender that gives up before then.
 */

import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
// Type-only imports — erased entirely at compile time, so importing this
// file never triggers src/lib/supabase.ts's or src/lib/
// elevenlabsWebhookAuth.ts's module-level code (both fail closed with a
// throw on a missing credential/secret) just by being imported. The
// actual runtime access goes through a dynamic require() inside the
// route handler below — same reasoning, same pattern, as src/routes/
// health.ts's own handling of src/lib/supabase.ts. Without this, a
// static top-level import here (this file is itself statically imported
// from src/index.ts, to register the route) would crash the entire
// process before main() ever gets a chance to load .env or run any of
// its own error handling — not just fail this one route.
import type { verifyElevenLabsSignature as VerifyElevenLabsSignatureFn } from "../lib/elevenlabsWebhookAuth";
import type { supabase as SupabaseClientInstance } from "../lib/supabase";

// Fastify's content-type parser (registered below) captures the exact
// bytes ElevenLabs signed, before JSON parsing — the parsed-then-
// re-serialized body is NOT guaranteed to produce byte-identical output
// (key order, whitespace), so signature verification must use this, not
// JSON.stringify(request.body). Declared as a plain (non-optional) string
// to match decorateRequest's default value below — only actually populated
// at runtime for requests that pass through THIS plugin's encapsulated
// content-type parser (Fastify's plugin encapsulation scopes both the
// parser and this decorator to routes registered inside webhookRoutes,
// not globally) — every other route in this codebase never sets it.
declare module "fastify" {
  interface FastifyRequest {
    rawBody: string;
  }
}

const KNOWN_EVENT_TYPES = [
  "post_call_transcription",
  "post_call_audio",
  "call_initiation_failure",
] as const;
type KnownEventType = (typeof KNOWN_EVENT_TYPES)[number];

function isKnownEventType(value: unknown): value is KnownEventType {
  return typeof value === "string" && (KNOWN_EVENT_TYPES as readonly string[]).includes(value);
}

// Minimal shape validation — not a full schema library (no new dependency
// for this), just the specific fields this route actually reads. Anything
// else in the payload (transcript, analysis, metadata) passes through
// untouched into raw_payload without being parsed here.
type ParsedWebhookPayload = {
  type: KnownEventType;
  agentId: string;
  conversationId: string;
  versionId: string | null;
  environment: string | null;
};

function parseWebhookPayload(body: unknown): ParsedWebhookPayload | { error: string } {
  if (typeof body !== "object" || body === null) {
    return { error: "request body is not a JSON object" };
  }
  const record = body as Record<string, unknown>;

  if (!isKnownEventType(record.type)) {
    return {
      error: `unrecognized or missing "type" (expected one of: ${KNOWN_EVENT_TYPES.join(", ")})`,
    };
  }

  const data = record.data;
  if (typeof data !== "object" || data === null) {
    return { error: 'missing or non-object "data"' };
  }
  const dataRecord = data as Record<string, unknown>;

  const agentId = dataRecord.agent_id;
  if (typeof agentId !== "string" || agentId.trim() === "") {
    return { error: "missing or blank data.agent_id" };
  }

  const conversationId = dataRecord.conversation_id;
  if (typeof conversationId !== "string" || conversationId.trim() === "") {
    return { error: "missing or blank data.conversation_id" };
  }

  // version_id is only documented as present on post_call_transcription
  // (§5a) — treated as optional here; the caller decides whether its
  // absence matters for a given event type.
  const versionIdRaw = dataRecord.version_id;
  const versionId =
    typeof versionIdRaw === "string" && versionIdRaw.trim() !== "" ? versionIdRaw : null;

  const environmentRaw = dataRecord.environment;
  const environment =
    typeof environmentRaw === "string" && environmentRaw.trim() !== ""
      ? environmentRaw.trim()
      : null;

  return { type: record.type, agentId, conversationId, versionId, environment };
}

// post_call_audio only (20260805197000). Splits `data.full_audio` out of
// the payload so it can be stored separately from raw_payload while
// awaiting correlation — quarantining by processing_status alone still
// wrote the actual audio bytes into raw_payload at insert time, before
// any correlation check ever ran, which meant a never-approved deployment's
// audio was durably stored in the "real" record regardless of outcome.
// Returns the payload with `data.full_audio` removed (everything else —
// agent_id, conversation_id, any other fields — stays in raw_payload) and
// the removed content separately, or `null` for the second value if the
// field wasn't present at that path in the first place (nothing to
// quarantine). BEST-EFFORT FIELD PATH: see this file's header comment and
// 20260805197000's migration comment on why `data.full_audio` was chosen
// over a top-level `full_audio` — no real ElevenLabs payload has ever
// been captured to confirm either assumption.
function extractQuarantinedAudioPayload(body: Record<string, unknown>): {
  sanitizedBody: object;
  quarantinedAudioPayload: { full_audio: string } | null;
} {
  const data = body.data;
  if (typeof data !== "object" || data === null) {
    return { sanitizedBody: body, quarantinedAudioPayload: null };
  }
  const dataRecord = data as Record<string, unknown>;
  const fullAudio = dataRecord.full_audio;
  if (typeof fullAudio !== "string" || fullAudio === "") {
    return { sanitizedBody: body, quarantinedAudioPayload: null };
  }

  const sanitizedData: Record<string, unknown> = { ...dataRecord };
  delete sanitizedData.full_audio;
  const sanitizedBody = { ...body, data: sanitizedData };
  return { sanitizedBody, quarantinedAudioPayload: { full_audio: fullAudio } };
}

export async function webhookRoutes(app: FastifyInstance): Promise<void> {
  // Encapsulated to this plugin instance (Fastify's default plugin
  // isolation) — does not affect /health or any other route's body
  // parsing.
  app.decorateRequest("rawBody", "");
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (request: FastifyRequest, body: string, done) => {
      request.rawBody = body;
      try {
        done(null, JSON.parse(body));
      } catch (err) {
        done(err as Error, undefined);
      }
    }
  );

  app.post("/webhooks/elevenlabs/post-call", async (request, reply) => {
    const log = request.log;

    // Dynamic require()s, not static top-level imports — see this file's
    // import-section comment. Deferred until an actual request arrives:
    // if ELEVENLABS_WEBHOOK_SECRET or the Supabase credentials are
    // missing, this request fails with a clear 500 and a server-side log
    // line, but every OTHER route (including /health, and any future one)
    // keeps working — a misconfigured or not-yet-configured webhook
    // secret must not be able to take down the whole process.
    let verifyElevenLabsSignature: typeof VerifyElevenLabsSignatureFn;
    let elevenLabsWebhookSecret: string;
    let supabase: typeof SupabaseClientInstance;
    try {
      ({
        verifyElevenLabsSignature,
        elevenLabsWebhookSecret,
        // eslint-disable-next-line @typescript-eslint/no-require-imports
      } = require("../lib/elevenlabsWebhookAuth"));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ({ supabase } = require("../lib/supabase"));
    } catch (err) {
      log.error(
        { err: err instanceof Error ? err.message : String(err) },
        "webhook route misconfigured — missing required credential/secret"
      );
      return reply.code(500).send({ error: "internal error" });
    }

    const signatureResult = verifyElevenLabsSignature({
      signatureHeader: request.headers["elevenlabs-signature"] as string | undefined,
      rawBody: request.rawBody,
      secret: elevenLabsWebhookSecret,
    });
    if (!signatureResult.valid) {
      // Never log rawBody, the signature header, or the secret — only the
      // reason, which is a fixed, non-sensitive classification string
      // (see elevenlabsWebhookAuth.ts's SignatureVerificationResult).
      log.warn(
        { reason: signatureResult.reason },
        "rejected webhook: signature verification failed"
      );
      return reply.code(401).send({ error: "signature verification failed" });
    }

    const parsed = parseWebhookPayload(request.body);
    if ("error" in parsed) {
      log.warn({ reason: parsed.error }, "rejected webhook: malformed payload");
      return reply.code(400).send({ error: "malformed payload" });
    }

    const { data: business, error: businessLookupError } = await supabase
      .from("businesses")
      .select("business_id, approved_agent_version_id, approved_agent_environment")
      .eq("agent_id", parsed.agentId)
      .maybeSingle();

    if (businessLookupError) {
      log.error({ err: businessLookupError.message }, "webhook business lookup failed");
      return reply.code(500).send({ error: "internal error" });
    }
    if (!business) {
      // agent_id is an ElevenLabs identifier, not caller PII — safe to
      // log directly, unlike the payload body.
      log.warn(
        { agentId: parsed.agentId },
        "rejected webhook: no business recognizes this agent_id"
      );
      return reply.code(404).send({ error: "unrecognized agent" });
    }

    // ARCHITECTURE.md §5a documents version_id/environment only on the
    // transcription payload. Audio and initiation-failure events still
    // authenticate their agent_id above, but must not be rejected for
    // omitting fields their provider contract does not include.
    if (
      parsed.type === "post_call_transcription" &&
      (business.approved_agent_version_id === null ||
        parsed.versionId === null ||
        parsed.versionId !== business.approved_agent_version_id ||
        business.approved_agent_environment === null ||
        parsed.environment === null ||
        parsed.environment !== business.approved_agent_environment)
    ) {
      log.warn(
        {
          businessId: business.business_id,
          agentId: parsed.agentId,
          approvedVersionConfigured: business.approved_agent_version_id !== null,
          approvedEnvironmentConfigured: business.approved_agent_environment !== null,
        },
        "rejected webhook: agent deployment not approved for this business"
      );
      return reply.code(403).send({ error: "agent deployment not approved" });
    }

    // post_call_audio only: strip the actual audio content out of what
    // becomes raw_payload BEFORE the insert — see
    // extractQuarantinedAudioPayload's comment. Every other event type's
    // raw_payload is untouched, exactly as before.
    let payloadToRecord: object = request.body as object;
    let quarantinedAudioPayload: { full_audio: string } | null = null;
    if (parsed.type === "post_call_audio") {
      const extracted = extractQuarantinedAudioPayload(request.body as Record<string, unknown>);
      payloadToRecord = extracted.sanitizedBody;
      quarantinedAudioPayload = extracted.quarantinedAudioPayload;
    }

    const claimant = randomUUID();
    const { data: recorded, error: recordError } = await supabase.rpc("record_webhook_event", {
      p_business_id: business.business_id,
      p_event_type: parsed.type,
      p_conversation_id: parsed.conversationId,
      p_raw_payload: payloadToRecord,
      p_claimant: claimant,
      p_received_lease_seconds: 300,
      p_quarantined_audio_payload: quarantinedAudioPayload,
    });

    if (recordError) {
      log.error({ err: recordError.message }, "webhook record_webhook_event RPC failed");
      return reply.code(500).send({ error: "internal error" });
    }

    if (!recorded || recorded.length === 0) {
      // Finding 2: a genuine duplicate/redelivery must still get a chance
      // to retry correlation — the event itself isn't reprocessed (it's
      // already durably recorded), but a transient failure in an earlier
      // correlation attempt must not become a permanent dead end just
      // because this exact (conversation_id, event_type) key already
      // exists. retry_correlate_post_call_audio (20260805197000) is safe
      // to call unconditionally for both directions: for a redelivered
      // post_call_transcription, it re-sweeps for any still-quarantined
      // audio on this conversation (a no-op if there is none, or if one
      // was already correlated); for a redelivered post_call_audio still
      // sitting `awaiting_correlation`, it re-checks whether a matching
      // transcription has since been approved and promotes it if so.
      // Failure here is logged but non-fatal — this response is reporting
      // a duplicate regardless; retry_correlate_post_call_audio failing
      // just means the retry didn't help this time, not that anything new
      // went wrong.
      if (parsed.type === "post_call_transcription" || parsed.type === "post_call_audio") {
        const { error: retryError } = await supabase.rpc("retry_correlate_post_call_audio", {
          p_business_id: business.business_id,
          p_conversation_id: parsed.conversationId,
        });
        if (retryError) {
          log.error(
            { err: retryError.message, conversationId: parsed.conversationId },
            "retry_correlate_post_call_audio failed on duplicate delivery (non-fatal)"
          );
        }
      }

      log.info(
        {
          businessId: business.business_id,
          eventType: parsed.type,
          conversationId: parsed.conversationId,
        },
        "webhook event is already processed or has an active processing claim — duplicate delivery, skipping"
      );
      return reply.code(200).send({ received: true, duplicate: true });
    }

    // Stub for now, per this phase's explicit scope — no calls/leads/
    // notifications writes yet, just confirmation the event was durably
    // recorded and which business it resolved to.
    log.info(
      {
        businessId: business.business_id,
        eventType: parsed.type,
        conversationId: parsed.conversationId,
        webhookEventId: recorded[0].webhook_event_id,
      },
      "webhook event received and recorded"
    );

    if (parsed.type === "post_call_audio") {
      // post_call_audio never carries version_id/environment (ARCHITECTURE.md
      // §5a) and so was never checked against the business's approved
      // deployment above — unlike post_call_transcription, signature +
      // recognized agent_id alone is NOT sufficient authentication for it,
      // since it carries the actual call audio. It is quarantined instead
      // of marked processed: correlate_or_quarantine_post_call_audio
      // (20260805196000) checks for an already-`processed`
      // post_call_transcription for this same conversation — which only
      // reaches `processed` after passing the version/environment check —
      // and only marks THIS row `processed` if one exists. Otherwise it
      // moves to `awaiting_correlation`, not `processed`; see that
      // migration's comment for why call_initiation_failure does not go
      // through this same path.
      const { data: correlated, error: correlateError } = await supabase.rpc(
        "correlate_or_quarantine_post_call_audio",
        { p_webhook_event_id: recorded[0].webhook_event_id, p_claimant: claimant }
      );

      if (correlateError || !correlated || correlated.length === 0) {
        // Same reasoning as the generic mark-processed failure path below:
        // the event IS durably recorded, but this response must not claim
        // success while its authentication state is unresolved — a 500
        // gives the sender a reason to redeliver.
        log.error(
          {
            err:
              correlateError?.message ??
              "correlate_or_quarantine_post_call_audio returned no rows — this request's processing claim was likely lost to a reclaim",
            webhookEventId: recorded[0].webhook_event_id,
          },
          "failed to correlate or quarantine post_call_audio event"
        );
        return reply.code(500).send({ error: "internal error" });
      }

      const outcome = correlated[0].processing_status;
      log.info(
        {
          businessId: business.business_id,
          conversationId: parsed.conversationId,
          webhookEventId: recorded[0].webhook_event_id,
          outcome,
        },
        outcome === "processed"
          ? "post_call_audio correlated with an already-approved transcription — accepted"
          : "post_call_audio has no matching approved transcription yet — quarantined pending correlation"
      );
      return reply.code(200).send({ received: true, duplicate: false });
    }

    // Logging is the entire unit of work today (see this file's header
    // comment), and it cannot itself fail — so it's always safe to mark
    // the event processed immediately after. Filtered on this request's
    // own claimant so a lease that already lapsed and was reclaimed by
    // someone else can't have its outcome overwritten by this stale
    // request — same fencing-token pattern as
    // scripts/drain-recording-deletions.ts. Selecting the row back and
    // checking its count is required, not optional: Supabase does not
    // treat a zero-row UPDATE as an error, so a lost claim (this
    // request's own lease lapsed and someone else reclaimed the row
    // before this UPDATE ran) would otherwise look identical to success.
    const { data: markedProcessed, error: markProcessedError } = await supabase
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

    if (markProcessedError || !markedProcessed || markedProcessed.length === 0) {
      // The event IS already durably recorded — the insert above
      // succeeded, so no data is lost. But this response must not claim
      // success: returning 200 here would give the sender no reason to
      // ever redeliver, yet the row is stuck `received` — either still
      // claimed by this request (if the UPDATE itself errored) or no
      // longer under this request's authority at all (if the claim was
      // already lost to a reclaim). A non-2xx is the only signal
      // available today that tells the sender "retry me" — see this
      // file's header comment on the standing gap between this
      // per-request retry signal and a real reconciliation worker.
      log.error(
        {
          err:
            markProcessedError?.message ??
            "update affected zero rows — this request's processing claim was likely lost to a reclaim",
          webhookEventId: recorded[0].webhook_event_id,
        },
        "failed to mark webhook event processed"
      );
      return reply.code(500).send({ error: "internal error" });
    }

    if (parsed.type === "post_call_transcription") {
      // Reciprocal direction of correlation, for whichever order the two
      // webhook deliveries actually arrive in: this transcription has now
      // itself passed the version/environment check and is `processed`,
      // so any post_call_audio event already sitting `awaiting_correlation`
      // for this same conversation can now be promoted too.
      // retry_correlate_post_call_audio (20260805197000) is safe to call
      // unconditionally — an empty result just means no such audio event
      // exists (yet, or ever), not a failure.
      const { data: promoted, error: retryError } = await supabase.rpc(
        "retry_correlate_post_call_audio",
        { p_business_id: business.business_id, p_conversation_id: parsed.conversationId }
      );
      if (retryError) {
        // Does not fail this response — the transcription itself is fully
        // processed regardless. Worst case, a quarantined audio event
        // stays quarantined a bit longer and gets promoted on the next
        // opportunity (a redelivery of either event, per Finding 2's fix
        // above) or ages out — not "silently accepted," just "not yet
        // correlated."
        log.error(
          { err: retryError.message, conversationId: parsed.conversationId },
          "retry_correlate_post_call_audio failed (non-fatal — transcription itself is still processed)"
        );
      } else if (promoted && promoted.length > 0) {
        log.info(
          {
            businessId: business.business_id,
            conversationId: parsed.conversationId,
            promotedWebhookEventId: promoted[0].webhook_event_id,
          },
          "correlated a previously-quarantined post_call_audio event with this now-approved transcription"
        );
      }
    }

    return reply.code(200).send({ received: true, duplicate: false });
  });
}
