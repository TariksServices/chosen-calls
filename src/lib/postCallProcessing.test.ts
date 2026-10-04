import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  processPostCallTranscription,
  processCallInitiationFailure,
  type ResolvedBusinessForPostCall,
} from "./postCallProcessing";
import type { Database } from "./supabase";

const BUSINESS_ID = "9d98a522-ae0d-4d32-aa5a-a22b1d4154c3";

function makeBusiness(overrides: Partial<ResolvedBusinessForPostCall> = {}): ResolvedBusinessForPostCall {
  return {
    business_id: BUSINESS_ID,
    phone_number: "+15555550100",
    store_transcripts: true,
    store_recordings: false,
    store_summaries: true,
    notification_channels: ["sms", "email"],
    notification_recipient_phone: "+15555550100",
    notification_recipient_email: "bo@example.com",
    // Matches the "Bo"-based summaries the historical fixtures use.
    team_lead_name: "Bo",
    ...overrides,
  };
}

function dataCollection(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = { data_collection_id: key, rationale: "because", value };
  }
  return out;
}

function makePayload(
  dataCollectionValues: Record<string, unknown>,
  metadataOverrides: Record<string, unknown> = {}
): unknown {
  return {
    type: "post_call_transcription",
    data: {
      transcript: [{ role: "agent", message: "hi" }],
      analysis: {
        data_collection_results: dataCollection(dataCollectionValues),
        transcript_summary: "A summary.",
      },
      metadata: {
        start_time_unix_secs: 1700000000,
        call_duration_secs: 90,
        phone_call: { agent_number: "+15555550100", external_number: "+15555550199", direction: "inbound" },
        ...metadataOverrides,
      },
    },
  };
}

// Minimal mock matching only what processPostCallTranscription actually
// calls: supabase.rpc(...). Cast through unknown rather than trying to
// satisfy SupabaseClient's full generic surface for a handful of test
// doubles.
function makeMockSupabase(rpcImpl: (fn: string, args: unknown) => Promise<{ data: unknown; error: unknown }>) {
  return { rpc: vi.fn(rpcImpl) } as unknown as SupabaseClient<Database>;
}

const noopLog = { warn: vi.fn() };

describe("processPostCallTranscription", () => {
  it("fails without calling the RPC when start_time is missing (cannot fabricate a timestamp)", async () => {
    const rpc = vi.fn();
    const supabase = makeMockSupabase(rpc);
    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-1",
      rawBody: { type: "post_call_transcription", data: { analysis: {} } },
      log: noopLog,
    });
    expect(result.ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("fails cleanly (not an uncaught throw) when start_time is finite but outside the valid Date range", async () => {
    const rpc = vi.fn();
    const supabase = makeMockSupabase(rpc);
    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-1b",
      // Previously this constructed an Invalid Date, passed the null
      // check, and threw uncaught at toISOString() — leaving the webhook
      // event permanently stuck retrying the same crash instead of
      // taking the normal 'failed' path.
      rawBody: makePayload({ caller_category: "buyer" }, { start_time_unix_secs: 9e15 }),
      log: noopLog,
    });
    expect(result.ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("normalizes a formatted agent_number before persisting it as called_phone", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-1c", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);
    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-1c",
      // Semantically the business's own number, delivered in a display
      // format — persisted verbatim it would fail the exact-match
      // assignment-history check and block the whole call from recording.
      rawBody: makePayload(
        { caller_category: "buyer" },
        { phone_call: { agent_number: "(555) 555-0100", external_number: "+15555550199", direction: "inbound" } }
      ),
      log: noopLog,
    });
    expect(result.ok).toBe(true);
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).called_phone).toBe("+15555550100");
  });

  it("fails before the RPC when agent_number is missing or cannot be normalized, instead of sending a value the DB trigger would reject", async () => {
    const rpc = vi.fn();
    const supabase = makeMockSupabase(rpc);

    const missing = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-1e",
      rawBody: makePayload({ caller_category: "buyer" }, { phone_call: undefined }),
      log: noopLog,
    });
    expect(missing.ok).toBe(false);

    const garbled = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-1f",
      // 5 digits — not normalizable to any NANP number.
      rawBody: makePayload(
        { caller_category: "buyer" },
        { phone_call: { agent_number: "12345", external_number: "+15555550199", direction: "inbound" } }
      ),
      log: noopLog,
    });
    expect(garbled.ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("persists the rest of the call with duration_seconds and end_time null when the payload duration is malformed", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-1d", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);
    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-1d",
      // 90.5 would fail Postgres's "90.5"::integer cast — it must be
      // dropped here (null, never rounded) so the rest of the call is
      // recorded instead of the whole event wedging in a retry loop.
      rawBody: makePayload(
        { caller_category: "buyer", buyer_name: "Tyrone", buyer_phone_number: "(555) 123-4567" },
        { call_duration_secs: 90.5 }
      ),
      log: noopLog,
    });
    expect(result).toEqual({ ok: true, callId: "call-1d", alreadyExisted: false });
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const call = args.p_call as Record<string, unknown>;
    expect(call.duration_seconds).toBeNull();
    expect(call.end_time).toBeNull();
    // Everything else about the call still went through.
    expect(call.caller_category).toBe("buyer");
    expect((args.p_caller as Record<string, unknown>).phone).toBe("+15551234567");
  });

  it("builds a caller and a qualified buyer lead, and notifies on the business's channels", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-1", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-1",
      rawBody: makePayload({
        caller_category: "buyer",
        callback_reason: "qualified_buyer",
        buyer_name: "Tyrone",
        buyer_phone_number: "(555) 123-4567",
        buyer_preapproval_status: "preapproved",
        buyer_area: "Fairfax",
        buyer_budget: "~$1M",
        buyer_reason_for_calling: "wants to buy",
      }),
      log: noopLog,
    });

    expect(result).toEqual({ ok: true, callId: "call-1", alreadyExisted: false });
    expect(rpc).toHaveBeenCalledTimes(1);
    const [fnName, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect(fnName).toBe("record_post_call_result");
    expect(args.p_business_id).toBe(BUSINESS_ID);
    expect(args.p_conversation_id).toBe("conv-1");

    const call = args.p_call as Record<string, unknown>;
    expect(call.caller_category).toBe("buyer");
    expect(call.call_outcome).toBe("message_taken");
    expect(call.review_status).toBe("unreviewed");
    // calls.caller_phone is always the Twilio-verified number — an
    // objective "this call came from" fact, independent of any callback
    // number the caller stated.
    expect(call.caller_phone).toBe("+15555550199");
    expect(call.called_phone).toBe("+15555550100");
    expect(call.transcript).toEqual([{ role: "agent", message: "hi" }]);
    expect(call.summary).toBe("A summary.");

    const caller = args.p_caller as Record<string, unknown>;
    // The caller-stated (agent-confirmed) callback number wins over Twilio
    // caller ID for the caller/lead record — this is the actual callback
    // method the caller consented to.
    expect(caller.phone).toBe("+15551234567");
    expect(caller.name).toBe("Tyrone");

    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.lead_type).toBe("buyer");
    // Downgraded to "unclear" even though the payload claims qualified_buyer
    // and category=buyer matches: BUYER_QUALIFICATION_RULE_APPROVED is
    // false in this project's real .env (Bo hasn't signed off on the rule
    // yet), so isBuyerQualified's calculated result is always false right
    // now — and per the reconciliation logic, the calculated result wins
    // over the model's self-reported label. See
    // postCallExtraction.test.ts's "qualified_buyer / qualified_seller"
    // describe block for full coverage of the reconciliation logic itself
    // with a controlled (not real-env-dependent) qualification result.
    // Operator sign-off given 2026-08-26 (BUYER_QUALIFICATION_RULE_
    // APPROVED=true in the real .env): the calculated qualification now
    // CONFIRMS the model's qualified_buyer label instead of downgrading
    // it. The controlled (env-independent) coverage of both directions
    // stays in postCallExtraction.test.ts's reconciliation block.
    expect(lead.callback_reason).toBe("qualified_buyer");
    // area and budget are now independently sourced from §9.1's separate
    // buyer_area/buyer_budget fields, not a duplicated combined value.
    expect(lead.areas_of_interest).toBe("Fairfax");
    expect(lead.budget).toBe("~$1M");
    // Answer-state provenance rides in the lead insert: every buyer
    // qualitative field in this payload is answered except
    // buyer_timeline, which was never asked.
    expect(lead.field_provenance).toEqual({ timeline: "not_asked", property_requirements: "not_asked" });

    const notifications = args.p_notifications as {
      type: string;
      recipient: string;
      message_body: string;
      message_subject: string;
    }[];
    expect(notifications.map(({ type, recipient }) => ({ type, recipient }))).toEqual([
      { type: "sms", recipient: "+15555550100" },
      { type: "email", recipient: "bo@example.com" },
    ]);
    // The message content is FROZEN into the outbox at queue time (same
    // transaction as the call/lead insert). Since 2026-09-11 the two
    // channels carry DIFFERENT frozen bodies: email gets the full
    // message (details, reason, next action); SMS gets the short
    // GSM-safe alert (who, where, next, dashboard pointer) — a carrier
    // refused the full text as spam.
    const sms = notifications[0].message_body;
    const email = notifications[1].message_body;
    expect(sms).not.toBe(email);
    for (const body of [sms, email]) {
      expect(body).toContain("Buyer");
      expect(body).toContain("Caller: Tyrone, +15551234567");
      expect(body).toContain("Area: Fairfax");
      expect(body).toContain("Next: ");
    }
    expect(email).toContain("Preapproval: preapproved");
    expect(email).toContain("Budget: ~$1M");
    expect(email).toContain("Reason: wants to buy");
    expect(email).toContain("call back at +15551234567");
    expect(sms).not.toContain("Budget:");
    expect(sms).not.toContain("Preapproval:");
    expect(sms).toContain("Full details (budget, timeline, notes) are in your Chosen Calls dashboard.");
    expect(notifications[0].message_subject).toContain("New call: Qualified Buyer");
  });

  it("never builds a caller or a lead for wrong_number/spam, even with contact-shaped data present", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-2", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-2",
      rawBody: makePayload({
        caller_category: "wrong_number",
        buyer_name: "Tyrone",
        buyer_phone_number: "(555) 123-4567",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect(args.p_caller).toBeNull();
    expect(args.p_lead).toBeNull();
    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("no_action_needed");
  });

  it("flags review_status and forces a notification when spam/wrong_number looks like a real misclassification", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-3", already_existed: false }], error: null });
    // notifyOnCategories defaults to buyer/seller/existing_client/vendor/unclear —
    // spam is excluded, so a plain spam call would NOT normally notify.
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness({ notification_channels: ["email"] }),
      conversationId: "conv-3",
      rawBody: makePayload({
        caller_category: "spam",
        buyer_name: "Tyrone",
        buyer_area: "Fairfax",
        buyer_phone_number: "(555) 123-4567",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
    const misclassNotifications = args.p_notifications as { type: string; recipient: string; message_body: string }[];
    expect(misclassNotifications.map(({ type, recipient }) => ({ type, recipient }))).toEqual([
      { type: "email", recipient: "bo@example.com" },
    ]);
    // The frozen message says WHY this call notifies despite its category —
    // and carries the extracted-but-unstored contact so the flagged lead
    // is actually recoverable (audit #16). The number must NOT appear in
    // any stored record for a spam-classified call (p_caller/p_lead are
    // null), only in this notification.
    expect(misclassNotifications[0].message_body).toContain("Flagged for review");
    expect(misclassNotifications[0].message_body).toContain("+15551234567");
    expect(args.p_caller).toBeNull();
    expect(args.p_lead).toBeNull();
  });

  it("does not notify plain spam with no misclassification signal", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-4", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-4",
      rawBody: makePayload({ caller_category: "spam" }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).review_status).toBe("unreviewed");
    expect(args.p_notifications).toEqual([]);
  });

  it("populates only budget when the caller gave a price range but no area, and vice versa", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-budget-only", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-budget-only",
      rawBody: makePayload({ caller_category: "buyer", buyer_name: "Tyrone", buyer_budget: "~$1M" }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.areas_of_interest).toBeNull();
    expect(lead.budget).toBe("~$1M");
  });

  it("populates neither area nor budget when the caller gave neither", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-neither", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-neither",
      rawBody: makePayload({ caller_category: "buyer", buyer_name: "Tyrone" }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.areas_of_interest).toBeNull();
    expect(lead.budget).toBeNull();
  });

  it("respects the business's storage preferences for transcript/summary", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-5", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness({ store_transcripts: false, store_summaries: false }),
      conversationId: "conv-5",
      rawBody: makePayload({ caller_category: "unclear" }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const call = args.p_call as Record<string, unknown>;
    expect(call.transcript).toBeNull();
    expect(call.summary).toBeNull();
  });

  // Review pass 20 #3: the buyer's reason and timeline are two answers;
  // a "not" ending the reason must not cancel the timeline's window.
  it("a negatively phrased buyer reason does not cancel a short timeline (review pass 20, #3)", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-u", already_existed: false }], error: null });
    await processPostCallTranscription({
      supabase: makeMockSupabase(rpc),
      business: makeBusiness(),
      conversationId: "conv-urgency-join",
      rawBody: makePayload({
        caller_category: "buyer",
        buyer_name: "Dana",
        buyer_reason_for_calling: "Not happy renting anymore",
        buyer_timeline: "within 30 days",
      }),
      log: noopLog,
    });
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_lead as Record<string, unknown>).urgency).toBe("high");
  });

  // Review pass 20 #1: caller_summary is model-written summary content —
  // with store_summaries off it must reach neither leads.follow_up_action
  // nor any frozen notification body (both are stored rows).
  describe("store_summaries=false keeps the model's caller_summary out of the lead and the notification", () => {
    const SUMMARY = "Caller wants to discuss a private family matter.";
    async function run(category: string, storeSummaries: boolean, extra: Record<string, unknown> = {}) {
      const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-s", already_existed: false }], error: null });
      await processPostCallTranscription({
        supabase: makeMockSupabase(rpc),
        business: makeBusiness({ store_summaries: storeSummaries }),
        conversationId: `conv-sum-${category}-${storeSummaries}`,
        rawBody: makePayload({ caller_category: category, caller_name: "Dana", caller_summary: SUMMARY, ...extra }),
        log: noopLog,
      });
      const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
      const lead = args.p_lead as Record<string, unknown> | null;
      const bodies = ((args.p_notifications as Record<string, unknown>[] | null) ?? []).map((n) => String(n.message_body));
      return { lead, bodies };
    }

    it("unclear: summary stored and sent when the flag is on", async () => {
      const { lead, bodies } = await run("unclear", true);
      expect(lead?.follow_up_action).toBe(SUMMARY);
      expect(bodies.length).toBeGreaterThan(0);
      expect(bodies.some((b) => b.includes(SUMMARY))).toBe(true);
    });

    it("unclear: no summary anywhere when the flag is off", async () => {
      const { lead, bodies } = await run("unclear", false);
      expect(lead?.follow_up_action ?? null).toBeNull();
      expect(bodies.length).toBeGreaterThan(0);
      for (const b of bodies) expect(b).not.toContain(SUMMARY);
    });

    it("vendor: keeps the company (caller's own answer) but drops the summary when the flag is off", async () => {
      const { lead, bodies } = await run("vendor", false, { vendor_company: "Acme Roofing" });
      expect(lead?.follow_up_action).toBe("Company: Acme Roofing");
      for (const b of bodies) expect(b).not.toContain(SUMMARY);
    });
  });

  it("falls back to unclear (still notifying, per default notifyOnCategories) on a malformed caller_category", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-6", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-6",
      rawBody: makePayload({ caller_category: "not_a_real_category" }),
      log: noopLog,
    });

    expect(result.ok).toBe(true);
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).caller_category).toBe("unclear");
    // "unclear" is in the default notifyOnCategories list.
    expect((args.p_notifications as unknown[]).length).toBeGreaterThan(0);
  });

  it("surfaces the RPC's error message on failure rather than throwing", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: "db exploded" } });
    const supabase = makeMockSupabase(rpc);

    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-7",
      rawBody: makePayload({ caller_category: "buyer", buyer_name: "Tyrone" }),
      log: noopLog,
    });

    expect(result).toEqual({ ok: false, reason: "db exploded" });
  });

  it("uses the caller-stated callback number even when it differs from the Twilio caller ID", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-8", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-8",
      // Twilio caller ID is +15555550199 (set in makePayload's default
      // metadata); the caller explicitly asked to be reached elsewhere.
      rawBody: makePayload({
        caller_category: "buyer",
        buyer_name: "Tyrone",
        buyer_phone_number: "(555) 999-8888",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const caller = args.p_caller as Record<string, unknown>;
    expect(caller.phone).toBe("+15559998888");
    // calls.caller_phone still independently records the actual line the
    // call came from.
    expect((args.p_call as Record<string, unknown>).caller_phone).toBe("+15555550199");
  });

  it("does not treat Twilio caller ID as a usable callback number when the caller gave none", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-9", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-9",
      // caller_category=buyer but no buyer_phone_number at all — the
      // caller never gave/confirmed a callback number, even though Twilio
      // caller ID is present in metadata (as always).
      rawBody: makePayload({ caller_category: "buyer", buyer_name: "Tyrone" }),
      log: noopLog,
    });

    expect(result.ok).toBe(true);
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect(args.p_caller).toBeNull();
    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("incomplete");
  });

  it("falls back through buyer/seller phone and name when caller_category fails validation but type-specific fields are populated", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-10", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-10",
      rawBody: makePayload({
        // Malformed casing fails the strict allowlist check and falls back
        // to "unclear" — but buyer_* fields are still fully populated.
        caller_category: "Buyer",
        buyer_name: "Tyrone",
        buyer_phone_number: "(555) 123-4567",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).caller_category).toBe("unclear");
    const caller = args.p_caller as Record<string, unknown>;
    expect(caller).not.toBeNull();
    expect(caller.phone).toBe("+15551234567");
    expect(caller.name).toBe("Tyrone");
    // The downgrade must never be silent (twelfth pass): a
    // failed-validation category flags the call for human review — the
    // buyer detail/qualification/urgency it discarded are only
    // recoverable if someone is told to look.
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
    const lead = args.p_lead as Record<string, unknown> | null;
    if (lead !== null) {
      expect(lead.lead_type).toBe("other");
    }
    const notifications = args.p_notifications as { message_body: string }[];
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications[0].message_body).toContain("Flagged for review");
  });

  it("a MISSING caller_category with populated buyer fields flags for review — same silent-loss path, different entry point (thirteenth pass)", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-12", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-12",
      rawBody: makePayload({
        // No caller_category at all — but real buyer data was collected.
        buyer_name: "Maya",
        buyer_phone_number: "(555) 222-3333",
        buyer_area: "Reston",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).caller_category).toBe("unclear");
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
    const notifications = args.p_notifications as { message_body: string }[];
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications[0].message_body).toContain("Flagged for review");
  });

  it("a MISSING caller_category with NO collected signal stays unreviewed — ordinary partial answer, not a flag", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-13", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-13",
      rawBody: makePayload({}),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).review_status).toBe("unreviewed");
  });

  it("a recognized URGENT label downgraded by its evidence check flags for review (thirteenth pass)", async () => {
    // callback_from_bo with no Bo mention anywhere: the downgrade to
    // unclear stands (fail-closed), but the claimed-urgent call must not
    // vanish into an unreviewed low-urgency record.
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-14", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-14",
      rawBody: makePayload({
        caller_category: "buyer",
        buyer_name: "Ada",
        buyer_phone_number: "(555) 123-8888",
        callback_reason: "callback_from_bo", // no supporting evidence in the default summary
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.callback_reason).toBe("unclear"); // the downgrade itself stands
    const notifications = args.p_notifications as { message_body: string }[];
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications[0].message_body).toContain("Flagged for review");
  });

  it("existing_client_urgent without explicit urgency language in the caller's words flags for review (thirteenth pass)", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-15", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-15",
      rawBody: makePayload({
        caller_category: "existing_client",
        caller_name: "Sam",
        caller_phone_number: "(555) 444-5555",
        callback_reason: "existing_client_urgent",
        existing_client_expressed_urgency: "just checking in on my paperwork, no rush",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
  });

  it("an invalid callback_reason also flags the call for review (twelfth pass)", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-11", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-11",
      rawBody: makePayload({
        caller_category: "buyer",
        buyer_name: "Ada",
        buyer_phone_number: "(555) 123-9999",
        callback_reason: "Qualified_Buyer", // malformed casing — fails the strict allowlist
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
    const notifications = args.p_notifications as { message_body: string }[];
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications[0].message_body).toContain("Flagged for review");
  });

  it("also recovers buyer/seller contact fields when caller_category VALIDLY resolves to unclear (not just a malformed extraction)", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-12", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-12",
      rawBody: makePayload({
        // A genuine, validly-extracted "unclear" — not a formatting defect —
        // but the model still filled in buyer_* fields.
        caller_category: "unclear",
        seller_name: "Pat",
        seller_phone_number: "(555) 987-6543",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).caller_category).toBe("unclear");
    expect((args.p_call as Record<string, unknown>).review_status).toBe("unreviewed");
    const caller = args.p_caller as Record<string, unknown>;
    expect(caller).not.toBeNull();
    expect(caller.phone).toBe("+15559876543");
    expect(caller.name).toBe("Pat");
  });

  it("does not guess when buyer and seller fields disagree during unclear-category recovery — flags for review instead", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-13", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-13",
      rawBody: makePayload({
        caller_category: "unclear",
        buyer_name: "Tyrone",
        buyer_phone_number: "(555) 123-4567",
        seller_name: "Pat",
        seller_phone_number: "(555) 987-6543",
      }),
      log: noopLog,
    });

    expect(result.ok).toBe(true);
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    // Neither value is guessed — no caller row at all, since phone
    // couldn't be reconciled.
    expect(args.p_caller).toBeNull();
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("incomplete");
  });

  it("does not flag a conflict when buyer and seller fields happen to agree", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-14", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-14",
      rawBody: makePayload({
        caller_category: "unclear",
        buyer_name: "Tyrone",
        buyer_phone_number: "(555) 123-4567",
        seller_phone_number: "(555) 123-4567", // same number, not a conflict
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_call as Record<string, unknown>).review_status).toBe("unreviewed");
    const caller = args.p_caller as Record<string, unknown>;
    expect(caller.phone).toBe("+15551234567");
  });

  it("accepts a callback_from_bo claim when transcript_summary independently supports it", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-15", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-15",
      rawBody: {
        type: "post_call_transcription",
        data: {
          transcript: [],
          analysis: {
            data_collection_results: {
              caller_category: { data_collection_id: "caller_category", rationale: "x", value: "buyer" },
              callback_reason: { data_collection_id: "callback_reason", rationale: "x", value: "callback_from_bo" },
              buyer_name: { data_collection_id: "buyer_name", rationale: "x", value: "Tyrone" },
            },
            transcript_summary: "Caller explicitly says they're returning a call from Bo.",
          },
          metadata: {
            start_time_unix_secs: 1700000000,
            call_duration_secs: 90,
            phone_call: { agent_number: "+15555550100", external_number: "+15555550199", direction: "inbound" },
          },
        },
      },
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect((args.p_lead as Record<string, unknown>).callback_reason).toBe("callback_from_bo");
  });

  it("downgrades a callback_from_bo claim with no supporting transcript evidence to unclear", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-16", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-16",
      rawBody: makePayload({
        caller_category: "buyer",
        callback_reason: "callback_from_bo",
        buyer_name: "Tyrone",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    // makePayload's default transcript_summary is "A summary." — no Bo
    // evidence anywhere.
    expect((args.p_lead as Record<string, unknown>).callback_reason).toBe("unclear");
  });

  it("downgrades a callback_reason that contradicts caller_category to unclear, rather than trusting it at face value", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-11", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-11",
      // A plain buyer call, but the extraction contradictorily also
      // claims existing_client_urgent — should not be trusted, and must
      // not elevate urgency on that basis alone.
      rawBody: makePayload({
        caller_category: "buyer",
        callback_reason: "existing_client_urgent",
        buyer_name: "Tyrone",
        buyer_phone_number: "(555) 123-4567",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.callback_reason).toBe("unclear");
    expect(lead.urgency).not.toBe("high");
  });

  it("keeps existing_client_urgent and sets high urgency when the caller's own captured words support it", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-12", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-12",
      rawBody: makePayload({
        caller_category: "existing_client",
        callback_reason: "existing_client_urgent",
        existing_client_expressed_urgency: "our closing is Friday and this is urgent",
        caller_phone_number: "(555) 987-6543",
        caller_name: "Dana",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.callback_reason).toBe("existing_client_urgent");
    expect(lead.urgency).toBe("high");
  });

  it("downgrades existing_client_urgent and keeps urgency low when the caller's captured words contain no urgency/deadline language", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-13", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-13",
      // The live extraction labeled the call urgent, but what the caller
      // actually said carries no explicit urgency or deadline language —
      // the label alone must not elevate urgency.
      rawBody: makePayload({
        caller_category: "existing_client",
        callback_reason: "existing_client_urgent",
        existing_client_expressed_urgency: "just checking in on my file, no rush at all",
        caller_phone_number: "(555) 987-6543",
        caller_name: "Dana",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.callback_reason).toBe("unclear");
    expect(lead.urgency).toBe("low");
  });

  it("elevates urgency from the caller's own urgent words even when the model failed to label the call urgent", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-14", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-14",
      // No callback_reason at all — post-call processing makes its own
      // urgency determination from the captured text.
      rawBody: makePayload({
        caller_category: "existing_client",
        existing_client_expressed_urgency: "the inspection is tomorrow and I need an answer",
        caller_phone_number: "(555) 987-6543",
        caller_name: "Dana",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.callback_reason).toBe("unclear");
    expect(lead.urgency).toBe("high");
  });

  it("creates a caller record from a validated email alone when the caller gave no phone number", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-20", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-20",
      // A vendor who declined a callback number but gave an email —
      // previously dropped from structured records entirely.
      rawBody: makePayload({
        caller_category: "vendor",
        caller_name: "Pat",
        caller_email: "pat@vendorco.example.com",
      }),
      log: noopLog,
    });

    expect(result.ok).toBe(true);
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const caller = args.p_caller as Record<string, unknown>;
    expect(caller).not.toBeNull();
    expect(caller.phone).toBeNull();
    expect(caller.email).toBe("pat@vendorco.example.com");
    expect(caller.name).toBe("Pat");
    // An email-only caller is reachable — their message was taken.
    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("message_taken");
  });

  it("still sends the resolved caller on a retried delivery, so the RPC can relink an existing call to a corrected profile", async () => {
    // The relink itself happens inside record_post_call_result (SQL —
    // see 20260808140000: on the call-already-exists path, the call's
    // caller_id is updated to the caller this delivery resolved when they
    // differ). What THIS side must guarantee, and what this test pins
    // down, is the contract that makes that possible: the caller payload
    // is built and sent identically whether or not the call turns out to
    // already exist — never skipped on retry.
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-22", already_existed: true }], error: null });
    const supabase = makeMockSupabase(rpc);

    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-22",
      // A reconciled redelivery carrying a corrected callback number.
      rawBody: makePayload({
        caller_category: "buyer",
        buyer_name: "Tyrone",
        buyer_phone_number: "(555) 222-3333",
      }),
      log: noopLog,
    });

    expect(result).toEqual({ ok: true, callId: "call-22", alreadyExisted: true });
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    const caller = args.p_caller as Record<string, unknown>;
    expect(caller).not.toBeNull();
    expect(caller.phone).toBe("+15552223333");
  });

  it("still records no caller when neither a phone nor a valid email exists", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-21", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-21",
      // "pat at example" fails email validation — an unusable transcription
      // must not count as a contact method.
      rawBody: makePayload({
        caller_category: "vendor",
        caller_name: "Pat",
        caller_email: "pat at example",
      }),
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect(args.p_caller).toBeNull();
    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("incomplete");
  });
});

describe("processCallInitiationFailure", () => {
  it("records an error calls row and queues notifications on the business's channels", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-30", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    const result = await processCallInitiationFailure({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-30",
      failureReason: "no_agent_available",
      log: noopLog,
    });

    expect(result).toEqual({ ok: true, callId: "call-30", alreadyExisted: false });
    const [fnName, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    expect(fnName).toBe("record_post_call_result");
    expect(args.p_business_id).toBe(BUSINESS_ID);
    expect(args.p_conversation_id).toBe("conv-30");

    const call = args.p_call as Record<string, unknown>;
    expect(call.call_outcome).toBe("error");
    expect(call.caller_category).toBe("unclear");
    expect(call.caller_phone).toBeNull();
    // The one thing known about a failed inbound call is which line it
    // was aimed at — the business's own configured number.
    expect(call.called_phone).toBe("+15555550100");
    // makeBusiness has store_summaries: true, so the failure reason is
    // recorded where the business can see it.
    expect(call.summary).toBe("Call initiation failed: no_agent_available");

    expect(args.p_caller).toBeNull();
    expect(args.p_lead).toBeNull();
    const notifications = args.p_notifications as {
      type: string;
      recipient: string;
      message_body: string;
      message_subject: string;
    }[];
    expect(notifications.map(({ type, recipient }) => ({ type, recipient }))).toEqual([
      { type: "sms", recipient: "+15555550100" },
      { type: "email", recipient: "bo@example.com" },
    ]);
    // The failure notification's content is frozen too, and carries the
    // reported reason regardless of store_summaries (the message is
    // operational, not stored call content).
    expect(notifications[0].message_body).toContain("Reported reason: no_agent_available");
  });

  it("omits the failure-reason summary when the business has store_summaries disabled", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-31", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);

    await processCallInitiationFailure({
      supabase,
      business: makeBusiness({ store_summaries: false }),
      conversationId: "conv-31",
      failureReason: "no_agent_available",
      log: noopLog,
    });

    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    // calls_storage_preference_check would reject a non-null summary —
    // the reason stays available to operators in webhook_events.
    expect((args.p_call as Record<string, unknown>).summary).toBeNull();
    // The notification itself is NOT suppressed by storage preferences.
    expect((args.p_notifications as unknown[]).length).toBe(2);
  });

  it("fails without calling the RPC when the business has no phone_number to record as called_phone", async () => {
    const rpc = vi.fn();
    const supabase = makeMockSupabase(rpc);

    const result = await processCallInitiationFailure({
      supabase,
      business: makeBusiness({ phone_number: null }),
      conversationId: "conv-32",
      failureReason: "no_agent_available",
      log: noopLog,
    });

    expect(result.ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("extracted name survives an invalid contact number (2026-08-26)", () => {
  it("the notification names the caller even when the phone failed validation and no caller row exists", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [{ call_id: "call-nm", already_existed: false }], error: null });
    const supabase = makeMockSupabase(rpc);
    const result = await processPostCallTranscription({
      supabase,
      business: makeBusiness(),
      conversationId: "conv-nm",
      rawBody: makePayload({
        caller_category: "buyer",
        buyer_name: "Tarik",
        buyer_phone_number: "410-19-984", // 7 digits — unusable, correctly dropped
        buyer_area: "Fairfax",
      }),
      log: noopLog,
    });
    expect(result.ok).toBe(true);
    const [, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
    // No valid contact — no caller row (unchanged behavior).
    expect(args.p_caller).toBeNull();
    // But the SMS still says WHO called.
    const notifications = args.p_notifications as { message_body: string }[];
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications[0].message_body).toContain("Tarik");
    expect(notifications[0].message_body).toContain("no contact collected");
  });
});
