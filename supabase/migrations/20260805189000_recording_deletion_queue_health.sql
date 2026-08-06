-- Checkmate AI Receptionist — an observable health signal for the
-- recording-deletion queue, so staleness/failure isn't only discoverable
-- by reading the table directly
--
-- scripts/drain-recording-deletions.ts (npm run purge:recordings) is
-- run manually — nothing schedules it yet, because this project's
-- hosting is still TBD (see CLAUDE.md's "Decisions Already Made"), and
-- picking a scheduler (cron on a VM, GitHub Actions, a hosting
-- platform's own cron feature, ...) is a decision tied to that choice,
-- not one this migration can make on its own. That stays genuinely
-- open — this migration does not resolve it.
--
-- What it DOES resolve, independent of that decision, is the same gap
-- list_unpurged_disabled_storage() (20260805178000) already closed for
-- the storage-preference purge: a queryable signal for whatever
-- monitoring eventually gets wired up, so "is anything stuck" doesn't
-- require an operator to remember to read pending_recording_deletions
-- directly. Returns one row: the oldest still-unresolved row's age, how
-- many unresolved rows exist in total, and how many have failed at
-- least once (delete_attempts > 0) — enough for a future alert rule
-- like "page if oldest_pending_age > 1 day" without that rule needing to
-- know this table's schema.

create function public.recording_deletion_queue_health() returns table (
  pending_count integer,
  oldest_pending_created_at timestamptz,
  oldest_pending_age interval,
  failed_at_least_once_count integer
)
language sql
as $$
  select
    count(*)::integer as pending_count,
    min(created_at) as oldest_pending_created_at,
    now() - min(created_at) as oldest_pending_age,
    count(*) filter (where delete_attempts > 0)::integer as failed_at_least_once_count
  from public.pending_recording_deletions
  where deleted_at is null;
$$;

revoke all on function public.recording_deletion_queue_health() from public;
grant execute on function public.recording_deletion_queue_health() to service_role;
