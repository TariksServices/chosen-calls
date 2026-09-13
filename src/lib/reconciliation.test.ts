import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import { reconcileMissedConversations } from "./reconciliation";

const BUSINESS = {
  business_id: "9d98a522-ae0d-4d32-aa5a-a22b1d4154c3",
  agent_id: "agent-1",
  approved_agent_version_id: "v7",
  approved_agent_environment: "production",
  phone_number: "+15555550100",
  store_transcripts: true,
  store_recordings: false,
  store_summaries: true,
  notification_channels: ["sms", "email"],
  notification_recipient_phone: "+15555550100",
  notification_recipient_email: "bo@example.com",
};

const noopLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

// Minimal mock covering exactly what reconcileMissedConversations calls:
// from("businesses").select().not(), from("webhook_events")
// .select().eq().eq().eq().maybeSingle(), and the same table's fenced
// update chain; plus rpc(record_webhook_event).
function makeMockSupabase(options: {
  businesses?: object[];
  existingEventStatus?: string | null;
  watermarks?: { business_id: string; last_success_at: string }[];
  watermarkReadError?: boolean;
  // record_webhook_event returns no row: another processor holds the
  // claim (or it just got processed) — the ambiguous empty result.
  recordEventEmpty?: boolean;
}) {
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  const watermarkUpserts: Record<string, unknown>[] = [];
  const supabase = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (fn === "record_webhook_event") {
        return { data: options.recordEventEmpty ? [] : [{ webhook_event_id: "we-1" }], error: null };
      }
      if (fn === "record_post_call_result") {
        return { data: [{ call_id: "call-1", already_existed: false }], error: null };
      }
      return { data: null, error: { message: `unexpected rpc ${fn}` } };
    }),
    from: vi.fn((table: string) => {
      if (table === "businesses") {
        return {
          select: () => ({
            not: async () => ({ data: options.businesses ?? [BUSINESS], error: null }),
          }),
        };
      }
      if (table === "reconciliation_state") {
        return {
          select: async () =>
            options.watermarkReadError
              ? { data: null, error: { message: "connection reset" } }
              : { data: options.watermarks ?? [], error: null },
          upsert: vi.fn(async (row: Record<string, unknown>) => {
            watermarkUpserts.push(row);
            return { error: null };
          }),
        };
      }
      // webhook_events
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: async () =>
          options.existingEventStatus != null
            ? { data: { webhook_event_id: "we-0", processing_status: options.existingEventStatus }, error: null }
            : { data: null, error: null },
        update: () => ({
          eq: () => ({
            eq: () => ({
              select: async () => ({ data: [{ webhook_event_id: "we-1" }], error: null }),
            }),
          }),
        }),
      };
      return chain;
    }),
  } as unknown as SupabaseClient<Database>;
  return { supabase, rpcCalls, watermarkUpserts };
}

function makeFetch(details: Record<string, unknown>) {
  return vi.fn(async (url: string) => {
    if (url.includes("/v1/convai/conversations/")) {
      return { ok: true, json: async () => details } as unknown as Response;
    }
    return {
      ok: true,
      json: async () => ({
        conversations: [{ conversation_id: "conv-x", status: "done" }],
        has_more: false,
      }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

// A details payload that passes processPostCallTranscription end-to-end
// (real metadata shape) AND carries the approval fields.
const approvedDetails: Record<string, unknown> = {
  agent_id: "agent-1",
  conversation_id: "conv-x",
  version_id: "v7",
  environment: "production",
  transcript: [{ role: "agent", message: "hi" }],
  analysis: {
    data_collection_results: {
      caller_category: { data_collection_id: "caller_category", rationale: "r", value: "buyer" },
    },
    transcript_summary: "A summary.",
  },
  metadata: {
    start_time_unix_secs: 1700000000,
    call_duration_secs: 90,
    phone_call: { agent_number: "+15555550100", external_number: "+15555550199", direction: "inbound" },
  },
};

describe("reconcileMissedConversations", () => {
  it("recovers an unprocessed done conversation whose version/environment match the approved values", async () => {
    const { supabase, rpcCalls } = makeMockSupabase({});
    const result = await reconcileMissedConversations({
      supabase,
      apiKey: "key",
      claimant: "22222222-2222-2222-2222-222222222222",
      log: noopLog,
      fetchImpl: makeFetch(approvedDetails),
    });
    expect(result.recovered).toBe(1);
    expect(result.skippedUnapproved).toBe(0);
    expect(rpcCalls.map((c) => c.fn)).toEqual(["record_webhook_event", "record_post_call_result"]);
  });

  it("skips an already-processed conversation without fetching its details", async () => {
    const { supabase, rpcCalls } = makeMockSupabase({ existingEventStatus: "processed" });
    const fetchImpl = makeFetch(approvedDetails);
    const result = await reconcileMissedConversations({
      supabase,
      apiKey: "key",
      claimant: "22222222-2222-2222-2222-222222222222",
      log: noopLog,
      fetchImpl,
    });
    expect(result.alreadyProcessed).toBe(1);
    expect(result.recovered).toBe(0);
    expect(rpcCalls).toHaveLength(0);
    // Only the LIST call happened — never the details fetch.
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it("fails closed: a conversation whose details lack (or mismatch) version/environment is skipped, never recovered", async () => {
    for (const details of [
      { ...approvedDetails, version_id: "v8" }, // wrong version
      { ...approvedDetails, environment: "staging" }, // wrong environment
      (() => {
        const d = { ...approvedDetails };
        delete d.version_id;
        return d; // field missing entirely — unconfirmed API shape
      })(),
    ]) {
      const { supabase, rpcCalls } = makeMockSupabase({});
      const result = await reconcileMissedConversations({
        supabase,
        apiKey: "key",
        claimant: "22222222-2222-2222-2222-222222222222",
        log: noopLog,
        fetchImpl: makeFetch(details),
      });
      expect(result.skippedUnapproved).toBe(1);
      expect(result.recovered).toBe(0);
      expect(rpcCalls).toHaveLength(0);
    }
  });

  it("refuses to recover details that do not confirm the requested conversation/agent identity", async () => {
    for (const details of [
      { ...approvedDetails, agent_id: "someone-elses-agent" },
      { ...approvedDetails, conversation_id: "different-conversation" },
      (() => {
        const d = { ...approvedDetails };
        delete d.agent_id;
        return d;
      })(),
    ]) {
      const { supabase, rpcCalls } = makeMockSupabase({});
      const result = await reconcileMissedConversations({
        supabase,
        apiKey: "key",
        claimant: "22222222-2222-2222-2222-222222222222",
        log: noopLog,
        fetchImpl: makeFetch(details),
      });
      expect(result.failed).toBe(1);
      expect(result.recovered).toBe(0);
      expect(rpcCalls).toHaveLength(0);
    }
  });

  it("skips a business with no approval values recorded — nothing is approved until an operator sets one", async () => {
    const { supabase, rpcCalls } = makeMockSupabase({
      businesses: [{ ...BUSINESS, approved_agent_version_id: null }],
    });
    const fetchImpl = makeFetch(approvedDetails);
    const result = await reconcileMissedConversations({
      supabase,
      apiKey: "key",
      claimant: "22222222-2222-2222-2222-222222222222",
      log: noopLog,
      fetchImpl,
    });
    expect(result.recovered).toBe(0);
    expect(rpcCalls).toHaveLength(0);
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it("a business whose approved-config signature does not verify is skipped at use time — watermark untouched (multi-tenant gate)", async () => {
    const { supabase, rpcCalls, watermarkUpserts } = makeMockSupabase({});
    const fetchImpl = makeFetch(approvedDetails);
    const result = await reconcileMissedConversations({
      supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl,
      verifyBusinessApproval: () => ({ ok: false, reason: "invalid" }),
    });
    expect(result.businessesChecked).toBe(1);
    expect(result.recovered).toBe(0);
    expect(rpcCalls).toHaveLength(0);
    expect(watermarkUpserts).toHaveLength(0);
    // Nothing was even listed from ElevenLabs for the unverified business.
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
  });

  it("a verifying approved-config signature changes nothing — the pass proceeds normally", async () => {
    const { supabase } = makeMockSupabase({});
    const result = await reconcileMissedConversations({
      supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl: makeFetch(approvedDetails),
      verifyBusinessApproval: () => ({ ok: true }),
    });
    expect(result.recovered).toBe(1);
  });

  it("a thrown fetch error costs one business's pass, not the whole run", async () => {
    const businessB = { ...BUSINESS, business_id: "aaaaaaaa-0000-0000-0000-00000000000b", agent_id: "agent-2" };
    const { supabase } = makeMockSupabase({ businesses: [BUSINESS, businessB] });
    let calls = 0;
    const fetchImpl = vi.fn(async (url: string) => {
      calls += 1;
      if (url.includes("agent_id=agent-1")) {
        throw new Error("ETIMEDOUT");
      }
      // Business B's details must carry B's own agent identity to pass
      // the tenant-identity check.
      const good = makeFetch({ ...approvedDetails, agent_id: "agent-2" });
      return good(url);
    }) as unknown as typeof fetch;

    const result = await reconcileMissedConversations({
      supabase,
      apiKey: "key",
      claimant: "22222222-2222-2222-2222-222222222222",
      log: noopLog,
      fetchImpl,
    });
    // Business A's listing threw; business B still fully recovered.
    expect(result.businessesChecked).toBe(2);
    expect(result.recovered).toBe(1);
    expect(calls).toBeGreaterThanOrEqual(2);
  });
});


describe("durable reconciliation watermark (audit #17)", () => {
  const listUrlsOf = (fetchMock: ReturnType<typeof vi.fn>) =>
    fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => !u.includes("/conversations/"));

  it("stretches the lookback to cover an outage older than the fixed window", async () => {
    const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600 * 1000).toISOString();
    const { supabase } = makeMockSupabase({
      existingEventStatus: "processed",
      watermarks: [{ business_id: BUSINESS.business_id, last_success_at: threeDaysAgo }],
    });
    const fetchImpl = makeFetch(approvedDetails);
    await reconcileMissedConversations({ supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl });
    const url = new URL(listUrlsOf(fetchImpl as unknown as ReturnType<typeof vi.fn>)[0]);
    const startAfter = Number(url.searchParams.get("call_start_after_unix"));
    const watermarkUnix = Math.floor(Date.parse(threeDaysAgo) / 1000);
    // Window opens at least an hour BEFORE the watermark — covering the
    // full outage, not the fixed 24h.
    expect(startAfter).toBeLessThanOrEqual(watermarkUnix - 3600);
  });

  it("never looks back past the business's retention period, even with a very old watermark (review pass 17, #2)", async () => {
    const twoHundredDaysAgo = new Date(Date.now() - 200 * 24 * 3600 * 1000).toISOString();
    const { supabase } = makeMockSupabase({
      existingEventStatus: "processed",
      businesses: [{ ...BUSINESS, data_retention_days: 90 }],
      watermarks: [{ business_id: BUSINESS.business_id, last_success_at: twoHundredDaysAgo }],
    });
    const fetchImpl = makeFetch(approvedDetails);
    await reconcileMissedConversations({ supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl });
    const url = new URL(listUrlsOf(fetchImpl as unknown as ReturnType<typeof vi.fn>)[0]);
    const startAfter = Number(url.searchParams.get("call_start_after_unix"));
    const nowUnix = Math.floor(Date.now() / 1000);
    expect(startAfter).toBeGreaterThanOrEqual(nowUnix - 90 * 86_400 - 5);
    expect(startAfter).toBeLessThanOrEqual(nowUnix - 90 * 86_400 + 5);
  });

  it("recovers a conversation on the PREVIOUS approved version when it started before the arm (review pass 17, #1)", async () => {
    const armedAt = "2026-09-13T10:01:00.000Z";
    const { supabase } = makeMockSupabase({
      existingEventStatus: null,
      businesses: [{ ...BUSINESS, approved_agent_version_id: "v8", previous_approved_agent_version_id: "v7", approved_agent_version_armed_at: armedAt }],
    });
    const beforeArm = { ...approvedDetails, version_id: "v7", metadata: { ...(approvedDetails.metadata as object), start_time_unix_secs: Date.parse(armedAt) / 1000 - 60 } };
    const result = await reconcileMissedConversations({ supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl: makeFetch(beforeArm) });
    expect(result.skippedUnapproved).toBe(0);
    const afterArm = { ...beforeArm, metadata: { ...(beforeArm.metadata as object), start_time_unix_secs: Date.parse(armedAt) / 1000 + 600 } };
    const drift = await reconcileMissedConversations({ supabase: makeMockSupabase({ existingEventStatus: null, businesses: [{ ...BUSINESS, approved_agent_version_id: "v8", previous_approved_agent_version_id: "v7", approved_agent_version_armed_at: armedAt }] }).supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl: makeFetch(afterArm) });
    expect(drift.skippedUnapproved).toBe(1);
  });

  it("advances the watermark after a complete, fully clean pass", async () => {
    const { supabase, watermarkUpserts } = makeMockSupabase({ existingEventStatus: "processed" });
    await reconcileMissedConversations({
      supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl: makeFetch(approvedDetails),
    });
    expect(watermarkUpserts.length).toBe(1);
    expect(watermarkUpserts[0].business_id).toBe(BUSINESS.business_id);
    const ts = Date.parse(String(watermarkUpserts[0].last_success_at));
    expect(Math.abs(Date.now() - ts)).toBeLessThan(60_000);
  });

  it("does NOT advance the watermark when a conversation's recovery failed", async () => {
    const { supabase, watermarkUpserts } = makeMockSupabase({});
    const failingFetch = vi.fn(async (url: string) => {
      if (url.includes("/v1/convai/conversations/")) {
        return { ok: false, status: 500 } as unknown as Response;
      }
      return {
        ok: true,
        json: async () => ({ conversations: [{ conversation_id: "conv-x", status: "done" }], has_more: false }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
    const result = await reconcileMissedConversations({
      supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl: failingFetch,
    });
    expect(result.failed).toBeGreaterThan(0);
    expect(watermarkUpserts.length).toBe(0);
  });

  it("does NOT advance the watermark when the listing hit the page cap (truncated)", async () => {
    const { supabase, watermarkUpserts } = makeMockSupabase({});
    const endlessFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ conversations: [], has_more: true, next_cursor: "c-next" }),
    })) as unknown as typeof fetch;
    await reconcileMissedConversations({
      supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl: endlessFetch,
    });
    expect(watermarkUpserts.length).toBe(0);
  });

  it("does NOT write any watermark when the watermark READ failed, even on a clean pass", async () => {
    // A failed read means the pass fell back to the fixed 24h window
    // without knowing whether an older watermark exists — writing "now"
    // on top of it would permanently hide the outage gap.
    const { supabase, watermarkUpserts } = makeMockSupabase({
      existingEventStatus: "processed",
      watermarkReadError: true,
    });
    const result = await reconcileMissedConversations({
      supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl: makeFetch(approvedDetails),
    });
    expect(result.failed).toBe(0);
    expect(watermarkUpserts.length).toBe(0);
  });

  it("caps watermark advancement at just before the oldest skipped-unapproved conversation", async () => {
    // Approving the version later (the normal publish → re-arm gap) must
    // still be able to recover this conversation — so the watermark may
    // not advance past its start time.
    const { supabase, watermarkUpserts } = makeMockSupabase({});
    const result = await reconcileMissedConversations({
      supabase, apiKey: "k", claimant: "c", log: noopLog,
      fetchImpl: makeFetch({ ...approvedDetails, version_id: "not-yet-approved" }),
    });
    expect(result.skippedUnapproved).toBe(1);
    expect(watermarkUpserts.length).toBe(1);
    const skippedStartMs = 1700000000 * 1000; // approvedDetails.metadata.start_time_unix_secs
    expect(Date.parse(String(watermarkUpserts[0].last_success_at))).toBe(skippedStartMs - 1000);
  });

  it("does NOT advance the watermark past an event that is merely CLAIMED, not processed (seventh pass)", async () => {
    // Pre-check sees a 'received' (claimed) event, record_webhook_event
    // returns empty (the other worker owns it), and the status re-read
    // still says 'received' — the claiming worker may crash, so this
    // conversation must stay inside the recovery window.
    const { supabase, watermarkUpserts } = makeMockSupabase({
      existingEventStatus: "received",
      recordEventEmpty: true,
    });
    const result = await reconcileMissedConversations({
      supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl: makeFetch(approvedDetails),
    });
    expect(result.claimedElsewhere).toBe(1);
    expect(result.alreadyProcessed).toBe(0);
    expect(result.recovered).toBe(0);
    expect(watermarkUpserts.length).toBe(0);
  });

  it("does NOT advance the watermark when a skipped conversation's start time is unknown", async () => {
    const detailsWithoutStart = { ...approvedDetails, version_id: "not-yet-approved", metadata: {} };
    const { supabase, watermarkUpserts } = makeMockSupabase({});
    const result = await reconcileMissedConversations({
      supabase, apiKey: "k", claimant: "c", log: noopLog, fetchImpl: makeFetch(detailsWithoutStart),
    });
    expect(result.skippedUnapproved).toBe(1);
    expect(watermarkUpserts.length).toBe(0);
  });
});
