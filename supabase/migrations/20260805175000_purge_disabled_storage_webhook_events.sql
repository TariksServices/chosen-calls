-- Checkmate AI Receptionist — extend the storage-preference purge to
-- webhook_events.raw_payload, not just calls
--
-- purge_disabled_storage_for_business (20260805171000) only ever touched
-- calls.transcript/recording_url/summary. redact_disabled_webhook_content
-- (20260805172000) stops NEW webhook_events rows from ever containing
-- prohibited content, but — exactly the same gap
-- calls_storage_preference_check had before the original purge function
-- existed — does nothing about raw_payload rows already written while a
-- setting was still enabled. An operator disabling store_transcripts
-- today would have their EXISTING webhook_events.raw_payload rows still
-- sitting there with the full transcript embedded, even after running
-- the original purge function, since it never looked at that table.
--
-- Fixed via CREATE OR REPLACE on the same function (same signature, same
-- return shape — purged_table_name can legitimately be 'webhook_events'
-- now, not just 'calls'), so callers get one call that handles
-- everything the "storage preference purge" concept actually covers,
-- rather than two functions to remember to call together. Reuses the
-- exact same jsonb paths as redact_disabled_webhook_content — see that
-- migration's comment for why those specific paths and their
-- best-effort caveat; unchanged here.
--
-- New migration altering a previously-created function, not an edit to
-- 20260805171000's file — see 20260805174000's comment for why.

create or replace function public.purge_disabled_storage_for_business(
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

    -- webhook_events.raw_payload counterpart — scoped to rows that
    -- actually have something at data.transcript, so the reported count
    -- reflects real redactions, not every row touched regardless of
    -- content.
    if p_dry_run then
      select count(*) into v_count from public.webhook_events
        where business_id = p_business_id and raw_payload #> '{data,transcript}' is not null;
    else
      update public.webhook_events set raw_payload = raw_payload #- '{data,transcript}'
        where business_id = p_business_id and raw_payload #> '{data,transcript}' is not null;
      get diagnostics v_count = row_count;
    end if;
    if v_count > 0 then
      purged_table_name := 'webhook_events';
      purged_column_name := 'raw_payload.data.transcript';
      rows_affected := v_count;
      dry_run := p_dry_run;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction', 'webhook_events.raw_payload.data.transcript', v_count,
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

    if p_dry_run then
      select count(*) into v_count from public.webhook_events
        where business_id = p_business_id and raw_payload #> '{full_audio}' is not null;
    else
      update public.webhook_events set raw_payload = raw_payload #- '{full_audio}'
        where business_id = p_business_id and raw_payload #> '{full_audio}' is not null;
      get diagnostics v_count = row_count;
    end if;
    if v_count > 0 then
      purged_table_name := 'webhook_events';
      purged_column_name := 'raw_payload.full_audio';
      rows_affected := v_count;
      dry_run := p_dry_run;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction', 'webhook_events.raw_payload.full_audio', v_count,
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

    if p_dry_run then
      select count(*) into v_count from public.webhook_events
        where business_id = p_business_id and raw_payload #> '{data,analysis,transcript_summary}' is not null;
    else
      update public.webhook_events set raw_payload = raw_payload #- '{data,analysis,transcript_summary}'
        where business_id = p_business_id and raw_payload #> '{data,analysis,transcript_summary}' is not null;
      get diagnostics v_count = row_count;
    end if;
    if v_count > 0 then
      purged_table_name := 'webhook_events';
      purged_column_name := 'raw_payload.data.analysis.transcript_summary';
      rows_affected := v_count;
      dry_run := p_dry_run;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction', 'webhook_events.raw_payload.data.analysis.transcript_summary', v_count,
           'store_summaries is disabled', current_user);
      end if;
    end if;
  end if;

  return;
end;
$$;

-- Grant unchanged from 20260805171000 (CREATE OR REPLACE preserves
-- existing grants on a function, but this restates the intent
-- explicitly rather than relying on that implicitly).
revoke all on function public.purge_disabled_storage_for_business(uuid, boolean) from public;
grant execute on function public.purge_disabled_storage_for_business(uuid, boolean) to service_role;
