/**
 * Multi-tenant isolation suite — the application-layer half of the
 * project's most safety-critical guarantee (CLAUDE.md hard rule 4): no
 * data from one client business may ever be visible to, attributed to, or
 * delivered on behalf of another.
 *
 * Approach: two fully-distinct businesses (A and B — different ids, agent
 * ids, phone lines, notification recipients, channels, and storage
 * preferences) pushed through every code path that touches business_id,
 * asserting at each seam that everything written or sent carries ONLY the
 * originating business's identity and configuration:
 *
 *   1. Webhook route: agent_id -> business resolution (the attribution
 *      root) — A's agent resolves A everywhere, B's resolves B, an
 *      unknown agent resolves NOTHING (404, no writes, no guessing).
 *   2. processPostCallTranscription: business_id on the RPC write,
 *      notification recipients/channels, storage preferences — all from
 *      the resolved business row alone, for identical input payloads.
 *   3. processCallInitiationFailure: same guarantees on the failure path.
 *   4. Notification sender: each outbox row is delivered to ITS OWN
 *      frozen recipient — rows from different businesses in one drain
 *      never cross.
 *
 * The database-layer half — RLS policies preventing authenticated
 * business users from reading each other's rows at all — cannot be
 * proven from unit tests (mocks bypass the database by construction).
 * That is scripts/verify-rls.ts (npm run verify:rls), which signs in as
 * real users against the live project; TEST_PLAN.md tracks its status
 * alongside this file's.
 */

import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import Fastify from "fastify";
import { processPostCallTranscription, processCallInitiationFailure, type ResolvedBusinessForPostCall } from "./postCallProcessing";
import { drainPendingNotifications } from "./notificationSender";
import { webhookRoutes, type WebhookRouteDeps } from "../routes/webhooks";
import type { Database, NotificationsRow } from "./supabase";
import type { SmsProvider } from "./notificationProviders";

// Two deliberately maximally-different businesses.
const BUSINESS_A: ResolvedBusinessForPostCall = {
  business_id: "aaaaaaaa-1111-4111-8111-111111111111",
  phone_number: "+15555550100",
  store_transcripts: true,
  store_recordings: false,
  store_summaries: true,
  notification_channels: ["sms", "email"],
  notification_recipient_phone: "+15555550111",
  notification_recipient_email: "owner-a@business-a.example.com",
};

const BUSINESS_B: ResolvedBusinessForPostCall = {
  business_id: "bbbbbbbb-2222-4222-8222-222222222222",
  phone_number: "+15555550200",
  store_transcripts: false,
  store_recordings: false,
  store_summaries: false,
  notification_channels: ["email"],
  notification_recipient_phone: "+15555550222",
  notification_recipient_email: "owner-b@business-b.example.com",
};

const AGENT_A = "agent-of-business-a";
const AGENT_B = "agent-of-business-b";

const noopLog = { warn: vi.fn(), info: vi.fn(), error: vi.fn() };

function makePayload(calledPhone: string): unknown {
  return {
    type: "post_call_transcription",
    data: {
      transcript: [{ role: "user", message: "I'd like to buy a home in Fairfax." }],
      analysis: {
        data_collection_results: {
          caller_category: { data_collection_id: "caller_category", rationale: "r", value: "buyer" },
          buyer_name: { data_collection_id: "buyer_name", rationale: "r", value: "Marcus Webb" },
          buyer_phone_number: { data_collection_id: "buyer_phone_number", rationale: "r", value: "703-555-2468" },
        },
        transcript_summary: "Buyer Marcus Webb looking in Fairfax.",
      },
      metadata: {
        start_time_unix_secs: 1754700000,
        call_duration_secs: 120,
        phone_call: { agent_number: calledPhone, external_number: "+15555550199", direction: "inbound" },
      },
    },
  };
}

function makeRpcMock() {
  const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-x", already_existed: false }], error: null });
  const supabase = { rpc } as unknown as SupabaseClient<Database>;
  return { rpc, supabase };
}

describe("tenant isolation — post-call processing writes", () => {
  it("attributes the identical payload to each business's own business_id, never the other's", async () => {
    for (const business of [BUSINESS_A, BUSINESS_B]) {
      const { rpc, supabase } = makeRpcMock();
      const result = await processPostCallTranscription({
        supabase,
        business,
        conversationId: "conv-iso-1",
        rawBody: makePayload(business.phone_number as string),
        log: noopLog,
      });
      expect(result.ok).toBe(true);
      const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
      expect(args.p_business_id).toBe(business.business_id);
      const other = business === BUSINESS_A ? BUSINESS_B : BUSINESS_A;
      expect(JSON.stringify(args)).not.toContain(other.business_id);
    }
  });

  it("sends notifications only on the business's own channels, to the business's own recipients", async () => {
    const { rpc: rpcA, supabase: supabaseA } = makeRpcMock();
    await processPostCallTranscription({
      supabase: supabaseA,
      business: BUSINESS_A,
      conversationId: "conv-iso-2a",
      rawBody: makePayload(BUSINESS_A.phone_number as string),
      log: noopLog,
    });
    const [, argsA] = rpcA.mock.calls[0] as [string, Record<string, unknown>];
    const notificationsA = argsA.p_notifications as { type: string; recipient: string }[];
    expect(notificationsA.map(({ type, recipient }) => ({ type, recipient }))).toEqual([
      { type: "sms", recipient: BUSINESS_A.notification_recipient_phone },
      { type: "email", recipient: BUSINESS_A.notification_recipient_email },
    ]);

    const { rpc: rpcB, supabase: supabaseB } = makeRpcMock();
    await processPostCallTranscription({
      supabase: supabaseB,
      business: BUSINESS_B,
      conversationId: "conv-iso-2b",
      rawBody: makePayload(BUSINESS_B.phone_number as string),
      log: noopLog,
    });
    const [, argsB] = rpcB.mock.calls[0] as [string, Record<string, unknown>];
    const notificationsB = argsB.p_notifications as { type: string; recipient: string }[];
    // B is email-only: no SMS row at all, and no trace of A's recipients.
    expect(notificationsB.map(({ type, recipient }) => ({ type, recipient }))).toEqual([
      { type: "email", recipient: BUSINESS_B.notification_recipient_email },
    ]);
    const serializedB = JSON.stringify(argsB);
    expect(serializedB).not.toContain(BUSINESS_A.notification_recipient_phone);
    expect(serializedB).not.toContain(BUSINESS_A.notification_recipient_email);
  });

  it("applies each business's own storage preferences to the identical payload", async () => {
    const { rpc: rpcA, supabase: supabaseA } = makeRpcMock();
    await processPostCallTranscription({
      supabase: supabaseA,
      business: BUSINESS_A,
      conversationId: "conv-iso-3a",
      rawBody: makePayload(BUSINESS_A.phone_number as string),
      log: noopLog,
    });
    const [, argsA] = rpcA.mock.calls[0] as [string, Record<string, unknown>];
    expect((argsA.p_call as Record<string, unknown>).transcript).not.toBeNull();
    expect((argsA.p_call as Record<string, unknown>).summary).toBe("Buyer Marcus Webb looking in Fairfax.");

    const { rpc: rpcB, supabase: supabaseB } = makeRpcMock();
    await processPostCallTranscription({
      supabase: supabaseB,
      business: BUSINESS_B,
      conversationId: "conv-iso-3b",
      rawBody: makePayload(BUSINESS_B.phone_number as string),
      log: noopLog,
    });
    const [, argsB] = rpcB.mock.calls[0] as [string, Record<string, unknown>];
    // B disabled transcript/summary storage — same payload, nothing stored.
    expect((argsB.p_call as Record<string, unknown>).transcript).toBeNull();
    expect((argsB.p_call as Record<string, unknown>).summary).toBeNull();
  });

  it("records a call-initiation failure against the failing business's own line and recipients only", async () => {
    const { rpc, supabase } = makeRpcMock();
    await processCallInitiationFailure({
      supabase,
      business: BUSINESS_B,
      conversationId: "conv-iso-4",
      failureReason: "no_agent_available",
      log: noopLog,
    });
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect(args.p_business_id).toBe(BUSINESS_B.business_id);
    expect((args.p_call as Record<string, unknown>).called_phone).toBe(BUSINESS_B.phone_number);
    const notifications = args.p_notifications as { type: string; recipient: string }[];
    expect(notifications).toEqual([
      expect.objectContaining({ type: "email", recipient: BUSINESS_B.notification_recipient_email }),
    ]);
    expect(JSON.stringify(args)).not.toContain(BUSINESS_A.business_id);
  });
});

describe("tenant isolation — webhook route attribution root", () => {
  function makeRouteHarness() {
    const businessRows = new Map<string, Record<string, unknown>>([
      [
        AGENT_A,
        {
          ...BUSINESS_A,
          approved_agent_version_id: "v-a",
          approved_agent_environment: "production",
        },
      ],
      [
        AGENT_B,
        {
          ...BUSINESS_B,
          approved_agent_version_id: "v-b",
          approved_agent_environment: "production",
        },
      ],
    ]);
    const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
    const supabase = {
      from(table: string) {
        if (table === "businesses") {
          return {
            select: () => ({
              eq: (_col: string, agentId: unknown) => ({
                maybeSingle: async () => ({ data: businessRows.get(String(agentId)) ?? null, error: null }),
              }),
            }),
          };
        }
        // webhook_events status transitions — accept and succeed.
        const builder = {
          update: () => builder,
          eq: () => builder,
          select: () => Promise.resolve({ data: [{ webhook_event_id: "we-1" }], error: null }),
          then: (resolve: (v: unknown) => void) => resolve({ error: null }),
        };
        return builder;
      },
      rpc: async (fn: string, args: Record<string, unknown>) => {
        rpcCalls.push({ fn, args });
        return { data: [{ webhook_event_id: "we-1" }], error: null };
      },
    } as unknown as WebhookRouteDeps["supabase"];

    const processTranscription = vi
      .fn<WebhookRouteDeps["processPostCallTranscription"]>()
      .mockResolvedValue({ ok: true, callId: "call-1", alreadyExisted: false });
    const deps: WebhookRouteDeps = {
      verifyElevenLabsSignature: () => ({ valid: true }),
      elevenLabsWebhookSecret: "test-secret",
      supabase,
      processPostCallTranscription: processTranscription,
      processCallInitiationFailure: vi
        .fn<WebhookRouteDeps["processCallInitiationFailure"]>()
        .mockResolvedValue({ ok: true, callId: "call-2", alreadyExisted: false }),
      verifyBusinessApproval: () => ({ ok: true }),
    };
    return { deps, rpcCalls, processTranscription };
  }

  function payloadFor(agentId: string, versionId: string): unknown {
    return {
      type: "post_call_transcription",
      data: {
        agent_id: agentId,
        conversation_id: `conv-${agentId}`,
        version_id: versionId,
        environment: "production",
      },
    };
  }

  async function inject(deps: WebhookRouteDeps, payload: unknown) {
    const app = Fastify();
    await app.register(webhookRoutes, { deps });
    return app.inject({
      method: "POST",
      url: "/webhooks/elevenlabs/post-call",
      headers: { "content-type": "application/json", "elevenlabs-signature": "t=1,v0=sig" },
      payload: JSON.stringify(payload),
    });
  }

  it("routes each agent's webhook to its own business — A to A, B to B, with no cross-attribution", async () => {
    const { deps, rpcCalls, processTranscription } = makeRouteHarness();

    const resA = await inject(deps, payloadFor(AGENT_A, "v-a"));
    expect(resA.statusCode).toBe(200);
    const resB = await inject(deps, payloadFor(AGENT_B, "v-b"));
    expect(resB.statusCode).toBe(200);

    const recorded = rpcCalls.filter((c) => c.fn === "record_webhook_event");
    expect(recorded.map((c) => c.args.p_business_id)).toEqual([BUSINESS_A.business_id, BUSINESS_B.business_id]);
    expect(processTranscription.mock.calls[0][0].business.business_id).toBe(BUSINESS_A.business_id);
    expect(processTranscription.mock.calls[1][0].business.business_id).toBe(BUSINESS_B.business_id);
  });

  it("enforces each business's OWN approval values — A's approved version is not approved for B", async () => {
    const { deps, rpcCalls } = makeRouteHarness();
    // Agent B delivering with business A's approved version id must fail
    // B's own approval gate — approvals are per-business, not global.
    const res = await inject(deps, payloadFor(AGENT_B, "v-a"));
    expect(res.statusCode).toBe(403);
    expect(rpcCalls).toEqual([]);
  });

  it("resolves an unknown agent to NO business — 404, nothing recorded for anyone", async () => {
    const { deps, rpcCalls, processTranscription } = makeRouteHarness();
    const res = await inject(deps, payloadFor("agent-of-nobody", "v-a"));
    expect(res.statusCode).toBe(404);
    expect(rpcCalls).toEqual([]);
    expect(processTranscription).not.toHaveBeenCalled();
  });
});

describe("tenant isolation — notification delivery", () => {
  it("delivers each business's outbox row to its own frozen recipient in a single mixed drain", async () => {
    const CLAIMANT = "cccccccc-3333-4333-8333-333333333333";
    const rowBase = {
      call_id: "dddddddd-4444-4444-8444-444444444444",
      type: "sms" as const,
      message_subject: "New call",
      attempts: 0,
      last_attempt_at: null,
      claimed_at: new Date().toISOString(),
      claimed_by: CLAIMANT,
      sent_time: null,
      delivery_status: "pending" as const,
      failure_reason: null,
      provider_message_id: null,
      created_at: new Date().toISOString(),
    };
    const rows: NotificationsRow[] = [
      {
        ...rowBase,
        notification_id: "eeeeeeee-5555-4555-8555-555555555551",
        business_id: BUSINESS_A.business_id,
        recipient: BUSINESS_A.notification_recipient_phone,
        message_body: "Business A: new buyer call",
      },
      {
        ...rowBase,
        notification_id: "eeeeeeee-5555-4555-8555-555555555552",
        business_id: BUSINESS_B.business_id,
        recipient: BUSINESS_B.notification_recipient_phone,
        message_body: "Business B: new seller call",
      },
    ];

    const supabase = {
      rpc: vi.fn(async (fn: string, args?: Record<string, unknown>) => {
        if (fn === "claim_pending_notifications") return { data: rows, error: null };
        if (fn === "renew_notification_claim") {
          // Real shape (20260814110000): the renewal returns the row's
          // recipient as of the renewal instant.
          const rowForId = rows.find((r) => r.notification_id === args?.p_notification_id);
          return { data: rowForId ? [{ recipient: rowForId.recipient }] : [], error: null };
        }
        return { data: null, error: { message: `unexpected rpc ${fn}` } };
      }),
      from: vi.fn((table: string) => {
        if (table === "sms_opt_outs") {
          // Nobody opted out in this scenario (review pass 19, #14).
          return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) };
        }
        const chain = {
          update: () => chain,
          eq: () => chain,
          select: async () => ({ data: [{ notification_id: "x" }], error: null }),
        };
        return chain;
      }),
    } as unknown as SupabaseClient<Database>;

    const sent: { to: string; body: string }[] = [];
    const sms: SmsProvider = {
      name: "mock-sms",
      send: async ({ to, body }) => {
        sent.push({ to, body });
        return { ok: true, providerMessageId: "m-1" };
      },
    };

    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });

    expect(result.sent).toBe(2);
    // Each row went to ITS OWN business's recipient, carrying ITS OWN
    // frozen body — no shared/global recipient, no cross-delivery.
    expect(sent).toEqual([
      { to: BUSINESS_A.notification_recipient_phone, body: "Business A: new buyer call" },
      { to: BUSINESS_B.notification_recipient_phone, body: "Business B: new seller call" },
    ]);
  });
});
