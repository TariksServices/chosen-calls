/**
 * Delivery-receipt sweep (review pass 17, 2026-09-13, finding 5).
 *
 * Twilio posts a delivery receipt once and never retries. Two ways one
 * can miss: the receipt arrives before the sender has written the
 * message SID to the row (the SID is only known from Twilio's own reply
 * — a fast "failed" beats the write), or the web service is restarting.
 * The row then sits at "sent" with no delivered_at for good.
 *
 * This sweep runs from the notifications cron: every SMS row accepted
 * 15+ minutes ago with no confirmation (bounded to the last 3 days) is
 * looked up at the provider, and the answer goes through the SAME
 * apply_sms_delivery_receipt() the route uses — one fencing rule, one
 * operator-alert path. "sent"/"queued" answers leave the row for the
 * next pass; delivered/undelivered/failed settle it.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";
import type { SmsProvider } from "./notificationProviders";

export const SWEEP_MIN_AGE_MS = 15 * 60_000;
export const SWEEP_MAX_AGE_MS = 3 * 24 * 3600_000;
export const SWEEP_BATCH = 50;

export type ReceiptSweepLog = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
};

export type ReceiptSweepResult = {
  candidates: number;
  delivered: number;
  undelivered: number;
  stillPending: number;
  lookupFailed: number;
  alertsQueued: number;
};

export async function sweepUnconfirmedSmsReceipts(args: {
  supabase: SupabaseClient<Database>;
  sms: SmsProvider;
  operatorPhone: string | null;
  log: ReceiptSweepLog;
  now?: Date;
}): Promise<ReceiptSweepResult> {
  const { supabase, sms, operatorPhone, log } = args;
  const now = args.now ?? new Date();
  const result: ReceiptSweepResult = { candidates: 0, delivered: 0, undelivered: 0, stillPending: 0, lookupFailed: 0, alertsQueued: 0 };
  if (sms.fetchMessageStatus === undefined) return result;

  const { data, error } = await supabase
    .from("notifications")
    .select("notification_id, provider_message_id, sent_time")
    .eq("type", "sms")
    .eq("delivery_status", "sent")
    .is("delivered_at", null)
    .not("provider_message_id", "is", null)
    .lt("sent_time", new Date(now.getTime() - SWEEP_MIN_AGE_MS).toISOString())
    .gt("sent_time", new Date(now.getTime() - SWEEP_MAX_AGE_MS).toISOString())
    .order("sent_time", { ascending: true })
    .limit(SWEEP_BATCH);
  if (error) {
    log.error({ err: error.message }, "receipt sweep: candidate read failed");
    return result;
  }
  for (const row of data ?? []) {
    result.candidates += 1;
    const sid = row.provider_message_id as string;
    const polled = await sms.fetchMessageStatus(sid);
    if (polled === null) {
      result.lookupFailed += 1;
      log.warn({ notificationId: row.notification_id }, "receipt sweep: provider status lookup failed — will retry next pass");
      continue;
    }
    if (!["delivered", "undelivered", "failed"].includes(polled.status)) {
      result.stillPending += 1;
      continue;
    }
    const { data: applied, error: applyError } = await supabase.rpc("apply_sms_delivery_receipt", {
      p_provider_message_id: sid,
      p_provider_status: polled.status,
      p_error_code: polled.errorCode,
      p_error_message: "found by the receipt sweep (no callback was received)",
      p_operator_recipient: operatorPhone,
    });
    if (applyError) {
      log.error({ notificationId: row.notification_id, err: applyError.message }, "receipt sweep: apply failed");
      result.lookupFailed += 1;
      continue;
    }
    const outcome = Array.isArray(applied) && applied.length > 0 ? applied[0] : null;
    if (outcome?.transition === "delivered") result.delivered += 1;
    else if (outcome?.transition === "undelivered") {
      result.undelivered += 1;
      if (outcome.alert_id !== null) result.alertsQueued += 1;
      log.error(
        { notificationId: row.notification_id, providerStatus: polled.status, errorCode: polled.errorCode, alertQueued: outcome.alert_id !== null },
        "receipt sweep: LEAD TEXT NOT DELIVERED (no callback had arrived) — row marked undelivered"
      );
    }
  }
  return result;
}
