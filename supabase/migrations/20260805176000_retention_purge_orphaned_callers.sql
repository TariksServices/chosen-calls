-- Checkmate AI Receptionist — retention purge now sweeps orphaned callers
--
-- purge_expired_data (20260805173000) originally left `callers`
-- completely untouched, reasoned as: the table has no last-contact
-- timestamp (only created_at, set once at first contact and never
-- bumped on repeat calls), so purging by AGE would delete an actively
-- relevant caller's profile just because their first-ever call happened
-- to be old. That reasoning is still correct about age-based purging —
-- but it isn't the only correct signal available.
--
-- callers is deliberately not foreign-keyed from calls (see the initial
-- schema migration's comment), but calls.caller_phone still identifies
-- which caller a call came from. That gives a real, correct staleness
-- signal that needs no new column and no not-yet-built Phase 7 logic to
-- maintain: after this same run's calls purge above, does this caller
-- have ANY call left on file for this business? If yes, their profile is
-- still attached to something within the business's own retention
-- window and must survive. If no — every call they ever made to this
-- business has now aged out — their profile has nothing left to be
-- "relevant to" and is purged too. This correctly handles a repeat
-- caller (as long as ONE call survives, the profile survives) without
-- ever needing to know WHEN their most recent call was, only whether one
-- currently exists.
--
-- Worth stating plainly: this does mean a caller's entire profile
-- (name, email, preferred contact time) disappears once their call
-- history has fully aged out, not just their call records — there's no
-- separate "keep the relationship, drop the call details" tier in this
-- schema. That's a real, deliberate consequence of tying caller
-- lifetime to call lifetime the way this migration does, not an
-- accident.
--
-- New migration altering a previously-created function, not an edit to
-- 20260805173000's file — see 20260805174000's comment for why.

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
    -- up now, not on some future run.
    delete from public.callers c
      where c.business_id = v_business.business_id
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
         'no remaining calls on file for this business after this run''s calls purge',
         'pg_cron:purge-expired-data');
    end if;
  end loop;
end;
$$;

revoke all on function public.purge_expired_data() from public;
grant execute on function public.purge_expired_data() to service_role;
