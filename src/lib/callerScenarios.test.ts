/**
 * Scenario suite: one realistic end-to-end post-call webhook payload per
 * caller type (buyer, seller, existing_client, vendor, spam, wrong_number,
 * unclear), plus the backend footprint of the conversational edge cases the
 * system prompt handles live (silent caller, refused info, corrected
 * answer, mid-call disconnect).
 *
 * These run the REAL processPostCallTranscription pipeline against a mock
 * Supabase RPC — everything up to the database write is genuine extraction,
 * validation, qualification, and notification logic. What the AGENT says
 * during these calls is system-prompt behavior and can only be verified by
 * live test calls — TEST_PLAN.md tracks those as manual scenarios; this
 * file covers what the backend must do with each call's resulting webhook.
 *
 * Payloads mirror ElevenLabs' documented post_call_transcription shape
 * (see postCallExtraction.ts's header): realistic transcript turns,
 * data_collection_results keyed by §9.1's field identifiers, and
 * metadata.phone_call for the Twilio-reported numbers.
 */

import { describe, it, expect, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { processPostCallTranscription, type ResolvedBusinessForPostCall } from "./postCallProcessing";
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
    ...overrides,
  };
}

type Turn = { role: "agent" | "user"; message: string };

function dataCollection(values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    out[key] = { data_collection_id: key, rationale: "extracted from transcript", value };
  }
  return out;
}

function makeScenarioPayload(params: {
  transcript: Turn[];
  summary: string;
  dataCollectionValues: Record<string, unknown>;
  durationSecs?: number;
}): unknown {
  return {
    type: "post_call_transcription",
    data: {
      agent_id: "agent-checkmate-1",
      conversation_id: "scenario-conv",
      transcript: params.transcript,
      analysis: {
        data_collection_results: dataCollection(params.dataCollectionValues),
        transcript_summary: params.summary,
      },
      metadata: {
        start_time_unix_secs: 1754700000,
        call_duration_secs: params.durationSecs ?? 180,
        phone_call: {
          agent_number: "+15555550100",
          external_number: "+15555550199",
          direction: "inbound",
        },
      },
    },
  };
}

function makeMockSupabase(rpcImpl: (fn: string, args: unknown) => Promise<{ data: unknown; error: unknown }>) {
  return { rpc: vi.fn(rpcImpl) } as unknown as SupabaseClient<Database>;
}

function okRpc(callId: string) {
  return vi.fn().mockResolvedValue({ data: [{ call_id: callId, already_existed: false }], error: null });
}

const noopLog = { warn: vi.fn() };

async function runScenario(payload: unknown, business = makeBusiness(), callId = "scenario-call") {
  const rpc = okRpc(callId);
  const supabase = makeMockSupabase(rpc);
  const result = await processPostCallTranscription({
    supabase,
    business,
    conversationId: "scenario-conv",
    rawBody: payload,
    log: noopLog,
  });
  expect(result.ok).toBe(true);
  const [fnName, args] = rpc.mock.calls[0] as [string, Record<string, unknown>];
  expect(fnName).toBe("record_post_call_result");
  return args;
}

// ---------------------------------------------------------------------------
// Caller-type scenarios — one realistic call per category
// ---------------------------------------------------------------------------

describe("caller-type scenarios", () => {
  it("buyer: full qualification conversation produces a buyer lead, caller profile, and notifications", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "agent", message: "Thanks for calling Checkmate Group, how can I help you today?" },
          { role: "user", message: "Hi, I'm looking to buy a townhouse in the Fairfax area." },
          { role: "agent", message: "Great — could I get your name?" },
          { role: "user", message: "Marcus Webb." },
          { role: "agent", message: "And the best phone number to reach you?" },
          { role: "user", message: "703-555-2468." },
          { role: "agent", message: "That's 7-0-3, 5-5-5, 2-4-6-8 — is that right?" },
          { role: "user", message: "Yes." },
          { role: "agent", message: "Are you already working with an agent?" },
          { role: "user", message: "No, not yet." },
          { role: "agent", message: "Have you been preapproved for a mortgage?" },
          { role: "user", message: "Yes, up to 650." },
        ],
        summary:
          "Caller Marcus Webb wants to buy a townhouse in Fairfax, preapproved to $650k, not working with an agent, hoping to move within three months.",
        dataCollectionValues: {
          caller_category: "buyer",
          callback_reason: "qualified_buyer",
          buyer_name: "Marcus Webb",
          buyer_phone_number: "703-555-2468",
          buyer_already_working_with_agent: false,
          buyer_preapproval_status: "preapproved up to $650k",
          buyer_area: "Fairfax",
          buyer_budget: "$650k",
          buyer_reason_for_calling: "wants to buy a townhouse",
          buyer_timeline: "within three months",
        },
      })
    );

    const call = args.p_call as Record<string, unknown>;
    expect(call.caller_category).toBe("buyer");
    expect(call.call_outcome).toBe("message_taken");
    expect(call.review_status).toBe("unreviewed");

    const caller = args.p_caller as Record<string, unknown>;
    expect(caller.name).toBe("Marcus Webb");
    expect(caller.phone).toBe("+17035552468");

    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.lead_type).toBe("buyer");
    expect(lead.areas_of_interest).toBe("Fairfax");
    // The 2026-08-29 budget normalizer canonicalizes the k suffix
    // ("$650k" as extracted -> "$650K" as stored).
    expect(lead.budget).toBe("$650K");
    expect(lead.timeline).toBe("within three months");
    expect(lead.preapproval_status).toBe("preapproved up to $650k");
    // BUYER_QUALIFICATION_RULE_APPROVED is false in the real .env (Bo
    // hasn't signed off), so the calculated result overrides the model's
    // qualified_buyer label — fail-closed, per resolveCallbackReason.
    // Operator sign-off given 2026-08-26 (BUYER_QUALIFICATION_RULE_
    // APPROVED=true in the real .env): the calculated qualification now
    // CONFIRMS the model's qualified_buyer label instead of downgrading
    // it. The controlled (env-independent) coverage of both directions
    // stays in postCallExtraction.test.ts's reconciliation block.
    expect(lead.callback_reason).toBe("qualified_buyer");

    const notifications = args.p_notifications as { type: string; recipient: string; message_body: string }[];
    expect(notifications.map((n) => n.type).sort()).toEqual(["email", "sms"]);
    expect(notifications[0].message_body).toContain("Marcus Webb");
  });

  it("seller: listing conversation produces a seller lead with address, listing status, and timeline", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I'm thinking about selling my house on Maple Avenue." },
          { role: "agent", message: "I can help with that — could I get your name?" },
          { role: "user", message: "Rosa Delgado." },
          { role: "agent", message: "And the property address?" },
          { role: "user", message: "412 Maple Avenue, Vienna, Virginia." },
          { role: "user", message: "We're relocating for work this summer, so we'd like to list by June." },
          { role: "agent", message: "Are you already listed with another agent?" },
          { role: "user", message: "No." },
        ],
        summary: "Caller Rosa Delgado wants to sell 412 Maple Avenue in Vienna before a summer relocation.",
        dataCollectionValues: {
          caller_category: "seller",
          callback_reason: "unclear",
          seller_name: "Rosa Delgado",
          seller_phone_number: "(571) 555-8890",
          seller_property_address: "412 Maple Avenue, Vienna, VA",
          seller_reason_or_timeline: "relocating for work; wants to list by June",
          seller_already_listed_with_agent: false,
        },
      })
    );

    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.lead_type).toBe("seller");
    expect(lead.property_address).toBe("412 Maple Avenue, Vienna, VA");
    expect(lead.listing_status).toBe("not already listed");
    expect(lead.timeline).toBe("relocating for work; wants to list by June");
    expect((args.p_caller as Record<string, unknown>).phone).toBe("+15715558890");
    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("message_taken");
    expect((args.p_notifications as unknown[]).length).toBe(2);
  });

  it("existing client: urgent closing question gets high urgency from the caller's own words", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I'm a current client — our closing is Friday and I need an answer today, it's urgent." },
          { role: "agent", message: "I'll make sure the team gets this. Could I confirm your name and number?" },
          { role: "user", message: "Dana Okafor, 202-555-7712." },
        ],
        summary: "Existing client Dana Okafor has an urgent question about a closing scheduled for Friday.",
        dataCollectionValues: {
          caller_category: "existing_client",
          callback_reason: "existing_client_urgent",
          caller_name: "Dana Okafor",
          caller_phone_number: "202-555-7712",
          existing_client_expressed_urgency: "closing is Friday and I need an answer today, it's urgent",
        },
      })
    );

    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.lead_type).toBe("other");
    expect(lead.callback_reason).toBe("existing_client_urgent");
    expect(lead.urgency).toBe("high");
    const caller = args.p_caller as Record<string, unknown>;
    expect(caller.existing_or_new).toBe("existing");
    expect(caller.phone).toBe("+12025557712");
    expect((args.p_notifications as unknown[]).length).toBe(2);
  });

  it("vendor: contractor leaving a message gets a caller profile and a lead carrying the company", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "This is Sam from Beacon Home Inspections about Thursday's inspection report." },
          { role: "agent", message: "I can pass that along — what's the best number to reach you?" },
          { role: "user", message: "571-555-0033." },
        ],
        summary: "Sam from Beacon Home Inspections called about delivering Thursday's inspection report.",
        dataCollectionValues: {
          caller_category: "vendor",
          callback_reason: "unclear",
          caller_name: "Sam Reyes",
          caller_phone_number: "571-555-0033",
          vendor_company: "Beacon Home Inspections",
          caller_summary: "wants to hand off Thursday's inspection report",
        },
      })
    );

    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.lead_type).toBe("other");
    expect(lead.follow_up_action).toBe("Company: Beacon Home Inspections — wants to hand off Thursday's inspection report");
    expect((args.p_caller as Record<string, unknown>).name).toBe("Sam Reyes");
    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("message_taken");
  });

  it("spam: robocall produces no caller, no lead, no notification — only the call record", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "We've been trying to reach you about your car's extended warranty." },
          { role: "agent", message: "This line is for Checkmate Group real estate. I'm going to end the call now." },
        ],
        summary: "Automated robocall about an extended car warranty; agent ended the call.",
        durationSecs: 25,
        dataCollectionValues: {
          caller_category: "spam",
          callback_reason: "unclear",
        },
      })
    );

    expect((args.p_call as Record<string, unknown>).caller_category).toBe("spam");
    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("no_action_needed");
    expect((args.p_call as Record<string, unknown>).review_status).toBe("unreviewed");
    expect(args.p_caller).toBeNull();
    expect(args.p_lead).toBeNull();
    expect(args.p_notifications).toEqual([]);
  });

  it("wrong number: misdial produces no caller, no lead, no notification", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "Is this Luigi's Pizza?" },
          { role: "agent", message: "No — this is Checkmate Group, a real estate team. It sounds like you may have the wrong number." },
          { role: "user", message: "Oh, sorry about that." },
        ],
        summary: "Caller was trying to reach a pizza restaurant; wrong number.",
        durationSecs: 20,
        dataCollectionValues: {
          caller_category: "wrong_number",
          callback_reason: "unclear",
        },
      })
    );

    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("no_action_needed");
    expect(args.p_caller).toBeNull();
    expect(args.p_lead).toBeNull();
    expect(args.p_notifications).toEqual([]);
  });

  it("unclear: vague call with a shared contact still records the caller and notifies", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "Yeah, someone from your office called me last week, I think? About a property thing." },
          { role: "agent", message: "I can have someone follow up. Could I get your name and the best number to reach you?" },
          { role: "user", message: "Jordan, 703-555-6161." },
        ],
        summary: "Caller Jordan was unclear about the purpose — possibly returning an earlier call about a property.",
        dataCollectionValues: {
          caller_category: "unclear",
          callback_reason: "unclear",
          caller_name: "Jordan",
          caller_phone_number: "703-555-6161",
          caller_summary: "possibly returning an earlier call about a property",
        },
      })
    );

    expect((args.p_call as Record<string, unknown>).caller_category).toBe("unclear");
    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("message_taken");
    const caller = args.p_caller as Record<string, unknown>;
    expect(caller.name).toBe("Jordan");
    expect(caller.phone).toBe("+17035556161");
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.lead_type).toBe("other");
    expect(lead.follow_up_action).toBe("possibly returning an earlier call about a property");
    // unclear is in the default notify list — a vague-but-real caller must
    // not be silently dropped.
    expect((args.p_notifications as unknown[]).length).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// Conversational edge cases — the backend footprint of calls the system
// prompt handles live (§7a and related sections). What the agent SAYS in
// these calls is manual live-call territory; what the backend must WRITE
// afterward is pinned down here.
// ---------------------------------------------------------------------------

describe("conversational edge-case footprints", () => {
  it("silent caller: records an unclear/incomplete call, no caller profile, and a labeled no_response placeholder lead", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "agent", message: "Thanks for calling Checkmate Group, how can I help you today?" },
          { role: "agent", message: "Hello — are you still there?" },
          { role: "agent", message: "It seems we may have been disconnected. Feel free to call back any time. Goodbye." },
        ],
        summary: "Caller never responded; agent ended the call after two prompts.",
        durationSecs: 40,
        // The extraction model has nothing to extract — no data collection
        // values at all. caller_category fails validation and falls back
        // to "unclear" (fail-safe), which is exactly right for a silent
        // call.
        dataCollectionValues: {},
      })
    );

    const call = args.p_call as Record<string, unknown>;
    expect(call.caller_category).toBe("unclear");
    expect(call.call_outcome).toBe("incomplete");
    expect(args.p_caller).toBeNull();
    // The lead row is kept as the call's placeholder record — labeled
    // 'no_response' (not the generic 'other') with an honest description,
    // per TEST_PLAN.md's silent-caller row and 20260808230000.
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.lead_type).toBe("no_response");
    expect(lead.follow_up_action).toBe(
      "No response from caller — the call connected but the caller never spoke and no information was collected."
    );
  });

  it("extraction failure is NOT silence: a substantive user transcript with empty Data Collection stays 'other', never 'no_response'", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "agent", message: "Thanks for calling Checkmate Group, how can I help you today?" },
          { role: "user", message: "Hi, I'm calling about the house on Elm Street — I'd like to make an offer." },
          { role: "agent", message: "Great — could I get your name?" },
          { role: "user", message: "It's Alex Moreau, 703-555-4321." },
        ],
        summary: "Caller Alex Moreau wants to make an offer on the Elm Street property.",
        // The caller clearly spoke, but the extraction came back with
        // nothing — an extraction problem, not caller silence. The lead
        // must keep the generic unclear/other footprint and must NOT
        // claim the caller never spoke.
        dataCollectionValues: {},
      })
    );

    const call = args.p_call as Record<string, unknown>;
    expect(call.caller_category).toBe("unclear");
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.lead_type).toBe("other");
    // No fabricated silence claim — with nothing extracted and the
    // caller having spoken, the honest value here is null, not a
    // "caller never spoke" description.
    expect(lead.follow_up_action).toBeNull();
  });

  it("caller refuses contact info: buyer with a name but no number records the call as incomplete with no caller profile", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I'm interested in buying but I'd rather not give out my number." },
          { role: "agent", message: "No problem — thanks for calling, have a good day." },
        ],
        summary: "Prospective buyer declined to share a callback number.",
        dataCollectionValues: {
          caller_category: "buyer",
          callback_reason: "unclear",
          buyer_name: "Chris",
          buyer_reason_for_calling: "interested in buying",
        },
      })
    );

    const call = args.p_call as Record<string, unknown>;
    expect(call.caller_category).toBe("buyer");
    // No usable contact method — the backend must not fabricate
    // reachability (no Twilio-caller-ID fallback; see postCallProcessing).
    expect(call.call_outcome).toBe("incomplete");
    expect(args.p_caller).toBeNull();
  });

  it("caller corrects an answer mid-call: only the final corrected value is persisted", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "My number is 703-555-1111." },
          { role: "agent", message: "That's 7-0-3, 5-5-5, 1-1-1-1 — is that right?" },
          { role: "user", message: "Actually no, sorry — it's 703-555-2222." },
          { role: "agent", message: "Thanks — 7-0-3, 5-5-5, 2-2-2-2. Correct?" },
          { role: "user", message: "Yes, that's it." },
        ],
        summary: "Buyer corrected their callback number during confirmation.",
        dataCollectionValues: {
          caller_category: "buyer",
          callback_reason: "unclear",
          buyer_name: "Priya",
          // Data Collection runs on the finished transcript, so the field
          // carries the corrected value — the backend persists exactly
          // that, never the superseded one.
          buyer_phone_number: "703-555-2222",
        },
      })
    );

    expect((args.p_caller as Record<string, unknown>).phone).toBe("+17035552222");
  });

  it("mid-call disconnect: partial data still records what was collected, honestly marked incomplete", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I want to sell my condo—" ,},
          { role: "agent", message: "Hello — are you still there?" },
        ],
        summary: "Call dropped before any contact information was collected; caller had mentioned selling a condo.",
        durationSecs: 35,
        dataCollectionValues: {
          caller_category: "seller",
          callback_reason: "unclear",
        },
      })
    );

    const call = args.p_call as Record<string, unknown>;
    expect(call.caller_category).toBe("seller");
    expect(call.call_outcome).toBe("incomplete");
    expect(args.p_caller).toBeNull();
    // seller is in the default notify list — Bo still hears about a real
    // seller whose call dropped, even with nothing to call back.
    expect((args.p_notifications as unknown[]).length).toBe(2);
  });
});

describe("withdrawn callback consent", () => {
  it("drops the confirmed number, flags for review, and tells Bo do-not-call when the caller withdrew permission", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I want to buy a house. I'm Alex, 703-555-9911." },
          { role: "agent", message: "That's 7-0-3, 5-5-5, 9-9-1-1 — is that correct?" },
          { role: "user", message: "Yes. Actually, you know what — don't call me. I'll call you back myself." },
          { role: "agent", message: "Understood — no one will call you." },
        ],
        summary: "Buyer Alex gave a number, then withdrew permission to be called back.",
        dataCollectionValues: {
          caller_category: "buyer",
          callback_reason: "unclear",
          buyer_name: "Alex",
          buyer_phone_number: "703-555-9911",
          callback_permission_withdrawn: true,
        },
      })
    );

    // Stored on the call for the dashboard marker (review pass 17, #7).
    expect((args.p_call as Record<string, unknown>).callback_permission_withdrawn).toBe(true);
    // The withdrawn number must not be stored as an actionable contact.
    expect(args.p_caller).toBeNull();
    // Flagged so a hallucinated withdrawal is human-recoverable.
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
    // No usable contact -> honest incomplete outcome.
    expect((args.p_call as Record<string, unknown>).call_outcome).toBe("incomplete");
    // Bo's message must say do-not-call and must NOT claim a promised callback.
    const notifications = args.p_notifications as { message_body: string }[];
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications[0].message_body).toContain("WITHDREW callback permission");
    expect(notifications[0].message_body).not.toContain("A callback was promised");
    expect(notifications[0].message_body).not.toContain("+17035559911");
  });

  it("withdrawal drops the EMAIL too — 'no one will call you' means no follow-up contact at all (audit #4)", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I'm a vendor, reach me at pat@vendorco.example.com." },
          { role: "user", message: "Actually don't contact me, I'll follow up myself." },
          { role: "agent", message: "Understood — no one will call you." },
        ],
        summary: "Vendor gave an email, then withdrew permission to be contacted.",
        dataCollectionValues: {
          caller_category: "vendor",
          callback_reason: "unclear",
          caller_name: "Pat",
          caller_email: "pat@vendorco.example.com",
          callback_permission_withdrawn: true,
        },
      })
    );
    // No caller row at all — the email must not be stored as actionable.
    expect(args.p_caller).toBeNull();
    const notifications = args.p_notifications as { message_body: string }[];
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications[0].message_body).not.toContain("pat@vendorco.example.com");
    expect(notifications[0].message_body).toContain("WITHDREW callback permission");
  });

  it("withdrawal beats the misclassification safety net: flagged spam-with-buyer-signals surfaces NO recovered contact (audit #3)", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I want to buy in Fairfax, I'm Alex, 703-555-9911. Don't call me though." },
          { role: "agent", message: "Understood — no one will call you." },
        ],
        summary: "Classified spam but mentions buying a house in Fairfax; caller withdrew callback permission.",
        dataCollectionValues: {
          caller_category: "spam",
          callback_reason: "unclear",
          buyer_name: "Alex",
          buyer_area: "Fairfax",
          buyer_phone_number: "703-555-9911",
          callback_permission_withdrawn: true,
        },
      })
    );
    // Still flagged (both safety nets fired) with nothing stored...
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
    expect(args.p_caller).toBeNull();
    // ...but the notification must NOT hand Bo the withdrawn number, even
    // via the misclassification-recovery line, and must lead with do-not-contact.
    const notifications = args.p_notifications as { message_body: string }[];
    expect(notifications.length).toBeGreaterThan(0);
    expect(notifications[0].message_body).not.toContain("+17035559911");
    expect(notifications[0].message_body).not.toContain("Extracted contact");
    expect(notifications[0].message_body).toContain("do NOT contact them");
  });

  it("does not drop the number when the field is absent or false", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [{ role: "user", message: "I'm Alex, 703-555-9911, call me back." }],
        summary: "Normal buyer call, no withdrawal.",
        dataCollectionValues: {
          caller_category: "buyer",
          callback_reason: "unclear",
          buyer_name: "Alex",
          buyer_phone_number: "703-555-9911",
          callback_permission_withdrawn: false,
        },
      })
    );
    expect((args.p_caller as Record<string, unknown>).phone).toBe("+17035559911");
    expect((args.p_call as Record<string, unknown>).review_status).toBe("unreviewed");
  });
});

describe("self-number callback guard", () => {
  // Observed live 2026-08-29: a caller recited the business's own line
  // as their callback number; it validated as real E.164, the agent
  // read it back, the caller confirmed — nothing upstream can catch it.
  it("flags a call whose stated callback number is the business's own line and never recommends calling it", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I'm Sam, looking to buy. My number is 555-555-0100." },
          { role: "agent", message: "That's 5-5-5, 5-5-5, 0-1-0-0 — is that correct?" },
          { role: "user", message: "Correct." },
        ],
        summary: "Buyer Sam gave the business's own phone number as the callback number.",
        dataCollectionValues: {
          caller_category: "buyer",
          callback_reason: "unclear",
          buyer_name: "Sam",
          // Same digits as makeScenarioPayload's agent_number (+15555550100).
          buyer_phone_number: "555-555-0100",
        },
      })
    );

    // The number stays stored (flag, not drop — the record shows what
    // was said), but the call is flagged for a human look.
    expect((args.p_caller as Record<string, unknown>).phone).toBe("+15555550100");
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
    const notifications = args.p_notifications as { type: string; message_body: string }[];
    expect(notifications.length).toBeGreaterThan(0);
    for (const n of notifications) {
      // Full body says "business's own line"; the short SMS form says
      // "your own line" — both warn, neither recommends the callback.
      expect(n.message_body).toMatch(/own line/);
      // Must NOT tell the owner to call the business's own number back.
      expect(n.message_body).not.toContain("call back at");
      expect(n.message_body).not.toMatch(/Next: .*call back\./);
    }
  });

  it("flags a callback number that is the business's Google Voice front-door number too (review pass 16, #8)", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I'm Sam, looking to buy. Call me back at 443-351-6686." },
          { role: "agent", message: "That's 4-4-3, 3-5-1, 6-6-8-6 — is that correct?" },
          { role: "user", message: "Correct." },
        ],
        summary: "Buyer Sam gave the business's front-door number as the callback number.",
        dataCollectionValues: { caller_category: "buyer", callback_reason: "unclear", buyer_name: "Sam", buyer_phone_number: "443-351-6686" },
      }),
      makeBusiness({ frontdoor_number: "+14433516686" })
    );
    expect((args.p_call as Record<string, unknown>).review_status).toBe("flagged");
    const notifications = args.p_notifications as { message_body: string }[];
    for (const n of notifications) expect(n.message_body).toMatch(/own line/);
  });

  it("does not flag a normal distinct callback number", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I'm Pat, looking to buy. My number is 703-555-9911." },
          { role: "agent", message: "That's 7-0-3, 5-5-5, 9-9-1-1 — is that correct?" },
          { role: "user", message: "Yes." },
        ],
        summary: "Buyer Pat gave a normal callback number.",
        dataCollectionValues: {
          caller_category: "buyer",
          callback_reason: "unclear",
          buyer_name: "Pat",
          buyer_phone_number: "703-555-9911",
        },
      })
    );
    expect((args.p_call as Record<string, unknown>).review_status).toBe("unreviewed");
    const notifications = args.p_notifications as { message_body: string }[];
    expect(notifications[0].message_body).not.toContain("business's own line");
  });
});

describe("rental three-column reuse (2026-09-02)", () => {
  // Once the extraction descriptions ship (next batched agent patch),
  // a rental inquiry arrives as category "unclear" WITH the three
  // generic buyer_* source fields filled. The backend must surface
  // them in the lead columns and the SMS — without reclassifying,
  // flagging, or qualifying anything.
  it("unclear rental with area/budget/looking-for fills the three generic columns and SMS lines", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "I'm looking to rent a place in Severn, around 2,000 a month." },
          { role: "agent", message: "The team can definitely help with rental questions — let me take your details." },
          { role: "user", message: "Jordan, 703-555-8822." },
        ],
        summary: "The caller is looking to rent a place in Severn for about $2,000 a month.",
        dataCollectionValues: {
          caller_category: "unclear",
          callback_reason: "unclear",
          caller_name: "Jordan",
          caller_phone_number: "703-555-8822",
          buyer_area: "Severn",
          buyer_budget: "2,000 a month",
          buyer_property_requirements: "an apartment or house to rent",
        },
      })
    );

    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.lead_type).toBe("other");
    expect(lead.areas_of_interest).toBe("Severn");
    // The monthly-rent guard keeps the amount un-K'd.
    expect(lead.budget).toBe("2,000 a month");
    expect(lead.property_requirements).toBe("an apartment or house to rent");
    // No buyer-only leakage, no flags, no qualification.
    expect(lead.preapproval_status).toBeNull();
    expect((args.p_call as Record<string, unknown>).caller_category).toBe("unclear");
    expect((args.p_call as Record<string, unknown>).review_status).toBe("unreviewed");
    const notifications = args.p_notifications as { type: string; message_body: string; message_subject: string }[];
    expect(notifications.length).toBeGreaterThan(0);
    // Every channel carries the area; the three generic detail lines ride
    // the FULL body (email/dashboard), not the short SMS alert (2026-09-11).
    for (const n of notifications) expect(n.message_body).toContain("Area: Severn");
    const email = notifications.find((n) => n.type === "email");
    expect(email).toBeDefined();
    expect(email!.message_body).toContain("Looking for: an apartment or house to rent");
    expect(email!.message_body).toContain("Budget: 2,000 a month");
    expect(notifications[0].message_subject).not.toContain("Buyer");
  });

  it("an ordinary unclear caller without those fields stays all-null exactly as before", async () => {
    const args = await runScenario(
      makeScenarioPayload({
        transcript: [
          { role: "user", message: "Hi, I had a question about the neighborhood." },
          { role: "user", message: "Sam, 703-555-7711." },
        ],
        summary: "Caller had a general neighborhood question.",
        dataCollectionValues: {
          caller_category: "unclear",
          callback_reason: "unclear",
          caller_name: "Sam",
          caller_phone_number: "703-555-7711",
        },
      })
    );
    const lead = args.p_lead as Record<string, unknown>;
    expect(lead.areas_of_interest).toBeNull();
    expect(lead.budget).toBeNull();
    expect(lead.property_requirements).toBeNull();
    const notifications = args.p_notifications as { message_body: string }[];
    expect(notifications[0].message_body).not.toContain("Looking for:");
    expect(notifications[0].message_body).not.toContain("Area:");
    expect(notifications[0].message_body).not.toContain("Budget:");
  });
});
