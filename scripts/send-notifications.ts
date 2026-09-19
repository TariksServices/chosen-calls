/**
 * CLI wrapper for the notifications-outbox sender — the "separate worker"
 * half of ARCHITECTURE.md's transactional-outbox design. All real logic
 * (and its tests) live in src/lib/notificationSender.ts; this file only
 * loads the environment, resolves the configured providers, and runs one
 * drain pass.
 *
 * IMPORTANT: no real SMS/email provider integration exists yet (see
 * src/lib/notificationProviders.ts for the verified reasoning), so today
 * this worker REFUSES to drain and exits 0 with every pending row left
 * queued — by design, not by accident. It becomes a real sender the day
 * a provider is decided, implemented, and configured.
 *
 * Scheduling this worker is part of the open hosting decision (CLAUDE.md
 * "Decisions Already Made" — hosting TBD), same as
 * scripts/drain-recording-deletions.ts.
 *
 * Usage: npm run notifications:send
 * Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY; sends only once
 * NOTIFICATION_SMS_PROVIDER/NOTIFICATION_EMAIL_PROVIDER name a real,
 * implemented provider (none exists yet — see .env.example).
 */

import "dotenv/config";
// Enforces the same startup validation and staging/production readiness
// gate the web service runs: config.ts validates the entire environment
// at import time and THROWS in staging/production until Bo's signoff and
// a matching READINESS_APPROVED_FINGERPRINT exist. This worker sends
// caller PII to external providers, so it must refuse to run under an
// unapproved production configuration exactly the way the web service
// refuses to boot. Must stay AFTER the dotenv import (config reads the
// env dotenv populates) and BEFORE anything that could touch live rows.
// (Deliberately NOT applied to scripts/drain-recording-deletions.ts:
// privacy deletion must keep functioning even when prompt/FAQ approval
// is stale.)
import { readinessGateRequired } from "../src/config/config";
import { randomUUID } from "node:crypto";
import { supabase } from "../src/lib/supabase";
import { resolveConfiguredProviders, smsStatusCallbackUrl } from "../src/lib/notificationProviders";
import { drainPendingNotifications } from "../src/lib/notificationSender";
import { drainOperatorAlerts } from "../src/lib/operatorAlerts";
import { sweepUnconfirmedSmsReceipts } from "../src/lib/receiptSweep";
import { isSmsRecipientOptedOut } from "../src/lib/smsOptOuts";
import { checkNotificationBacklog } from "../src/lib/notificationBacklog";
import { createSupabaseUsageAlertStore, runUsageAlertPass } from "../src/lib/usageAlerts";
import { isValidE164PhoneNumber } from "../src/config/fixedAllowlists";
import {
  SIGNED_BUSINESS_SELECT,
  getApprovedConfigHmacKey,
  verifyBusinessSignature,
  type SignedBusinessRow,
} from "../src/lib/approvedConfigSignature";

const log = {
  info: (obj: Record<string, unknown>, msg: string) => console.log(msg, JSON.stringify(obj)),
  warn: (obj: Record<string, unknown>, msg: string) => console.warn(msg, JSON.stringify(obj)),
  error: (obj: Record<string, unknown>, msg: string) => console.error(msg, JSON.stringify(obj)),
};

async function main(): Promise<void> {
  // Multi-tenant gate (20260825100000): validate the signature KEY up
  // front — without a valid key nothing can verify, so a gated
  // environment refuses the pass. Per-business enforcement happens per
  // ROW below (approvedRecipientsForBusiness): an unsigned or tampered
  // business's notifications are released untouched while every other
  // tenant's rows still send. Replaces the single-tenant env<->row gate.
  let hmacKey: string;
  try {
    hmacKey = getApprovedConfigHmacKey();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (readinessGateRequired) {
      log.error({ err: message }, "approved-config HMAC key invalid — refusing this drain pass; cron retries next tick");
      process.exitCode = 1;
      return;
    }
    log.warn({ err: message }, "approved-config HMAC key invalid (allowed in development, would refuse in staging/production)");
    hmacKey = "development-only-approved-config-key";
  }

  // Per-pass cache: each business's signature is verified at most once
  // per drain, from a fresh row read (use-time state, not boot state).
  const recipientsCache = new Map<string, { sms: string | null; email: string | null } | null>();
  const approvedRecipientsForBusiness = async (
    businessId: string
  ): Promise<{ sms: string | null; email: string | null } | null> => {
    if (recipientsCache.has(businessId)) return recipientsCache.get(businessId) ?? null;
    const { data, error } = await supabase
      .from("businesses")
      .select(SIGNED_BUSINESS_SELECT)
      .eq("business_id", businessId);
    let value: { sms: string | null; email: string | null } | null = null;
    if (!error && data && data.length === 1) {
      const row = data[0] as unknown as SignedBusinessRow & { approved_config_signature: string | null };
      if (verifyBusinessSignature(row, hmacKey).ok) {
        value = { sms: row.notification_recipient_phone, email: row.notification_recipient_email };
      }
    }
    recipientsCache.set(businessId, value);
    return value;
  };

  const providers = resolveConfiguredProviders();
  const result = await drainPendingNotifications({
    supabase,
    providers,
    claimant: randomUUID(),
    log,
    // Use-time destination enforcement: the sender re-compares every
    // row's RENEWED recipient against the SIGNED business row's values
    // immediately before the provider call; a business whose signature
    // does not verify gets its rows released untouched (fail-closed for
    // that tenant only).
    approvedRecipientsForBusiness,
    // Review pass 18 (#1): a row that ends `failed` (provider refused it,
    // or the retry budget ran out) texts the operator — the same loud
    // path as an undelivered receipt. Resolved here from this cron's
    // env; a blank/invalid value is logged per failure, never silent.
    operatorAlertPhone: (() => {
      const raw = process.env.OPERATOR_ALERT_PHONE?.trim() ?? "";
      return isValidE164PhoneNumber(raw) ? raw : null;
    })(),
  });
  log.info({ ...result }, "notification drain pass complete");
  // Review pass 19 (#5): rows this run could not send because the
  // channel or the business approval is broken are a FAILED run. Before
  // this, a rotated Twilio secret the cron never received left every
  // lead cycling claim -> release with exit 0 and nothing else watching.
  if (result.deferredChannelProblem > 0 || result.deferredUnapproved > 0) {
    log.error(
      { deferredChannelProblem: result.deferredChannelProblem, deferredUnapproved: result.deferredUnapproved },
      "LEADS NOT DELIVERED — notifications deferred by a channel problem (credentials/sender/account) or an unapproved business; nothing will send until it is fixed; run marked failed"
    );
    process.exitCode = 1;
  }
  try {
    const backlog = await checkNotificationBacklog(supabase);
    if ("error" in backlog) log.error({ err: backlog.error }, "notification backlog check failed");
    else if (backlog.overdue > 0) {
      log.error({ overdue: backlog.overdue, oldestAgeMinutes: backlog.oldestAgeMinutes }, backlog.problems[0]);
      process.exitCode = 1;
    }
  } catch (err) {
    log.error({ err: err instanceof Error ? err.message : String(err) }, "notification backlog check crashed");
  }

  // Piggybacked monthly minute-cap usage check (2026-09-05) — rides this
  // cron because the SMS provider is already resolved here and the check
  // needs only our own database (no ElevenLabs access, unlike the
  // reconciliation worker). Every 2 minutes is overkill for a monthly
  // threshold but harmless: usage_alerts dedupes, and the query is one
  // aggregate over a handful of businesses. A failure here must never
  // mark the outbox drain failed — alert-only feature, log and move on.
  // Review pass 16 (#3): a missing PUBLIC_BASE_URL means every text this
  // cron sends goes out WITHOUT a delivery receipt — the silent gap the
  // receipts closed, reopened by one env edit. Fail the run so Render
  // shows it; the drain above already completed.
  if (providers.sms !== null && smsStatusCallbackUrl() === null) {
    log.error({}, "PUBLIC_BASE_URL is not set on this cron — texts are being sent with NO delivery receipt; run marked failed");
    process.exitCode = 1;
  }

  // Operator-alert outbox drain (review pass 16 #2, moved ahead of the
  // phone checks in pass 17 #11): rows carry their own recipient, so the
  // drain needs only the SMS channel — a blank OPERATOR_ALERT_PHONE on
  // this cron must not strand alerts the web service queued.
  if (providers.sms !== null) {
    // Receipt sweep (review pass 17, #5): settle texts still unconfirmed
    // 15+ minutes after acceptance by asking the provider; an
    // undelivered answer queues the operator alert, which the drain
    // right below then sends.
    try {
      const rawSweepPhone = process.env.OPERATOR_ALERT_PHONE?.trim() ?? "";
      const swept = await sweepUnconfirmedSmsReceipts({
        supabase,
        sms: providers.sms,
        operatorPhone: isValidE164PhoneNumber(rawSweepPhone) ? rawSweepPhone : null,
        log,
      });
      if (swept.candidates > 0) log.info({ ...swept }, "receipt sweep complete");
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err) }, "receipt sweep crashed (outbox drain unaffected)");
    }
    try {
      const drained = await drainOperatorAlerts({ supabase, sms: providers.sms, log });
      if (drained.claimed > 0) log.info({ ...drained }, "operator alert drain complete");
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err) }, "operator alert drain crashed (outbox drain unaffected)");
    }
  }

  const operatorPhone = process.env.OPERATOR_ALERT_PHONE?.trim() ?? "";
  if (providers.sms === null || operatorPhone === "") {
    // Review pass 16 (#3): error level + failed run, never a quiet skip
    // (this exact case hid for six days behind an INFO line).
    log.error(
      { smsConfigured: providers.sms !== null, operatorPhoneSet: operatorPhone !== "" },
      "OPERATOR ALERT CHANNEL UNAVAILABLE — usage alerts and operator-alert drain skipped; needs NOTIFICATION_SMS_PROVIDER=twilio and OPERATOR_ALERT_PHONE; run marked failed"
    );
    process.exitCode = 1;
    return;
  }
  // Review pass 12, finding 3: a malformed (non-E.164) operator phone
  // would fail at Twilio on EVERY pass — claim released each time, so
  // the alert retries forever and never arrives, visible only as a
  // repeating provider error in logs. Skip as loudly as the blank case
  // instead.
  if (!isValidE164PhoneNumber(operatorPhone)) {
    log.error(
      { operatorPhoneEndsIn: operatorPhone.slice(-2) },
      "usage alert pass skipped — OPERATOR_ALERT_PHONE is not a valid E.164 phone number (e.g. +15551234567); run marked failed"
    );
    process.exitCode = 1;
    return;
  }


  // Review pass 19 (#14): an operator number that replied STOP cannot
  // be texted by anyone — say so and mark the run failed rather than
  // retrying the usage text every two minutes forever.
  try {
    const operatorOptOut = await isSmsRecipientOptedOut(supabase, operatorPhone);
    if ("optedOut" in operatorOptOut && operatorOptOut.optedOut) {
      log.error({ operatorPhoneEndsIn: operatorPhone.slice(-2) }, "OPERATOR_ALERT_PHONE has opted out of texts (STOP) — no operator alert can be delivered until it replies START; usage alerts skipped; run marked failed");
      process.exitCode = 1;
      return;
    }
  } catch (err) {
    log.error({ err: err instanceof Error ? err.message : String(err) }, "operator opt-out check crashed");
  }

  try {
    const usageResult = await runUsageAlertPass({
      store: createSupabaseUsageAlertStore(supabase),
      sms: providers.sms,
      operatorPhone,
      log,
    });
    log.info({ ...usageResult }, "usage alert pass complete");
  } catch (err) {
    log.error(
      { err: err instanceof Error ? err.message : String(err) },
      "usage alert pass crashed (outbox drain unaffected)"
    );
  }
}

main().catch((err) => {
  log.error({ err: err instanceof Error ? err.message : String(err) }, "notification drain pass crashed");
  process.exitCode = 1;
});
