/**
 * Tests for the operator-alert outbox (src/lib/operatorAlerts.ts):
 *   - enqueue is idempotent per dedupe_key (second call: created=false)
 *   - immediate delivery claims only a pending, due row, then marks sent
 *   - a failed send schedules a backoff retry; exhausted / non-retryable
 *     marks failed and says the operator was NOT reached
 *   - the drain claims via the RPC and reports counts
 */

import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, OperatorAlertsRow } from "./supabase";
import type { SmsProvider } from "./notificationProviders";
import { AUTH_FAILURE_PARK_SECONDS, deliverOperatorAlert, deliverOperatorAlertNow, drainOperatorAlerts, enqueueOperatorAlert, operatorAlertBackoffSeconds, OPERATOR_ALERT_MAX_ATTEMPTS } from "./operatorAlerts";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };

function row(overrides: Partial<OperatorAlertsRow> = {}): OperatorAlertsRow {
  return {
    alert_id: "a-1", dedupe_key: "k-1", kind: "sms_undelivered", recipient: "+15555550142", body: "ALERT",
    delivery_status: "pending", attempts: 0, next_attempt_at: new Date(0).toISOString(), last_error: null,
    provider_message_id: null, sent_at: null, created_at: new Date(0).toISOString(), ...overrides,
  };
}

// Minimal fake of the two Supabase shapes the module uses.
function fakeSupabase(rows: OperatorAlertsRow[]) {
  const updates: { filters: Record<string, unknown>; payload: Record<string, unknown> }[] = [];
  const claims: Record<string, unknown>[] = [];
  const supabase = {
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name === "claim_operator_alert") {
        const r = rows.find((x) => x.alert_id === args.p_alert_id && x.delivery_status === "pending" && Date.parse(x.next_attempt_at) <= Date.now());
        if (r) r.next_attempt_at = new Date(Date.now() + 300_000).toISOString();
        return { data: r ? [r] : [], error: null };
      }
      if (name !== "claim_pending_operator_alerts") throw new Error(name);
      claims.push(args);
      const due = rows.filter((r) => r.delivery_status === "pending" && Date.parse(r.next_attempt_at) <= Date.now());
      return { data: due, error: null };
    },
    from: (table: string) => {
      if (table !== "operator_alerts") throw new Error(table);
      return {
        upsert: (payload: Record<string, unknown>) => ({
          select: async () => {
            const exists = rows.some((r) => r.dedupe_key === payload.dedupe_key);
            if (exists) return { data: [], error: null };
            const r = row({ alert_id: `a-${rows.length + 1}`, dedupe_key: String(payload.dedupe_key), kind: String(payload.kind), recipient: String(payload.recipient), body: String(payload.body), next_attempt_at: new Date().toISOString() });
            rows.push(r);
            return { data: [{ alert_id: r.alert_id }], error: null };
          },
        }),
        select: () => ({
          eq: (_c: string, v: unknown) => ({
            maybeSingle: async () => ({ data: rows.find((r) => r.dedupe_key === v) ? { alert_id: rows.find((r) => r.dedupe_key === v)!.alert_id } : null, error: null }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          const filters: Record<string, unknown> = {};
          const chain = {
            eq: (c: string, v: unknown) => { filters[c] = v; return chain; },
            lte: (c: string, v: unknown) => { filters[`${c}<=`] = v; return chain; },
            select: async () => {
              const matched = rows.filter((r) => (filters.alert_id === undefined || r.alert_id === filters.alert_id) && (filters.delivery_status === undefined || r.delivery_status === filters.delivery_status) && (filters["next_attempt_at<="] === undefined || r.next_attempt_at <= String(filters["next_attempt_at<="])));
              for (const r of matched) Object.assign(r, payload);
              updates.push({ filters, payload });
              return { data: matched, error: null };
            },
            then: (resolve: (v: { error: null }) => void) => {
              const matched = rows.filter((r) => (filters.alert_id === undefined || r.alert_id === filters.alert_id) && (filters.delivery_status === undefined || r.delivery_status === filters.delivery_status));
              for (const r of matched) Object.assign(r, payload);
              updates.push({ filters, payload });
              resolve({ error: null });
            },
          };
          return chain;
        },
      };
    },
  } as unknown as SupabaseClient<Database>;
  return { supabase, rows, updates, claims };
}

function sms(outcome: "ok" | "fail" | "permanent" | "auth"): SmsProvider & { sent: string[] } {
  const sent: string[] = [];
  return {
    name: "fake", sent,
    async send(args) {
      sent.push(args.idempotencyKey);
      if (outcome === "ok") return { ok: true, providerMessageId: "SMx" };
      if (outcome === "auth") return { ok: false, error: "HTTP 401", retryable: true, authFailure: true };
      return { ok: false, error: outcome === "fail" ? "provider down" : "invalid number", retryable: outcome === "fail" };
    },
  };
}

describe("enqueueOperatorAlert", () => {
  it("creates once per dedupe_key and reports the existing row afterwards", async () => {
    const { supabase, rows } = fakeSupabase([]);
    const first = await enqueueOperatorAlert(supabase, { dedupeKey: "sms-undelivered:n1", kind: "sms_undelivered", recipient: "+15555550142", body: "b" });
    const second = await enqueueOperatorAlert(supabase, { dedupeKey: "sms-undelivered:n1", kind: "sms_undelivered", recipient: "+15555550142", body: "b" });
    expect(first.created).toBe(true);
    expect(second).toEqual({ alertId: first.alertId, created: false });
    expect(rows).toHaveLength(1);
  });
});

describe("deliverOperatorAlert / deliverOperatorAlertNow", () => {
  it("marks a successful send as sent with the provider id, keyed by the row id", async () => {
    const r = row();
    const { supabase } = fakeSupabase([r]);
    const provider = sms("ok");
    expect(await deliverOperatorAlert({ supabase, sms: provider, row: r, log: quiet })).toBe("sent");
    expect(provider.sent).toEqual(["operator-alert:a-1"]);
    expect(r).toMatchObject({ delivery_status: "sent", provider_message_id: "SMx", attempts: 1 });
    expect(r.sent_at).not.toBeNull();
  });

  it("schedules a backoff retry on a retryable failure and fails permanently when exhausted or non-retryable", async () => {
    const r = row();
    const { supabase } = fakeSupabase([r]);
    const now = new Date("2026-09-12T12:00:00Z");
    expect(await deliverOperatorAlert({ supabase, sms: sms("fail"), row: r, log: quiet, now })).toBe("retry_scheduled");
    expect(r).toMatchObject({ delivery_status: "pending", attempts: 1, last_error: "provider down" });
    expect(Date.parse(r.next_attempt_at)).toBe(now.getTime() + operatorAlertBackoffSeconds(1) * 1000);

    const exhausted = row({ alert_id: "a-2", attempts: OPERATOR_ALERT_MAX_ATTEMPTS - 1 });
    const f2 = fakeSupabase([exhausted]);
    expect(await deliverOperatorAlert({ supabase: f2.supabase, sms: sms("fail"), row: exhausted, log: quiet })).toBe("failed");
    expect(exhausted.delivery_status).toBe("failed");
    expect(exhausted.last_error).toMatch(/after 8 attempts/);

    const permanent = row({ alert_id: "a-3" });
    const f3 = fakeSupabase([permanent]);
    expect(await deliverOperatorAlert({ supabase: f3.supabase, sms: sms("permanent"), row: permanent, log: quiet })).toBe("failed");
  });

  it("a credential/sender rejection parks the row without spending an attempt (review pass 17, #4)", async () => {
    const r = row();
    const { supabase } = fakeSupabase([r]);
    const now = new Date("2026-09-13T12:00:00Z");
    expect(await deliverOperatorAlert({ supabase, sms: sms("auth"), row: r, log: quiet, now })).toBe("retry_scheduled");
    expect(r).toMatchObject({ delivery_status: "pending", attempts: 0 });
    expect(r.last_error).toMatch(/channel misconfigured/);
    expect(Date.parse(r.next_attempt_at)).toBe(now.getTime() + AUTH_FAILURE_PARK_SECONDS * 1000);
  });

  it("immediate delivery claims only a pending, due row", async () => {
    const due = row({ alert_id: "a-1" });
    const future = row({ alert_id: "a-2", dedupe_key: "k-2", next_attempt_at: new Date(Date.now() + 60_000).toISOString() });
    const done = row({ alert_id: "a-3", dedupe_key: "k-3", delivery_status: "sent", sent_at: new Date().toISOString() });
    const { supabase } = fakeSupabase([due, future, done]);
    const provider = sms("ok");
    expect(await deliverOperatorAlertNow({ supabase, sms: provider, alertId: "a-1", log: quiet })).toBe("sent");
    expect(await deliverOperatorAlertNow({ supabase, sms: provider, alertId: "a-2", log: quiet })).toBe("not_claimed");
    expect(await deliverOperatorAlertNow({ supabase, sms: provider, alertId: "a-3", log: quiet })).toBe("not_claimed");
    expect(provider.sent).toEqual(["operator-alert:a-1"]);
  });

  it("the drain claims through the RPC with a lease and reports counts", async () => {
    const { supabase, claims } = fakeSupabase([row({ alert_id: "a-1" }), row({ alert_id: "a-2", dedupe_key: "k-2" })]);
    const result = await drainOperatorAlerts({ supabase, sms: sms("ok"), log: quiet });
    expect(claims[0]).toMatchObject({ p_batch: 20, p_lease_seconds: 300 });
    expect(result).toEqual({ claimed: 2, sent: 2, retryScheduled: 0, failed: 0 });
  });
});

describe("operatorAlertBackoffSeconds", () => {
  it("doubles from a minute and caps at an hour", () => {
    expect(operatorAlertBackoffSeconds(1)).toBe(120);
    expect(operatorAlertBackoffSeconds(3)).toBe(480);
    expect(operatorAlertBackoffSeconds(10)).toBe(3600);
  });
});
