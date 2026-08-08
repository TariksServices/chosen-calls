-- Checkmate AI Receptionist — retention purge determines caller
-- activity via the calls.caller_id linkage, not a phone-column comparison
--
-- Fixes a real correctness bug in the callers sweep (introduced
-- 20260805176000, carried through every replacement since): it compared
-- calls.caller_phone (the CARRIER-reported caller ID — which line the
-- call came from) against callers.phone (the number the caller STATED as
-- their callback number). Those are deliberately different concepts
-- (see postCallProcessing.ts) and can legitimately never match — a
-- caller who always phones from their office line but asked to be called
-- back on their cell has zero "matching" calls under that comparison, so
-- their profile looked orphaned and was deleted on the first purge run
-- after the age floor passed, despite having live calls on file. The
-- calls.caller_id link (20260808130000) is the deterministic association
-- and is what "does this caller still have any call on file" now checks.
--
-- The age floor also moves from created_at to last_contact_at: created_at
-- is set once at first contact and never bumped, so a repeat caller aged
-- against a timestamp their continued calls never refreshed.
-- record_post_call_result (20260808140000) bumps last_contact_at on every
-- upsert, making it the timestamp this floor was always supposed to be.
-- Calls written before the linkage existed may have caller_id null
-- (see 20260808130000's backfill comment); their callers are protected
-- for a full retention window anyway, because that migration initialized
-- last_contact_at to migration time for every pre-existing row.
--
-- New migration altering a previously-created function (again), not an
-- edit to any prior file — established policy, see 20260805174000's
-- comment. Everything else is unchanged from 20260805186000.

create or replace function public.purge_expired_data() returns void
language plpgsql
as $$
declare
  v_business record;
  v_calls_deleted integer;
  v_webhook_events_deleted integer;
  v_callers_deleted integer;
begin
  for v_business in
    select business_id, data_retention_days from public.businesses
  loop
    -- Enqueue recording deletion for every expiring call that still has
    -- a recording_url (a flat key as of 20260805184000), BEFORE the
    -- delete below removes the only place that key was recorded.
    insert into public.pending_recording_deletions (business_id, call_id, storage_object_key, reason)
    select business_id, call_id, recording_url, 'retention_expiry'
      from public.calls
      where business_id = v_business.business_id
        and start_time < now() - (v_business.data_retention_days || ' days')::interval
        and recording_url is not null;

    delete from public.calls
      where business_id = v_business.business_id
        and start_time < now() - (v_business.data_retention_days || ' days')::interval;
    get diagnostics v_calls_deleted = row_count;

    delete from public.webhook_events
      where business_id = v_business.business_id
        and received_at < now() - (v_business.data_retention_days || ' days')::interval;
    get diagnostics v_webhook_events_deleted = row_count;

    -- Runs AFTER the calls delete above, in the same transaction, so
    -- "no remaining calls" reflects the post-purge state. Keyed on the
    -- deterministic calls.caller_id link, and the age floor on
    -- last_contact_at — see this file's header comment for why both
    -- replaced their predecessors.
    delete from public.callers c
      where c.business_id = v_business.business_id
        and c.last_contact_at < now() - (v_business.data_retention_days || ' days')::interval
        and not exists (
          select 1 from public.calls
          where calls.business_id = c.business_id
            and calls.caller_id = c.caller_id
        );
    get diagnostics v_callers_deleted = row_count;

    if v_calls_deleted > 0 then
      insert into public.data_purge_audit_log
        (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
      values
        (v_business.business_id, 'retention_expiry', 'calls', v_calls_deleted,
         format('start_time older than %s days (leads/notifications cascade-deleted with their call; any recording_url enqueued in pending_recording_deletions)', v_business.data_retention_days),
         'pg_cron:purge-expired-data');
    end if;

    if v_webhook_events_deleted > 0 then
      insert into public.data_purge_audit_log
        (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
      values
        (v_business.business_id, 'retention_expiry', 'webhook_events', v_webhook_events_deleted,
         format('received_at older than %s days', v_business.data_retention_days),
         'pg_cron:purge-expired-data');
    end if;

    if v_callers_deleted > 0 then
      insert into public.data_purge_audit_log
        (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
      values
        (v_business.business_id, 'retention_expiry', 'callers', v_callers_deleted,
         format('no calls linked via caller_id remain on file for this business after this run''s calls purge, and last contact at least %s days ago', v_business.data_retention_days),
         'pg_cron:purge-expired-data');
    end if;
  end loop;
end;
$$;

revoke all on function public.purge_expired_data() from public;
grant execute on function public.purge_expired_data() to service_role;
