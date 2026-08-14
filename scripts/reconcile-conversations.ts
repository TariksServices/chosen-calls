/**
 * CLI wrapper for the dropped-webhook reconciliation worker. All real
 * logic (and its tests) live in src/lib/reconciliation.ts; this file
 * only loads the environment and runs one pass.
 *
 * Requires ELEVENLABS_API_KEY — which does not exist in this project's
 * environment yet (see .env.example): refuses to run without it rather
 * than failing confusingly mid-pass. Scheduling this on an interval is
 * part of the open hosting decision, same as every other worker script.
 *
 * Usage: npm run reconcile:conversations
 */

import "dotenv/config";
// Same staging/production readiness gate as the web service and
// scripts/send-notifications.ts. This was already enforced transitively
// (reconciliation.ts imports postCallProcessing.ts, which imports
// config.ts) — stated explicitly here so a future refactor of that
// import chain cannot silently drop the gate from a worker that ingests
// caller PII and queues outbound notification rows.
import { config, readinessGateRequired } from "../src/config/config";
import { randomUUID } from "node:crypto";
import { supabase } from "../src/lib/supabase";
import { reconcileMissedConversations } from "../src/lib/reconciliation";
import { checkConfigDbConsistency, approvedBusinessConfigFromConfig } from "../src/lib/configDbConsistency";

const log = {
  info: (obj: Record<string, unknown>, msg: string) => console.log(msg, JSON.stringify(obj)),
  warn: (obj: Record<string, unknown>, msg: string) => console.warn(msg, JSON.stringify(obj)),
  error: (obj: Record<string, unknown>, msg: string) => console.error(msg, JSON.stringify(obj)),
};

async function main(): Promise<void> {
  const apiKey = process.env.ELEVENLABS_API_KEY?.trim() ?? "";
  if (apiKey === "") {
    log.error(
      {},
      "ELEVENLABS_API_KEY is not set — the reconciliation worker cannot query ElevenLabs' conversations API. See .env.example."
    );
    process.exitCode = 1;
    return;
  }

  // Same env↔DB drift gate as the web service and the notification
  // sender (audit #1, tenth pass): this worker ingests caller PII and
  // queues notification rows against the DATABASE's storage flags and
  // recipients — a drifted businesses row must refuse the pass, not run
  // under configuration nobody approved. Refuse in staging/production,
  // warn in development; an unverifiable state also refuses.
  const consistency = await checkConfigDbConsistency(supabase, approvedBusinessConfigFromConfig(config));
  if (consistency.status !== "ok") {
    const detail = consistency.status === "mismatch" ? consistency.mismatches.join("; ") : consistency.message;
    if (readinessGateRequired) {
      log.error(
        { detail },
        "approved configuration does not match the live businesses row — refusing this reconciliation pass (same drift gate as the web service); cron retries next tick"
      );
      process.exitCode = 1;
      return;
    }
    log.warn(
      { detail },
      "approved configuration differs from the live businesses row (allowed in development, would refuse in staging/production)"
    );
  }

  const result = await reconcileMissedConversations({
    supabase,
    apiKey,
    claimant: randomUUID(),
    log,
    // Use-time drift enforcement (audit #1, eleventh pass): each
    // business row's storage flags/channels/recipients are re-compared
    // against this approved snapshot immediately before that business's
    // conversations are processed — the startup check above is the
    // coarse layer, this is the fine one.
    approvedConfig: approvedBusinessConfigFromConfig(config),
  });
  log.info({ ...result }, "reconciliation pass complete");
}

main().catch((err) => {
  log.error({ err: err instanceof Error ? err.message : String(err) }, "reconciliation pass crashed");
  process.exitCode = 1;
});
