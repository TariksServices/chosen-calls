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
import { redactLast2 } from "../config/fixedAllowlists";

export type ApprovedBusinessConfig = {
  greeting: string;
  notificationRecipientPhone: string;
  notificationRecipientEmail: string;
  notificationChannels: readonly string[];
  storeTranscripts: boolean;
  storeRecordings: boolean;
  storeSummaries: boolean;
  // Legally fingerprinted (recording-policy fingerprint) while the purge
  // workers run off the DB column — drift here means deleting earlier or
  // retaining longer than the approved policy, so it must be compared
  // like every other approved value (audit #2, 2026-08-12 second batch).
  dataRetentionDays: number;
  // Disclosure + legal-review state (audit #4, 2026-08-13 third pass):
  // these DB columns are gated by their own constraints, but nothing
  // compared them against the approved environment — disclosure or
  // approval state could diverge without startup, /health, or the
  // request gate noticing.
  identifiesAsAutomatedAssistant: boolean;
  requiredAutomatedDisclosurePhrase: string;
  callsRecorded: boolean;
  recordingLegalReviewConfirmed: boolean;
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
  data_retention_days: number | null;
  identifies_as_automated_assistant: boolean | null;
  required_automated_disclosure_phrase: string | null;
  calls_recorded: boolean | null;
  recording_legal_review_confirmed: boolean | null;
};

// The single builder of the approved snapshot from the loaded config
// module — shared by every call site (startup check, /health probe, the
// request-level drift gate), so a newly approved field can never be
// added to one comparison and silently missed in another (how audit #2's
// data_retention_days omission happened).
export function approvedBusinessConfigFromConfig(config: {
  callHandling: {
    greeting: string;
    identifiesAsAutomatedAssistant: boolean;
    requiredAutomatedDisclosurePhrase: string;
    callsRecorded: boolean;
  };
  notifications: { recipientPhone: string; recipientEmail: string; channels: readonly string[] };
  data: {
    storeTranscripts: boolean;
    storeRecordings: boolean;
    storeSummaries: boolean;
    retentionDays: number;
    recordingLegalReviewConfirmed: boolean;
  };
}): ApprovedBusinessConfig {
  return {
    greeting: config.callHandling.greeting,
    notificationRecipientPhone: config.notifications.recipientPhone,
    notificationRecipientEmail: config.notifications.recipientEmail,
    notificationChannels: config.notifications.channels,
    storeTranscripts: config.data.storeTranscripts,
    storeRecordings: config.data.storeRecordings,
    storeSummaries: config.data.storeSummaries,
    dataRetentionDays: config.data.retentionDays,
    identifiesAsAutomatedAssistant: config.callHandling.identifiesAsAutomatedAssistant,
    requiredAutomatedDisclosurePhrase: config.callHandling.requiredAutomatedDisclosurePhrase,
    callsRecorded: config.callHandling.callsRecorded,
    recordingLegalReviewConfirmed: config.data.recordingLegalReviewConfirmed,
  };
}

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
  // Contact values never appear in diagnostics (audit #6, eleventh
  // pass): these strings reach startup logs, worker logs, and — with
  // detailed errors enabled — the /health body, and printing a full
  // phone number or email there defeats the redaction policy applied
  // everywhere else. Last-2 redaction still tells the operator WHICH
  // side carries which value.
  const contactField = (name: string, dbValue: string | null, approvedValue: string) => {
    mismatches.push(
      `${name}: database value ends in "${dbValue === null ? "(null)" : redactLast2(dbValue)}", approved configuration value ends in "${redactLast2(approvedValue)}"`
    );
  };

  if ((row.greeting ?? "") !== approved.greeting) {
    field("greeting", row.greeting, approved.greeting);
  }
  if ((row.notification_recipient_phone ?? "") !== approved.notificationRecipientPhone) {
    contactField("notification_recipient_phone", row.notification_recipient_phone, approved.notificationRecipientPhone);
  }
  if ((row.notification_recipient_email ?? "") !== approved.notificationRecipientEmail) {
    contactField("notification_recipient_email", row.notification_recipient_email, approved.notificationRecipientEmail);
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
  if ((row.data_retention_days ?? null) !== approved.dataRetentionDays) {
    field("data_retention_days", row.data_retention_days, approved.dataRetentionDays);
  }
  if ((row.identifies_as_automated_assistant ?? null) !== approved.identifiesAsAutomatedAssistant) {
    field(
      "identifies_as_automated_assistant",
      row.identifies_as_automated_assistant,
      approved.identifiesAsAutomatedAssistant
    );
  }
  if ((row.required_automated_disclosure_phrase ?? "") !== approved.requiredAutomatedDisclosurePhrase) {
    field(
      "required_automated_disclosure_phrase",
      row.required_automated_disclosure_phrase,
      approved.requiredAutomatedDisclosurePhrase
    );
  }
  if ((row.calls_recorded ?? null) !== approved.callsRecorded) {
    field("calls_recorded", row.calls_recorded, approved.callsRecorded);
  }
  if ((row.recording_legal_review_confirmed ?? null) !== approved.recordingLegalReviewConfirmed) {
    field(
      "recording_legal_review_confirmed",
      row.recording_legal_review_confirmed,
      approved.recordingLegalReviewConfirmed
    );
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
      "business_id, greeting, notification_recipient_phone, notification_recipient_email, notification_channels, store_transcripts, store_recordings, store_summaries, data_retention_days, identifies_as_automated_assistant, required_automated_disclosure_phrase, calls_recorded, recording_legal_review_confirmed"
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

// Short-TTL cached variant for the hot paths — the per-request drift gate
// in src/index.ts (audit #1: /health detecting drift is worthless if
// webhook processing keeps running under the drifted configuration) and
// the /health probe itself. Same posture as src/lib/supabase.ts's
// connectivity cache: a bounded staleness window (at most TTL seconds of
// requests after a drift lands) in exchange for not querying businesses
// on every single request.
const CONSISTENCY_CACHE_TTL_MS = 15_000;
let consistencyCache: { at: number; result: ConsistencyResult } | null = null;

export async function getCachedConfigDbConsistency(
  supabase: SupabaseClient<Database>,
  approved: ApprovedBusinessConfig
): Promise<ConsistencyResult> {
  const now = Date.now();
  if (consistencyCache !== null && now - consistencyCache.at < CONSISTENCY_CACHE_TTL_MS) {
    return consistencyCache.result;
  }
  const result = await checkConfigDbConsistency(supabase, approved);
  consistencyCache = { at: now, result };
  return result;
}

export function resetCachedConfigDbConsistencyForTests(): void {
  consistencyCache = null;
}