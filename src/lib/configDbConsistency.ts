/**
 * Env-approved configuration vs. live `businesses` row consistency check
 * (audit finding #15, 2026-08-12).
 *
 * The readiness gate approves and fingerprints ENV values (recipients,
 * channels, storage flags, greeting), but actual webhook processing
 * routes with the mutable `businesses` ROW — so after readiness passes,
 * the two could silently diverge: caller PII sent to a recipient Bo
 * never approved, storage flags differing from the legally-reviewed
 * policy, a greeting/disclosure state differing from both. Nothing
 * previously compared them.
 *
 * This module closes that gap for the single-business pilot: fetch THE
 * business row and compare it field-by-field against the approved config
 * snapshot. Enforcement lives with the callers:
 *   - src/index.ts refuses to START in staging/production on mismatch
 *     (same fail-closed posture as the readiness gate itself) and warns
 *     loudly in development;
 *   - /health re-checks on every probe and reports (and degrades) so a
 *     drift introduced AFTER boot is surfaced by Render's monitoring,
 *     not just at the next deploy.
 *
 * Deliberately limited to the pilot's exactly-one-business shape: with
 * multiple rows there is no env-side notion of which business the
 * approved snapshot describes — that's the multi-tenant migration (per-
 * business config rows replacing env), and this check fails loudly
 * rather than guessing. RLS already guarantees only service_role can
 * write `businesses`, so a mismatch here means operator drift, not an
 * attacker — but approved-vs-effective must still be provably equal.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "./supabase";

export type ApprovedBusinessConfig = {
  greeting: string;
  notificationRecipientPhone: string;
  notificationRecipientEmail: string;
  notificationChannels: readonly string[];
  storeTranscripts: boolean;
  storeRecordings: boolean;
  storeSummaries: boolean;
};

export type BusinessRowForConsistency = {
  business_id: string;
  greeting: string | null;
  notification_recipient_phone: string | null;
  notification_recipient_email: string | null;
  notification_channels: string[] | null;
  store_transcripts: boolean | null;
  store_recordings: boolean | null;
  store_summaries: boolean | null;
};

export type ConsistencyResult =
  | { status: "ok" }
  | { status: "mismatch"; mismatches: string[] }
  | { status: "error"; message: string };

// Pure and order-insensitive on channels, so it's unit-testable and a
// reordered array can never false-positive.
export function compareBusinessRowToApprovedConfig(
  row: BusinessRowForConsistency,
  approved: ApprovedBusinessConfig
): string[] {
  const mismatches: string[] = [];
  const field = (name: string, dbValue: unknown, approvedValue: unknown) => {
    mismatches.push(
      `${name}: database has ${JSON.stringify(dbValue)}, approved configuration has ${JSON.stringify(approvedValue)}`
    );
  };

  if ((row.greeting ?? "") !== approved.greeting) {
    field("greeting", row.greeting, approved.greeting);
  }
  if ((row.notification_recipient_phone ?? "") !== approved.notificationRecipientPhone) {
    field("notification_recipient_phone", row.notification_recipient_phone, approved.notificationRecipientPhone);
  }
  if ((row.notification_recipient_email ?? "") !== approved.notificationRecipientEmail) {
    field("notification_recipient_email", row.notification_recipient_email, approved.notificationRecipientEmail);
  }
  const dbChannels = [...(row.notification_channels ?? [])].sort().join(",");
  const approvedChannels = [...approved.notificationChannels].sort().join(",");
  if (dbChannels !== approvedChannels) {
    field("notification_channels", row.notification_channels, approved.notificationChannels);
  }
  if ((row.store_transcripts ?? null) !== approved.storeTranscripts) {
    field("store_transcripts", row.store_transcripts, approved.storeTranscripts);
  }
  if ((row.store_recordings ?? null) !== approved.storeRecordings) {
    field("store_recordings", row.store_recordings, approved.storeRecordings);
  }
  if ((row.store_summaries ?? null) !== approved.storeSummaries) {
    field("store_summaries", row.store_summaries, approved.storeSummaries);
  }
  return mismatches;
}

export async function checkConfigDbConsistency(
  supabase: SupabaseClient<Database>,
  approved: ApprovedBusinessConfig
): Promise<ConsistencyResult> {
  const { data, error } = await supabase
    .from("businesses")
    .select(
      "business_id, greeting, notification_recipient_phone, notification_recipient_email, notification_channels, store_transcripts, store_recordings, store_summaries"
    )
    .limit(2);

  if (error) {
    return { status: "error", message: `businesses lookup failed: ${error.message}` };
  }
  const rows = (data ?? []) as unknown as BusinessRowForConsistency[];
  if (rows.length === 0) {
    return { status: "error", message: "no businesses row exists to compare the approved configuration against" };
  }
  if (rows.length > 1) {
    return {
      status: "error",
      message:
        "multiple businesses rows exist — the env-approved snapshot describes exactly one pilot business; per-business configuration (the multi-tenant migration) must replace this check before a second business is added",
    };
  }

  const mismatches = compareBusinessRowToApprovedConfig(rows[0], approved);
  return mismatches.length === 0 ? { status: "ok" } : { status: "mismatch", mismatches };
}