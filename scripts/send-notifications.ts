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
import { config, readinessGateRequired } from "../src/config/config";
import { randomUUID } from "node:crypto";
import { supabase } from "../src/lib/supabase";
import { resolveConfiguredProviders } from "../src/lib/notificationProviders";
import { drainPendingNotifications } from "../src/lib/notificationSender";
import { checkConfigDbConsistency, approvedBusinessConfigFromConfig } from "../src/lib/configDbConsistency";

const log = {
  info: (obj: Record<string, unknown>, msg: string) => console.log(msg, JSON.stringify(obj)),
  warn: (obj: Record<string, unknown>, msg: string) => console.warn(msg, JSON.stringify(obj)),
  error: (obj: Record<string, unknown>, msg: string) => console.error(msg, JSON.stringify(obj)),
};

async function main(): Promise<void> {
  // The env↔DB drift gate the web service applies per-request (audit #1,
  // tenth pass): the env fingerprint import above proves the ENVIRONMENT
  // was approved, but this worker sends caller PII to whatever recipient
  // the DATABASE rows carry — and the recipient-correction trigger
  // retargets queued rows to the businesses row's recipient. A drifted
  // row must therefore refuse the drain exactly like the web tier
  // refuses requests, not just degrade a health page this worker never
  // reads. Same posture split: refuse in staging/production, warn in
  // development. An unverifiable state (check errored) also refuses —
  // sending PII under an uncheckable approval state is the same hazard.
  const consistency = await checkConfigDbConsistency(supabase, approvedBusinessConfigFromConfig(config));
  if (consistency.status !== "ok") {
    const detail = consistency.status === "mismatch" ? consistency.mismatches.join("; ") : consistency.message;
    if (readinessGateRequired) {
      log.error(
        { detail },
        "approved configuration does not match the live businesses row — refusing this drain pass (same drift gate as the web service); cron retries next tick"
      );
      process.exitCode = 1;
      return;
    }
    log.warn(
      { detail },
      "approved configuration differs from the live businesses row (allowed in development, would refuse in staging/production)"
    );
  }

  const providers = resolveConfiguredProviders();
  const result = await drainPendingNotifications({
    supabase,
    providers,
    claimant: randomUUID(),
    log,
    // Use-time destination enforcement (audit #1, eleventh pass): the
    // sender re-compares every row's RENEWED recipient against these
    // approved values immediately before the provider call — the startup
    // check above is the coarse layer, this is the fine one.
    approvedRecipients: {
      sms: config.notifications.recipientPhone,
      email: config.notifications.recipientEmail,
    },
  });
  log.info({ ...result }, "notification drain pass complete");
}

main().catch((err) => {
  log.error({ err: err instanceof Error ? err.message : String(err) }, "notification drain pass crashed");
  process.exitCode = 1;
});
