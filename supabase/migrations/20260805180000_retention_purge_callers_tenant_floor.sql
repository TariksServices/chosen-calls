-- Checkmate AI Receptionist — caller sweep floor uses the tenant's own
-- retention setting, not a fixed 1 day
--
-- 20260805179000 added a 1-day age floor to the caller sweep specifically
-- to guard against a caller row created moments before its call row
-- lands. That reasoning still holds, but the fixed 1-day value has its
-- own problem: it's disconnected from what the business actually
-- configured. A business with data_retention_days = 90 has said, in
-- effect, "keep my call/caller data around for 90 days" — a caller
-- profile getting swept after just 1 day of being call-less, on a
-- business that asked for 90 days of retention, contradicts that
-- configured intent even though it's not the mid-ingestion race the
-- floor was originally built to catch.
--
-- Fixed by reusing the same `(data_retention_days || ' days')::interval`
-- expression already used for the calls/webhook_events retention window
-- on this exact caller check — one tenant-scoped cutoff, not two
-- different ones (a hardcoded global default and a per-business
-- setting) doing similar-sounding but different jobs. This still
-- protects against the original mid-ingestion race (a business's
-- retention window is never shorter than a purge cycle in any configured
-- value this schema allows), and now also can't sweep a caller sooner
-- than the business's own stated retention intent, closing both
-- complaints with the same change.
--
-- New migration altering a previously-created function (again), not an
-- edit to 20260805173000/20260805176000/20260805179000's files —
-- established policy, see 20260805174000's comment.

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
    -- up now, not on some future run. The `created_at` floor now reuses
    -- this business's own data_retention_days, not a fixed value — see
    -- this migration's header comment for why.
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
         format('no remaining calls on file for this business after this run''s calls purge, and profile at least %s days old', v_business.data_retention_days),
         'pg_cron:purge-expired-data');
    end if;
  end loop;
end;
$$;

revoke all on function public.purge_expired_data() from public;
grant execute on function public.purge_expired_data() to service_role;
