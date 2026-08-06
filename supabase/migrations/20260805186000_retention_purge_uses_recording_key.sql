-- Checkmate AI Receptionist — retention purge enqueues a flat key, not a
-- path (see 20260805184000)
--
-- Same column-name-only change as 20260805185000, applied to the
-- retention purge's enqueue instead of the storage-preference purge's.
--
-- New migration altering a previously-created function (again), not an
-- edit to 20260805173000/20260805176000/20260805179000/20260805180000/
-- 20260805183000's files — established policy, see 20260805174000's
-- comment.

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
    -- "no remaining calls" reflects the post-purge state. The
    -- `created_at` floor uses this business's own data_retention_days
    -- (20260805180000).
    delete from public.callers c
      where c.business_id = v_business.business_id
        and c.created_at < now() - (v_business.data_retention_days || ' days')::interval
        and not exists (
          select 1 from public.calls
          where calls.business_id = c.business_id
            and calls.caller_phone = c.phone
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
         format('no remaining calls on file for this business after this run''s calls purge, and profile at least %s days old', v_business.data_retention_days),
         'pg_cron:purge-expired-data');
    end if;
  end loop;
end;
$$;

revoke all on function public.purge_expired_data() from public;
grant execute on function public.purge_expired_data() to service_role;
