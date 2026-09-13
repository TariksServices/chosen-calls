import { describe, it, expect } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import type { SmsProvider } from "./notificationProviders";
import { sweepUnconfirmedSmsReceipts, SWEEP_MIN_AGE_MS } from "./receiptSweep";

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const NOW = new Date("2026-09-13T12:00:00Z");

function fake(rows: { notification_id: string; provider_message_id: string; sent_time: string }[], transitions: Record<string, "delivered" | "undelivered" | "noop">) {
  const applied: Record<string, unknown>[] = [];
  const supabase = {
    from: () => {
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      Object.assign(chain, { select: self, eq: self, is: self, not: self, lt: self, gt: self, order: self, limit: async () => ({ data: rows, error: null }) });
      return chain;
    },
    rpc: async (name: string, args: Record<string, unknown>) => {
      if (name !== "apply_sms_delivery_receipt") throw new Error(name);
      applied.push(args);
      const t = transitions[String(args.p_provider_message_id)] ?? "noop";
      return { data: [{ notification_id: "n", business_id: "b", call_id: "c", sent_time: null, transition: t, alert_id: t === "undelivered" ? "alert-1" : null }], error: null };
    },
  } as unknown as SupabaseClient<Database>;
  return { supabase, applied };
}

function provider(statuses: Record<string, { status: string; errorCode: string | null } | null>): SmsProvider {
  return { name: "fake", async send() { return { ok: true, providerMessageId: "x" }; }, async fetchMessageStatus(sid) { return statuses[sid] ?? null; } };
}

describe("sweepUnconfirmedSmsReceipts (review pass 17, #5)", () => {
  it("applies delivered/undelivered answers through the receipt function, leaves pending ones, tolerates lookup failures", async () => {
    const old = new Date(NOW.getTime() - SWEEP_MIN_AGE_MS - 60_000).toISOString();
    const rows = [
      { notification_id: "n1", provider_message_id: "SM1", sent_time: old },
      { notification_id: "n2", provider_message_id: "SM2", sent_time: old },
      { notification_id: "n3", provider_message_id: "SM3", sent_time: old },
      { notification_id: "n4", provider_message_id: "SM4", sent_time: old },
    ];
    const { supabase, applied } = fake(rows, { SM1: "delivered", SM2: "undelivered" });
    const sms = provider({ SM1: { status: "delivered", errorCode: null }, SM2: { status: "undelivered", errorCode: "30007" }, SM3: { status: "sent", errorCode: null }, SM4: null });
    const result = await sweepUnconfirmedSmsReceipts({ supabase, sms, operatorPhone: "+15555550142", log: quiet, now: NOW });
    expect(result).toEqual({ candidates: 4, delivered: 1, undelivered: 1, stillPending: 1, lookupFailed: 1, alertsQueued: 1 });
    expect(applied).toHaveLength(2);
    expect(applied[1]).toMatchObject({ p_provider_message_id: "SM2", p_provider_status: "undelivered", p_error_code: "30007", p_operator_recipient: "+15555550142" });
    expect(String(applied[1].p_error_message)).toContain("receipt sweep");
  });

  it("does nothing when the provider cannot report status", async () => {
    const { supabase, applied } = fake([{ notification_id: "n1", provider_message_id: "SM1", sent_time: NOW.toISOString() }], {});
    const noPoll: SmsProvider = { name: "x", async send() { return { ok: true, providerMessageId: "x" }; } };
    const result = await sweepUnconfirmedSmsReceipts({ supabase, sms: noPoll, operatorPhone: null, log: quiet, now: NOW });
    expect(result.candidates).toBe(0);
    expect(applied).toHaveLength(0);
  });
});
