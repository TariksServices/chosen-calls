/**
 * Route-level tests for the Twilio SMS delivery-receipt webhook
 * (src/routes/twilioSmsStatus.ts):
 *   - forged/unsigned receipts never touch the outbox (403)
 *   - a 'delivered' receipt is applied and no one is texted
 *   - the FIRST 'undelivered' receipt texts the operator, naming the
 *     business, with a per-notification idempotency key
 *   - a no-op transition (duplicate / out-of-order) texts no one
 *   - an unknown Message SID is ignored (204), never an error
 *   - fail-closed: blank auth token (503), malformed receipt (400),
 *     database error (500); a missing operator channel still applies
 *     the receipt
 */

import { createHmac } from "node:crypto";
import { describe, it, expect, beforeEach } from "vitest";
import Fastify from "fastify";
import { twilioSmsStatusRoutes, composeUndeliveredOperatorSms, type TwilioSmsStatusDeps } from "./twilioSmsStatus";
import { verifyTwilioSignature } from "../lib/twilioSignature";
import type { supabase as SupabaseClientInstance } from "../lib/supabase";
import type { SmsProvider } from "../lib/notificationProviders";

const AUTH_TOKEN = "route-test-auth-token";
const HOST = "test.local";
const PATH = "/webhooks/twilio-sms-status";
const SIGNED_URL = `http://${HOST}${PATH}`;
const SID = "SM0123456789abcdef0123456789abcdef";
const NOW = new Date("2026-09-11T14:00:00.000Z");

const state = {
  rpcCalls: [] as Record<string, unknown>[],
  rpcResult: null as null | { transition: "delivered" | "undelivered" | "noop" },
  rpcError: null as null | { message: string },
  businessName: "Sabrina McKinney with Keller Williams" as string | null,
  alerts: [] as Record<string, unknown>[],
};

const mockSupabase = {
  rpc: async (name: string, args: Record<string, unknown>) => {
    if (name !== "apply_sms_delivery_receipt") throw new Error(`unexpected rpc ${name}`);
    state.rpcCalls.push(args);
    if (state.rpcError) return { data: null, error: state.rpcError };
    if (state.rpcResult === null) return { data: [], error: null };
    return {
      data: [{ notification_id: "n-1", business_id: "biz-1", call_id: "call-1", sent_time: "2026-09-11T13:44:06.000Z", transition: state.rpcResult.transition }],
      error: null,
    };
  },
  from: (table: string) => {
    if (table === "operator_alerts") {
      // Minimal outbox: upsert (idempotent on dedupe_key), claim-by-update, mark.
      return {
        upsert: (payload: Record<string, unknown>) => ({
          select: async () => {
            if (state.alerts.some((a) => a.dedupe_key === payload.dedupe_key)) return { data: [], error: null };
            const a = { alert_id: `alert-${state.alerts.length + 1}`, delivery_status: "pending", attempts: 0, next_attempt_at: new Date(0).toISOString(), ...payload };
            state.alerts.push(a);
            return { data: [{ alert_id: a.alert_id }], error: null };
          },
        }),
        select: () => ({ eq: (_c: string, v: unknown) => ({ maybeSingle: async () => ({ data: state.alerts.find((a) => a.dedupe_key === v) ?? null, error: null }) }) }),
        update: (payload: Record<string, unknown>) => {
          const f: Record<string, unknown> = {};
          const chain = {
            eq: (c: string, v: unknown) => { f[c] = v; return chain; },
            lte: () => chain,
            select: async () => {
              const m = state.alerts.filter((a) => a.alert_id === f.alert_id && a.delivery_status === f.delivery_status);
              for (const a of m) Object.assign(a, payload);
              return { data: m, error: null };
            },
            then: (resolve: (v: { error: null }) => void) => {
              for (const a of state.alerts.filter((a) => a.alert_id === f.alert_id && a.delivery_status === f.delivery_status)) Object.assign(a, payload);
              resolve({ error: null });
            },
          };
          return chain;
        },
      };
    }
    if (table !== "businesses") throw new Error(`unexpected table ${table}`);
    return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: state.businessName === null ? null : { name: state.businessName }, error: null }) }) }) };
  },
} as unknown as typeof SupabaseClientInstance;

function makeSms(): SmsProvider & { sent: { to: string; body: string; idempotencyKey: string }[] } {
  const sent: { to: string; body: string; idempotencyKey: string }[] = [];
  return { name: "fake", sent, async send(args) { sent.push({ to: args.to, body: args.body, idempotencyKey: args.idempotencyKey }); return { ok: true, providerMessageId: "SMalert" }; } };
}

function sign(params: Record<string, string>, token: string = AUTH_TOKEN): string {
  const payload = SIGNED_URL + Object.keys(params).sort().map((k) => k + params[k]).join("");
  return createHmac("sha1", token).update(payload, "utf8").digest("base64");
}

async function buildApp(depsOverride: Partial<TwilioSmsStatusDeps> = {}) {
  const app = Fastify();
  const sms = makeSms();
  await app.register(twilioSmsStatusRoutes, {
    deps: { verifyTwilioSignature, twilioAuthToken: AUTH_TOKEN, supabase: mockSupabase, alertSms: sms, operatorPhone: "+15555550142", now: () => NOW, ...depsOverride },
  });
  return { app, sms };
}

function post(app: Awaited<ReturnType<typeof buildApp>>["app"], params: Record<string, string>, headers: Record<string, string> = {}) {
  return app.inject({
    method: "POST",
    url: PATH,
    headers: { host: HOST, "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": sign(params), ...headers },
    payload: new URLSearchParams(params).toString(),
  });
}

const DELIVERED = { MessageSid: SID, MessageStatus: "delivered", To: "+15555550142", From: "+15717081709", AccountSid: "ACxxxx" };
const UNDELIVERED = { ...DELIVERED, MessageStatus: "undelivered", ErrorCode: "30007" };

beforeEach(() => {
  state.rpcCalls = [];
  state.rpcResult = null;
  state.rpcError = null;
  state.businessName = "Sabrina McKinney with Keller Williams";
  state.alerts = [];
});

describe("POST /webhooks/twilio-sms-status", () => {
  it("rejects a forged receipt before touching the outbox", async () => {
    const { app, sms } = await buildApp();
    const res = await post(app, UNDELIVERED, { "x-twilio-signature": sign(UNDELIVERED, "wrong-token") });
    expect(res.statusCode).toBe(403);
    expect(state.rpcCalls).toEqual([]);
    expect(sms.sent).toEqual([]);
  });

  it("applies a delivered receipt and texts no one", async () => {
    state.rpcResult = { transition: "delivered" };
    const { app, sms } = await buildApp();
    const res = await post(app, DELIVERED);
    expect(res.statusCode).toBe(204);
    expect(state.rpcCalls).toEqual([{ p_provider_message_id: SID, p_provider_status: "delivered", p_error_code: null, p_error_message: null }]);
    expect(sms.sent).toEqual([]);
  });

  it("queues AND texts the operator on the FIRST undelivered receipt, naming the business, keyed per notification", async () => {
    state.rpcResult = { transition: "undelivered" };
    const { app, sms } = await buildApp();
    const res = await post(app, UNDELIVERED);
    expect(res.statusCode).toBe(204);
    expect(state.rpcCalls[0]).toMatchObject({ p_provider_status: "undelivered", p_error_code: "30007" });
    // Durable first: the outbox row exists and is marked sent by the immediate attempt.
    expect(state.alerts).toHaveLength(1);
    expect(state.alerts[0]).toMatchObject({ dedupe_key: "sms-undelivered:n-1", kind: "sms_undelivered", recipient: "+15555550142", delivery_status: "sent" });
    expect(sms.sent).toHaveLength(1);
    expect(sms.sent[0].to).toBe("+15555550142");
    expect(sms.sent[0].idempotencyKey).toBe("operator-alert:alert-1");
    expect(sms.sent[0].body).toContain("a lead text to Sabrina McKinney with Keller Williams was NOT delivered");
    expect(sms.sent[0].body).toContain("Twilio error 30007");
    expect(sms.sent[0].body).toContain("Sent at 2026-09-11 13:44 UTC");
    expect(sms.sent[0].body.split("\n").at(-1)).toBe("Reply STOP to opt out.");
    // No caller data in the operator text.
    expect(sms.sent[0].body).not.toMatch(/\+1\d{10}/);
  });

  it("a duplicate / out-of-order receipt (noop transition) texts no one", async () => {
    state.rpcResult = { transition: "noop" };
    const { app, sms } = await buildApp();
    expect((await post(app, UNDELIVERED)).statusCode).toBe(204);
    expect(sms.sent).toEqual([]);
  });

  it("ignores a Message SID no outbox row carries", async () => {
    const { app, sms } = await buildApp();
    expect((await post(app, UNDELIVERED)).statusCode).toBe(204);
    expect(sms.sent).toEqual([]);
  });

  it("fails closed: blank token 503, malformed receipt 400, database error 500", async () => {
    const blank = await buildApp({ twilioAuthToken: "   " });
    expect((await post(blank.app, DELIVERED)).statusCode).toBe(503);
    const { app } = await buildApp();
    expect((await post(app, { ...DELIVERED, MessageSid: "not-a-sid" })).statusCode).toBe(400);
    expect((await post(app, { ...DELIVERED, MessageStatus: "exploded" })).statusCode).toBe(400);
    state.rpcError = { message: "db down" };
    expect((await post(app, DELIVERED)).statusCode).toBe(500);
  });

  it("still applies the receipt when no operator channel is configured; queues without sending when only the phone is known", async () => {
    state.rpcResult = { transition: "undelivered" };
    const { app } = await buildApp({ alertSms: null, operatorPhone: null });
    expect((await post(app, UNDELIVERED)).statusCode).toBe(204);
    expect(state.rpcCalls).toHaveLength(1);
    expect(state.alerts).toHaveLength(0);

    state.alerts = [];
    const phoneOnly = await buildApp({ alertSms: null });
    expect((await post(phoneOnly.app, UNDELIVERED)).statusCode).toBe(204);
    expect(state.alerts).toHaveLength(1);
    expect(state.alerts[0].delivery_status).toBe("pending"); // the cron drain carries it
  });

  it("a second undelivered transition for the same notification does not queue a second alert", async () => {
    state.rpcResult = { transition: "undelivered" };
    const { app, sms } = await buildApp();
    await post(app, UNDELIVERED);
    await post(app, UNDELIVERED);
    expect(state.alerts).toHaveLength(1);
    expect(sms.sent).toHaveLength(1);
  });

  it("accepts partially_delivered as an informational status (review pass 16)", async () => {
    state.rpcResult = { transition: "noop" };
    const { app } = await buildApp();
    expect((await post(app, { ...DELIVERED, MessageStatus: "partially_delivered" })).statusCode).toBe(204);
  });

  it("falls back to a generic name when the business row is missing", async () => {
    state.rpcResult = { transition: "undelivered" };
    state.businessName = null;
    const { app, sms } = await buildApp();
    await post(app, UNDELIVERED);
    expect(sms.sent[0].body).toContain("a lead text to a client was NOT delivered");
  });
});

describe("composeUndeliveredOperatorSms", () => {
  it("is GSM-7 safe and ends with the opt-out line", () => {
    const body = composeUndeliveredOperatorSms({ businessName: "Harborview Realty", sentTimeIso: null, providerStatus: "failed", errorCode: null, now: NOW });
    expect(body).not.toMatch(/[—–…“”‘’]/);
    expect(body).toContain("Sent at unknown time");
    expect(body.split("\n").at(-1)).toBe("Reply STOP to opt out.");
  });
});
