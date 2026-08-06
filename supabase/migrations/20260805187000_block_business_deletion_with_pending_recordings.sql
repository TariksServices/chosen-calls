-- Checkmate AI Receptionist — a business can't be deleted while it still
-- has unconfirmed recording deletions outstanding
--
-- pending_recording_deletions.business_id is `on delete cascade`
-- (20260805181000) — reasoned there the same way data_purge_audit_log's
-- FK is: "a hypothetical, not currently possible via any built path,
-- business deletion shouldn't leave orphaned rows referencing nothing."
-- True for data_purge_audit_log, whose rows are pure historical record —
-- an orphaned audit row is harmless clutter. False for
-- pending_recording_deletions: a row with `deleted_at is null` is not a
-- historical record, it's unfinished, safety-critical work — it's the
-- ONLY place this project remembers a real Storage object still needs to
-- be deleted. Cascading it away on business deletion doesn't just lose a
-- row, it permanently orphans whatever recording it pointed at: nothing
-- in Storage is affected, and the one reference to it anywhere in this
-- system is now gone. That's a worse outcome than not having built the
-- queue at all.
--
-- Not fixed by changing the FK's ON DELETE action — a plain FK clause
-- can't distinguish "this row is done" from "this row is still pending"
-- by another column's value; it's all-or-nothing per referencing row.
-- Fixed instead with a BEFORE DELETE trigger on businesses that blocks
-- the delete outright while ANY pending_recording_deletions row for that
-- business still has `deleted_at is null`. Once every row for a business
-- is resolved (deleted_at is not null — historical record only, exactly
-- like data_purge_audit_log's rows), deletion proceeds normally and the
-- FK's existing ON DELETE CASCADE cleans up those now-harmless resolved
-- rows — unchanged, and correct for that case.
--
-- No currently-built path ever deletes a business row (same standing
-- fact noted on data_purge_audit_log's FK), so this trigger has no
-- effect on anything today — it's here so the first time a real
-- business-deletion path IS built, it can't silently orphan storage
-- objects by construction, rather than needing to remember this
-- invariant at that point.

create function public.reject_business_deletion_with_pending_recordings() returns trigger
language plpgsql
as $$
declare
  v_pending_count integer;
begin
  select count(*) into v_pending_count
    from public.pending_recording_deletions
    where business_id = old.business_id and deleted_at is null;

  if v_pending_count > 0 then
    raise exception
      'cannot delete business %: % recording(s) still pending deletion from storage (pending_recording_deletions.deleted_at is null) — resolve them first (run npm run purge:recordings)',
      old.business_id, v_pending_count;
  end if;

  return old;
end;
$$;

create trigger businesses_block_deletion_with_pending_recordings
  before delete on public.businesses
  for each row
  execute function public.reject_business_deletion_with_pending_recordings();
