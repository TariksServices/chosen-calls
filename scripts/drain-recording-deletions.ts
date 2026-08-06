/**
 * Drains pending_recording_deletions (20260805181000) by actually
 * deleting each object from the `recordings` Supabase Storage bucket —
 * the one step purge_disabled_storage_for_business and purge_expired_data
 * cannot perform themselves, since plain SQL/plpgsql cannot make an HTTP
 * call to the Storage API (see that migration's comment).
 *
 * Idempotent and retry-safe: a row stays pending (deleted_at null) until
 * Storage confirms the object is gone, so re-running this script after a
 * partial failure just retries whatever's still outstanding — nothing
 * here assumes it only ever runs once per row. Deleting an
 * already-absent object is not treated as a failure: the queue's job is
 * "make sure this eventually happens," and an object that's already gone
 * has already satisfied that.
 *
 * Usage: npm run purge:recordings
 *
 * Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (see .env.example).
 * Not yet scheduled anywhere — this project's hosting is still TBD (see
 * CLAUDE.md's "Decisions Already Made"), so there's no decided place to
 * run this on a recurring basis yet. Run manually until that's decided,
 * the same operational posture already accepted for
 * purge_disabled_storage_for_business and list_unpurged_disabled_storage
 * (see PILOT_CONFIG.md).
 */

import "dotenv/config";
import { supabase } from "../src/lib/supabase";

const RECORDINGS_BUCKET = "recordings";

// A pilot-scale limit, not a real pagination scheme — one business,
// nowhere near enough call volume for a single run to need batching.
// Revisit if/when this project has real multi-tenant call volume.
const MAX_ROWS_PER_RUN = 500;

async function main(): Promise<void> {
  const { data: pending, error: fetchError } = await supabase
    .from("pending_recording_deletions")
    .select("pending_deletion_id, storage_object_path, delete_attempts")
    .is("deleted_at", null)
    .order("created_at", { ascending: true })
    .limit(MAX_ROWS_PER_RUN);

  if (fetchError) {
    throw new Error(`Failed to fetch pending_recording_deletions: ${fetchError.message}`);
  }

  if (!pending || pending.length === 0) {
    console.log("Nothing pending — recordings queue is empty.");
    return;
  }

  console.log(`Draining ${pending.length} pending recording deletion(s)...`);

  let succeeded = 0;
  let failed = 0;

  for (const row of pending) {
    const { error: removeError } = await supabase.storage
      .from(RECORDINGS_BUCKET)
      .remove([row.storage_object_path]);

    if (removeError) {
      failed += 1;
      const { error: updateError } = await supabase
        .from("pending_recording_deletions")
        .update({
          delete_attempts: row.delete_attempts + 1,
          last_attempt_error: removeError.message,
        })
        .eq("pending_deletion_id", row.pending_deletion_id);
      if (updateError) {
        console.error(
          `FAILED to delete "${row.storage_object_path}" AND failed to record the failure: ${updateError.message} (original error: ${removeError.message})`
        );
      } else {
        console.error(
          `FAILED to delete "${row.storage_object_path}" (attempt ${row.delete_attempts + 1}): ${removeError.message}`
        );
      }
      continue;
    }

    const { error: markDoneError } = await supabase
      .from("pending_recording_deletions")
      .update({ deleted_at: new Date().toISOString() })
      .eq("pending_deletion_id", row.pending_deletion_id);
    if (markDoneError) {
      // The object is genuinely gone from Storage at this point — leaving
      // this row pending would just make the next run harmlessly re-call
      // remove() on an already-absent object. Log loudly rather than
      // silently swallow, since it means the audit trail is out of sync
      // with reality until someone notices.
      console.error(
        `Deleted "${row.storage_object_path}" from storage but FAILED to mark it done: ${markDoneError.message}`
      );
      failed += 1;
      continue;
    }

    succeeded += 1;
    console.log(`Deleted "${row.storage_object_path}"`);
  }

  console.log(`\nDone: ${succeeded} deleted, ${failed} failed (left pending for the next run).`);

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
