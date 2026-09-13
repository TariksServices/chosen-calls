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
 * distinguished by the payload's top-level `type`: `post_call_transcription`,
 * `post_call_audio`, and `call_initiation_failure` (§5a). The three are
 * NOT treated uniformly — see each one's own note below.
 *
 * `post_call_audio` — DELIBERATE SCOPE REDUCTION, not a bug: acknowledged
 * (signature verified, business resolved, logged, 200 returned) and
 * otherwise dropped. Nothing is written to webhook_events for it. This
 * project previously built a real quarantine/correlation mechanism to
 * authenticate it despite it carrying no version_id/environment field
 * (20260805196000 through 20260805197500, all removed by 20260805198000).
 * Every round of hardening on that mechanism was real progress on its own
 * premise, but the premise itself was never confirmed: the whole thing
 * assumed ElevenLabs' `full_audio` field lives at `data.full_audio`, a
 * guess never checked against a real delivery, because no ElevenLabs
 * agent has ever actually been connected to this project. No amount of
 * additional trigger/column engineering fixes a design built on an
 * unconfirmed payload shape — only capturing one real payload can.
 * Removed rather than left half-built, silently guessing. Operationally,
 * whoever configures the real ElevenLabs agent should disable the
 * `post_call_audio` webhook subscription entirely rather than let
 * ElevenLabs keep sending something this route can only discard — see
 * PILOT_CONFIG.md's pre-launch checklist. Relatedly: this app never
 * configures Fastify's `bodyLimit` (default 1MB), so a real base64-encoded
 * MP3 delivery would likely hit a `413` during body parsing, before this
 * route's signature check or deliberate 200 ever runs — not fixed by
 * raising the limit (that would only let a large body through so it can
 * be parsed and discarded), but by not subscribing to this event at all
 * until it's actually handled.
 *
 * Still returning 200 (not a retry-triggering error) for an event this
 * route can only discard is deliberate, not an oversight: this isn't a
 * transient failure a retry could ever fix, so a non-2xx would only cost
 * ElevenLabs wasted redelivery attempts against a checklist item humans
 * are expected to close (disabling the subscription) rather than
 * something this route could ever recover from on its own. Verifying at
 * startup that the subscription is actually disabled would need a live
 * call to ElevenLabs' API — a real integration this project doesn't have
 * yet (no agent is connected at all) and, per CLAUDE.md's rule on
 * build-vs-buy/architecture decisions, isn't something to add silently
 * once one exists either.
 *
 * `call_initiation_failure` — unlike `post_call_audio`, it carries no
 * audio, transcript, or caller PII: just an operational diagnostic ("this
 * call failed to reach the agent"), not call content. Dropping it
 * silently would mean failed call attempts — a missed buyer or seller —
 * vanish from operational records entirely, which is a real business
 * cost, not just an engineering nicety. It gets its own minimal recording
 * path through the same record_webhook_event/webhook_events pipeline as
 * `post_call_transcription` (no version_id/environment check — it never
 * carried those fields), storing ONLY an explicit allowlist of
 * `agent_id`/`conversation_id`/`failure_reason` (§5a). §5a also mentions
 * "Twilio/SIP metadata" on this event, but names no actual fields or
 * shape for it — after the `post_call_audio` saga, this project does not
 * store a field it hasn't actually seen the shape of, so that metadata is
 * intentionally dropped (not guessed at) until a real payload confirms
 * what it contains.
 *
 * Two things about even this event type's confirmed-enough field NAMES
 * are still not fully nailed down, both addressed below rather than
 * repeating the `post_call_audio` mistake a second time:
 *   - §5a's bullets for `post_call_audio`/`call_initiation_failure` are
 *     terser than `post_call_transcription`'s and never actually restate
 *     that their fields live under `data` the same way —
 *     extractFallbackField checks `data.<field>` first, then falls back to
 *     the payload's top level for `agent_id`/`conversation_id`/
 *     `failure_reason`, so a real delivery is recognized whichever of the
 *     two candidate envelopes ElevenLabs actually uses, rather than
 *     rejected (or worse, silently parsed with nulls) on a wrong guess.
 *     This fallback is intentionally NOT applied to
 *     `post_call_transcription` (extractStrictDataField, `data.<field>`
 *     only, no exceptions) — its envelope IS confirmed by §5a, and it's
 *     the one event type that reaches the version/environment approval
 *     gate below; loosening its parsing to match the other two would
 *     accept a malformed payload's top-level field as if it were the
 *     contractually authoritative deployment identifier.
 *   - If BOTH `data.<field>` and the top-level field are present and
 *     DISAGREE (for `post_call_audio`/`call_initiation_failure`'s
 *     fallback-tolerant fields), that is not resolved by silently
 *     preferring one — `agent_id` feeds tenant resolution directly, so a
 *     payload making two different claims about which agent it's for
 *     fails closed (400), the same as `failure_reason` and
 *     `conversation_id`. Equal values in both locations are redundant,
 *     not conflicting, and are accepted normally.
 *   - `failure_reason` is required, not merely recorded-if-present: it's
 *     the entire operational point of this event type, and a row recorded
 *     with it `null` would be marked `processed` permanently (see step 5),
 *     capturing nothing useful while looking exactly like a successfully
 *     diagnosed failure. Missing it is rejected (400) the same way a
 *     missing `agent_id`/`conversation_id` already is.
 *
 * `post_call_transcription` — the one this design depends on; the only
 * event type whose payload shape has actually been exercised end-to-end
 * in this project. Full pipeline: version/environment approval check,
 * durable idempotent recording, calls/callers/leads/notifications write
 * (src/lib/postCallProcessing.ts), mark-processed.
 *
 * Per-request flow, in order — each step can only run if the previous one
 * passed:
 *   1. Verify the ElevenLabs-Signature HMAC (src/lib/elevenlabsWebhookAuth.ts).
 *      A valid signature proves ElevenLabs sent this request. Nothing
 *      more. Applies to every event type, including `post_call_audio` —
 *      an unsigned or forged request is rejected regardless of what it
 *      claims to be.
 *   2. Resolve business_id from `data.agent_id` against businesses.agent_id
 *      — reject if no business recognizes this agent (404), rather than
 *      guessing or defaulting to any business. Also applies to every
 *      event type.
 *   3. `post_call_audio` stops here: log the resolved business_id, event
 *      type, and conversation_id, and return 200. Nothing is written to
 *      webhook_events — see the note above.
 *   4. For `post_call_transcription` only: validate `data.version_id`/
 *      `data.environment` against that business's
 *      approved_agent_version_id/approved_agent_environment — a valid
 *      signature proves ElevenLabs sent it, not that it's the agent
 *      config version/environment this project has approved. Unset
 *      approval values fail closed (nothing is approved until an
 *      operator explicitly sets one) — see
 *      20260805192000_businesses_approved_agent_version.sql and
 *      20260805194000_webhook_environment_and_claim_lease.sql.
 *      `call_initiation_failure` skips this step — it never carried
 *      either field, and is authenticated by signature + recognized
 *      agent_id alone, same as it always was before the `post_call_audio`
 *      scope reduction briefly (and incorrectly) lumped it in too.
 *   5. Atomically record the event (src/lib/supabase.ts's
 *      record_webhook_event RPC — see that migration's comment for why a
 *      uniqueness conflict on retried delivery must NOT always mean
 *      "already processed, skip"). `call_initiation_failure` records only
 *      its allowlisted fields (see above), not the raw payload verbatim.
 *   5a. Downstream structured write (record_post_call_result RPC, both
 *       via src/lib/postCallProcessing.ts). `post_call_transcription`:
 *       extract and validate Data Collection/Success Evaluation results
 *       (src/lib/postCallExtraction.ts) and atomically write calls/
 *       callers/leads/notifications — see that file's own header comment
 *       for the full extraction/validation/fail-safe design.
 *       `call_initiation_failure`: record a minimal calls row
 *       (call_outcome "error") plus notification rows
 *       (processCallInitiationFailure), so a failed call attempt is
 *       visible to the business — webhook_events alone is deliberately
 *       unreadable to authenticated business users (auth_rls_policies).
 *   6. Log the outcome (resolved business_id, event type, conversation_id
 *      — never the full raw payload, which carries the transcript and
 *      caller PII), mark the event `processed` (releasing its processing
 *      claim) ONLY if step 5a succeeded (or was skipped), and return 200 —
 *      but only once that update is verified to have actually affected the
 *      claimed row. Supabase does not surface a zero-row UPDATE as an
 *      error, so a lost claim (this request's lease lapsed and another
 *      request reclaimed the row before the UPDATE ran) would look
 *      identical to success unless the affected row is explicitly selected
 *      back and counted. If step 5a failed, the row is marked `failed`
 *      instead (same fencing-token guard) and this route returns 5xx; if
 *      the `processed`/`failed` UPDATE itself wasn't affected — error or
 *      zero rows — this route also returns 5xx, so the sender has a reason
 *      to redeliver either way; there is no internal worker that otherwise
 *      revisits an abandoned `received` row (see the paragraph below on
 *      that standing gap). Steps 5–6 are shared by `post_call_transcription`
 *      and `call_initiation_failure`, including step 5a (each with its own
 *      processor — see 5a above).
 *
 * Step 6's `processed`/`failed` branch is what ARCHITECTURE.md's Phase 7
 * atomicity requirement (calls/leads/notifications must all succeed or fail
 * together with the webhook_events write) actually resolves to in this
 * codebase: record_post_call_result (step 5a) is its own single-transaction
 * atomic write across calls/callers/leads/notifications, and is fully
 * idempotent (ON CONFLICT DO NOTHING/DO UPDATE against stable keys — see
 * its migration's comment) — so a crash between step 5a succeeding and this
 * step's UPDATE leaves the row `received` with an expired claim, and a
 * redelivery safely reclaims and reprocesses it with zero duplicate rows,
 * rather than needing webhook_events' own status folded into the same
 * transaction as record_post_call_result.
 *
 * "Return fast (2xx) and process heavier work asynchronously" — still not
 * applicable: step 5a's extraction/validation is synchronous, in-process
 * work over an already-delivered payload (no further network calls beyond
 * the one atomic Supabase RPC), not a slow background job. Deferred/async
 * processing would become relevant for genuinely slow downstream work (e.g.
 * the SMS/email sending worker that drains the `notifications` outbox
 * this route populates — scripts/send-notifications.ts, which exists but
 * cannot send until a real provider is decided and configured; see
 * src/lib/notificationProviders.ts and ARCHITECTURE.md §7).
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
 * step 6 above) closes the gap for the common case — a sender that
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
import type {
  processPostCallTranscription as ProcessPostCallTranscriptionFn,
  processCallInitiationFailure as ProcessCallInitiationFailureFn,
} from "../lib/postCallProcessing";
import { evaluateDeploymentApproval } from "../lib/approvalGate";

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
// untouched into raw_payload without being parsed here — except
// call_initiation_failure, whose raw_payload IS an explicit allowlist;
// see buildCallInitiationFailureAllowlist below.
type ParsedWebhookPayload = {
  type: KnownEventType;
  agentId: string;
  conversationId: string;
  versionId: string | null;
  environment: string | null;
  failureReason: string | null;
  // data.metadata.start_time_unix_secs on post_call_transcription (null
  // when absent/non-numeric); feeds the previous-version grace in the gate.
  startTimeUnixSecs: number | null;
};

// Strict: post_call_transcription only. ARCHITECTURE.md §5a explicitly
// confirms this event's fields live under `data` ("top-level `type`,
// `data`, `event_timestamp`. `data` includes: ...") — the one event type
// whose envelope genuinely isn't ambiguous. No top-level fallback here: a
// payload missing data.<field> is malformed for this event type, not
// tolerantly reinterpreted from wherever else a same-named key happens to
// appear. This is the ONE event type that reaches the version/environment
// approval check (the actual multi-tenant deployment gate) and gets
// durably recorded — it must not be the one where parsing gets loose.
function extractStrictDataField(dataRecord: Record<string, unknown> | null, field: string): string | null {
  const value = dataRecord?.[field];
  // Trimmed, matching reconciliation's strictStringField — the two
  // ingestion paths must never disagree about the same identity value.
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

type FallbackFieldResult = { value: string | null } | { conflict: true };

// Fallback-tolerant: post_call_audio / call_initiation_failure only.
// ARCHITECTURE.md §5a's bullets for these two event types are terser than
// post_call_transcription's and never actually confirm their fields live
// under `data` the same way — checked there first (the likely location —
// ElevenLabs' one confirmed event uses it, and a consistent envelope
// across event types is the reasonable default), falling back to the
// payload's top level if not found there. A real delivery is recognized
// whichever of the two candidate shapes ElevenLabs actually uses, instead
// of being rejected on an unconfirmed guess.
//
// If BOTH locations are present and DISAGREE, this is not a "pick one and
// move on" situation: agent_id feeds tenant resolution directly, and a
// payload making two different claims about which agent (or conversation,
// or failure reason) it's for must fail closed, not silently trust
// whichever location happens to be checked first. Equal values in both
// locations are redundant, not conflicting, and return that value
// normally.
function extractFallbackField(
  dataRecord: Record<string, unknown> | null,
  topLevelRecord: Record<string, unknown>,
  field: string
): FallbackFieldResult {
  const fromDataRaw = dataRecord?.[field];
  const fromData = typeof fromDataRaw === "string" && fromDataRaw.trim() !== "" ? fromDataRaw : null;
  const fromTopRaw = topLevelRecord[field];
  const fromTop = typeof fromTopRaw === "string" && fromTopRaw.trim() !== "" ? fromTopRaw : null;

  if (fromData !== null && fromTop !== null) {
    return fromData === fromTop ? { value: fromData } : { conflict: true };
  }
  return { value: fromData ?? fromTop };
}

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
  const type = record.type;

  const data = record.data;
  const dataRecord = typeof data === "object" && data !== null ? (data as Record<string, unknown>) : null;

  let agentId: string | null;
  let conversationId: string | null;
  let versionId: string | null = null;
  let environment: string | null = null;
  let failureReason: string | null = null;
  let startTimeUnixSecs: number | null = null;

  if (type === "post_call_transcription") {
    agentId = extractStrictDataField(dataRecord, "agent_id");
    conversationId = extractStrictDataField(dataRecord, "conversation_id");
    // version_id/environment are the deployment-approval fields checked
    // against approved_agent_version_id/approved_agent_environment — same
    // strict, data-only extraction, no fallback.
    versionId = extractStrictDataField(dataRecord, "version_id");
    const environmentRaw = extractStrictDataField(dataRecord, "environment");
    environment = environmentRaw !== null ? environmentRaw.trim() : null;
    // The conversation's start (data.metadata.start_time_unix_secs) —
    // the gate uses it to accept the PREVIOUS approved version for a
    // call that was already in progress when a new version was armed
    // (src/lib/approvalGate.ts). Missing/non-numeric => exact match only.
    const metadata = dataRecord?.metadata;
    const rawStart = typeof metadata === "object" && metadata !== null ? (metadata as Record<string, unknown>).start_time_unix_secs : undefined;
    startTimeUnixSecs = typeof rawStart === "number" && Number.isFinite(rawStart) && rawStart > 0 ? rawStart : null;
  } else {
    const agentIdResult = extractFallbackField(dataRecord, record, "agent_id");
    if ("conflict" in agentIdResult) {
      return { error: "conflicting agent_id values between data.agent_id and top-level agent_id" };
    }
    agentId = agentIdResult.value;

    const conversationIdResult = extractFallbackField(dataRecord, record, "conversation_id");
    if ("conflict" in conversationIdResult) {
      return {
        error: "conflicting conversation_id values between data.conversation_id and top-level conversation_id",
      };
    }
    conversationId = conversationIdResult.value;

    // failure_reason is only documented as present on call_initiation_failure
    // (§5a) — extracted here for both non-transcription types the same
    // "optional, caller decides relevance" way; the call_initiation_failure
    // branch in the route handler treats it as required.
    const failureReasonResult = extractFallbackField(dataRecord, record, "failure_reason");
    if ("conflict" in failureReasonResult) {
      return {
        error: "conflicting failure_reason values between data.failure_reason and top-level failure_reason",
      };
    }
    failureReason = failureReasonResult.value;
  }

  if (agentId === null) {
    return { error: 'missing or blank "agent_id"' };
  }
  if (conversationId === null) {
    return { error: 'missing or blank "conversation_id"' };
  }

  return { type, agentId, conversationId, versionId, environment, failureReason, startTimeUnixSecs };
}

// call_initiation_failure only. ARCHITECTURE.md §5a documents this
// event's payload as agent_id, conversation_id, failure_reason, and
// "Twilio/SIP metadata" — the first three are named concretely enough to
// store with confidence; "Twilio/SIP metadata" is not (no field names or
// shape given anywhere). After the post_call_audio quarantine saga (see
// this file's header comment), this project does not store a field it
// hasn't actually seen the real shape of — only the three named fields
// are recorded here; whatever the real "SIP metadata" turns out to
// contain is intentionally dropped, not guessed at, until a real payload
// confirms it.
function buildCallInitiationFailureAllowlist(parsed: ParsedWebhookPayload): object {
  return {
    type: parsed.type,
    data: {
      agent_id: parsed.agentId,
      conversation_id: parsed.conversationId,
      failure_reason: parsed.failureReason,
    },
  };
}

// Test-injection seam: the handler's dependencies normally load via
// dynamic require() (deferred so a missing credential fails one route,
// not the process — see the handler comment), but dynamic require()
// resolves against Node's real module registry, which test-runner module
// mocks never reach. Tests pass real doubles here instead; production
// registers the plugin with no opts and takes the require() path.
export type WebhookRouteDeps = {
  verifyElevenLabsSignature: typeof VerifyElevenLabsSignatureFn;
  // Per-business approved-config verifier (multi-tenant gate,
  // 20260825100000). Optional in deps for tests; when absent the real
  // signature verification runs.
  verifyBusinessApproval?: (business: Record<string, unknown>) => { ok: true } | { ok: false; reason: string };
  elevenLabsWebhookSecret: string;
  supabase: typeof SupabaseClientInstance;
  processPostCallTranscription: typeof ProcessPostCallTranscriptionFn;
  processCallInitiationFailure: typeof ProcessCallInitiationFailureFn;
};

export async function webhookRoutes(
  app: FastifyInstance,
  opts: { deps?: WebhookRouteDeps } = {}
): Promise<void> {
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
    let processPostCallTranscription: typeof ProcessPostCallTranscriptionFn;
    let processCallInitiationFailure: typeof ProcessCallInitiationFailureFn;
    try {
      if (opts.deps) {
        ({
          verifyElevenLabsSignature,
          elevenLabsWebhookSecret,
          supabase,
          processPostCallTranscription,
          processCallInitiationFailure,
        } = opts.deps);
      } else {
        ({
          verifyElevenLabsSignature,
          elevenLabsWebhookSecret,
          // eslint-disable-next-line @typescript-eslint/no-require-imports
        } = require("../lib/elevenlabsWebhookAuth"));
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        ({ supabase } = require("../lib/supabase"));
        // Pulls in config.ts (eager env validation) transitively — same
        // reasoning as the two requires above, deferred until a request
        // actually arrives.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        ({ processPostCallTranscription, processCallInitiationFailure } = require("../lib/postCallProcessing"));
      }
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
      .select(
        "business_id, agent_id, phone_number, approved_agent_version_id, approved_agent_environment, greeting, store_transcripts, store_recordings, store_summaries, data_retention_days, identifies_as_automated_assistant, required_automated_disclosure_phrase, calls_recorded, recording_legal_review_confirmed, notification_channels, notification_recipient_phone, notification_recipient_email, approved_config_signature, team_lead_name, frontdoor_number, previous_approved_agent_version_id, approved_agent_version_armed_at"
      )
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

    // Multi-tenant gate (20260825100000): the business's signed approved
    // config must verify before ANY event for it is processed. An
    // unsigned/tampered business fail-closes ALONE with 503 so the
    // provider retries after re-approval — no other tenant is affected.
    {
      let verdict: { ok: true } | { ok: false; reason: string };
      if (opts.deps?.verifyBusinessApproval !== undefined) {
        verdict = opts.deps.verifyBusinessApproval(business as Record<string, unknown>);
      } else {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { verifyBusinessSignature, getApprovedConfigHmacKey } = require("../lib/approvedConfigSignature");
        verdict = verifyBusinessSignature(business, getApprovedConfigHmacKey());
      }
      if (!verdict.ok) {
        log.error(
          { businessId: business.business_id, reason: verdict.reason },
          "rejected webhook: business approved-config signature did not verify — approval suspended until approve:business is re-run"
        );
        return reply.code(503).send({ error: "business approval suspended — retry later" });
      }
    }

    if (parsed.type === "post_call_audio") {
      // Deliberate scope reduction — see this file's header comment.
      // Never recorded: nothing is written to webhook_events until a real
      // ElevenLabs payload has been captured to confirm its actual field
      // shape.
      log.info(
        {
          businessId: business.business_id,
          eventType: parsed.type,
          conversationId: parsed.conversationId,
        },
        "post_call_audio acknowledged but not processed — deliberate scope reduction, see this file's header comment"
      );
      return reply.code(200).send({ received: true, processed: false });
    }

    // post_call_transcription and call_initiation_failure share the rest
    // of this pipeline (record → duplicate check → mark processed).
    let payloadToRecord: object = request.body as object;

    if (parsed.type === "post_call_transcription") {
      // ARCHITECTURE.md §5a documents version_id/environment only on the
      // transcription payload.
      // Shared with the reconciliation replay (src/lib/approvalGate.ts):
      // exact version match, OR the previous approved version for a
      // conversation that started before the current one was armed.
      const approval = evaluateDeploymentApproval(business, {
        versionId: parsed.versionId,
        environment: parsed.environment,
        startTimeUnixSecs: parsed.startTimeUnixSecs,
      });
      if (!approval.ok) {
        log.warn(
          {
            businessId: business.business_id,
            agentId: parsed.agentId,
            reason: approval.reason,
            approvedVersionConfigured: business.approved_agent_version_id !== null,
            approvedEnvironmentConfigured: business.approved_agent_environment !== null,
          },
          "rejected webhook: agent deployment not approved for this business"
        );
        return reply.code(403).send({ error: "agent deployment not approved" });
      }
      if (approval.via === "previous") {
        log.info({ businessId: business.business_id, conversationId: parsed.conversationId }, "webhook accepted under the previous approved version: the call started before the current version was armed");
      }
    } else {
      // call_initiation_failure: no version/environment to check (never
      // carried either field) — authenticated by signature + recognized
      // agent_id alone, same as always.
      //
      // failure_reason is required, not merely recorded-if-present: it is
      // the entire operational point of this event type (§5a lists it as
      // a core field, not an optional extra) and the only piece of the
      // allowlist that actually says WHY a call failed. Recording a row
      // with failure_reason: null would mark the event `processed`
      // permanently (record_webhook_event never reclaims an already-
      // `processed` row), capturing nothing useful while looking exactly
      // like a successfully diagnosed failure. Rejecting instead keeps
      // the door open for a corrected/retried delivery to actually
      // succeed, the same way a missing agent_id/conversation_id already
      // fails malformed-payload validation above.
      if (parsed.failureReason === null) {
        log.warn(
          {
            businessId: business.business_id,
            conversationId: parsed.conversationId,
          },
          "rejected webhook: call_initiation_failure has no failure_reason (checked data.failure_reason and top-level failure_reason)"
        );
        return reply.code(400).send({ error: "missing failure_reason" });
      }

      // Only the allowlisted fields are recorded, not the raw payload
      // verbatim — see buildCallInitiationFailureAllowlist's comment.
      payloadToRecord = buildCallInitiationFailureAllowlist(parsed);
    }

    const claimant = randomUUID();
    const { data: recorded, error: recordError } = await supabase.rpc("record_webhook_event", {
      p_business_id: business.business_id,
      p_event_type: parsed.type,
      p_conversation_id: parsed.conversationId,
      p_raw_payload: payloadToRecord,
      p_claimant: claimant,
      p_received_lease_seconds: 300,
    });

    if (recordError) {
      log.error({ err: recordError.message }, "webhook record_webhook_event RPC failed");
      return reply.code(500).send({ error: "internal error" });
    }

    if (!recorded || recorded.length === 0) {
      // An empty result means EITHER already processed OR another
      // processor holds an active claim. These must not get the same
      // response (audit #6): acknowledging an actively-claimed event with
      // 200 tells the provider to stop retrying — if the claimant then
      // crashes, the lease expires but nothing ever re-delivers, and
      // call_initiation_failure events (unlike transcriptions) have no
      // reconciliation backstop, so they'd stay unprocessed forever.
      // Only a confirmed-processed event gets a 200; anything else
      // (claimed, or the status read itself failing) gets 503 so the
      // provider retries — a later retry lands after the lease expired
      // and reclaims, or finds it processed and stops.
      const { data: existingEvent, error: existingEventError } = await supabase
        .from("webhook_events")
        .select("processing_status")
        .eq("business_id", business.business_id)
        .eq("elevenlabs_conversation_id", parsed.conversationId)
        .eq("event_type", parsed.type)
        .maybeSingle();
      if (!existingEventError && existingEvent?.processing_status === "processed") {
        log.info(
          {
            businessId: business.business_id,
            eventType: parsed.type,
            conversationId: parsed.conversationId,
          },
          "webhook event is already processed — duplicate delivery, skipping"
        );
        return reply.code(200).send({ received: true, duplicate: true });
      }
      log.info(
        {
          businessId: business.business_id,
          eventType: parsed.type,
          conversationId: parsed.conversationId,
          statusReadFailed: Boolean(existingEventError),
        },
        "webhook event has an active processing claim (or its status could not be read) — asking the provider to retry"
      );
      return reply.code(503).send({ error: "event is being processed — retry later" });
    }

    log.info(
      {
        businessId: business.business_id,
        eventType: parsed.type,
        conversationId: parsed.conversationId,
        webhookEventId: recorded[0].webhook_event_id,
      },
      "webhook event received and recorded"
    );

    // Downstream structured write (record_post_call_result) before this
    // event is allowed to be marked processed — per this file's header
    // comment, "processed only once downstream writes actually succeed;
    // failed otherwise." post_call_transcription gets the full
    // extraction pipeline; call_initiation_failure gets a minimal error
    // calls row plus notifications (processCallInitiationFailure) so a
    // failed call attempt is visible to the business, not just recorded
    // in webhook_events (which authenticated business users deliberately
    // cannot read).
    let downstreamWriteFailureReason: string | null = null;
    if (parsed.type === "post_call_transcription") {
      const result = await processPostCallTranscription({
        supabase,
        business,
        conversationId: parsed.conversationId,
        rawBody: request.body,
        log,
      });
      if (!result.ok) {
        downstreamWriteFailureReason = result.reason;
      } else {
        log.info(
          {
            businessId: business.business_id,
            conversationId: parsed.conversationId,
            callId: result.callId,
            alreadyExisted: result.alreadyExisted,
          },
          "post_call_transcription: calls/callers/leads/notifications recorded"
        );
      }
    } else if (parsed.type === "call_initiation_failure") {
      const result = await processCallInitiationFailure({
        supabase,
        business,
        conversationId: parsed.conversationId,
        // Re-narrowed rather than asserted: the null case already
        // returned 400 above, but that check sits in a different block —
        // TypeScript doesn't carry the narrowing here, and a defensive
        // fallback string beats a non-null assertion if the two blocks
        // ever drift apart.
        failureReason: parsed.failureReason ?? "unknown (failure_reason missing)",
        log,
      });
      if (!result.ok) {
        downstreamWriteFailureReason = result.reason;
      } else {
        log.info(
          {
            businessId: business.business_id,
            conversationId: parsed.conversationId,
            callId: result.callId,
            alreadyExisted: result.alreadyExisted,
          },
          "call_initiation_failure: error calls row and notifications recorded"
        );
      }
    }

    if (downstreamWriteFailureReason !== null) {
      // Mirrors the fencing-token pattern below: only this request's own
      // still-valid claim may transition the row, and only to 'failed' —
      // never 'processed' when the downstream write it was supposed to
      // gate did not actually succeed. A non-2xx response (below) gives
      // ElevenLabs a reason to redeliver, which will reclaim this same
      // 'failed' row and try the whole pipeline again — safely, since
      // record_post_call_result is idempotent (see its migration's
      // comment).
      const { error: markFailedError } = await supabase
        .from("webhook_events")
        .update({ processing_status: "failed", processing_claimed_at: null, processing_claimed_by: null })
        .eq("webhook_event_id", recorded[0].webhook_event_id)
        .eq("processing_claimed_by", claimant);
      log.error(
        {
          err: downstreamWriteFailureReason,
          markFailedErr: markFailedError?.message,
          webhookEventId: recorded[0].webhook_event_id,
        },
        "failed to record downstream calls/callers/leads/notifications for this event"
      );
      return reply.code(500).send({ error: "internal error" });
    }

    // Logging (and the downstream write above, for both processed event
    // types) is the entire unit of work today, and it cannot itself fail
    // without already having returned above — so it's always safe to mark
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

    return reply.code(200).send({ received: true, duplicate: false });
  });
}
