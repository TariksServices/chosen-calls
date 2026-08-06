-- Checkmate AI Receptionist — storage-preference purge enqueues a flat
-- key, not a path (see 20260805184000)
--
-- Only the column name in the INSERT changes (storage_object_path ->
-- storage_object_key) — the value itself is unchanged, since
-- calls.recording_url was already just being copied verbatim; it's the
-- meaning of that value (and, going forward, what's allowed to be
-- written to it) that changed, enforced by 20260805184000's CHECK
-- constraints, not anything this function needs to compute differently.
--
-- New migration altering a previously-created function (again), not an
-- edit to 20260805171000/20260805175000/20260805177000/20260805182000's
-- files — established policy, see 20260805174000's comment.

create or replace function public.purge_disabled_storage_for_business(
  p_business_id uuid,
  p_dry_run boolean default false
) returns table (
  purged_table_name text,
  purged_column_name text,
  rows_affected integer,
  dry_run boolean,
  preview_values text[]
)
language plpgsql
as $$
declare
  v_store_transcripts boolean;
  v_store_recordings boolean;
  v_store_summaries boolean;
  v_count integer;
  v_preview text[];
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
      preview_values := null; -- redaction is complete once nulled; nothing external to locate afterward
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction', 'calls.transcript', v_count,
           'store_transcripts is disabled', current_user);
      end if;
    end if;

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
      preview_values := null;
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
    -- calls.recording_url now holds a flat object key, never a path
    -- (20260805184000) — enqueue it as-is BEFORE nulling the column for
    -- real. The tenant prefix is added later, only by
    -- scripts/drain-recording-deletions.ts, from this row's own
    -- business_id — never stored here.
    if p_dry_run then
      select count(*), array_agg(recording_url) into v_count, v_preview from public.calls
        where business_id = p_business_id and recording_url is not null;
    else
      insert into public.pending_recording_deletions (business_id, call_id, storage_object_key, reason)
      select business_id, call_id, recording_url, 'storage_preference_redaction'
        from public.calls
        where business_id = p_business_id and recording_url is not null;

      update public.calls set recording_url = null
        where business_id = p_business_id and recording_url is not null;
      get diagnostics v_count = row_count;
      v_preview := null;
    end if;
    if v_count > 0 then
      purged_table_name := 'calls';
      purged_column_name := 'recording_url';
      rows_affected := v_count;
      dry_run := p_dry_run;
      preview_values := v_preview;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction', 'calls.recording_url', v_count,
           'store_recordings is disabled (real object deletion enqueued in pending_recording_deletions)', current_user);
      end if;
    end if;

    -- webhook_events' full_audio path — unchanged, still not enqueued
    -- (see 20260805182000's comment for why).
    if p_dry_run then
      select count(*), array_agg(raw_payload #>> '{full_audio}') into v_count, v_preview from public.webhook_events
        where business_id = p_business_id and raw_payload #> '{full_audio}' is not null;
    else
      update public.webhook_events set raw_payload = raw_payload #- '{full_audio}'
        where business_id = p_business_id and raw_payload #> '{full_audio}' is not null;
      get diagnostics v_count = row_count;
      v_preview := null;
    end if;
    if v_count > 0 then
      purged_table_name := 'webhook_events';
      purged_column_name := 'raw_payload.full_audio';
      rows_affected := v_count;
      dry_run := p_dry_run;
      preview_values := v_preview;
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
      preview_values := null;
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
      preview_values := null;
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

revoke all on function public.purge_disabled_storage_for_business(uuid, boolean) from public;
grant execute on function public.purge_disabled_storage_for_business(uuid, boolean) to service_role;
