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
import { randomUUID } from "node:crypto";
import { supabase } from "../src/lib/supabase";
import { resolveConfiguredProviders } from "../src/lib/notificationProviders";
import { drainPendingNotifications } from "../src/lib/notificationSender";

const log = {
  info: (obj: Record<string, unknown>, msg: string) => console.log(msg, JSON.stringify(obj)),
  warn: (obj: Record<string, unknown>, msg: string) => console.warn(msg, JSON.stringify(obj)),
  error: (obj: Record<string, unknown>, msg: string) => console.error(msg, JSON.stringify(obj)),
};

async function main(): Promise<void> {
  const providers = resolveConfiguredProviders();
  const result = await drainPendingNotifications({
    supabase,
    providers,
    claimant: randomUUID(),
    log,
  });
  log.info({ ...result }, "notification drain pass complete");
}

main().catch((err) => {
  log.error({ err: err instanceof Error ? err.message : String(err) }, "notification drain pass crashed");
  process.exitCode = 1;
});
