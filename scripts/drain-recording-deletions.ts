/**
 * Drains pending_recording_deletions (20260805181000) by actually
 * deleting each object from the `recordings` Supabase Storage bucket —
 * the one step purge_disabled_storage_for_business and purge_expired_data
 * cannot perform themselves, since plain SQL/plpgsql cannot make an HTTP
 * call to the Storage API (see that migration's comment).
 *
 * Cross-tenant safety (20260805184000): pending_recording_deletions.
 * storage_object_key is a FLAT key, never a path — this script is the
 * ONLY place the `{business_id}/{key}` prefix is ever constructed, and it
 * always uses the claimed row's own business_id column, never anything
 * read out of stored data. A corrupted or malformed key can at worst
 * cause a wrong delete within that row's own business's prefix; it
 * cannot reach into another business's prefix, because that prefix is
 * never sourced from the key itself. isFlatKey() below is a second,
 * redundant check on top of the database's own CHECK constraints
 * (belt-and-suspenders, not the primary guarantee) — a row that somehow
 * arrives with a key containing `/` or `..` is refused rather than acted
 * on.
 *
 * Atomic claiming (20260805188000): fetches its batch via
 * claim_pending_recording_deletions(), not a plain SELECT — this is what
 * lets two concurrent runs of this script divide the queue instead of
 * both processing the same rows. See that migration's comment for the
 * FOR UPDATE SKIP LOCKED / lease mechanics.
 *
 * Two more safeguards on top of the claim itself (20260805191000), both
 * about the gap between "claimed a batch" and "finished it":
 *
 * - Lease renewal: renewClaim() below is called periodically during the
 *   loop, not just once at claim time. A live worker making steady
 *   progress through a large batch never actually loses its lease to
 *   expiry — only a genuinely stalled/crashed one (which stops renewing)
 *   does. Without this, a single worker processing 500 rows one HTTP
 *   call at a time could plausibly outrun a fixed lease under real
 *   network latency, not just under a crash.
 * - Fencing-token-scoped writes: every UPDATE below filters on
 *   `claimed_by = <this run's token>`, not just `pending_deletion_id`.
 *   If this worker's lease DOES lapse anyway (e.g. suspended, resumed
 *   later) and a different run reclaims the row in the meantime, this
 *   worker's write simply matches zero rows instead of silently
 *   overwriting whatever the new claimant already recorded — a stale
 *   worker can no longer corrupt another worker's state, it can only
 *   fail loudly to write at all.
 *
 * On failure (bad key or a Storage error), the claim is released
 * (claimed_at/claimed_by cleared) rather than left to expire naturally —
 * otherwise a row that fails instantly would still be stuck unretryable
 * for the rest of the lease window, for no reason.
 *
 * Idempotent and retry-safe: a row stays pending (deleted_at null) until
 * Storage confirms the object is gone, so re-running this script after a
 * partial failure just retries whatever's still outstanding. Deleting an
 * already-absent object is not treated as a failure: the queue's job is
 * "make sure this eventually happens," and an object that's already gone
 * has already satisfied that.
 *
 * Usage: npm run purge:recordings
 *
 * Requires SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (see .env.example).
 * Not yet scheduled anywhere — this project's hosting is still TBD (see
 * CLAUDE.md's "Decisions Already Made"), so there's no decided place to
 * run this on a recurring basis yet. Run manually until that's decided.
 * recording_deletion_queue_health() (20260805189000) exposes oldest-
 * pending-age and failure counts for whatever monitoring eventually polls
 * it — not consumed by this script, since alerting needs a notification
 * channel this project doesn't have yet either (see PILOT_CONFIG.md's
 * "Notifications" open decisions).
 */

import "dotenv/config";
// DELIBERATELY does not import src/config/config.ts, unlike the other
// two workers: this worker only deletes recordings already queued for
// deletion — a privacy obligation that must keep functioning even when
// the staging/production readiness gate would refuse (stale prompt/FAQ
// approval must never block deleting caller data).
import { randomUUID } from "node:crypto";
import { supabase } from "../src/lib/supabase";

const RECORDINGS_BUCKET = "recordings";

// A pilot-scale limit, not a real pagination scheme — one business,
// nowhere near enough call volume for a single run to need batching.
// Revisit if/when this project has real multi-tenant call volume.
const MAX_ROWS_PER_RUN = 500;

// A claimed-but-never-resolved row (worker crashed, was killed, lost its
// network connection mid-run) becomes reclaimable after this long — see
// claim_pending_recording_deletions's own comment for why this can't be
// zero. Renewed periodically below, so this window is really "how long a
// worker can go silent before its rows become reclaimable," not a hard
// ceiling on total run time.
const LEASE_SECONDS = 300;

// How many rows to process between lease-renewal calls — frequent enough
// that a real worker's lease never lapses in normal operation, infrequent
// enough that renewal isn't a network round-trip per row.
const RENEW_EVERY_N_ROWS = 25;

// Redundant with the database's own CHECK constraints
// (pending_recording_deletions_key_is_flat, calls_recording_url_is_flat_key,
// and the call_id-derivation constraints — 20260805184000/20260805190000)
// — this script refuses to act on a key that looks like a path or a
// traversal attempt even if it somehow got past those, rather than
// trusting the database alone.
function isFlatKey(key: string): boolean {
  return !key.includes("/") && !key.includes("..");
}

async function main(): Promise<void> {
  const claimant = `drain-recording-deletions:${randomUUID()}`;

  const { data: claimed, error: claimError } = await supabase.rpc(
    "claim_pending_recording_deletions",
    { p_claimant: claimant, p_limit: MAX_ROWS_PER_RUN, p_lease_seconds: LEASE_SECONDS }
  );

  if (claimError) {
    throw new Error(`Failed to claim pending_recording_deletions: ${claimError.message}`);
  }

  if (!claimed || claimed.length === 0) {
    console.log("Nothing pending — recordings queue is empty (or fully claimed by another run).");
    return;
  }

  console.log(`Claimed ${claimed.length} pending recording deletion(s) as "${claimant}"...`);

  let succeeded = 0;
  let failed = 0;
  let lostClaim = 0;
  let processedSinceRenew = 0;

  for (const row of claimed) {
    processedSinceRenew += 1;
    if (processedSinceRenew >= RENEW_EVERY_N_ROWS) {
      processedSinceRenew = 0;
      const { error: renewError } = await supabase.rpc("renew_pending_recording_deletion_claims", {
        p_claimant: claimant,
      });
      if (renewError) {
        // Not fatal — worst case this run's lease lapses early and a
        // future run picks up whatever's left, exactly the crash-recovery
        // path this whole mechanism already has to handle regardless.
        console.error(`Warning: failed to renew claim lease: ${renewError.message}`);
      }
    }

    if (!isFlatKey(row.storage_object_key)) {
      failed += 1;
      const reason = `refusing to delete: storage_object_key "${row.storage_object_key}" is not a flat key (contains "/" or "..") — this should have been rejected by the database's own CHECK constraint; treating as a data integrity failure, not attempting deletion`;
      console.error(reason);
      const { data: updated, error: updateError } = await supabase
        .from("pending_recording_deletions")
        .update({
          delete_attempts: row.delete_attempts + 1,
          last_attempt_error: reason,
          claimed_at: null,
          claimed_by: null,
        })
        .eq("pending_deletion_id", row.pending_deletion_id)
        .eq("claimed_by", claimant)
        .select("pending_deletion_id");
      if (updateError) {
        console.error(`AND failed to record the failure: ${updateError.message}`);
      } else if (!updated || updated.length === 0) {
        lostClaim += 1;
        console.error(
          `Lost claim on "${row.pending_deletion_id}" before the failure could be recorded — another run must have reclaimed it; leaving it to that run.`
        );
      }
      continue;
    }

    // The tenant prefix is constructed here, from this row's own
    // business_id — never read out of storage_object_key itself. This is
    // the actual cross-tenant-safety property, not just the isFlatKey
    // check above.
    const fullPath = `${row.business_id}/${row.storage_object_key}`;

    const { error: removeError } = await supabase.storage
      .from(RECORDINGS_BUCKET)
      .remove([fullPath]);

    if (removeError) {
      failed += 1;
      const { data: updated, error: updateError } = await supabase
        .from("pending_recording_deletions")
        .update({
          delete_attempts: row.delete_attempts + 1,
          last_attempt_error: removeError.message,
          claimed_at: null,
          claimed_by: null,
        })
        .eq("pending_deletion_id", row.pending_deletion_id)
        .eq("claimed_by", claimant)
        .select("pending_deletion_id");
      if (updateError) {
        console.error(
          `FAILED to delete "${fullPath}" AND failed to record the failure: ${updateError.message} (original error: ${removeError.message})`
        );
      } else if (!updated || updated.length === 0) {
        lostClaim += 1;
        console.error(
          `FAILED to delete "${fullPath}", and lost the claim before the failure could be recorded — another run must have reclaimed it; leaving it to that run.`
        );
      } else {
        console.error(
          `FAILED to delete "${fullPath}" (attempt ${row.delete_attempts + 1}): ${removeError.message}`
        );
      }
      continue;
    }

    const { data: markedDone, error: markDoneError } = await supabase
      .from("pending_recording_deletions")
      .update({ deleted_at: new Date().toISOString() })
      .eq("pending_deletion_id", row.pending_deletion_id)
      .eq("claimed_by", claimant)
      .select("pending_deletion_id");
    if (markDoneError) {
      // The object is genuinely gone from Storage at this point — leaving
      // this row pending would just make a future run harmlessly re-call
      // remove() on an already-absent object once its lease expires. Log
      // loudly rather than silently swallow, since it means the audit
      // trail is out of sync with reality until someone notices.
      console.error(
        `Deleted "${fullPath}" from storage but FAILED to mark it done: ${markDoneError.message}`
      );
      failed += 1;
      continue;
    }
    if (!markedDone || markedDone.length === 0) {
      // Rarer, and worse than the failure-path case: the object is gone
      // from Storage, but this worker no longer owns the row (another run
      // reclaimed it after this worker's lease lapsed but before this
      // UPDATE ran) — deleted_at was NOT set by this write. The next
      // reclaiming run will itself call remove() on an already-absent
      // object, which this script treats as success (see the header
      // comment), so the row still gets marked done eventually — just not
      // by this run, and not right now.
      lostClaim += 1;
      console.error(
        `Deleted "${fullPath}" from storage but lost the claim before marking it done — another run reclaimed it and will mark it done itself (or find the object already gone).`
      );
      continue;
    }

    succeeded += 1;
    console.log(`Deleted "${fullPath}"`);
  }

  console.log(
    `\nDone: ${succeeded} deleted, ${failed} failed, ${lostClaim} lost claim mid-processing (left for another run).`
  );

  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
