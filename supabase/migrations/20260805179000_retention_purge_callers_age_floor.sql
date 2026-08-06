-- Checkmate AI Receptionist — guard the caller sweep with a minimum age,
-- independent of whether future call ingestion is atomic
--
-- purge_expired_data (20260805173000, extended by 20260805176000) sweeps
-- a caller whenever they have zero remaining calls rows for their
-- business after that same run's calls purge. callers's own comment (see
-- the initial schema migration) says the row is upserted "each time a
-- call from that number completes" — implying the call row exists at or
-- before the caller upsert. Phase 7's webhook handler doesn't exist yet,
-- so nothing currently writes callers or calls outside test/seed
-- scripts, and today's sweep can't actually observe this race. But the
-- sweep predicate itself doesn't depend on Phase 7 existing to be wrong:
-- as written, ANY caller row with zero matching calls gets deleted,
-- regardless of how recently it was created. Once Phase 7 exists, if it
-- ever writes the caller upsert and the call insert as two separate
-- statements (not one transaction) — even briefly, even just for the
-- width of an application-level round trip — a caller created a second
-- before its call row lands is indistinguishable, to this predicate, from
-- one whose entire call history genuinely aged out months ago.
--
-- Fixed with a minimum-age floor on the sweep itself, not by trusting
-- Phase 7 to be built atomically (this migration can't guarantee code
-- that doesn't exist yet, and shouldn't assume it will be written
-- correctly). A caller is only swept if their profile is both (a)
-- linked to zero remaining calls, same as before, AND (b) at least a
-- day old. purge_expired_data runs once daily
-- (pg_cron.schedule('purge-expired-data-daily', '0 3 * * *', ...)), so a
-- one-day floor guarantees every caller gets at least one full purge
-- cycle to have its call row land before it's ever eligible for sweeping
-- — comfortably wider than any realistic ingestion delay, while still
-- being tight enough that a genuinely stale, call-less caller is swept on
-- the very next run after crossing the floor rather than lingering
-- indefinitely.
--
-- New migration altering a previously-created function (again), not an
-- edit to 20260805173000/20260805176000's files — established policy,
-- see 20260805174000's comment.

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
    delete from public.calls
      where business_id = v_business.business_id
        and start_time < now() - (v_business.data_retention_days || ' days')::interval;
    get diagnostics v_calls_deleted = row_count;

    delete from public.webhook_events
      where business_id = v_business.business_id
        and received_at < now() - (v_business.data_retention_days || ' days')::interval;
    get diagnostics v_webhook_events_deleted = row_count;

    -- Runs AFTER the calls delete above, in the same transaction, so
    -- "no remaining calls" reflects the post-purge state — a caller
    -- whose only calls just expired in this same run is correctly swept
    -- up now, not on some future run. The `created_at` floor is
    -- independent of that reasoning: it exists purely to guard against a
    -- caller row that was just created and hasn't had its call row
    -- written yet, not to change when a genuinely stale caller is swept.
    delete from public.callers c
      where c.business_id = v_business.business_id
        and c.created_at < now() - interval '1 day'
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
         format('start_time older than %s days (leads/notifications cascade-deleted with their call)', v_business.data_retention_days),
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
         'no remaining calls on file for this business after this run''s calls purge, and profile at least 1 day old',
         'pg_cron:purge-expired-data');
    end if;
  end loop;
end;
$$;

revoke all on function public.purge_expired_data() from public;
grant execute on function public.purge_expired_data() to service_role;
