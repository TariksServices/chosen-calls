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
import { readinessGateRequired } from "../src/config/config";
import { randomUUID } from "node:crypto";
import { supabase } from "../src/lib/supabase";
import { reconcileMissedConversations } from "../src/lib/reconciliation";
import {
  getApprovedConfigHmacKey,
  verifyBusinessSignature,
} from "../src/lib/approvedConfigSignature";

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

  // Multi-tenant gate (20260825100000): validate the signature KEY up
  // front (gated envs refuse the pass without it); each business is then
  // verified individually inside the reconciliation loop via the
  // verifier below — an unsigned/tampered business is skipped alone,
  // watermark untouched, while other tenants still reconcile.
  let hmacKey: string;
  try {
    hmacKey = getApprovedConfigHmacKey();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (readinessGateRequired) {
      log.error({ err: message }, "approved-config HMAC key invalid — refusing this reconciliation pass; cron retries next tick");
      process.exitCode = 1;
      return;
    }
    log.warn({ err: message }, "approved-config HMAC key invalid (allowed in development, would refuse in staging/production)");
    hmacKey = "development-only-approved-config-key";
  }

  const result = await reconcileMissedConversations({
    supabase,
    apiKey,
    claimant: randomUUID(),
    log,
    // Use-time approval enforcement: each business row's SIGNED approved
    // config is verified immediately before that business's
    // conversations are processed; failure skips that business alone.
    verifyBusinessApproval: (row) => verifyBusinessSignature(row as never, hmacKey),
  });
  log.info({ ...result }, "reconciliation pass complete");
}

main().catch((err) => {
  log.error({ err: err instanceof Error ? err.message : String(err) }, "reconciliation pass crashed");
  process.exitCode = 1;
});
