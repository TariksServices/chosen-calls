-- Checkmate AI Receptionist — calls: storage-preference consistency check
--
-- Rejects an insert/update to calls.transcript / calls.recording_url /
-- calls.summary whenever the referenced business has the corresponding
-- store_transcripts / store_recordings / store_summaries flag disabled.
-- This is a cross-table lookup (must join to businesses), which is why it
-- is a trigger and not a CHECK constraint — CHECK constraints cannot
-- reference other tables (see array_has_duplicates() in the multi-tenant
-- foundation migration for the same limitation applied to a different
-- problem).
--
-- `for share` on the lookup below is load-bearing, not decoration: without
-- it, this is a plain check-then-act race under READ COMMITTED (Postgres's
-- default isolation level). Concretely: transaction A reads
-- store_transcripts = true here and is about to insert a call with a
-- transcript; concurrently, transaction B runs `UPDATE businesses SET
-- store_transcripts = false ...` and commits before A does. Neither
-- transaction sees the other's in-flight state, so both can commit
-- successfully — the end result is a business configured with transcript
-- storage disabled that nonetheless has a freshly committed transcript,
-- exactly the outcome this trigger exists to prevent. `for share` closes
-- this: it takes a shared lock on the businesses row for the rest of this
-- transaction, so a concurrent UPDATE to that same row (B, above) blocks
-- until this transaction commits or rolls back — the two are serialized
-- against each other, not left free to race. Shared, not exclusive,
-- because this trigger only reads the row; any number of concurrent calls
-- inserts can hold `for share` on the same business simultaneously without
-- blocking each other, only a concurrent WRITE to businesses blocks (and
-- is blocked by) this.

create function public.reject_storage_preference_violation() returns trigger
language plpgsql
as $$
declare
  v_store_transcripts boolean;
  v_store_recordings boolean;
  v_store_summaries boolean;
begin
  select store_transcripts, store_recordings, store_summaries
    into v_store_transcripts, v_store_recordings, v_store_summaries
    from public.businesses
    where business_id = new.business_id
    for share;

  -- calls.business_id is NOT NULL with a foreign key to businesses, but
  -- Postgres enforces (non-deferrable) foreign keys via an AFTER-row
  -- constraint trigger, which runs AFTER BEFORE-row triggers like this one
  -- — not before. A row referencing a nonexistent business_id can still
  -- reach this function's body before the FK check ever runs. Without this
  -- explicit check, `select ... into` finds no row, leaves all three
  -- v_store_* variables NULL, and every comparison below evaluates to NULL
  -- — which plpgsql's IF treats as false, silently passing the row through
  -- instead of rejecting it (the FK check would still catch it moments
  -- later, but by accident of trigger ordering, not by design).
  if not found then
    raise exception 'calls row references business_id % which does not exist in businesses', new.business_id;
  end if;

  if new.transcript is not null and not v_store_transcripts then
    raise exception 'call % cannot store a transcript: business %''s store_transcripts is disabled', new.call_id, new.business_id;
  end if;

  if new.recording_url is not null and not v_store_recordings then
    raise exception 'call % cannot store a recording_url: business %''s store_recordings is disabled', new.call_id, new.business_id;
  end if;

  if new.summary is not null and not v_store_summaries then
    raise exception 'call % cannot store a summary: business %''s store_summaries is disabled', new.call_id, new.business_id;
  end if;

  return new;
end;
$$;

-- No explicit GRANT EXECUTE needed — trigger functions are invoked
-- internally by the executor for the row being modified, not called
-- directly by the modifying role; Postgres checks EXECUTE privilege
-- against whoever created the trigger, not the session performing the
-- write. Same reasoning already documented on reject_business_id_change()
-- in the multi-tenant foundation migration. Plain SECURITY INVOKER
-- (the default — no `security definer` here): only service_role ever
-- writes to calls, it already bypasses RLS and has full table access, so
-- no privilege escalation is needed to SELECT from businesses here.

create trigger calls_storage_preference_check
  before insert or update of transcript, recording_url, summary on calls
  for each row
  execute function public.reject_storage_preference_violation();
