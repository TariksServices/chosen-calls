-- Checkmate AI Receptionist — explicit storage-preference purge workflow
--
-- calls_storage_preference_check (20260805130000) stops NEW prohibited
-- data from being written once a storage setting is disabled, but does
-- nothing about data written WHILE it was enabled — flagged explicitly as
-- a known, deliberately deferred gap in PILOT_CONFIG.md's "Disabling a
-- storage setting on an existing business does not retroactively purge"
-- limitation. This migration closes it — deliberately NOT by having the
-- settings UPDATE itself trigger deletion (an ordinary `UPDATE businesses
-- SET store_transcripts = false` must never, by itself, silently destroy
-- real call history — a mis-click on a settings toggle is not consent to
-- delete data), but as a separate function an operator (today: manual
-- service_role call; later: a real admin action) calls deliberately.
--
-- Transactional: a single function invocation is already one Postgres
-- transaction — every UPDATE inside either all commits or none does,
-- with no separate BEGIN/COMMIT needed. Auditable: every non-zero purge
-- writes a row to data_purge_audit_log (20260805170000) — the row count
-- and criteria, not the purged content itself.
--
-- p_dry_run lets an operator see exactly what WOULD be affected — row
-- counts per column — before committing to the destructive path, without
-- needing a second confirmation mechanism this project doesn't have yet.

create function public.purge_disabled_storage_for_business(
  p_business_id uuid,
  p_dry_run boolean default false
) returns table (
  purged_table_name text,
  purged_column_name text,
  rows_affected integer,
  dry_run boolean
)
language plpgsql
as $$
declare
  v_store_transcripts boolean;
  v_store_recordings boolean;
  v_store_summaries boolean;
  v_count integer;
begin
  -- `for update`, not `for share`: this function is itself about to
  -- write (or, in dry-run mode, report what it WOULD write) based on
  -- these settings — an exclusive lock is the correct one to hold for a
  -- writer, not the shared lock the read-only validating triggers use.
  select store_transcripts, store_recordings, store_summaries
    into v_store_transcripts, v_store_recordings, v_store_summaries
    from public.businesses
    where business_id = p_business_id
    for update;

  if not found then
    raise exception 'purge_disabled_storage_for_business: business_id % does not exist', p_business_id;
  end if;

  if not v_store_transcripts then
    if p_dry_run then
      select count(*) into v_count from public.calls
        where business_id = p_business_id and transcript is not null;
    else
      update public.calls set transcript = null
        where business_id = p_business_id and transcript is not null;
      get diagnostics v_count = row_count;
    end if;
    if v_count > 0 then
      purged_table_name := 'calls';
      purged_column_name := 'transcript';
      rows_affected := v_count;
      dry_run := p_dry_run;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction', 'calls.transcript', v_count,
           'store_transcripts is disabled', current_user);
      end if;
    end if;
  end if;

  if not v_store_recordings then
    if p_dry_run then
      select count(*) into v_count from public.calls
        where business_id = p_business_id and recording_url is not null;
    else
      update public.calls set recording_url = null
        where business_id = p_business_id and recording_url is not null;
      get diagnostics v_count = row_count;
    end if;
    if v_count > 0 then
      purged_table_name := 'calls';
      purged_column_name := 'recording_url';
      rows_affected := v_count;
      dry_run := p_dry_run;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction', 'calls.recording_url', v_count,
           'store_recordings is disabled', current_user);
      end if;
    end if;
  end if;

  if not v_store_summaries then
    if p_dry_run then
      select count(*) into v_count from public.calls
        where business_id = p_business_id and summary is not null;
    else
      update public.calls set summary = null
        where business_id = p_business_id and summary is not null;
      get diagnostics v_count = row_count;
    end if;
    if v_count > 0 then
      purged_table_name := 'calls';
      purged_column_name := 'summary';
      rows_affected := v_count;
      dry_run := p_dry_run;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction', 'calls.summary', v_count,
           'store_summaries is disabled', current_user);
      end if;
    end if;
  end if;

  return;
end;
$$;

-- Deliberately locked down, unlike the trigger functions elsewhere in
-- this project that need no explicit GRANT (those are only ever invoked
-- internally by the executor, never called directly). This function IS
-- called directly — by name, e.g. `select * from
-- purge_disabled_storage_for_business(...)` — and it performs real
-- destructive writes. Leaving the default implicit PUBLIC execute grant
-- would let `authenticated`/`anon` invoke a data-deletion function
-- directly over RPC. Restricted to service_role only.
revoke all on function public.purge_disabled_storage_for_business(uuid, boolean) from public;
grant execute on function public.purge_disabled_storage_for_business(uuid, boolean) to service_role;
