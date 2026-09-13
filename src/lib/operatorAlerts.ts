/**
 * Operator-alert outbox (review pass 16, 2026-09-12, finding 2).
 *
 * A text to the OPERATOR that must not be lost: enqueue it here (one row
 * per dedupe_key, so a repeated trigger is a no-op), try to deliver it
 * right away, and let the notifications cron drain whatever is still
 * pending every two minutes with backoff. Before this, the delivery-
 * receipt route sent its "lead text NOT delivered" warning inline, once;
 * a provider hiccup or a restart between the row flip and the send lost
 * the warning for good.
 *
 * Shape mirrors notificationSender.ts in miniature: claim-with-lease
 * (claim_pending_operator_alerts pushes next_attempt_at forward), the
 * row's own id as the provider idempotency key, exponential backoff
 * capped at an hour, a hard attempt budget, and every write fenced on
 * delivery_status = 'pending' so a stale worker cannot overwrite a newer
 * outcome. Nothing here throws per row.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, OperatorAlertsRow } from "./supabase";
import type { SmsProvider } from "./notificationProviders";

export const OPERATOR_ALERT_MAX_ATTEMPTS = 8;
export const OPERATOR_ALERT_LEASE_SECONDS = 300;
export const AUTH_FAILURE_PARK_SECONDS = 600;

export type OperatorAlertLog = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
};

export type EnqueueOperatorAlertResult = { alertId: string; created: boolean };

// Idempotent: the same dedupe_key never creates a second row. Returns
// the existing row's id (created=false) when one is already there.
export async function enqueueOperatorAlert(
  supabase: SupabaseClient<Database>,
  alert: { dedupeKey: string; kind: string; recipient: string; body: string }
): Promise<EnqueueOperatorAlertResult> {
  const { data: inserted, error } = await supabase
    .from("operator_alerts")
    .upsert(
      { dedupe_key: alert.dedupeKey, kind: alert.kind, recipient: alert.recipient, body: alert.body },
      { onConflict: "dedupe_key", ignoreDuplicates: true }
    )
    .select("alert_id");
  if (error) throw new Error(`operator alert enqueue failed: ${error.message}`);
  if (inserted && inserted.length === 1) return { alertId: inserted[0].alert_id, created: true };
  const { data: existing, error: readError } = await supabase
    .from("operator_alerts")
    .select("alert_id")
    .eq("dedupe_key", alert.dedupeKey)
    .maybeSingle();
  if (readError || !existing) {
    throw new Error(`operator alert enqueue: row for ${alert.dedupeKey} neither inserted nor found${readError ? ` (${readError.message})` : ""}`);
  }
  return { alertId: existing.alert_id, created: false };
}

export function operatorAlertBackoffSeconds(attemptsSoFar: number): number {
  return Math.min(60 * 2 ** attemptsSoFar, 3600);
}

// Send one CLAIMED row and record the outcome. Fenced on 'pending' so a
// row another worker already finished is never overwritten.
export async function deliverOperatorAlert(args: {
  supabase: SupabaseClient<Database>;
  sms: SmsProvider;
  row: OperatorAlertsRow;
  log: OperatorAlertLog;
  now?: Date;
}): Promise<"sent" | "retry_scheduled" | "failed"> {
  const { supabase, sms, row, log } = args;
  const now = args.now ?? new Date();
  let result: Awaited<ReturnType<SmsProvider["send"]>>;
  try {
    result = await sms.send({
      to: row.recipient,
      body: row.body,
      idempotencyKey: `operator-alert:${row.alert_id}`,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    result = { ok: false, error: err instanceof Error ? err.message : String(err), retryable: true };
  }
  if (!result.ok && result.authFailure === true) {
    // Credentials/sender misconfigured (401/403, or Twilio's sender-config
    // codes): waiting is not a failed attempt. Park the row without
    // spending budget — the client outbox does the same (review pass 17,
    // #4) — and say so at error level every time.
    const { error } = await supabase
      .from("operator_alerts")
      .update({ last_error: `channel misconfigured: ${result.error}`, next_attempt_at: new Date(now.getTime() + AUTH_FAILURE_PARK_SECONDS * 1000).toISOString() })
      .eq("alert_id", row.alert_id)
      .eq("delivery_status", "pending");
    if (error) log.error({ alertId: row.alert_id, err: error.message }, "operator alert park write failed");
    log.error({ alertId: row.alert_id, kind: row.kind, err: result.error }, "operator alert NOT sent — SMS channel credentials/sender rejected; parked without spending an attempt");
    return "retry_scheduled";
  }
  const attempts = row.attempts + 1;
  if (result.ok) {
    const { error } = await supabase
      .from("operator_alerts")
      .update({ delivery_status: "sent", sent_at: now.toISOString(), provider_message_id: result.providerMessageId, attempts, last_error: null })
      .eq("alert_id", row.alert_id)
      .eq("delivery_status", "pending");
    if (error) log.error({ alertId: row.alert_id, err: error.message }, "operator alert sent but the sent mark failed — the cron may text it again");
    log.info({ alertId: row.alert_id, kind: row.kind, providerMessageId: result.providerMessageId }, "operator alert texted");
    return "sent";
  }
  const exhausted = !result.retryable || attempts >= OPERATOR_ALERT_MAX_ATTEMPTS;
  const update = exhausted
    ? { delivery_status: "failed" as const, attempts, last_error: `${result.error} (after ${attempts} attempt${attempts === 1 ? "" : "s"})` }
    : {
        attempts,
        last_error: result.error,
        next_attempt_at: new Date(now.getTime() + operatorAlertBackoffSeconds(attempts) * 1000).toISOString(),
      };
  const { error } = await supabase.from("operator_alerts").update(update).eq("alert_id", row.alert_id).eq("delivery_status", "pending");
  if (error) log.error({ alertId: row.alert_id, err: error.message }, "operator alert outcome write failed");
  log.error(
    { alertId: row.alert_id, kind: row.kind, attempts, err: result.error, exhausted },
    exhausted ? "operator alert FAILED permanently — the operator was NOT reached" : "operator alert send failed — retry scheduled"
  );
  return exhausted ? "failed" : "retry_scheduled";
}

// Claim exactly this row (if still pending and due) and deliver it —
// the receipt route's immediate attempt. The claim runs in DATABASE time
// (claim_operator_alert, review pass 17 #12) so a worker clock behind
// the database cannot make every inline send miss. Anything that fails
// here is picked up by the cron drain once the lease lapses.
export async function deliverOperatorAlertNow(args: {
  supabase: SupabaseClient<Database>;
  sms: SmsProvider;
  alertId: string;
  log: OperatorAlertLog;
}): Promise<"sent" | "retry_scheduled" | "failed" | "not_claimed"> {
  const { supabase, sms, alertId, log } = args;
  const { data, error } = await supabase.rpc("claim_operator_alert", { p_alert_id: alertId, p_lease_seconds: OPERATOR_ALERT_LEASE_SECONDS });
  if (error || !data || data.length !== 1) {
    log.warn({ alertId, err: error?.message ?? null }, "operator alert not claimed for immediate send — the cron drain will carry it");
    return "not_claimed";
  }
  return deliverOperatorAlert({ supabase, sms, row: data[0], log });
}

export type DrainOperatorAlertsResult = { claimed: number; sent: number; retryScheduled: number; failed: number };

export async function drainOperatorAlerts(args: {
  supabase: SupabaseClient<Database>;
  sms: SmsProvider;
  log: OperatorAlertLog;
  batchSize?: number;
}): Promise<DrainOperatorAlertsResult> {
  const { supabase, sms, log } = args;
  const result: DrainOperatorAlertsResult = { claimed: 0, sent: 0, retryScheduled: 0, failed: 0 };
  const { data, error } = await supabase.rpc("claim_pending_operator_alerts", {
    p_batch: args.batchSize ?? 20,
    p_lease_seconds: OPERATOR_ALERT_LEASE_SECONDS,
  });
  if (error) {
    log.error({ err: error.message }, "claim_pending_operator_alerts failed");
    return result;
  }
  for (const row of data ?? []) {
    result.claimed += 1;
    const outcome = await deliverOperatorAlert({ supabase, sms, row, log });
    if (outcome === "sent") result.sent += 1;
    else if (outcome === "retry_scheduled") result.retryScheduled += 1;
    else result.failed += 1;
  }
  return result;
}
