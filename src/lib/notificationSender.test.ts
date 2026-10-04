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
    provider_message_id: null,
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
  options: { lostClaimAfterUpdates?: number; renewalFails?: boolean; renewedRecipient?: string; optedOut?: string[] } = {}
) {
  const updates: { values: Record<string, unknown>; filters: Record<string, unknown> }[] = [];
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  // operator_alerts rows the sender enqueues (review pass 18, #1).
  const alerts: Record<string, unknown>[] = [];
  // sms_opt_outs rows the sender records on a Twilio 21610 (pass 19, #14).
  const optOutWrites: Record<string, unknown>[] = [];
  const claimedIds = new Set<string>();
  const supabase = {
    rpc: vi.fn(async (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      if (fn === "claim_operator_alert") {
        const a = alerts.find((x) => x.alert_id === args.p_alert_id && x.delivery_status === "pending");
        return { data: a ? [a] : [], error: null };
      }
      if (fn === "claim_pending_notifications") {
        // Mirrors the real per-channel type filter, and the real lease
        // exclusion: a row this mock already handed out is still under
        // its 300s claim, so a later claim in the same run skips it
        // (review pass 20 #4 claims further batches past held rows).
        const types = args.p_types as string[];
        const batch = claimRows
          .filter((r) => types.includes(r.type) && !claimedIds.has(r.notification_id))
          .sort((a, b) => a.created_at.localeCompare(b.created_at))
          .slice(0, typeof args.p_batch_size === "number" ? args.p_batch_size : Infinity);
        for (const r of batch) claimedIds.add(r.notification_id);
        return { data: batch, error: null };
      }
      if (fn === "renew_notification_claim") {
        // Real shape (20260814110000): empty set = claim lost; otherwise
        // the row's recipient AS OF the renewal instant.
        if (options.renewalFails) return { data: [], error: null };
        const rowForId = claimRows.find((r) => r.notification_id === args.p_notification_id);
        return {
          data: [{ recipient: options.renewedRecipient ?? rowForId?.recipient ?? "unknown" }],
          error: null,
        };
      }
      if (fn === "release_notification_for_retry") return { data: true, error: null };
      return { data: null, error: { message: `unexpected rpc ${fn}` } };
    }),
    from: vi.fn((table: string) => {
      if (table === "sms_opt_outs") {
        return {
          select: () => ({
            eq: (_c: string, phone: unknown) => ({
              maybeSingle: async () => ({ data: (options.optedOut ?? []).includes(String(phone)) ? { revoked_at: null } : null, error: null }),
            }),
          }),
          upsert: async (payload: Record<string, unknown>) => {
            optOutWrites.push(payload);
            return { error: null };
          },
        };
      }
      if (table === "businesses") {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: { name: "Sabrina McKinney with Keller Williams" }, error: null }) }),
          }),
        };
      }
      if (table === "operator_alerts") {
        return {
          upsert: (payload: Record<string, unknown>) => ({
            select: async () => {
              if (alerts.some((a) => a.dedupe_key === payload.dedupe_key)) return { data: [], error: null };
              const a = { alert_id: `alert-${alerts.length + 1}`, delivery_status: "pending", attempts: 0, next_attempt_at: new Date(0).toISOString(), ...payload };
              alerts.push(a);
              return { data: [{ alert_id: a.alert_id }], error: null };
            },
          }),
          select: () => ({
            eq: (_c: string, v: unknown) => ({
              maybeSingle: async () => {
                const a = alerts.find((x) => x.dedupe_key === v);
                return { data: a ? { alert_id: a.alert_id } : null, error: null };
              },
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            const f: Record<string, unknown> = {};
            const chain = {
              eq: (c: string, v: unknown) => {
                f[c] = v;
                return chain;
              },
              then: (resolve: (v: { error: null }) => void) => {
                const a = alerts.find((x) => x.alert_id === f.alert_id && x.delivery_status === f.delivery_status);
                if (a) Object.assign(a, payload);
                resolve({ error: null });
              },
            };
            return chain;
          },
        };
      }
      return {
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
      };
    }),
  } as unknown as SupabaseClient<Database>;
  return { supabase, updates, rpcCalls, alerts, optOutWrites };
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
    expect(result).toEqual({ claimed: 0, sent: 0, failed: 0, leftPending: 0, skippedLostClaim: 0, deferredChannelProblem: 0, deferredUnapproved: 0, failedOptedOut: 0 });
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

    expect(result).toEqual({ claimed: 2, sent: 2, failed: 0, leftPending: 0, skippedLostClaim: 0, deferredChannelProblem: 0, deferredUnapproved: 0, failedOptedOut: 0 });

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
    expect(sms.calls[0].body).toContain("Preapproval: preapproved");
    expect(sms.calls[0].body).toContain("Budget: ~$1M");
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
    const { supabase, updates, rpcCalls } = makeMockSupabase([makeRow()]);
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
    expect(result).toEqual({ claimed: 1, sent: 0, failed: 0, leftPending: 1, skippedLostClaim: 0, deferredChannelProblem: 0, deferredUnapproved: 0, failedOptedOut: 0 });
    // Retry release is now an RPC with DB-time exponential backoff:
    // attempts 0 → 60s delay.
    const release = rpcCalls.find((c) => c.fn === "release_notification_for_retry");
    expect(release?.args.p_delay_seconds).toBe(60);
    expect(updates).toHaveLength(0); // no fenced update on this path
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

  it("never claims an unprovidered channel's rows at all — per-channel claiming leaves them untouched in the queue", async () => {
    const emailRow = makeRow({ type: "email", recipient: "bo@example.com" });
    const { supabase, updates, rpcCalls } = makeMockSupabase([emailRow]);
    const sms = okSms();
    const result = await drainPendingNotifications({
      supabase,
      // SMS provider only — the email row is filtered out at the claim,
      // so it cannot occupy a batch slot (starvation) or be touched.
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(result.claimed).toBe(0);
    expect(updates).toHaveLength(0);
    expect(rpcCalls.filter((c) => c.fn === "claim_pending_notifications").map((c) => c.args.p_types)).toEqual([
      ["sms"],
    ]);
  });

  it("marks a channel dead for the rest of the run after a credential/sender rejection — later rows never invoke the broken provider", async () => {
    const smsRow1 = makeRow({ notification_id: "aaaaaaaa-0000-0000-0000-00000000dead", type: "sms" });
    const smsRow2 = makeRow({ notification_id: "aaaaaaaa-0000-0000-0000-00000000dea2", type: "sms" });
    const emailRow = makeRow({
      notification_id: "aaaaaaaa-0000-0000-0000-00000000mail",
      type: "email",
      recipient: "bo@example.com",
    });
    const { supabase } = makeMockSupabase([smsRow1, smsRow2, emailRow]);
    const sms: SmsProvider = {
      name: "badcreds-sms",
      send: vi.fn(async () => ({ ok: false as const, error: "HTTP 401", retryable: true, authFailure: true })),
    };
    const email = okEmail();
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email },
      claimant: CLAIMANT,
      log: noopLog,
    });
    // The broken provider was invoked exactly ONCE; the second SMS row
    // was released without a call, and email still delivered.
    expect(sms.send).toHaveBeenCalledTimes(1);
    expect(email.calls).toHaveLength(1);
    expect(result.sent).toBe(1);
    expect(result.leftPending).toBe(2);
    expect(result.failed).toBe(0);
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

  it("a renewed recipient that is not the approved destination is never sent — released for a later approved run (eleventh pass)", async () => {
    // The businesses row drifted mid-run: the renewal returns a
    // recipient that does not match the env-approved destination. The
    // provider must not be invoked; the row is released untouched.
    const row = makeRow();
    const { supabase, updates } = makeMockSupabase([row], { renewedRecipient: "+19998887777" });
    const sms = okSms();
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log,
      approvedRecipientsForBusiness: async () => ({ sms: row.recipient, email: null }), // approved = the original
    });
    expect(sms.send).not.toHaveBeenCalled();
    expect(result.sent).toBe(0);
    expect(result.leftPending).toBe(1);
    // The release ran (an update), and the log names the channel only.
    expect(updates.length).toBeGreaterThan(0);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ type: "sms" }),
      expect.stringContaining("not the SIGNED approved destination")
    );
  });

  it("the provider is invoked with the recipient RETURNED BY the renewal, never the claimed-batch copy (eighth pass)", async () => {
    // A recipient correction lands between the batch claim and the
    // pre-send renewal: the renewal's atomic UPDATE returns the
    // corrected destination, and both the send and its idempotency key
    // must be built from that value — the stale copy captured at claim
    // time must never reach the provider.
    const row = makeRow(); // claimed with the OLD recipient (+15555550100)
    const corrected = "+19998887777";
    const { supabase } = makeMockSupabase([row], { renewedRecipient: corrected });
    const sms = okSms();
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(result.sent).toBe(1);
    expect(sms.calls).toHaveLength(1);
    expect(sms.calls[0].to).toBe(corrected);
    expect(sms.calls[0].idempotencyKey).toBe(`${row.notification_id}:${corrected}`);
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
    const { supabase, rpcCalls } = makeMockSupabase([makeRow()]);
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
    expect(rpcCalls.some((c) => c.fn === "release_notification_for_retry")).toBe(true);
    // The timeout ABORTED the underlying request before releasing the
    // row — not merely stopped waiting for it.
    expect(aborted).toBe(true);
  });

  it("treats a throwing provider adapter as a retryable failure rather than crashing the drain", async () => {
    const { supabase, rpcCalls } = makeMockSupabase([makeRow()]);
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
    expect(rpcCalls.some((c) => c.fn === "release_notification_for_retry")).toBe(true);
  });
});

describe("end-to-end through the REAL provider adapters (mocked fetch)", () => {
  it("drains a qualified-buyer notification through createTwilioSmsProvider and createSendGridEmailProvider", async () => {
    const { createTwilioSmsProvider, createSendGridEmailProvider } = await import("./notificationProviders");
    const fetchCalls: { url: string; init: RequestInit }[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: String(url), init: init ?? {} });
      const isTwilio = String(url).includes("api.twilio.com");
      return {
        ok: true,
        status: isTwilio ? 201 : 202,
        text: async () => "",
        json: async () => ({ sid: "SMreal" }),
        headers: { get: (n: string) => (n.toLowerCase() === "x-message-id" ? "sg-real" : null) },
      };
    }) as unknown as typeof fetch;

    const sms = createTwilioSmsProvider(
      {
        TWILIO_ACCOUNT_SID: "AC1",
        TWILIO_API_KEY_SID: "SK1",
        TWILIO_API_KEY_SECRET: "s",
        TWILIO_PHONE_NUMBER: "+15550009999",
      } as NodeJS.ProcessEnv,
      fetchImpl
    );
    const email = createSendGridEmailProvider(
      { SENDGRID_API_KEY: "SG.k", SENDGRID_FROM_EMAIL: "notify@cg.example.com" } as NodeJS.ProcessEnv,
      fetchImpl
    );

    const smsRow = makeRow({ notification_id: "aaaaaaaa-0000-0000-0000-0000000e2e01", type: "sms" });
    const emailRow = makeRow({
      notification_id: "aaaaaaaa-0000-0000-0000-0000000e2e02",
      type: "email",
      recipient: "bo@example.com",
    });
    const { supabase, updates } = makeMockSupabase([smsRow, emailRow]);

    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email },
      claimant: CLAIMANT,
      log: noopLog,
    });

    expect(result).toEqual({ claimed: 2, sent: 2, failed: 0, leftPending: 0, skippedLostClaim: 0, deferredChannelProblem: 0, deferredUnapproved: 0, failedOptedOut: 0 });
    // The real adapters were exercised: Twilio got the frozen body as the
    // SMS Body param, SendGrid got it as plain-text content.
    expect(fetchCalls[0].url).toContain("api.twilio.com");
    // URLSearchParams encodes spaces as "+".
    expect(String(fetchCalls[0].init.body)).toContain("Body=Qualified+Buyer");
    expect(fetchCalls[1].url).toBe("https://api.sendgrid.com/v3/mail/send");
    expect(String(fetchCalls[1].init.body)).toContain("Qualified Buyer");
    // Both rows recorded sent.
    expect(updates.filter((u) => u.values.delivery_status === "sent")).toHaveLength(2);
  });
});

describe("auth-failure channel deferral and provider id storage", () => {
  it("defers the row without counting an attempt when the provider rejects credentials", async () => {
    const { supabase, updates } = makeMockSupabase([makeRow()]);
    const sms: SmsProvider = {
      name: "badcreds-sms",
      send: vi.fn(async () => ({ ok: false as const, error: "HTTP 401: bad", retryable: true, authFailure: true })),
    };
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log,
    });
    expect(result.leftPending).toBe(1);
    expect(result.failed).toBe(0);
    // Claim released untouched — no attempt burned on a fixable config problem.
    expect(updates[OUTCOME].values).toEqual({ claimed_at: null, claimed_by: null });
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ type: "sms" }),
      expect.stringContaining("channel deferred")
    );
  });

  it("stores the provider's returned message id on the sent row", async () => {
    const { supabase, updates } = makeMockSupabase([makeRow()]);
    const sms = okSms(); // returns providerMessageId "sms-123"
    await drainPendingNotifications({ supabase, providers: { sms, email: null }, claimant: CLAIMANT, log: noopLog });
    const sent = updates.find((u) => u.values.delivery_status === "sent");
    expect(sent?.values.provider_message_id).toBe("sms-123");
  });
});

describe("resolveRetrySchedule — provider instructions honored in full", () => {
  it("honors any non-garbage Retry-After verbatim; beyond 24h it parks WITHOUT consuming an attempt", async () => {
    const { resolveRetrySchedule, RETRY_AFTER_GARBAGE_THRESHOLD_SECONDS } = await import("./notificationSender");
    // Normal instruction: honored, attempt counted.
    expect(resolveRetrySchedule(0, { retryAfterSeconds: 120 })).toEqual({
      delaySeconds: 120,
      retryAtIso: null,
      countAttempt: true,
    });
    // Long instruction (2 days): honored IN FULL, no attempt consumed.
    expect(resolveRetrySchedule(0, { retryAfterSeconds: 172_800 })).toEqual({
      delaySeconds: 172_800,
      retryAtIso: null,
      countAttempt: false,
    });
    // Garbage (> 30 days): ignored, normal exponential backoff.
    expect(resolveRetrySchedule(0, { retryAfterSeconds: RETRY_AFTER_GARBAGE_THRESHOLD_SECONDS + 1 })).toEqual({
      delaySeconds: 60,
      retryAtIso: null,
      countAttempt: true,
    });
    // Exponential path unchanged when no instruction exists.
    expect(resolveRetrySchedule(3, {})).toEqual({ delaySeconds: 480, retryAtIso: null, countAttempt: true });
  });

  it("passes an HTTP-date instruction through as the absolute timestamp for the database to compare", async () => {
    const { resolveRetrySchedule } = await import("./notificationSender");
    const twoDaysOut = new Date(Date.now() + 2 * 86_400_000).toISOString();
    expect(resolveRetrySchedule(0, { retryAtIso: twoDaysOut })).toEqual({
      delaySeconds: 0,
      retryAtIso: twoDaysOut,
      countAttempt: false, // beyond 24h — parked, budget untouched
    });
    const tenMinutesOut = new Date(Date.now() + 600_000).toISOString();
    expect(resolveRetrySchedule(0, { retryAtIso: tenMinutesOut })).toEqual({
      delaySeconds: 0,
      retryAtIso: tenMinutesOut,
      countAttempt: true,
    });
  });
});

describe("final-attempt long park", () => {
  it("parks a row at the retry limit when the provider directs a long Retry-After — never 'budget exhausted'", async () => {
    const { supabase, updates, rpcCalls } = makeMockSupabase([makeRow({ attempts: MAX_SEND_ATTEMPTS - 1 })]);
    const sms: SmsProvider = {
      name: "rate-limited-sms",
      send: vi.fn(async () => ({
        ok: false as const,
        error: "HTTP 429",
        retryable: true,
        retryAfterSeconds: 172_800, // 2 days — park without consuming an attempt
      })),
    };
    const result = await drainPendingNotifications({
      supabase,
      providers: { sms, email: null },
      claimant: CLAIMANT,
      log: noopLog,
    });
    expect(result.failed).toBe(0);
    expect(result.leftPending).toBe(1);
    // Parked via the retry RPC with the full delay and no attempt counted
    // — not marked failed.
    const release = rpcCalls.find((c) => c.fn === "release_notification_for_retry");
    expect(release?.args.p_delay_seconds).toBe(172_800);
    expect(release?.args.p_count_attempt).toBe(false);
    expect(updates.filter((u) => u.values.delivery_status === "failed")).toHaveLength(0);
  });

  describe("permanent failure -> operator alert (review pass 18, #1)", () => {
    const OPERATOR = "+15555550142";
    function rejectingSms(): SmsProvider & { calls: { to: string; body: string }[] } {
      const calls: { to: string; body: string }[] = [];
      return {
        name: "mock-sms",
        calls,
        send: vi.fn(async (args: { to: string; body: string; idempotencyKey: string; signal: AbortSignal }) => {
          calls.push({ to: args.to, body: args.body });
          if (args.to === OPERATOR) return { ok: true as const, providerMessageId: "op-1" };
          return { ok: false as const, error: "Twilio 21610: The message From/To pair violates a blacklist rule", retryable: false };
        }),
      };
    }

    it("a non-retryable provider rejection marks the row failed AND texts the operator, with no caller data in the text", async () => {
      const row = makeRow();
      const { supabase, updates, alerts } = makeMockSupabase([row]);
      const sms = rejectingSms();
      const result = await drainPendingNotifications({
        supabase,
        providers: { sms, email: null },
        claimant: CLAIMANT,
        log: noopLog,
        operatorAlertPhone: OPERATOR,
      });
      expect(result.failed).toBe(1);
      expect(updates[OUTCOME].values).toMatchObject({ delivery_status: "failed" });
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ kind: "notification_send_failed", recipient: OPERATOR, delivery_status: "sent" });
      expect(String(alerts[0].dedupe_key)).toBe(`notification-send-failed:${row.notification_id}:${updates[OUTCOME].values.last_attempt_at}`);
      const body = String(alerts[0].body);
      expect(body).toContain("a lead text to Sabrina McKinney with Keller Williams could NOT be sent");
      expect(body).toContain("21610");
      expect(body).toContain("Attempts: 1.");
      expect(body).toMatch(/Reply STOP to opt out\.$/);
      // The caller's name/number from the lead text never rides the operator text.
      expect(body).not.toContain("Tyrone");
      expect(body).not.toContain("+15551234567");
      // Texted right away in this run, not left for the next drain.
      expect(sms.calls.map((c) => c.to)).toEqual([row.recipient, OPERATOR]);
    });

    it("retry-budget exhaustion alerts too, with the attempt count", async () => {
      const row = makeRow({ attempts: MAX_SEND_ATTEMPTS - 1 });
      const { supabase, alerts } = makeMockSupabase([row]);
      const sms: SmsProvider = {
        name: "mock-sms",
        send: vi.fn(async (args: { to: string }) =>
          args.to === OPERATOR ? { ok: true as const, providerMessageId: "op-1" } : { ok: false as const, error: "HTTP 503", retryable: true }
        ),
      };
      const result = await drainPendingNotifications({ supabase, providers: { sms, email: null }, claimant: CLAIMANT, log: noopLog, operatorAlertPhone: OPERATOR });
      expect(result.failed).toBe(1);
      expect(alerts).toHaveLength(1);
      expect(String(alerts[0].body)).toContain(`Attempts: ${MAX_SEND_ATTEMPTS}.`);
    });

    it("a RETRYABLE failure inside the budget does not alert (the row is only released for retry)", async () => {
      const { supabase, alerts } = makeMockSupabase([makeRow()]);
      const sms: SmsProvider = { name: "mock-sms", send: vi.fn(async () => ({ ok: false as const, error: "HTTP 503", retryable: true })) };
      const result = await drainPendingNotifications({ supabase, providers: { sms, email: null }, claimant: CLAIMANT, log: noopLog, operatorAlertPhone: OPERATOR });
      expect(result.leftPending).toBe(1);
      expect(alerts).toHaveLength(0);
    });

    it("without an operator phone the failure is logged as NOT queued (never silent) and no alert row is written", async () => {
      const { supabase, alerts } = makeMockSupabase([makeRow()]);
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const result = await drainPendingNotifications({ supabase, providers: { sms: rejectingSms(), email: null }, claimant: CLAIMANT, log, operatorAlertPhone: null });
      expect(result.failed).toBe(1);
      expect(alerts).toHaveLength(0);
      expect(log.error.mock.calls.some((c) => String(c[1]).includes("operator alert was NOT queued"))).toBe(true);
    });
  });

  describe("STOP opt-outs (review pass 19, #14) and deferral counters (#5)", () => {
    const OPERATOR = "+15555550142";
    it("an opted-out recipient's row is failed without calling the provider, and the operator is texted", async () => {
      const row = makeRow();
      const { supabase, updates, alerts } = makeMockSupabase([row], { optedOut: [row.recipient] });
      const sms = okSms();
      const result = await drainPendingNotifications({ supabase, providers: { sms, email: null }, claimant: CLAIMANT, log: noopLog, operatorAlertPhone: OPERATOR });
      expect(result).toMatchObject({ failed: 1, failedOptedOut: 1, sent: 0 });
      expect(updates[OUTCOME].values).toMatchObject({ delivery_status: "failed" });
      expect(String(updates[OUTCOME].values.failure_reason)).toContain("replied STOP");
      // Only the operator text went out; the lead text was never attempted.
      expect(sms.calls.map((c) => c.to)).toEqual([OPERATOR]);
      expect(alerts).toHaveLength(1);
      expect(String(alerts[0].body)).toContain("could NOT be sent");
    });

    it("a Twilio 21610 on a send records the opt-out in the register", async () => {
      const row = makeRow();
      const { supabase, optOutWrites } = makeMockSupabase([row]);
      const sms: SmsProvider = {
        name: "mock-sms",
        send: vi.fn(async (args: { to: string }) =>
          args.to === OPERATOR
            ? { ok: true as const, providerMessageId: "op-1" }
            : { ok: false as const, error: 'HTTP 400: {"code": 21610, "message": "Attempt to send to unsubscribed recipient"}', retryable: false }
        ),
      };
      const result = await drainPendingNotifications({ supabase, providers: { sms, email: null }, claimant: CLAIMANT, log: noopLog, operatorAlertPhone: OPERATOR });
      expect(result.failed).toBe(1);
      expect(optOutWrites).toHaveLength(1);
      expect(optOutWrites[0]).toMatchObject({ phone: row.recipient, source: "provider_21610", revoked_at: null });
    });

    it("a channel-level rejection is counted as deferredChannelProblem, not silently leftPending", async () => {
      const rows = [makeRow(), makeRow({ notification_id: "aaaaaaaa-0000-0000-0000-000000000002" })];
      const { supabase } = makeMockSupabase(rows);
      const sms: SmsProvider = { name: "mock-sms", send: vi.fn(async () => ({ ok: false as const, error: "HTTP 404: not found", retryable: true, authFailure: true })) };
      const result = await drainPendingNotifications({ supabase, providers: { sms, email: null }, claimant: CLAIMANT, log: noopLog });
      expect(result).toMatchObject({ leftPending: 2, deferredChannelProblem: 2, failed: 0 });
    });

    it("an unapproved business's row is counted as deferredUnapproved", async () => {
      const { supabase } = makeMockSupabase([makeRow()]);
      const sms = okSms();
      const result = await drainPendingNotifications({
        supabase,
        providers: { sms, email: null },
        claimant: CLAIMANT,
        log: noopLog,
        approvedRecipientsForBusiness: async () => null,
      });
      expect(result).toMatchObject({ leftPending: 1, deferredUnapproved: 1 });
      expect(sms.calls).toEqual([]);
    });

    // Review pass 20 #4: a full batch of an unapproved business's OLDER
    // rows used to be claimed and released on every run, so another
    // business's newer row was never claimed at all.
    it("an unapproved business's older rows do not starve another business's newer row", async () => {
      const UNAPPROVED = "dddddddd-0000-0000-0000-00000000000d";
      const APPROVED = "51bc7979-0000-0000-0000-000000000005";
      const old = (i: number) => new Date(Date.UTC(2026, 9, 1, 12, 0, i)).toISOString();
      const blocked = Array.from({ length: 10 }, (_, i) =>
        makeRow({
          notification_id: `aaaaaaaa-0000-0000-0000-0000000001${String(i).padStart(2, "0")}`,
          business_id: UNAPPROVED,
          recipient: "+15555550111",
          created_at: old(i),
        })
      );
      const fresh = makeRow({
        notification_id: "aaaaaaaa-0000-0000-0000-000000000999",
        business_id: APPROVED,
        recipient: "+15555550122",
        created_at: new Date(Date.UTC(2026, 9, 1, 13, 0, 0)).toISOString(),
      });
      const { supabase, updates } = makeMockSupabase([...blocked, fresh], { renewedRecipient: undefined });
      const sms = okSms();
      const result = await drainPendingNotifications({
        supabase,
        providers: { sms, email: null },
        claimant: CLAIMANT,
        log: noopLog,
        batchSize: 10,
        approvedRecipientsForBusiness: async (id) => (id === APPROVED ? { sms: "+15555550122", email: null } : null),
      });
      expect(sms.calls.map((c: { to: string }) => c.to)).toEqual(["+15555550122"]);
      expect(result).toMatchObject({ sent: 1, deferredUnapproved: 10, leftPending: 10 });
      // Every held row is released at the end (claim cleared, schedule untouched).
      const blockedIds = new Set(blocked.map((r) => r.notification_id));
      const releases = updates.filter(
        (u) => blockedIds.has(String(u.filters.notification_id)) && u.values.claimed_at === null && u.values.claimed_by === null
      );
      expect(releases).toHaveLength(10);
      for (const r of releases) expect(r.values).not.toHaveProperty("next_attempt_at");
    });
  });
});
