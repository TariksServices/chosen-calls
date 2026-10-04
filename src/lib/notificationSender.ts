/**
 * Notification-outbox sender — drains pending notifications rows
 * (20260808180000) by actually sending each one through the configured
 * SMS/email provider. Separated from scripts/send-notifications.ts (the
 * thin CLI wrapper) so this logic is unit-testable with a mocked Supabase
 * client and mocked providers.
 *
 * Safety properties, in the order they matter:
 *   - Never sends without a real provider: a channel with no configured
 *     provider has its rows' claims RELEASED and left pending (a future
 *     run with a real provider sends them), never marked sent or failed.
 *   - Never double-sends: rows are claimed atomically
 *     (claim_pending_notifications — FOR UPDATE SKIP LOCKED + lease), and
 *     every send passes the row's own notification_id as the provider
 *     idempotency key, so even a retry after a crash-between-send-and-
 *     record lands on the provider's dedupe rather than the recipient's
 *     phone twice.
 *   - Never invents content: a row with no frozen message_body (queued
 *     before 20260808180000) is marked failed with an explicit reason —
 *     recomposing a message at send time from mutable call/lead rows is
 *     exactly what the frozen-content design exists to prevent.
 *   - Fails gracefully: a retryable provider failure (network/5xx/rate
 *     limit) increments attempts and releases the claim so the next run
 *     retries it — up to MAX_SEND_ATTEMPTS, after which it is marked
 *     failed (a row must not retry forever). A non-retryable failure
 *     (invalid recipient, rejected content) is marked failed immediately.
 *     Nothing in this module throws for a per-row failure.
 *   - Fencing-token-scoped writes: every UPDATE filters on
 *     claimed_by = this run's claimant, same as
 *     scripts/drain-recording-deletions.ts — a stale worker whose lease
 *     lapsed matches zero rows instead of overwriting a newer claimant's
 *     outcome — AND is verified (selected back), since a zero-row update
 *     otherwise looks identical to success.
 *   - Pre-send claim renewal: immediately before each provider call, one
 *     fenced UPDATE re-verifies ownership and pushes the lease forward —
 *     prevention, not just post-send detection. A row reclaimed
 *     mid-batch or retargeted by a settings correction is skipped with
 *     the provider never invoked; the residual window is the
 *     renewal-to-invoke interval only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, NotificationsRow } from "./supabase";
import { deliverOperatorAlertNow, enqueueOperatorAlert } from "./operatorAlerts";
import { extractTwilioErrorCode, toGsmSafePunctuation } from "./notificationProviders";
import { isSmsRecipientOptedOut, recordSmsOptOut } from "./smsOptOuts";
import type { ConfiguredProviders, ProviderSendResult, SmsProvider } from "./notificationProviders";

export const MAX_SEND_ATTEMPTS = 8;
export const CLAIM_LEASE_SECONDS = 300;
// Hard bound on any single provider call, well under the lease: a hung
// request must never outlive this run's claim (another worker reclaiming
// mid-hang and re-invoking the provider is exactly the double-send the
// claim exists to prevent). A timed-out call is treated as a RETRYABLE
// failure — the underlying request may still complete later, which is
// one of the two cases the recipient-scoped idempotency key exists for
// (the retry dedupes against the late success at the provider).
export const PROVIDER_CALL_TIMEOUT_MS = 60_000;

type MinimalLogger = {
  info: (obj: Record<string, unknown>, msg: string) => void;
  warn: (obj: Record<string, unknown>, msg: string) => void;
  error: (obj: Record<string, unknown>, msg: string) => void;
};

export type DrainPendingNotificationsParams = {
  supabase: SupabaseClient<Database>;
  providers: ConfiguredProviders;
  claimant: string;
  log: MinimalLogger;
  batchSize?: number;
  providerCallTimeoutMs?: number;
  // The env-approved destinations per channel (audit #1, eleventh pass):
  // when provided, every row's RENEWED recipient is compared against the
  // approved value for its channel immediately before provider.invoke()
  // — the check/use window shrinks from "worker startup" to the
  // milliseconds before the external call. A row whose renewed recipient
  // is not the approved destination is released untouched (never sent);
  // the startup-level drift gate in the worker remains as the coarse
  // outer layer. Optional so tests and future per-business callers can
  // omit it; the production worker always passes it.
  // Per-business approved recipients (multi-tenant gate, 20260825100000):
  // resolves the business's SIGNED recipients at use time, or null when
  // the business's approved-config signature does not verify — in which
  // case the row is released untouched (that tenant is fail-closed; the
  // pass continues for others). undefined skips the check (unit tests
  // exercising other mechanics); production workers always pass it.
  approvedRecipientsForBusiness?: (businessId: string) => Promise<{ sms: string | null; email: string | null } | null>;
  // OPERATOR_ALERT_PHONE (review pass 18, #1): a row that ends `failed`
  // here — the provider refused it outright, or the retry budget ran
  // out — queues an operator alert and tries to text it right away over
  // providers.sms. Before this, only a carrier bounce AFTER acceptance
  // (the delivery receipt) alerted anyone; a text Twilio rejected up
  // front (recipient replied STOP, landline, invalid number) was marked
  // failed with one log line and the client never got the lead. null =
  // no channel: the failure is logged at error level saying so.
  operatorAlertPhone?: string | null;
};

// Bounds a provider call AND actually cancels it: on timeout the
// controller is aborted — the adapter contract (notificationProviders.ts)
// requires the underlying network request to be torn down on that signal
// — before the retryable failure is returned and the row released. The
// residual "in-flight request survives past release" case therefore only
// exists for an adapter that violates the contract by ignoring its
// signal; provider-side idempotency (mandatory, same contract) remains
// the second, independent layer for the genuinely unknowable case (the
// request completed server-side before the abort landed).
function withTimeout(
  call: Promise<ProviderSendResult>,
  ms: number,
  controller: AbortController
): Promise<ProviderSendResult> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      controller.abort();
      resolve({
        ok: false,
        error: `provider call exceeded ${ms}ms and was aborted — retryable; if it completed server-side before the abort landed, the idempotency key dedupes the retry`,
        retryable: true,
      });
    }, ms);
    call.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err), retryable: true });
      }
    );
  });
}

export type DrainResult = {
  claimed: number;
  sent: number;
  failed: number;
  leftPending: number;
  // Review pass 19 (#5): the two "left pending" reasons that mean NO
  // lead is going out until a human acts — a dead/misconfigured channel
  // (credentials, sender, wrong account) and a business whose signature
  // or recipient does not verify. Counted separately so the cron can
  // mark its run failed on them instead of exiting 0 forever.
  deferredChannelProblem: number;
  deferredUnapproved: number;
  // Review pass 19 (#14): rows failed because the recipient replied STOP.
  failedOptedOut: number;
  // Rows whose claim was no longer this run's at the pre-send renewal —
  // reclaimed by another worker after a slow batch, or invalidated/
  // retargeted by a settings change. The provider was NOT invoked for
  // these.
  skippedLostClaim: number;
};

// Every state transition is fenced AND verified: filtered on claimed_by
// (a stale worker cannot overwrite a newer claimant's outcome) and
// SELECTed back — Supabase treats a zero-row UPDATE as success, so
// without counting affected rows a worker whose lease was reclaimed
// would report an outcome it never actually recorded.
type UpdateOutcome = { ok: true } | { ok: false; lostClaim: boolean; error: string };

async function fencedUpdate(
  supabase: SupabaseClient<Database>,
  row: NotificationsRow,
  claimant: string,
  values: Partial<NotificationsRow>
): Promise<UpdateOutcome> {
  const { data, error } = await supabase
    .from("notifications")
    .update(values)
    .eq("notification_id", row.notification_id)
    .eq("claimed_by", claimant)
    .select("notification_id");
  if (error) {
    return { ok: false, lostClaim: false, error: error.message };
  }
  if (!data || data.length === 0) {
    return {
      ok: false,
      lostClaim: true,
      error: "update affected zero rows — this run's claim was lost (lease reclaimed or row invalidated)",
    };
  }
  return { ok: true };
}

function markSent(
  supabase: SupabaseClient<Database>,
  row: NotificationsRow,
  claimant: string,
  providerMessageId: string | null
): Promise<UpdateOutcome> {
  return fencedUpdate(supabase, row, claimant, {
    delivery_status: "sent",
    sent_time: new Date().toISOString(),
    // The provider's own id for the accepted send (20260808190000) —
    // the future delivery-status receiver's correlation hook.
    provider_message_id: providerMessageId,
    attempts: row.attempts + 1,
    last_attempt_at: new Date().toISOString(),
    claimed_at: null,
    claimed_by: null,
  });
}

function markFailed(
  supabase: SupabaseClient<Database>,
  row: NotificationsRow,
  claimant: string,
  reason: string,
  countAttempt: boolean,
  failedAt: string
): Promise<UpdateOutcome> {
  return fencedUpdate(supabase, row, claimant, {
    delivery_status: "failed",
    failure_reason: reason,
    attempts: countAttempt ? row.attempts + 1 : row.attempts,
    last_attempt_at: failedAt,
    claimed_at: null,
    claimed_by: null,
  });
}

// The operator text for a permanently failed notification (review pass
// 18, #1). No caller data — business name, channel, the provider's
// reason, and what to do. GSM-7 by construction (plain hyphens, mapped
// punctuation; the reason is clipped so a long provider message cannot
// push it into a multi-part text).
export function composeSendFailureOperatorAlert(inputs: {
  businessName: string | null;
  type: "sms" | "email";
  reason: string;
  attempts: number;
  failedAt: string;
}): string {
  const when = inputs.failedAt.replace("T", " ").slice(0, 16);
  const reason = toGsmSafePunctuation(inputs.reason.replace(/\s+/g, " ").trim());
  const clipped = reason.length > 160 ? `${reason.slice(0, 157)}...` : reason;
  const channel = inputs.type === "sms" ? "text" : "email";
  return [
    `Chosen Calls ALERT (${when} UTC): a lead ${channel} to ${inputs.businessName ?? "a client"} could NOT be sent.`,
    `Provider result: ${clipped}. Attempts: ${inputs.attempts}.`,
    "The row is marked failed and is NOT retried. Open the call in the dashboard and reach the client another way now.",
    "Reply STOP to opt out.",
  ].join("\n");
}

// Name for the operator text; a failure here only costs readability.
async function lookupBusinessName(supabase: SupabaseClient<Database>, businessId: string): Promise<string | null> {
  try {
    const { data } = await supabase.from("businesses").select("name").eq("business_id", businessId).maybeSingle();
    return typeof data?.name === "string" && data.name !== "" ? data.name : null;
  } catch {
    return null;
  }
}

// Queue the operator alert for a row that just went `failed`, and try
// to text it now over the SMS channel this run already has. Every step
// is logged at error level; nothing here throws (the row's own outcome
// is already recorded). The dedupe key includes the failure instant so
// an error->real upgrade that resets and re-fails the same row alerts
// again — it is a different message about a different call outcome.
async function raiseSendFailureOperatorAlert(args: {
  supabase: SupabaseClient<Database>;
  smsProvider: SmsProvider | null;
  operatorPhone: string | null | undefined;
  row: NotificationsRow;
  reason: string;
  attempts: number;
  failedAt: string;
  log: MinimalLogger;
}): Promise<void> {
  const { supabase, smsProvider, operatorPhone, row, reason, attempts, failedAt, log } = args;
  if (operatorPhone === null || operatorPhone === undefined) {
    log.error(
      { notificationId: row.notification_id, type: row.type },
      "notification failed permanently and the operator alert was NOT queued — OPERATOR_ALERT_PHONE is not a valid E.164 number on this cron"
    );
    return;
  }
  const businessName = await lookupBusinessName(supabase, row.business_id);
  const body = composeSendFailureOperatorAlert({ businessName, type: row.type, reason, attempts, failedAt });
  let alertId: string;
  try {
    const enqueued = await enqueueOperatorAlert(supabase, {
      dedupeKey: `notification-send-failed:${row.notification_id}:${failedAt}`,
      kind: "notification_send_failed",
      recipient: operatorPhone,
      body,
    });
    alertId = enqueued.alertId;
  } catch (err) {
    log.error(
      { notificationId: row.notification_id, err: err instanceof Error ? err.message : String(err) },
      "notification failed permanently and the operator alert could NOT be queued"
    );
    return;
  }
  if (smsProvider === null) {
    log.error({ notificationId: row.notification_id, alertId }, "operator alert queued but this run has no SMS channel — the next drain will send it");
    return;
  }
  try {
    await deliverOperatorAlertNow({ supabase, sms: smsProvider, alertId, log });
  } catch (err) {
    log.error({ alertId, err: err instanceof Error ? err.message : String(err) }, "operator alert immediate send crashed — the cron drain will carry it");
  }
}

// Retryable failure path: stays pending, with a DATABASE-time backoff
// (release_notification_for_retry, 20260808200000) so a provider outage
// can't burn the whole retry budget across a few rapid worker runs. The
// delay honors the provider's Retry-After when given, else exponential
// backoff capped at an hour.
// A provider-specified Retry-After is an instruction, not a suggestion —
// it is honored in full, however long, because retrying early both burns
// the attempt budget and gets rate-limited again. Two thresholds shape
// how, never whether:
//   - LONG_PARK: an instruction beyond 24h parks the row WITHOUT
//     consuming an attempt (waiting is obedience, not a failed attempt).
//   - GARBAGE: an instruction beyond 30 days is clearly a broken header,
//     not a real instruction — ignored, normal exponential backoff.
// Our own exponential backoff (no provider instruction) caps at an hour.
export const LONG_PARK_THRESHOLD_SECONDS = 86_400;
export const RETRY_AFTER_GARBAGE_THRESHOLD_SECONDS = 30 * 86_400;

export type RetrySchedule = {
  delaySeconds: number;
  // Absolute provider timestamp (HTTP-date Retry-After) — passed through
  // to the database untouched; delaySeconds is ignored when set.
  retryAtIso: string | null;
  countAttempt: boolean;
};

export function resolveRetrySchedule(
  attemptsSoFar: number,
  failure: { retryAfterSeconds?: number; retryAtIso?: string }
): RetrySchedule {
  const exponential: RetrySchedule = {
    delaySeconds: Math.min(60 * 2 ** attemptsSoFar, 3600),
    retryAtIso: null,
    countAttempt: true,
  };
  if (failure.retryAfterSeconds !== undefined) {
    if (failure.retryAfterSeconds > RETRY_AFTER_GARBAGE_THRESHOLD_SECONDS) return exponential;
    return {
      delaySeconds: failure.retryAfterSeconds,
      retryAtIso: null,
      countAttempt: failure.retryAfterSeconds <= LONG_PARK_THRESHOLD_SECONDS,
    };
  }
  if (failure.retryAtIso !== undefined) {
    // The worker clock is used ONLY to classify the instruction's length
    // (long-park / garbage) — thresholds of a day and a month, where
    // clock skew is irrelevant. The schedule time itself goes to the
    // database as the absolute timestamp, compared against Postgres's
    // own now().
    const approxSecondsAway = (Date.parse(failure.retryAtIso) - Date.now()) / 1000;
    if (approxSecondsAway > RETRY_AFTER_GARBAGE_THRESHOLD_SECONDS) return exponential;
    return {
      delaySeconds: 0,
      retryAtIso: failure.retryAtIso,
      countAttempt: approxSecondsAway <= LONG_PARK_THRESHOLD_SECONDS,
    };
  }
  return exponential;
}

async function releaseForRetry(
  supabase: SupabaseClient<Database>,
  row: NotificationsRow,
  claimant: string,
  schedule: RetrySchedule
): Promise<UpdateOutcome> {
  const { data, error } = await supabase.rpc("release_notification_for_retry", {
    p_notification_id: row.notification_id,
    p_claimant: claimant,
    p_delay_seconds: schedule.delaySeconds,
    p_retry_at: schedule.retryAtIso,
    p_count_attempt: schedule.countAttempt,
  });
  if (error) return { ok: false, lostClaim: false, error: error.message };
  if (data !== true)
    return { ok: false, lostClaim: true, error: "retry release affected zero rows — claim lost" };
  return { ok: true };
}

// Claim release without recording an attempt — used when this run cannot
// act on the row at all (no provider configured for its channel), which
// is not a delivery attempt.
function releaseUntouched(
  supabase: SupabaseClient<Database>,
  row: NotificationsRow,
  claimant: string
): Promise<UpdateOutcome> {
  return fencedUpdate(supabase, row, claimant, { claimed_at: null, claimed_by: null });
}

// The provider idempotency key includes the RECIPIENT, not just the row
// id: retries of the same notification to the same recipient dedupe at
// the provider, but a recipient corrected mid-queue (the
// invalidate_stale_pending_notifications case-1 path) produces a NEW key
// — without this, the provider would dedupe the corrected-recipient send
// as a duplicate of the old-recipient one and the new recipient would
// never receive it.
export function providerIdempotencyKey(row: Pick<NotificationsRow, "notification_id" | "recipient">): string {
  return `${row.notification_id}:${row.recipient}`;
}

// Review pass 20 #4 (cross-tenant starvation): the claim always takes
// the OLDEST due rows. A row from a business whose approval signature
// does not verify used to be released straight back — same created_at,
// so the very next claim (this run's or the next run's) took it again,
// and >= batchSize such rows starved every newer row of every OTHER
// business forever. Now such rows stay CLAIMED (held) for the rest of
// the run while further batches are claimed past them, and are released
// together at the end — their schedule is untouched, so the backlog
// check and /health still count them as overdue.
export const MAX_DRAIN_ROUNDS = 5;

export async function drainPendingNotifications(params: DrainPendingNotificationsParams): Promise<DrainResult> {
  const held: NotificationsRow[] = [];
  const total: DrainResult = { claimed: 0, sent: 0, failed: 0, leftPending: 0, skippedLostClaim: 0, deferredChannelProblem: 0, deferredUnapproved: 0, failedOptedOut: 0 };
  try {
    for (let round = 0; round < MAX_DRAIN_ROUNDS; round += 1) {
      const heldBefore = held.length;
      const r = await drainOneBatch(params, held);
      for (const key of Object.keys(total) as (keyof DrainResult)[]) total[key] += r[key];
      // Another batch only when this one held rows for an unapproved
      // business (they may be shadowing newer rows) and nothing points
      // at a channel-wide problem (released dead-channel rows would just
      // be re-claimed).
      if (r.claimed === 0 || held.length === heldBefore || r.deferredChannelProblem > 0) break;
    }
  } finally {
    for (const row of held) {
      const outcome = await releaseUntouched(params.supabase, row, params.claimant);
      if (!outcome.ok)
        params.log.error(
          { notificationId: row.notification_id, err: outcome.error, lostClaim: outcome.lostClaim },
          "failed to release held unapproved-business notification (its lease expires on its own)"
        );
    }
  }
  return total;
}

async function drainOneBatch(params: DrainPendingNotificationsParams, held: NotificationsRow[]): Promise<DrainResult> {
  // Default batch deliberately small relative to the lease: 10 rows ×
  // even a pathological ~30s provider timeout stays inside the 300s
  // lease, so later rows in a batch don't silently become reclaimable
  // mid-run the way a 50-row batch under slow provider calls could. The
  // per-row pre-send renewal below is the hard guarantee; this sizing
  // keeps it from ever being load-bearing in the common case.
  const {
    supabase,
    providers,
    claimant,
    log,
    batchSize = 10,
    providerCallTimeoutMs = PROVIDER_CALL_TIMEOUT_MS,
    approvedRecipientsForBusiness,
    operatorAlertPhone,
  } = params;
  const result: DrainResult = { claimed: 0, sent: 0, failed: 0, leftPending: 0, skippedLostClaim: 0, deferredChannelProblem: 0, deferredUnapproved: 0, failedOptedOut: 0 };

  if (providers.sms === null && providers.email === null) {
    // Refuse outright rather than claiming rows this run can do nothing
    // with — see notificationProviders.ts for why "no provider" must
    // never become "silently sent" or "permanently failed."
    log.warn(
      {},
      "no SMS or email provider is configured (NOTIFICATION_SMS_PROVIDER/NOTIFICATION_EMAIL_PROVIDER) — refusing to drain; all pending notifications remain queued"
    );
    return result;
  }

  // Claim PER CHANNEL, one call each — never one mixed oldest-first
  // batch: a broken channel's old rows could otherwise occupy the whole
  // batch on every run and starve the other, working channel forever.
  const claimableTypes: ("sms" | "email")[] = [];
  if (providers.sms !== null) claimableTypes.push("sms");
  if (providers.email !== null) claimableTypes.push("email");

  const rows: NotificationsRow[] = [];
  for (const channel of claimableTypes) {
    const { data: claimed, error: claimError } = await supabase.rpc("claim_pending_notifications", {
      p_claimant: claimant,
      p_lease_seconds: CLAIM_LEASE_SECONDS,
      p_batch_size: batchSize,
      p_types: [channel],
    });
    if (claimError) {
      log.error({ channel, err: claimError.message }, "claim_pending_notifications failed for this channel");
      continue;
    }
    rows.push(...(claimed ?? []));
  }
  result.claimed = rows.length;

  // A channel whose provider rejected credentials/sender configuration
  // in THIS run — its remaining claimed rows are released untouched, the
  // provider is not called again for them.
  const deadChannels = new Set<"sms" | "email">();

  for (const row of rows) {
    if (deadChannels.has(row.type)) {
      const outcome = await releaseUntouched(supabase, row, claimant);
      if (!outcome.ok)
        log.error(
          { notificationId: row.notification_id, err: outcome.error },
          "failed to release row on dead channel"
        );
      else {
        result.leftPending += 1;
        result.deferredChannelProblem += 1;
      }
      continue;
    }
    // Every attempt against this row in this run is logged with its id —
    // the notifications table itself is the durable attempt log
    // (attempts/last_attempt_at/delivery_status/failure_reason); this is
    // the operational trail.
    if (row.message_body === null) {
      const reason =
        "no frozen message_body exists for this notification (queued before 20260808180000) — content cannot be honestly reconstructed after the fact";
      const failedAt = new Date().toISOString();
      const outcome = await markFailed(supabase, row, claimant, reason, false, failedAt);
      if (!outcome.ok)
        log.error(
          { notificationId: row.notification_id, err: outcome.error, lostClaim: outcome.lostClaim },
          "failed to mark bodyless notification failed"
        );
      else {
        result.failed += 1;
        await raiseSendFailureOperatorAlert({ supabase, smsProvider: providers.sms, operatorPhone: operatorAlertPhone, row, reason, attempts: row.attempts, failedAt, log });
      }
      continue;
    }

    const smsProvider = row.type === "sms" ? providers.sms : null;
    const emailProvider = row.type === "email" ? providers.email : null;
    if (smsProvider === null && emailProvider === null) {
      // This channel has no provider — not this row's failure. Release
      // untouched so a future run with the provider configured sends it.
      const outcome = await releaseUntouched(supabase, row, claimant);
      if (!outcome.ok)
        log.error(
          { notificationId: row.notification_id, err: outcome.error, lostClaim: outcome.lostClaim },
          "failed to release unprovidered notification"
        );
      else {
        result.leftPending += 1;
        log.warn(
          { notificationId: row.notification_id, type: row.type },
          "no provider configured for this channel — left pending"
        );
      }
      continue;
    }

    // Pre-send claim renewal — the prevention half of the claim story
    // (the fenced sent/failed transitions are only detection, after
    // the provider was already invoked). One fenced UPDATE that both
    // re-verifies this run still owns the row RIGHT NOW, pushes the
    // lease forward, AND returns the row's recipient as of that same
    // atomic instant (audit #2, eighth pass): the destination handed to
    // the provider is the RENEWED value, never the copy captured when
    // the batch was claimed — a recipient correction landing between
    // claim and renewal therefore reaches the corrected destination (or
    // fails the renewal outright, since the correction trigger clears
    // claims). The residual race is the interval between this statement
    // and the provider call — milliseconds, the irreducible minimum for
    // an external side effect that can't join a database transaction.
    // Stated honestly (ninth pass): a correction landing in THAT window
    // is only DETECTED afterward (fenced markSent reports the lost
    // claim; the corrected row re-sends to the right recipient) — the
    // message to the former recipient has already left and cannot be
    // recalled; neither Twilio nor SendGrid offers cancellation or
    // enforced dedupe that could close this. Accepted with rationale in
    // PILOT_CONFIG.md ("Known limitations"): the former recipient was
    // the business's own approved recipient until that instant, never
    // an arbitrary third party.
    // Renewal in DATABASE time (renew_notification_claim sets
    // claimed_at = now() server-side) — never the worker host's clock,
    // which claim expiry doesn't consult and whose skew could make a
    // fresh renewal look expired (double-send) or far-future
    // (unrecoverable after a crash).
    const { data: renewedRows, error: renewError } = await supabase.rpc("renew_notification_claim", {
      p_notification_id: row.notification_id,
      p_claimant: claimant,
    });
    const frozenRecipient =
      !renewError && Array.isArray(renewedRows) && renewedRows.length > 0 && typeof renewedRows[0]?.recipient === "string"
        ? renewedRows[0].recipient
        : null;
    if (frozenRecipient === null) {
      result.skippedLostClaim += 1;
      log.warn(
        { notificationId: row.notification_id, err: renewError?.message ?? null, lostClaim: !renewError },
        "claim no longer this run's at pre-send renewal — provider not invoked; the current claimant owns the row"
      );
      continue;
    }

    // The approved-destination comparison happens HERE, against the
    // RENEWED recipient, milliseconds before the external call (audit
    // #1, eleventh pass) — not only at worker startup. A renewed
    // recipient that is not the env-approved destination for this
    // channel means the businesses row drifted mid-run: the row is
    // released untouched (a later run under fixed/approved state sends
    // it), and the log names the channel, never the values.
    if (approvedRecipientsForBusiness !== undefined) {
      const approved = await approvedRecipientsForBusiness(row.business_id);
      const approvedForChannel = approved === null ? null : row.type === "sms" ? approved.sms : approved.email;
      if (approvedForChannel === null || frozenRecipient !== approvedForChannel) {
        // Held, not released here — drainPendingNotifications releases
        // every held row after the run's last batch (review pass 20 #4).
        held.push(row);
        result.leftPending += 1;
        result.deferredUnapproved += 1;
        log.error(
          { notificationId: row.notification_id, type: row.type },
          "renewed recipient is not the SIGNED approved destination for this channel (or the business approval signature did not verify) — provider NOT invoked, row held and released at the end of this run for a later run under approved state"
        );
        continue;
      }
    }

    // Review pass 19 (#14): a recipient who replied STOP is refused by
    // Twilio anyway (21610). Fail the row now with a reason a human can
    // read, alert the operator through the same path as any permanent
    // failure, and never spend the provider call. An unreadable register
    // is logged and the send proceeds — it must not block every lead.
    if (row.type === "sms") {
      const optOut = await isSmsRecipientOptedOut(supabase, frozenRecipient);
      if ("error" in optOut) {
        log.error({ notificationId: row.notification_id, err: optOut.error }, "sms opt-out register unreadable — sending anyway");
      } else if (optOut.optedOut) {
        const reason = "recipient opted out of SMS (replied STOP) — not sent; texts to them resume only after they reply START. Reach them another way.";
        const failedAt = new Date().toISOString();
        const outcome = await markFailed(supabase, row, claimant, reason, true, failedAt);
        if (!outcome.ok) {
          log.error({ notificationId: row.notification_id, err: outcome.error, lostClaim: outcome.lostClaim }, "failed to mark opted-out notification failed");
        } else {
          result.failed += 1;
          result.failedOptedOut += 1;
          log.error({ notificationId: row.notification_id, businessId: row.business_id }, "notification NOT sent — recipient is opted out (STOP)");
          await raiseSendFailureOperatorAlert({ supabase, smsProvider: providers.sms, operatorPhone: operatorAlertPhone, row, reason, attempts: row.attempts + 1, failedAt, log });
        }
        continue;
      }
    }

    // Built AFTER the renewal, from the frozen recipient — including the
    // idempotency key, which is recipient-scoped by design.
    const idempotencyKey = providerIdempotencyKey({ notification_id: row.notification_id, recipient: frozenRecipient });
    const provider: { name: string; invoke: (signal: AbortSignal) => Promise<ProviderSendResult> } =
      smsProvider !== null
        ? {
            name: smsProvider.name,
            invoke: (signal) =>
              smsProvider.send({ to: frozenRecipient, body: row.message_body as string, idempotencyKey, signal }),
          }
        : {
            name: (emailProvider as NonNullable<typeof emailProvider>).name,
            invoke: (signal) =>
              (emailProvider as NonNullable<typeof emailProvider>).send({
                to: frozenRecipient,
                subject: row.message_subject ?? "New call notification",
                body: row.message_body as string,
                idempotencyKey,
                signal,
              }),
          };

    let sendResult: ProviderSendResult;
    const abortController = new AbortController();
    try {
      // withTimeout also converts a thrown adapter error into a
      // retryable failure — a throw or a hang must not kill the drain
      // or outlive this run's lease; on timeout the controller aborts
      // the underlying request before the row is released.
      sendResult = await withTimeout(provider.invoke(abortController.signal), providerCallTimeoutMs, abortController);
    } catch (err) {
      sendResult = { ok: false, error: err instanceof Error ? err.message : String(err), retryable: true };
    }

    if (sendResult.ok) {
      const outcome = await markSent(supabase, row, claimant, sendResult.providerMessageId);
      if (!outcome.ok) {
        // The send DID happen; the record didn't. On a lost claim,
        // another worker may retry this row — the recipient-scoped
        // idempotency key is what keeps that retry from delivering
        // twice. Never counted as sent: this run cannot truthfully
        // claim an outcome it failed to record.
        log.error(
          { notificationId: row.notification_id, err: outcome.error, lostClaim: outcome.lostClaim },
          "notification was sent but could not be marked sent — the provider idempotency key is what makes the retry safe"
        );
      } else {
        result.sent += 1;
        log.info(
          { notificationId: row.notification_id, type: row.type, provider: provider.name },
          "notification sent"
        );
      }
      continue;
    }

    if (sendResult.authFailure === true) {
      // Credentials/sender configuration rejected — a channel-level
      // problem, not this row's failure. Defer the row (claim released,
      // NO attempt counted) and mark the whole channel dead for the rest
      // of this run so no further row invokes the broken provider;
      // burning the retry budget here would permanently discard real
      // leads over a fixable misconfiguration.
      deadChannels.add(row.type);
      const outcome = await releaseUntouched(supabase, row, claimant);
      if (!outcome.ok)
        log.error(
          { notificationId: row.notification_id, err: outcome.error, lostClaim: outcome.lostClaim },
          "failed to release notification after credential rejection"
        );
      else {
        result.leftPending += 1;
        result.deferredChannelProblem += 1;
        log.error(
          { notificationId: row.notification_id, type: row.type, err: sendResult.error },
          "provider rejected credentials/configuration — channel deferred, notification left pending; fix the channel"
        );
      }
      continue;
    }

    // Schedule FIRST, budget test second — and only when this failure
    // actually consumes an attempt: a long provider-directed park
    // (countAttempt false) is obedience, not an attempt, and must never
    // be converted into "retry budget exhausted" — not even on a row
    // already at the limit.
    const schedule = resolveRetrySchedule(row.attempts, sendResult);
    const attemptsAfterThis = row.attempts + 1;
    if (!sendResult.retryable || (schedule.countAttempt && attemptsAfterThis >= MAX_SEND_ATTEMPTS)) {
      const reason = sendResult.retryable
        ? `retry budget exhausted after ${attemptsAfterThis} attempts — last error: ${sendResult.error}`
        : sendResult.error;
      // Review pass 19 (#14): Twilio 21610 = the recipient is blocked by
      // their own STOP. Record it so later rows fail fast with the plain
      // reason above instead of each burning a provider call.
      if (row.type === "sms" && !sendResult.retryable && extractTwilioErrorCode(sendResult.error) === 21610) {
        const recorded = await recordSmsOptOut(supabase, { phone: frozenRecipient, source: "provider_21610", keyword: null });
        if (!recorded.ok) log.error({ notificationId: row.notification_id, err: recorded.error }, "could not record the 21610 opt-out");
        else log.error({ notificationId: row.notification_id, businessId: row.business_id }, "Twilio 21610: recipient has opted out (STOP) — recorded in sms_opt_outs");
      }
      const failedAt = new Date().toISOString();
      const outcome = await markFailed(supabase, row, claimant, reason, true, failedAt);
      if (!outcome.ok)
        log.error(
          { notificationId: row.notification_id, err: outcome.error, lostClaim: outcome.lostClaim },
          "failed to mark notification failed"
        );
      else {
        result.failed += 1;
        log.error(
          { notificationId: row.notification_id, type: row.type, reason },
          "notification delivery failed permanently"
        );
        // Review pass 18 (#1): a permanent failure is a lost lead until a
        // human acts — same loud path as an undelivered receipt.
        await raiseSendFailureOperatorAlert({ supabase, smsProvider: providers.sms, operatorPhone: operatorAlertPhone, row, reason, attempts: attemptsAfterThis, failedAt, log });
      }
    } else {
      const outcome = await releaseForRetry(supabase, row, claimant, schedule);
      if (!outcome.ok)
        log.error(
          { notificationId: row.notification_id, err: outcome.error, lostClaim: outcome.lostClaim },
          "failed to release notification for retry"
        );
      else {
        result.leftPending += 1;
        log.warn(
          {
            notificationId: row.notification_id,
            type: row.type,
            attempts: schedule.countAttempt ? attemptsAfterThis : row.attempts,
            retryInSeconds: schedule.retryAtIso ?? schedule.delaySeconds,
            attemptCounted: schedule.countAttempt,
            err: sendResult.error,
          },
          "notification delivery failed (retryable) — scheduled for a later retry"
        );
      }
    }
  }

  return result;
}
