-- Checkmate AI Receptionist — atomic claiming for the recording-deletion
-- queue, so concurrent drain workers can't race on the same rows
--
-- scripts/drain-recording-deletions.ts previously just SELECTed every
-- pending row directly. Two workers running at once (accidentally
-- triggered twice, or once real scheduling exists and overlaps — see
-- PILOT_CONFIG.md's "still open" note on that) would both fetch the same
-- rows, both call Storage's remove() on the same objects, and race
-- updating delete_attempts/last_attempt_error — object deletion itself
-- is idempotent so no data is lost, but attempt counts and audit state
-- become inaccurate and API work is duplicated for nothing.
--
-- Fixed with the standard Postgres queue-claiming pattern: `for update
-- skip locked`. A single short SQL statement claims a batch (stamping
-- claimed_at/claimed_by) and commits immediately — it does NOT hold a
-- transaction open across the network call to Storage that follows,
-- which would be true of a naive "SELECT ... FOR UPDATE, do the HTTP
-- call, then UPDATE" sequence spanning a single transaction. `skip
-- locked` means a second, concurrent claim call simply skips whatever
-- rows the first call already has locked (mid-claim), rather than
-- blocking on them — exactly what's needed for two independent worker
-- runs to divide the queue instead of colliding on it.
--
-- claimed_at doubles as a lease: a row claimed more than
-- p_lease_seconds ago but never marked deleted_at is treated as
-- abandoned (a worker that crashed mid-run, or was killed) and becomes
-- claimable again — otherwise a single crashed run would permanently
-- strand its claimed rows, worse than not claiming at all.

alter table public.pending_recording_deletions
  add column claimed_at timestamptz,
  add column claimed_by text;

-- Only ever meaningful while deleted_at is null — the drain script only
-- ever queries pending (unresolved) rows, so there's no reason to index
-- claimed_at for already-completed rows.
create index idx_pending_recording_deletions_claimed_at
  on public.pending_recording_deletions (claimed_at)
  where deleted_at is null;

create function public.claim_pending_recording_deletions(
  p_claimant text,
  p_limit integer default 500,
  p_lease_seconds integer default 300
) returns setof public.pending_recording_deletions
language plpgsql
as $$
begin
  if p_claimant is null or trim(p_claimant) = '' then
    raise exception 'claim_pending_recording_deletions: p_claimant is required (identifies which worker run holds this claim)';
  end if;

  return query
    update public.pending_recording_deletions
    set claimed_at = now(), claimed_by = p_claimant
    where pending_deletion_id in (
      select pending_deletion_id
      from public.pending_recording_deletions
      where deleted_at is null
        and (claimed_at is null or claimed_at < now() - (p_lease_seconds || ' seconds')::interval)
      order by created_at
      limit p_limit
      for update skip locked
    )
    returning *;
end;
$$;

revoke all on function public.claim_pending_recording_deletions(text, integer, integer) from public;
grant execute on function public.claim_pending_recording_deletions(text, integer, integer) to service_role;
