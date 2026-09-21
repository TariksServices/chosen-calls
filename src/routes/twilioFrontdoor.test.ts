/**
 * Route-level tests for the Twilio front-door webhook — request/response
 * behavior of src/routes/twilioFrontdoor.ts with dependencies supplied
 * through TwilioFrontdoorDeps.
 *
 * Pinned down:
 *   - forged/unsigned requests never reach tenant resolution (403)
 *   - a called number no business claims is rejected with <Reject/> —
 *     never guessed onto a tenant, never bridged
 *   - a resolved business bridges to ITS OWN phone_number, with the
 *     press-1 Play verb ahead of the Dial
 *   - fail-closed outcomes: missing auth token (503), lookup error and
 *     unusable agent line (<Reject/>), malformed To (400)
 *   - the real signature verifier is exercised end-to-end (not mocked)
 */

import { createHmac } from "node:crypto";
import { describe, it, expect, beforeEach } from "vitest";
import Fastify from "fastify";
import { twilioFrontdoorRoutes, type TwilioFrontdoorDeps } from "./twilioFrontdoor";
import { verifyTwilioSignature } from "../lib/twilioSignature";
import type { supabase as SupabaseClientInstance } from "../lib/supabase";
import { computeApprovedConfigSignature, type SignableBusinessRow } from "../lib/approvedConfigSignature";

const HMAC_KEY = "3f7a1c9e5b2d8460fa1b3c5d7e9f0a2b4c6d8e0f1a3b5c7d9e0f2a4b6c8d0e1f";

// A fully signed businesses row (every covered field), as the route's
// SIGNED_BUSINESS_SELECT returns it.
function signedBusiness(overrides: Partial<SignableBusinessRow> = {}): Record<string, unknown> {
  const row: SignableBusinessRow = {
    business_id: "biz-demo",
    greeting: "Thank you for calling, this is an automated assistant.",
    notification_recipient_phone: "+15555550100",
    notification_recipient_email: "owner@example.com",
    notification_channels: ["sms"],
    store_transcripts: false,
    store_recordings: false,
    store_summaries: false,
    data_retention_days: 90,
    identifies_as_automated_assistant: true,
    required_automated_disclosure_phrase: "automated assistant",
    calls_recorded: false,
    recording_legal_review_confirmed: false,
    agent_id: "agent_demo",
    approved_agent_version_id: "agtvrsn_1",
    approved_agent_environment: "production",
    previous_approved_agent_version_id: null,
    approved_agent_version_armed_at: null,
    frontdoor_number: "+14106508091",
    phone_number: AGENT_LINE,
    ...overrides,
  };
  return { ...row, approved_config_signature: computeApprovedConfigSignature(row, HMAC_KEY) };
}

const AUTH_TOKEN = "route-test-auth-token";
const HOST = "test.local";
const PATH = "/webhooks/twilio-frontdoor";
// Fastify's inject() requests arrive as http; the route reconstructs the
// URL from request.protocol + host header + path.
const SIGNED_URL = `http://${HOST}${PATH}`;

const FRONTDOOR = "+14106508091";
const AGENT_LINE = "+15717081709";

const state = {
  businesses: new Map<string, Record<string, unknown>>(),
  lookupError: null as { message: string } | null,
  lookupsByFrontdoor: [] as unknown[],
};

const mockSupabase = {
  from(table: string) {
    if (table !== "businesses") throw new Error(`unexpected table ${table}`);
    return {
      select: () => ({
        eq: (_col: string, frontdoor: unknown) => ({
          maybeSingle: async () => {
            state.lookupsByFrontdoor.push(frontdoor);
            if (state.lookupError) return { data: null, error: state.lookupError };
            return { data: state.businesses.get(String(frontdoor)) ?? null, error: null };
          },
        }),
      }),
    };
  },
} as unknown as typeof SupabaseClientInstance;

function sign(params: Record<string, string>, token: string = AUTH_TOKEN): string {
  const payload =
    SIGNED_URL +
    Object.keys(params)
      .sort()
      .map((k) => k + params[k])
      .join("");
  return createHmac("sha1", token).update(payload, "utf8").digest("base64");
}

async function buildApp(depsOverride: Partial<TwilioFrontdoorDeps> = {}) {
  const app = Fastify();
  await app.register(twilioFrontdoorRoutes, {
    deps: {
      verifyTwilioSignature,
      twilioAuthToken: AUTH_TOKEN,
      supabase: mockSupabase,
      approvedConfigHmacKey: HMAC_KEY,
      ...depsOverride,
    },
  });
  return app;
}

function post(
  app: Awaited<ReturnType<typeof buildApp>>,
  params: Record<string, string>,
  headers: Record<string, string> = {}
) {
  return app.inject({
    method: "POST",
    url: PATH,
    headers: {
      host: HOST,
      "content-type": "application/x-www-form-urlencoded",
      "x-twilio-signature": sign(params),
      ...headers,
    },
    payload: new URLSearchParams(params).toString(),
  });
}

const CALL_PARAMS = {
  CallSid: "CA0123456789",
  From: "+15555550142",
  To: FRONTDOOR,
  CallStatus: "ringing",
};

beforeEach(() => {
  state.businesses.clear();
  state.lookupError = null;
  state.lookupsByFrontdoor = [];
  state.businesses.set(FRONTDOOR, signedBusiness());
});

describe("POST /webhooks/twilio-frontdoor", () => {
  it("rejects a business whose approved-config signature does not verify — a re-pointed front door is never bridged (review pass 17, #6)", async () => {
    // Signed for a different front-door number: the same tamper a
    // database-only writer would do to steal another tenant's callers.
    const tampered = { ...signedBusiness({ frontdoor_number: "+14435550000" }), frontdoor_number: FRONTDOOR };
    state.businesses.set(FRONTDOOR, tampered);
    const app = await buildApp();
    const res = await post(app, CALL_PARAMS);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<Reject/>");
    // Unsigned row: same outcome.
    state.businesses.set(FRONTDOOR, { ...signedBusiness(), approved_config_signature: null });
    expect((await post(app, CALL_PARAMS)).body).toContain("<Reject/>");
  });

  it("bridges a genuine Twilio call: press-1 Play then Dial to the business's agent line", async () => {
    const app = await buildApp();
    const res = await post(app, CALL_PARAMS);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/xml");
    expect(res.body).toBe(
      '<?xml version="1.0" encoding="UTF-8"?><Response><Play digits="ww1"/><Pause length="2"/><Dial>+15717081709</Dial></Response>'
    );
  });

  it("resolves the tenant by the called number, not by anything the caller controls", async () => {
    const app = await buildApp();
    await post(app, CALL_PARAMS);
    expect(state.lookupsByFrontdoor).toEqual([FRONTDOOR]);
  });

  it("rejects a request with no signature header before any lookup (403)", async () => {
    const app = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: PATH,
      headers: { host: HOST, "content-type": "application/x-www-form-urlencoded" },
      payload: new URLSearchParams(CALL_PARAMS).toString(),
    });
    expect(res.statusCode).toBe(403);
    expect(state.lookupsByFrontdoor).toEqual([]);
  });

  it("rejects a forged signature (signed with the wrong token) before any lookup (403)", async () => {
    const app = await buildApp();
    const res = await post(app, CALL_PARAMS, { "x-twilio-signature": sign(CALL_PARAMS, "wrong-token") });
    expect(res.statusCode).toBe(403);
    expect(state.lookupsByFrontdoor).toEqual([]);
  });

  it("rejects a tampered body whose signature no longer matches (403)", async () => {
    const app = await buildApp();
    const tampered = { ...CALL_PARAMS, To: "+19999999999" };
    // Signature computed over the ORIGINAL params, body carries tampered ones.
    const res = await app.inject({
      method: "POST",
      url: PATH,
      headers: {
        host: HOST,
        "content-type": "application/x-www-form-urlencoded",
        "x-twilio-signature": sign(CALL_PARAMS),
      },
      payload: new URLSearchParams(tampered).toString(),
    });
    expect(res.statusCode).toBe(403);
  });

  it("returns 503 (not TwiML) when TWILIO_AUTH_TOKEN is not configured — fail closed, visibly", async () => {
    const app = await buildApp({ twilioAuthToken: "" });
    const res = await post(app, CALL_PARAMS);
    expect(res.statusCode).toBe(503);
    expect(state.lookupsByFrontdoor).toEqual([]);
  });

  it("rejects a missing or non-E.164 To with 400", async () => {
    const app = await buildApp();
    const noTo: Record<string, string> = { ...CALL_PARAMS };
    delete noTo.To;
    expect((await post(app, noTo)).statusCode).toBe(400);
    expect((await post(app, { ...CALL_PARAMS, To: "garbage" })).statusCode).toBe(400);
  });

  it("answers <Reject/> for a front-door number no business claims — never bridges", async () => {
    state.businesses.clear();
    const app = await buildApp();
    const res = await post(app, CALL_PARAMS);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<Reject/>");
    expect(res.body).not.toContain("<Dial>");
  });

  it("answers <Reject/> when the tenant lookup itself fails — never bridges on a guess", async () => {
    state.lookupError = { message: "connection refused" };
    const app = await buildApp();
    const res = await post(app, CALL_PARAMS);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("<Reject/>");
    expect(res.body).not.toContain("<Dial>");
  });

  it("answers <Reject/> when the business has no usable E.164 agent line", async () => {
    for (const badLine of [null, "", "not-a-number"]) {
      state.businesses.set(FRONTDOOR, signedBusiness({ business_id: "biz-demo", phone_number: badLine, frontdoor_number: FRONTDOOR }));
      const app = await buildApp();
      const res = await post(app, CALL_PARAMS);
      expect(res.statusCode).toBe(200);
      expect(res.body).toContain("<Reject/>");
      expect(res.body).not.toContain("<Dial>");
    }
  });
});
