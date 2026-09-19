/**
 * Route tests for the Twilio inbound STOP/START receiver
 * (src/routes/twilioSmsInbound.ts, review pass 19 #14):
 *   - forged posts never touch the register (403)
 *   - STOP from a business's recipient is recorded and the operator is
 *     texted once, naming the business, with no caller data
 *   - START lifts the opt-out and the operator is told texts resume
 *   - a non-keyword message is ignored with an empty TwiML
 *   - STOP from the operator's own number is recorded, nobody is texted
 *   - malformed From (400), blank auth token (503), register write
 *     failure (500)
 */

import { createHmac } from "node:crypto";
import { describe, it, expect, beforeEach } from "vitest";
import Fastify from "fastify";
import { twilioSmsInboundRoutes, type TwilioSmsInboundDeps } from "./twilioSmsInbound";
import { verifyTwilioSignature } from "../lib/twilioSignature";
import type { supabase as SupabaseClientInstance } from "../lib/supabase";
import type { SmsProvider } from "../lib/notificationProviders";

const AUTH_TOKEN = "route-test-auth-token";
const HOST = "test.local";
const PATH = "/webhooks/twilio-sms-inbound";
const SIGNED_URL = `http://${HOST}${PATH}`;
const NOW = new Date("2026-09-19T14:00:00.000Z");
const SABRINA = "+15555550177";
const OPERATOR = "+15555550142";

const state = {
  optOuts: new Map<string, Record<string, unknown>>(),
  optOutWriteError: null as null | string,
  alerts: [] as Record<string, unknown>[],
  businesses: [{ business_id: "biz-1", name: "Sabrina McKinney with Keller Williams", notification_recipient_phone: SABRINA }],
};

const mockSupabase = {
  rpc: async (name: string, args: Record<string, unknown>) => {
    if (name !== "claim_operator_alert") throw new Error(`unexpected rpc ${name}`);
    const a = state.alerts.find((x) => x.alert_id === args.p_alert_id && x.delivery_status === "pending");
    return { data: a ? [a] : [], error: null };
  },
  from: (table: string) => {
    if (table === "sms_opt_outs") {
      return {
        upsert: async (payload: Record<string, unknown>) => {
          if (state.optOutWriteError) return { error: { message: state.optOutWriteError } };
          state.optOuts.set(String(payload.phone), payload);
          return { error: null };
        },
        update: (payload: Record<string, unknown>) => ({
          eq: (_c: string, phone: unknown) => ({
            select: async () => {
              if (state.optOutWriteError) return { data: null, error: { message: state.optOutWriteError } };
              const row = state.optOuts.get(String(phone));
              if (!row) return { data: [], error: null };
              Object.assign(row, payload);
              return { data: [{ phone }], error: null };
            },
          }),
        }),
      };
    }
    if (table === "businesses") {
      return {
        select: () => ({
          eq: async (_c: string, phone: unknown) => ({
            data: state.businesses.filter((b) => b.notification_recipient_phone === phone).map((b) => ({ business_id: b.business_id, name: b.name })),
            error: null,
          }),
        }),
      };
    }
    if (table === "operator_alerts") {
      return {
        upsert: (payload: Record<string, unknown>) => ({
          select: async () => {
            if (state.alerts.some((a) => a.dedupe_key === payload.dedupe_key)) return { data: [], error: null };
            const a = { alert_id: `alert-${state.alerts.length + 1}`, delivery_status: "pending", attempts: 0, next_attempt_at: new Date(0).toISOString(), ...payload };
            state.alerts.push(a);
            return { data: [{ alert_id: a.alert_id }], error: null };
          },
        }),
        select: () => ({ eq: (_c: string, v: unknown) => ({ maybeSingle: async () => { const a = state.alerts.find((x) => x.dedupe_key === v); return { data: a ? { alert_id: a.alert_id } : null, error: null }; } }) }),
        update: (payload: Record<string, unknown>) => {
          const f: Record<string, unknown> = {};
          const chain = {
            eq: (c: string, v: unknown) => { f[c] = v; return chain; },
            then: (resolve: (v: { error: null }) => void) => {
              const a = state.alerts.find((x) => x.alert_id === f.alert_id && x.delivery_status === f.delivery_status);
              if (a) Object.assign(a, payload);
              resolve({ error: null });
            },
          };
          return chain;
        },
      };
    }
    throw new Error(`unexpected table ${table}`);
  },
} as unknown as typeof SupabaseClientInstance;

function makeSms(): SmsProvider & { sent: { to: string; body: string }[] } {
  const sent: { to: string; body: string }[] = [];
  return { name: "mock", sent, send: async (args) => { sent.push({ to: args.to, body: args.body }); return { ok: true, providerMessageId: "SMop" }; } };
}

function sign(params: Record<string, string>, token = AUTH_TOKEN): string {
  const data = SIGNED_URL + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return createHmac("sha1", token).update(data).digest("base64");
}

async function buildApp(depsOverride: Partial<TwilioSmsInboundDeps> = {}) {
  const app = Fastify();
  const sms = makeSms();
  await app.register(twilioSmsInboundRoutes, {
    deps: { verifyTwilioSignature, twilioAuthToken: AUTH_TOKEN, supabase: mockSupabase, alertSms: sms, operatorPhone: OPERATOR, now: () => NOW, ...depsOverride },
  });
  return { app, sms };
}

function post(app: Awaited<ReturnType<typeof buildApp>>["app"], params: Record<string, string>, headers: Record<string, string> = {}) {
  return app.inject({ method: "POST", url: PATH, headers: { host: HOST, "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sign(params), ...headers }, payload: new URLSearchParams(params).toString() });
}

const STOP = { From: SABRINA, To: "+15717081709", Body: "STOP", MessageSid: "SMin0123456789abcdef0123456789abcd", AccountSid: "ACxxxx" };

beforeEach(() => {
  state.optOuts.clear();
  state.optOutWriteError = null;
  state.alerts = [];
});

describe("POST /webhooks/twilio-sms-inbound", () => {
  it("rejects a forged post before touching the register", async () => {
    const { app, sms } = await buildApp();
    const res = await post(app, STOP, { "x-twilio-signature": sign(STOP, "wrong") });
    expect(res.statusCode).toBe(403);
    expect(state.optOuts.size).toBe(0);
    expect(sms.sent).toEqual([]);
  });

  it("records STOP from a client's recipient and texts the operator once, naming the business", async () => {
    const { app, sms } = await buildApp();
    const res = await post(app, STOP);
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/xml");
    expect(res.body).toBe('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
    expect(state.optOuts.get(SABRINA)).toMatchObject({ source: "inbound_stop", last_keyword: "STOP", revoked_at: null });
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0].to).toBe(OPERATOR);
    expect(sms.sent[0].body).toContain("Sabrina McKinney with Keller Williams replied STOP");
    expect(sms.sent[0].body).not.toContain(SABRINA);
    expect(sms.sent[0].body).toMatch(/Reply STOP to opt out\.$/);
    expect(state.alerts[0]).toMatchObject({ kind: "sms_opt_out", delivery_status: "sent" });
    // Same minute, same number: the alert dedupes.
    await post(app, STOP);
    expect(sms.sent).toHaveLength(1);
  });

  it("START lifts the opt-out and tells the operator texts resume", async () => {
    const { app, sms } = await buildApp();
    await post(app, STOP);
    const res = await post(app, { ...STOP, Body: "start" });
    expect(res.statusCode).toBe(200);
    expect(state.optOuts.get(SABRINA)).toMatchObject({ revoked_at: NOW.toISOString(), last_keyword: "start" });
    expect(sms.sent).toHaveLength(2);
    expect(sms.sent[1].body).toContain("replied START");
  });

  it("START from a number that was never opted out changes nothing and texts nobody", async () => {
    const { app, sms } = await buildApp();
    const res = await post(app, { ...STOP, Body: "START" });
    expect(res.statusCode).toBe(200);
    expect(sms.sent).toEqual([]);
  });

  it("ignores a non-keyword message with an empty TwiML and no writes", async () => {
    const { app, sms } = await buildApp();
    const res = await post(app, { ...STOP, Body: "is this the office?" });
    expect(res.statusCode).toBe(200);
    expect(state.optOuts.size).toBe(0);
    expect(sms.sent).toEqual([]);
  });

  it("STOP from the operator's own number is recorded but no alert is attempted", async () => {
    const { app, sms } = await buildApp();
    const res = await post(app, { ...STOP, From: OPERATOR });
    expect(res.statusCode).toBe(200);
    expect(state.optOuts.has(OPERATOR)).toBe(true);
    expect(sms.sent).toEqual([]);
    expect(state.alerts).toEqual([]);
  });

  it("STOP from an unknown number is recorded and the operator text names only the last two digits", async () => {
    const { app, sms } = await buildApp();
    await post(app, { ...STOP, From: "+12025550199" });
    expect(sms.sent[0].body).toContain("a number ending in 99 replied STOP");
    expect(sms.sent[0].body).not.toContain("+12025550199");
  });

  it("fails closed: malformed From (400), blank auth token (503), register write error (500)", async () => {
    const { app } = await buildApp();
    expect((await post(app, { ...STOP, From: "not-a-number" })).statusCode).toBe(400);
    const { app: noToken } = await buildApp({ twilioAuthToken: "" });
    expect((await post(noToken, STOP)).statusCode).toBe(503);
    state.optOutWriteError = "db down";
    expect((await post(app, STOP)).statusCode).toBe(500);
  });
});
