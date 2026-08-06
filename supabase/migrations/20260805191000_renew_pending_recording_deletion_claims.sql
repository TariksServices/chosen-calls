-- Checkmate AI Receptionist — lease renewal for the recording-deletion
-- queue, so a slow (not crashed) worker doesn't lose its claim mid-run
--
-- claim_pending_recording_deletions (20260805188000) grants a fixed
-- lease (default 300s) with no way to extend it. A single worker
-- claiming up to 500 rows and deleting them one at a time — a real
-- Storage HTTP call plus two DB updates per row — could plausibly run
-- past that window under real network latency, not just under a crash.
-- If the lease lapses while the original worker is still working through
-- its batch, a second run can reclaim the remaining rows and both
-- workers end up processing the same ones.
--
-- scripts/drain-recording-deletions.ts calls this periodically during its
-- loop (not once at the end) to push claimed_at forward for every row it
-- still legitimately holds — a live worker never loses its lease, only a
-- genuinely stalled/crashed one (which stops calling this at all) ever
-- does. Scoped to `claimed_by = p_claimant` and `deleted_at is null` —
-- only renews rows this exact run currently holds and hasn't finished,
-- never anyone else's.
--
-- This does not, on its own, make the worker's per-row UPDATE calls safe
-- against a lease that expired anyway (e.g. the process was suspended for
-- longer than the lease, then resumed) — see the fencing-token change in
-- scripts/drain-recording-deletions.ts, which scopes every state-changing
-- UPDATE to `claimed_by = <this run's token>` so a write from a worker
-- that has already lost its claim simply matches zero rows instead of
-- silently overwriting whatever the new claimant has done.

create function public.renew_pending_recording_deletion_claims(p_claimant text) returns integer
language sql
as $$
  with renewed as (
    update public.pending_recording_deletions
    set claimed_at = now()
    where claimed_by = p_claimant and deleted_at is null
    returning 1
  )
  select count(*)::integer from renewed;
$$;

revoke all on function public.renew_pending_recording_deletion_claims(text) from public;
grant execute on function public.renew_pending_recording_deletion_claims(text) to service_role;
