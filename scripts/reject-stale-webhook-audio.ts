/**
 * Ages out post_call_audio webhook events still sitting `awaiting_correlation`
 * once they're past a bounded window with no matching approved
 * post_call_transcription — see 20260805196000_post_call_audio_correlation_quarantine.sql
 * for the full rationale: post_call_audio can't be authenticated against
 * approved_agent_version_id/approved_agent_environment the way
 * post_call_transcription can (ARCHITECTURE.md §5a never documents either
 * field on its payload), so it's quarantined until correlated by
 * conversation_id with an already-`processed` transcription for the same
 * call. Without this script ever running, an unmatched event simply stays
 * `awaiting_correlation` forever — safe (nothing anywhere treats that
 * status as accepted), but never resolved to a final `rejected` verdict.
 *
 * Usage: npm run reject:stale-webhook-audio [maxAgeSeconds]
 * (defaults to reject_stale_awaiting_correlation_webhook_events's own
 * default, currently 3600 — one hour — if no argument is given)
 *
 * Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (see .env.example).
 * Not yet scheduled anywhere — same standing gap as
 * scripts/drain-recording-deletions.ts: this project's hosting is still
 * TBD (CLAUDE.md's "Decisions Already Made"), so there's no decided place
 * to run this on a recurring basis yet. Run manually until that's decided.
 */

import "dotenv/config";
import { supabase } from "../src/lib/supabase";

async function main(): Promise<void> {
  const maxAgeSecondsArg = process.argv[2];
  const maxAgeSeconds = maxAgeSecondsArg === undefined ? undefined : Number(maxAgeSecondsArg);
  if (maxAgeSeconds !== undefined && (!Number.isFinite(maxAgeSeconds) || maxAgeSeconds < 1)) {
    throw new Error(`Invalid maxAgeSeconds argument: "${maxAgeSecondsArg}" (must be a positive number)`);
  }

  const { data: rejected, error } = await supabase.rpc(
    "reject_stale_awaiting_correlation_webhook_events",
    maxAgeSeconds === undefined ? {} : { p_max_age_seconds: maxAgeSeconds }
  );

  if (error) {
    throw new Error(`reject_stale_awaiting_correlation_webhook_events RPC failed: ${error.message}`);
  }

  if (!rejected || rejected.length === 0) {
    console.log("Nothing to reject — no post_call_audio events are stale-awaiting-correlation.");
    return;
  }

  console.log(`Rejected ${rejected.length} stale awaiting_correlation event(s):`);
  for (const row of rejected) {
    console.log(`  webhook_event_id=${row.webhook_event_id} business_id=${row.business_id} conversation_id=${row.elevenlabs_conversation_id} received_at=${row.received_at}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
