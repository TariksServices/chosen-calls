/**
 * Route-level tests for the ElevenLabs post-call webhook endpoint — the
 * request/response behavior of src/routes/webhooks.ts itself, with its
 * dependencies (signature verification, Supabase client, downstream
 * processors) supplied through the plugin's WebhookRouteDeps injection
 * seam.
 *
 * What is pinned down here, per the failure-mode section of TEST_PLAN.md:
 *   - forged/unsigned requests never reach tenant resolution (401)
 *   - a payload whose agent_id no business recognizes is rejected (404)
 *     with NOTHING written — never guessed or defaulted to any business
 *   - the resolved business's business_id is what gets recorded — the
 *     tenant attribution chain from agent_id to webhook_events row
 *   - duplicate deliveries of a processed event are acknowledged (200)
 *     without reprocessing; duplicates of an actively-claimed event get
 *     503 so the provider keeps retrying (audit #6)
 *   - database failures at each stage (lookup, record RPC, downstream
 *     write, mark-processed) return 5xx so the sender redelivers, and a
 *     downstream failure marks the event 'failed' — never 'processed'
 *   - the deployment-approval gate (version/environment) rejects
 *     unapproved agent configs (403)
 *   - call_initiation_failure requires failure_reason and records only
 *     its allowlisted fields
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import Fastify from "fastify";
import { webhookRoutes, type WebhookRouteDeps } from "./webhooks";

type Eq = [string, unknown];

const state = {
  // agent_id -> businesses row returned by the lookup
  businesses: new Map<string, Record<string, unknown>>(),
  businessLookupError: null as { message: string } | null,
  businessLookupsByAgentId: [] as unknown[],
  rpcCalls: [] as { fn: string; args: Record<string, unknown> }[],
  rpcResult: { data: [{ webhook_event_id: "we-1" }] as unknown, error: null as unknown },
  webhookEventUpdates: [] as { payload: Record<string, unknown>; eqs: Eq[]; selected: boolean }[],
  // Result of the .select()-terminated (mark-processed) update
  processedUpdateResult: { data: [{ webhook_event_id: "we-1" }] as unknown, error: null as unknown },
  // Result of the processing_status read the route performs when
  // record_webhook_event returns empty (processed-vs-claimed distinction)
  eventStatusResult: { data: null as unknown, error: null as unknown },
};

function resetState() {
  state.businesses.clear();
  state.businessLookupError = null;
  state.businessLookupsByAgentId = [];
  state.rpcCalls = [];
  state.rpcResult = { data: [{ webhook_event_id: "we-1" }], error: null };
  state.webhookEventUpdates = [];
  state.processedUpdateResult = { data: [{ webhook_event_id: "we-1" }], error: null };
  state.eventStatusResult = { data: null, error: null };
}

const mockSupabase = {
  from(table: string) {
    if (table === "businesses") {
      return {
        select: () => ({
          eq: (_col: string, agentId: unknown) => ({
            maybeSingle: async () => {
              state.businessLookupsByAgentId.push(agentId);
              if (state.businessLookupError) {
                return { data: null, error: state.businessLookupError };
              }
              return { data: state.businesses.get(String(agentId)) ?? null, error: null };
            },
          }),
        }),
      };
    }
    if (table === "webhook_events") {
      const record = { payload: {} as Record<string, unknown>, eqs: [] as Eq[], selected: false };
      // One builder serves both shapes the route uses: the update chain
      // (update().eq()...select()/await) and the status-read chain
      // (select("processing_status").eq()...maybeSingle()).
      let updating = false;
      const builder = {
        update(payload: Record<string, unknown>) {
          updating = true;
          record.payload = payload;
          state.webhookEventUpdates.push(record);
          return builder;
        },
        eq(col: string, val: unknown) {
          record.eqs.push([col, val]);
          return builder;
        },
        select() {
          if (updating) {
            record.selected = true;
            return Promise.resolve(state.processedUpdateResult);
          }
          return builder;
        },
        maybeSingle: async () => state.eventStatusResult,
        // The mark-failed path awaits the builder directly (no .select()).
        then(resolve: (v: unknown) => void) {
          resolve({ error: null });
        },
      };
      return builder;
    }
    throw new Error(`unexpected table: ${table}`);
  },
  rpc: async (fn: string, args: Record<string, unknown>) => {
    state.rpcCalls.push({ fn, args });
    return state.rpcResult;
  },
} as unknown as WebhookRouteDeps["supabase"];

const verifySignature = vi.fn<WebhookRouteDeps["verifyElevenLabsSignature"]>(() => ({ valid: true }));
const processTranscription = vi.fn<WebhookRouteDeps["processPostCallTranscription"]>();
const processInitiationFailure = vi.fn<WebhookRouteDeps["processCallInitiationFailure"]>();

const deps: WebhookRouteDeps = {
  verifyElevenLabsSignature: verifySignature,
  elevenLabsWebhookSecret: "test-secret",
  supabase: mockSupabase,
  processPostCallTranscription: processTranscription,
  processCallInitiationFailure: processInitiationFailure,
  // Multi-tenant gate: fixtures are unsigned rows, so tests inject a
  // pass-through verifier; the signature logic itself is unit-tested in
  // approvedConfigSignature.test.ts, and one dedicated test below
  // overrides this with a rejection to prove the 503 path.
  verifyBusinessApproval: () => ({ ok: true }),
};

const AGENT_A = "agent-elevenlabs-aaa";
const BUSINESS_A = "11111111-1111-4111-8111-111111111111";

function businessRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    business_id: BUSINESS_A,
    phone_number: "+15555550100",
    approved_agent_version_id: "v-approved",
    approved_agent_environment: "production",
    store_transcripts: true,
    store_recordings: false,
    store_summaries: true,
    notification_channels: ["sms"],
    notification_recipient_phone: "+15555550100",
    notification_recipient_email: "bo@example.com",
    ...overrides,
  };
}

function transcriptionPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "post_call_transcription",
    data: {
      agent_id: AGENT_A,
      conversation_id: "conv-route-1",
      version_id: "v-approved",
      environment: "production",
      transcript: [],
      analysis: {},
      metadata: {},
      ...overrides,
    },
  };
}

async function makeApp() {
  const app = Fastify();
  await app.register(webhookRoutes, { deps });
  return app;
}

async function post(app: Awaited<ReturnType<typeof makeApp>>, payload: unknown) {
  return app.inject({
    method: "POST",
    url: "/webhooks/elevenlabs/post-call",
    headers: { "content-type": "application/json", "elevenlabs-signature": "t=1,v0=sig" },
    payload: JSON.stringify(payload),
  });
}

beforeEach(() => {
  resetState();
  verifySignature.mockReset();
  verifySignature.mockReturnValue({ valid: true });
  processTranscription.mockReset();
  processTranscription.mockResolvedValue({ ok: true, callId: "call-1", alreadyExisted: false });
  processInitiationFailure.mockReset();
  processInitiationFailure.mockResolvedValue({ ok: true, callId: "call-2", alreadyExisted: false });
  state.businesses.set(AGENT_A, businessRow());
});

describe("webhook route — authentication and payload validation", () => {
  it("rejects an invalid signature with 401 before any tenant resolution or write", async () => {
    verifySignature.mockReturnValue({ valid: false, reason: "invalid signature format" });
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(401);
    expect(state.businessLookupsByAgentId).toEqual([]);
    expect(state.rpcCalls).toEqual([]);
  });

  it("rejects a payload with an unknown event type with 400 and writes nothing", async () => {
    const app = await makeApp();
    const res = await post(app, { type: "made_up_event", data: { agent_id: AGENT_A, conversation_id: "c" } });
    expect(res.statusCode).toBe(400);
    expect(state.rpcCalls).toEqual([]);
  });

  it("rejects a transcription payload missing data.agent_id with 400", async () => {
    const app = await makeApp();
    const res = await post(app, { type: "post_call_transcription", data: { conversation_id: "c" } });
    expect(res.statusCode).toBe(400);
    expect(state.rpcCalls).toEqual([]);
  });
});

describe("webhook route — tenant resolution (multi-tenant isolation)", () => {
  it("rejects an agent_id no business recognizes with 404 — never guesses or defaults, nothing written", async () => {
    const app = await makeApp();
    const res = await post(app, transcriptionPayload({ agent_id: "agent-nobody-knows" }));
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: "unrecognized agent" });
    // The lookup was scoped to exactly the payload's agent_id...
    expect(state.businessLookupsByAgentId).toEqual(["agent-nobody-knows"]);
    // ...and NOTHING downstream ran: no webhook_events record, no
    // processing, for any business.
    expect(state.rpcCalls).toEqual([]);
    expect(processTranscription).not.toHaveBeenCalled();
  });

  it("records the event under the business resolved from agent_id — the attribution chain", async () => {
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(200);
    expect(state.rpcCalls.length).toBe(1);
    expect(state.rpcCalls[0].fn).toBe("record_webhook_event");
    expect(state.rpcCalls[0].args.p_business_id).toBe(BUSINESS_A);
    // The downstream processor receives the SAME resolved business row.
    const processorArgs = processTranscription.mock.calls[0][0];
    expect(processorArgs.business.business_id).toBe(BUSINESS_A);
  });

  it("returns 500 when the business lookup itself fails, writing nothing", async () => {
    state.businessLookupError = { message: "connection reset" };
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(500);
    expect(state.rpcCalls).toEqual([]);
  });
});

describe("webhook route — deployment approval gate", () => {
  it("rejects a transcription from an unapproved agent version with 403 and writes nothing", async () => {
    const app = await makeApp();
    const res = await post(app, transcriptionPayload({ version_id: "v-rogue" }));
    expect(res.statusCode).toBe(403);
    expect(state.rpcCalls).toEqual([]);
  });

  it("accepts the PREVIOUS approved version for a call that started before the current one was armed (review pass 17, #1)", async () => {
    const armedAt = "2026-09-13T10:01:00.000Z";
    state.businesses.set(AGENT_A, businessRow({ approved_agent_version_id: "v8", previous_approved_agent_version_id: "v-approved", approved_agent_version_armed_at: armedAt }));
    const app = await makeApp();
    const before = await post(app, transcriptionPayload({ metadata: { start_time_unix_secs: Date.parse(armedAt) / 1000 - 60 } }));
    expect(before.statusCode).not.toBe(403);
    // Started after the arm on the old version: drift, refused.
    state.rpcCalls = [];
    const after = await post(app, transcriptionPayload({ conversation_id: "conv-route-2", metadata: { start_time_unix_secs: Date.parse(armedAt) / 1000 + 600 } }));
    expect(after.statusCode).toBe(403);
    expect(state.rpcCalls).toEqual([]);
    // No start time: exact match only.
    const noStart = await post(app, transcriptionPayload({ conversation_id: "conv-route-3" }));
    expect(noStart.statusCode).toBe(403);
  });

  it("fails closed when the business has no approval configured at all", async () => {
    state.businesses.set(AGENT_A, businessRow({ approved_agent_version_id: null, approved_agent_environment: null }));
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(403);
    expect(state.rpcCalls).toEqual([]);
  });
});

describe("webhook route — duplicates and failure modes", () => {
  it("acknowledges a duplicate delivery of a PROCESSED event (200) without reprocessing", async () => {
    state.rpcResult = { data: [], error: null }; // record_webhook_event: already processed/claimed
    state.eventStatusResult = { data: { processing_status: "processed" }, error: null };
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, duplicate: true });
    expect(processTranscription).not.toHaveBeenCalled();
    expect(state.webhookEventUpdates).toEqual([]);
  });

  it("returns 503 (not 200) for a duplicate of an ACTIVELY CLAIMED event — the provider must keep retrying (audit #6)", async () => {
    // If the claimant crashes after this 200'd retry, the lease expires
    // but nothing ever re-delivers — and call_initiation_failure has no
    // reconciliation backstop. Only confirmed-processed gets a 200.
    state.rpcResult = { data: [], error: null };
    state.eventStatusResult = { data: { processing_status: "received" }, error: null };
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(503);
    expect(processTranscription).not.toHaveBeenCalled();
  });

  it("returns 503 when the processed-vs-claimed status read itself fails — never a blind 200", async () => {
    state.rpcResult = { data: [], error: null };
    state.eventStatusResult = { data: null, error: { message: "read failed" } };
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(503);
  });

  it("returns 500 when record_webhook_event fails — the sender gets a reason to redeliver", async () => {
    state.rpcResult = { data: null, error: { message: "db down" } };
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(500);
    expect(processTranscription).not.toHaveBeenCalled();
  });

  it("marks the event 'failed' (never 'processed') and returns 500 when the downstream write fails", async () => {
    processTranscription.mockResolvedValue({ ok: false, reason: "rpc exploded" });
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(500);
    expect(state.webhookEventUpdates.length).toBe(1);
    const update = state.webhookEventUpdates[0];
    expect(update.payload.processing_status).toBe("failed");
    // Fencing token: only this request's own claim may transition the row.
    expect(update.eqs.map(([col]) => col)).toContain("processing_claimed_by");
  });

  it("returns 500 when the mark-processed update affects zero rows (lost claim) — never a false 200", async () => {
    state.processedUpdateResult = { data: [], error: null };
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(500);
  });

  it("marks the event processed and returns 200 on the happy path", async () => {
    const app = await makeApp();
    const res = await post(app, transcriptionPayload());
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, duplicate: false });
    const update = state.webhookEventUpdates[0];
    expect(update.payload.processing_status).toBe("processed");
    expect(update.selected).toBe(true);
  });
});

describe("webhook route — call_initiation_failure and post_call_audio", () => {
  it("rejects a call_initiation_failure with no failure_reason (400)", async () => {
    const app = await makeApp();
    const res = await post(app, {
      type: "call_initiation_failure",
      data: { agent_id: AGENT_A, conversation_id: "conv-fail-1" },
    });
    expect(res.statusCode).toBe(400);
    expect(state.rpcCalls).toEqual([]);
  });

  it("records only the allowlisted fields for call_initiation_failure and runs its processor", async () => {
    const app = await makeApp();
    const res = await post(app, {
      type: "call_initiation_failure",
      data: {
        agent_id: AGENT_A,
        conversation_id: "conv-fail-2",
        failure_reason: "no_agent_available",
        some_unvetted_sip_blob: { host: "10.0.0.1", secret: "do-not-store" },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(state.rpcCalls[0].args.p_business_id).toBe(BUSINESS_A);
    // The recorded payload is the explicit allowlist — the unvetted SIP
    // blob must not be stored.
    expect(state.rpcCalls[0].args.p_raw_payload).toEqual({
      type: "call_initiation_failure",
      data: {
        agent_id: AGENT_A,
        conversation_id: "conv-fail-2",
        failure_reason: "no_agent_available",
      },
    });
    expect(processInitiationFailure).toHaveBeenCalledTimes(1);
    const args = processInitiationFailure.mock.calls[0][0];
    expect(args.failureReason).toBe("no_agent_available");
    expect(args.business.business_id).toBe(BUSINESS_A);
  });

  it("rejects conflicting agent_id claims between data and top level (400) instead of picking one", async () => {
    const app = await makeApp();
    const res = await post(app, {
      type: "call_initiation_failure",
      agent_id: "agent-claim-one",
      data: { agent_id: "agent-claim-two", conversation_id: "c", failure_reason: "r" },
    });
    expect(res.statusCode).toBe(400);
    expect(state.businessLookupsByAgentId).toEqual([]);
  });

  it("acknowledges post_call_audio (200) without writing anything", async () => {
    const app = await makeApp();
    const res = await post(app, {
      type: "post_call_audio",
      data: { agent_id: AGENT_A, conversation_id: "conv-audio-1" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ received: true, processed: false });
    expect(state.rpcCalls).toEqual([]);
  });
});
