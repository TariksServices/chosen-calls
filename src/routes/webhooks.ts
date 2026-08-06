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
 *      fails closed. The other two event contracts do not carry these
 *      fields, so they are authenticated by signature + recognized agent_id.
 *   4. Atomically record the event (src/lib/supabase.ts's
 *      record_webhook_event RPC — see that migration's comment for why a
 *      uniqueness conflict on retried delivery must NOT always mean
 *      "already processed, skip").
 *   5. Log the outcome (resolved business_id, event type, conversation_id
 *      — never the full raw payload, which carries the transcript and
 *      caller PII) and return 200.
 *
 * Deliberately stops at step 5 for now — no calls/leads/notifications
 * writes yet. Per this phase's explicit scope: log the received payload
 * (including resolved business_id) and return success; real downstream
 * processing is later work. The one piece of ARCHITECTURE.md's Phase 7
 * atomicity requirement (calls/leads/notifications must all succeed or
 * fail together with the webhook_events write) that's actually relevant
 * yet is record_webhook_event's own atomicity — there's nothing else to
 * wrap in the same transaction until that processing exists.
 *
 * "Return fast (2xx) and process heavier work asynchronously" — not yet
 * applicable: everything this route currently does (one signature check,
 * one indexed lookup, one atomic upsert) is already fast. Deferred/async
 * processing becomes relevant once real downstream work (transcript
 * parsing, notification composition) exists to defer.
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

    const claimant = randomUUID();
    const { data: recorded, error: recordError } = await supabase.rpc("record_webhook_event", {
      p_business_id: business.business_id,
      p_event_type: parsed.type,
      p_conversation_id: parsed.conversationId,
      p_raw_payload: request.body as object,
      p_claimant: claimant,
      p_received_lease_seconds: 300,
    });

    if (recordError) {
      log.error({ err: recordError.message }, "webhook record_webhook_event RPC failed");
      return reply.code(500).send({ error: "internal error" });
    }

    if (!recorded || recorded.length === 0) {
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
    return reply.code(200).send({ received: true, duplicate: false });
  });
}
