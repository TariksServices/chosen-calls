import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, NotificationsRow } from "./supabase";
import { drainPendingNotifications, MAX_SEND_ATTEMPTS } from "./notificationSender";
import { composeCallNotificationMessage } from "./notificationMessage";
import type { SmsProvider, EmailProvider } from "./notificationProviders";

const CLAIMANT = "11111111-1111-1111-1111-111111111111";

function makeRow(overrides: Partial<NotificationsRow> = {}): NotificationsRow {
  return {
    notification_id: "aaaaaaaa-0000-0000-0000-000000000001",
    business_id: "9d98a522-ae0d-4d32-aa5a-a22b1d4154c3",
    call_id: "bbbbbbbb-0000-0000-0000-000000000001",
    type: "sms",
    recipient: "+15555550100",
    message_body: "Qualified Buyer (Medium urgency)\nCaller: Tyrone, +15551234567",
    message_subject: "New call: Qualified Buyer — Medium urgency",
    attempts: 0,
    last_attempt_at: null,
    claimed_at: new Date().toISOString(),
    claimed_by: CLAIMANT,
    sent_time: null,
    delivery_status: "pending",
    failure_reason: null,
    created_at: new Date().toISOString(),
    ...overrides,
  };
}

// Mock supabase exposing: rpc(claim) returning the given rows, and a
// from("notifications").update(...).eq(...).eq(...).select(...) chain
// that records every update for assertion. lostClaimAfterUpdates: N makes
// the first N updates succeed and every later one report zero affected
// rows — simulating a lease reclaimed/invalidated at that point (0 =
// lost before the pre-send renewal; 1 = renewal succeeded, the
// subsequent transition lost).
function makeMockSupabase(
  claimRows: NotificationsRow[],
  options: { lostClaimAfterUpdates?: number; renewalFails?: boolean } = {}
) {
  const updates: { values: Record<string, unknown>; filters: Record<string, unknown> }[] = [];
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  const supabase = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (fn === "claim_pending_notifications") return { data: claimRows, error: null };
      if (fn === "renew_notification_claim") return { data: options.renewalFails ? false : true, error: null };
      return { data: null, error: { message: `unexpected rpc ${fn}` } };
    }),
    from: vi.fn(() => ({
      update: (values: Record<string, unknown>) => {
        const filters: Record<string, unknown> = {};
        const chain = {
          eq: (column: string, value: unknown) => {
            filters[column] = value;
            return chain;
          },
          select: async () => {
            const lost =
              options.lostClaimAfterUpdates !== undefined && updates.length >= options.lostClaimAfterUpdates;
            updates.push({ values, filters });
            return {
              data: lost ? [] : [{ notification_id: filters.notification_id }],
              error: null,
            };
          },
        };
        return chain;
      },
    })),
  } as unknown as SupabaseClient<Database>;
  return { supabase, updates, rpcCalls };
}

// Renewal now happens via RPC, so provider-path updates are [outcome].
const OUTCOME = 0;

const noopLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

function okSms(): SmsProvider & { calls: { to: string; body: string; idempotencyKey: string }[] } {
  const calls: { to: string; body: string; idempotencyKey: string }[] = [];
  return {
    name: "mock-sms",
    calls,
    send: vi.fn(async (args: { to: string; body: string; idempotencyKey: string; signal: AbortSignal }) => {
      // signal deliberately not recorded — assertions compare payloads.
      calls.push({ to: args.to, body: args.body, idempotencyKey: args.idempotencyKey });
      return { ok: true as const, providerMessageId: "sms-123" };
    }),
  };
}

function okEmail(): EmailProvider & { calls: { to: string; subject: string; body: string; idempotencyKey: string }[] } {
  const calls: { to: string; subject: string; body: string; idempotencyKey: string }[] = [];
  return {
    name: "mock-email",
    calls,
    send: vi.fn(async (args: { to: string; subject: string; body: string; idempotencyKey: string; signal: AbortSignal }) => {
      calls.push({ to: args.to, subject: args.subject, body: args.body, idempotencyKey: args.idempotencyKey });
      return { ok: true as const, providerMessageId: "email-123" };
    }),
  };
}

describe("drainPendingNotifications", () => {
  it("refuses to drain (claims nothing) when no provider at all is configured", async () => {
    const { supabase } = makeMockSupabase([]);
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms: null, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(result).toEqual({ claimed: 0, sent: 0, failed: 0, leftPending: 0, skippedLostClaim: 0 });
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it("end-to-end: a qualified buyer call's frozen message reaches the SMS and email providers verbatim, keyed on notification_id", async () => {
    // The same composer processPostCallTranscription uses at queue time —
    // this is the frozen content a real qualified-buyer call would queue
    // (qualification result controlled here; the real .env keeps the
    // qualification rule unapproved, see postCallProcessing.test.ts).
    const composed = composeCallNotificationMessage({
      category: "buyer",
      urgency: "medium",
      callbackReason: "qualified_buyer",
      qualified: true,
      flaggedForReview: false,
      callerName: "Tyrone",
      callerPhone: "+15551234567",
      callerEmail: null,
      buyerArea: "Fairfax",
      buyerBudget: "~$1M",
      buyerTimeline: "next 3 months",
      buyerPreapproval: "preapproved",
      sellerPropertyAddress: null,
      sellerListingStatus: null,
      sellerReasonOrTimeline: null,
      reasonForCalling: "wants to buy a single-family home",
    });

    const smsRow = makeRow({
      notification_id: "aaaaaaaa-0000-0000-0000-00000000sms1",
      type: "sms",
      recipient: "+15555550100",
      message_body: composed.body,
      message_subject: composed.subject,
    });
    const emailRow = makeRow({
      notification_id: "aaaaaaaa-0000-0000-0000-0000000email",
      type: "email",
      recipient: "bo@example.com",
      message_body: composed.body,
      message_subject: composed.subject,
    });

    const { supabase, updates } = makeMockSupabase([smsRow, emailRow]);
    const sms = okSms();
    const email = okEmail();

    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email },
      claimant: CLAIMANT,
      log: noopLog,
    });

    expect(result).toEqual({ claimed: 2, sent: 2, failed: 0, leftPending: 0, skippedLostClaim: 0 });

    // The idempotency key is recipient-scoped (notification_id:recipient)
    // so a retry to the same recipient dedupes but a corrected recipient
    // is a genuinely new send — see providerIdempotencyKey.
    expect(sms.calls).toEqual([
      { to: "+15555550100", body: composed.body, idempotencyKey: `${smsRow.notification_id}:+15555550100` },
    ]);
    expect(email.calls).toEqual([
      {
        to: "bo@example.com",
        subject: composed.subject,
        body: composed.body,
        idempotencyKey: `${emailRow.notification_id}:bo@example.com`,
      },
    ]);
    // The body the provider received is the correctly-formatted lead
    // message, verbatim.
    expect(sms.calls[0].body).toContain("Qualified Buyer (Medium urgency)");
    expect(sms.calls[0].body).toContain("Caller: Tyrone, +15551234567");
    expect(sms.calls[0].body).toContain("preapproval: preapproved; area: Fairfax; budget: ~$1M; timeline: next 3 months");
    expect(sms.calls[0].body).toContain("Next: Qualified buyer — call back at +15551234567 to follow up.");

    // Both rows marked sent, fencing-token-scoped.
    const sentUpdates = updates.filter((u) => u.values.delivery_status === "sent");
    expect(sentUpdates).toHaveLength(2);
    for (const update of sentUpdates) {
      expect(update.filters.claimed_by).toBe(CLAIMANT);
      expect(update.values.sent_time).toBeTruthy();
      expect(update.values.attempts).toBe(1);
    }
  });

  it("marks a bodyless (pre-migration) row failed with an explicit reason instead of improvising content", async () => {
    const { supabase, updates } = makeMockSupabase([makeRow({ message_body: null })]);
    const sms = okSms();
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(result.failed).toBe(1);
    expect(sms.send).not.toHaveBeenCalled();
    expect(updates[0].values.delivery_status).toBe("failed");
    expect(String(updates[0].values.failure_reason)).toContain("no frozen message_body");
  });

  it("releases a retryable failure back to pending with attempts incremented", async () => {
    const { supabase, updates } = makeMockSupabase([makeRow()]);
    const sms: SmsProvider = {
      name: "flaky-sms",
      send: vi.fn(async () => ({ ok: false as const, error: "HTTP 503", retryable: true })),
    };
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(result).toEqual({ claimed: 1, sent: 0, failed: 0, leftPending: 1, skippedLostClaim: 0 });
    expect(updates[OUTCOME].values.delivery_status).toBeUndefined(); // stays pending
    expect(updates[OUTCOME].values.attempts).toBe(1);
    expect(updates[OUTCOME].values.claimed_at).toBeNull();
  });

  it("marks a non-retryable failure failed immediately, logging the provider error", async () => {
    const { supabase, updates } = makeMockSupabase([makeRow()]);
    const sms: SmsProvider = {
      name: "rejecting-sms",
      send: vi.fn(async () => ({ ok: false as const, error: "invalid recipient", retryable: false })),
    };
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(result.failed).toBe(1);
    expect(updates[OUTCOME].values.delivery_status).toBe("failed");
    expect(updates[OUTCOME].values.failure_reason).toBe("invalid recipient");
  });

  it("exhausts the retry budget: a retryable failure on the final allowed attempt is marked failed, not released", async () => {
    const { supabase, updates } = makeMockSupabase([makeRow({ attempts: MAX_SEND_ATTEMPTS - 1 })]);
    const sms: SmsProvider = {
      name: "flaky-sms",
      send: vi.fn(async () => ({ ok: false as const, error: "HTTP 503", retryable: true })),
    };
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(result.failed).toBe(1);
    expect(updates[OUTCOME].values.delivery_status).toBe("failed");
    expect(String(updates[OUTCOME].values.failure_reason)).toContain("retry budget exhausted");
  });

  it("leaves a row pending (claim released, no attempt recorded) when its channel has no provider", async () => {
    const emailRow = makeRow({ type: "email", recipient: "bo@example.com" });
    const { supabase, updates } = makeMockSupabase([emailRow]);
    const sms = okSms();
    const result = await drainPendingNotifications({
      supabase,
      // SMS provider only — the email row cannot be acted on.
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(result.leftPending).toBe(1);
    expect(updates[0].values).toEqual({ claimed_at: null, claimed_by: null });
  });

  it("does not count a send whose claim was lost between the pre-send renewal and recording — logs it instead of reporting a false outcome", async () => {
    // Renewal (RPC) succeeds; the markSent transition (the first fenced
    // UPDATE) finds the claim gone — the narrow window where the send
    // happened but cannot be truthfully recorded by this run.
    const { supabase, updates } = makeMockSupabase([makeRow()], { lostClaimAfterUpdates: 0 });
    const sms = okSms();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log,
    });
    expect(sms.send).toHaveBeenCalledTimes(1);
    expect(result.sent).toBe(0);
    expect(updates).toHaveLength(1); // the lost markSent — renewal is an RPC, not an update
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ lostClaim: true }),
      expect.stringContaining("could not be marked sent")
    );
  });

  it("prevention, not just detection: a claim already lost at the pre-send renewal never reaches the provider at all", async () => {
    // Update #1 (the renewal itself) reports zero rows — reclaimed by
    // another worker, or invalidated/retargeted by a settings change
    // (e.g. the recipient-correction trigger clearing claims). The stale
    // recipient copy in this run's memory must never be handed to the
    // provider.
    const { supabase, updates } = makeMockSupabase([makeRow()], { renewalFails: true });
    const sms = okSms();
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(sms.send).not.toHaveBeenCalled();
    expect(result.skippedLostClaim).toBe(1);
    expect(result.sent).toBe(0);
    expect(updates).toHaveLength(0); // renewal is an RPC — no fenced update ever ran
  });

  it("claims only channels with a configured provider — an unprovidered channel cannot starve deliverable rows", async () => {
    const { supabase, rpcCalls } = makeMockSupabase([makeRow()]);
    const sms = okSms();
    await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    const claim = rpcCalls.find((c) => c.fn === "claim_pending_notifications");
    expect(claim?.args.p_types).toEqual(["sms"]);
  });

  it("bounds a hung provider call with a timeout well under the lease and releases the row for retry", async () => {
    const { supabase, updates } = makeMockSupabase([makeRow()]);
    let aborted = false;
    const sms: SmsProvider = {
      name: "hung-sms",
      // Never resolves — a hung request must not outlive this run's
      // lease. The adapter contract requires honoring the signal; this
      // one records the abort so the test can prove it fired.
      send: vi.fn((args) => {
        args.signal.addEventListener("abort", () => {
          aborted = true;
        });
        return new Promise(() => {});
      }),
    };
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
      providerCallTimeoutMs: 20,
    });
    expect(result.leftPending).toBe(1);
    expect(updates[OUTCOME].values.attempts).toBe(1);
    expect(updates[OUTCOME].values.claimed_at).toBeNull();
    // The timeout ABORTED the underlying request before releasing the
    // row — not merely stopped waiting for it.
    expect(aborted).toBe(true);
  });

  it("treats a throwing provider adapter as a retryable failure rather than crashing the drain", async () => {
    const { supabase, updates } = makeMockSupabase([makeRow()]);
    const sms: SmsProvider = {
      name: "throwing-sms",
      send: vi.fn(async () => {
        throw new Error("socket hang up");
      }),
    };
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(result.leftPending).toBe(1);
    expect(updates[OUTCOME].values.attempts).toBe(1);
  });
});
