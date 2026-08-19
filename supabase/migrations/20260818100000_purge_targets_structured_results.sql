-- Checkmate AI Receptionist — the storage-preference purge directly
-- targets structured conversation-derived results (2026-08-18).
--
-- purge_disabled_storage_for_business stripped raw_payload's transcript,
-- transcript_summary, and full_audio paths — but never
-- data_collection_results or evaluation_criteria_results, the structured
-- paths the INSERT-time redaction (20260812211000 / 20260815100000) has
-- covered since they were identified as PII-bearing. A historical
-- payload holding structured results but NO transcript/summary therefore
-- kept names, numbers, addresses, and conversation-quoting rationales
-- after storage was disabled — and dry-run counts under-reported,
-- because such rows matched none of the purged paths. The purge now has
-- a dedicated block for both structured paths under the same rule as
-- insert-time redaction: removed unless BOTH store_transcripts AND
-- store_summaries are enabled.
--
-- New migration altering a previously-created function — established
-- append-only policy (20260805174000). Full function body restated; the
-- only addition is the structured-results block before RETURN.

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
    -- calls.recording_url holds a flat object key (20260805184000) —
    -- enqueue it as-is BEFORE nulling the column for real.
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

    -- webhook_events' full_audio path — still not enqueued (see
    -- 20260805182000's comment for why).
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

  -- Structured conversation-derived results (this migration): DIRECTLY
  -- targeted, same rule as insert-time redaction — removed unless BOTH
  -- content-storage flags are on. Previously these paths were only
  -- stripped incidentally when a row also matched a transcript/summary
  -- path; a structured-results-only payload survived purge and escaped
  -- the dry-run counts.
  if not (v_store_transcripts and v_store_summaries) then
    if p_dry_run then
      select count(*) into v_count from public.webhook_events
        where business_id = p_business_id
          and (raw_payload #> '{data,analysis,data_collection_results}' is not null
            or raw_payload #> '{data,analysis,evaluation_criteria_results}' is not null);
    else
      update public.webhook_events
        set raw_payload = (raw_payload #- '{data,analysis,data_collection_results}')
                          #- '{data,analysis,evaluation_criteria_results}'
        where business_id = p_business_id
          and (raw_payload #> '{data,analysis,data_collection_results}' is not null
            or raw_payload #> '{data,analysis,evaluation_criteria_results}' is not null);
      get diagnostics v_count = row_count;
    end if;
    if v_count > 0 then
      purged_table_name := 'webhook_events';
      purged_column_name := 'raw_payload.data.analysis.{data_collection_results,evaluation_criteria_results}';
      rows_affected := v_count;
      dry_run := p_dry_run;
      preview_values := null;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction',
           'webhook_events.raw_payload.data.analysis.{data_collection_results,evaluation_criteria_results}', v_count,
           'store_transcripts and/or store_summaries is disabled (structured conversation-derived results)', current_user);
      end if;
    end if;
  end if;

  return;
end;
$$;

revoke all on function public.purge_disabled_storage_for_business(uuid, boolean) from public;
grant execute on function public.purge_disabled_storage_for_business(uuid, boolean) to service_role;
