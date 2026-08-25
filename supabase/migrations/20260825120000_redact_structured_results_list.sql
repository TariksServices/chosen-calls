-- Checkmate AI Receptionist — redact the *_list twins of the structured
-- results (2026-08-25).
--
-- ElevenLabs' post-call webhook schema now delivers the structured
-- results a SECOND time as arrays — data.analysis.
-- data_collection_results_list ({data_collection_id, value, rationale,
-- json_schema} entries) and evaluation_criteria_results_list
-- ({criteria_id, result, rationale, ...} entries) — alongside the
-- original map forms (observed live on conv payloads received
-- 2026-08-25). The insert-time redaction (20260815100000) and the purge
-- (20260818100000) only knew the map names, so a business with content
-- storage disabled kept every name, number, address, and
-- conversation-quoting rationale in the list twins. Same PII, same
-- rule: removed unless BOTH store_transcripts AND store_summaries are
-- enabled.
--
-- Three parts, all under the append-only policy (20260805174000):
--   1. redact_disabled_webhook_content() replaced — the strict-AND block
--      now also strips both *_list paths at insert time.
--   2. purge_disabled_storage_for_business() replaced — its structured-
--      results block targets all four paths.
--   3. One-time backfill: strips the *_list paths from EXISTING
--      webhook_events rows of businesses without both flags (the
--      2026-08-25 payloads that leaked through), audited in
--      data_purge_audit_log like every other redaction.

-- ---------------------------------------------------------------------------
-- 1. Insert-time redaction
-- ---------------------------------------------------------------------------

create or replace function public.redact_disabled_webhook_content() returns trigger
language plpgsql
as $$
declare
  v_store_transcripts boolean;
  v_store_recordings boolean;
  v_store_summaries boolean;
  v_payload jsonb;
begin
  select store_transcripts, store_recordings, store_summaries
    into v_store_transcripts, v_store_recordings, v_store_summaries
    from public.businesses
    where business_id = new.business_id
    for share;

  -- Same reasoning as every other cross-table trigger in this project:
  -- FK enforcement runs AFTER before-row triggers, not before.
  if not found then
    raise exception 'webhook_events row references business_id % which does not exist in businesses', new.business_id;
  end if;

  v_payload := new.raw_payload;

  if not v_store_transcripts then
    v_payload := v_payload #- '{data,transcript}';
  end if;

  if not v_store_summaries then
    v_payload := v_payload #- '{data,analysis,transcript_summary}';
  end if;

  -- Structured conversation-derived PII — the map forms (#9 second
  -- batch + 20260815100000) AND their array twins (this migration) —
  -- kept only when BOTH content-storage flags are on.
  if not (v_store_transcripts and v_store_summaries) then
    v_payload := v_payload #- '{data,analysis,data_collection_results}';
    v_payload := v_payload #- '{data,analysis,evaluation_criteria_results}';
    v_payload := v_payload #- '{data,analysis,data_collection_results_list}';
    v_payload := v_payload #- '{data,analysis,evaluation_criteria_results_list}';
  end if;

  if not v_store_recordings then
    v_payload := v_payload #- '{full_audio}';
  end if;

  new.raw_payload := v_payload;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Purge — full body restated from 20260818100000; the only change is
--    the structured-results block covering all four paths.
-- ---------------------------------------------------------------------------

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

  -- Structured conversation-derived results — the map forms
  -- (20260818100000) AND their array twins (this migration): removed
  -- unless BOTH content-storage flags are on.
  if not (v_store_transcripts and v_store_summaries) then
    if p_dry_run then
      select count(*) into v_count from public.webhook_events
        where business_id = p_business_id
          and (raw_payload #> '{data,analysis,data_collection_results}' is not null
            or raw_payload #> '{data,analysis,evaluation_criteria_results}' is not null
            or raw_payload #> '{data,analysis,data_collection_results_list}' is not null
            or raw_payload #> '{data,analysis,evaluation_criteria_results_list}' is not null);
    else
      update public.webhook_events
        set raw_payload = (((raw_payload #- '{data,analysis,data_collection_results}')
                          #- '{data,analysis,evaluation_criteria_results}')
                          #- '{data,analysis,data_collection_results_list}')
                          #- '{data,analysis,evaluation_criteria_results_list}'
        where business_id = p_business_id
          and (raw_payload #> '{data,analysis,data_collection_results}' is not null
            or raw_payload #> '{data,analysis,evaluation_criteria_results}' is not null
            or raw_payload #> '{data,analysis,data_collection_results_list}' is not null
            or raw_payload #> '{data,analysis,evaluation_criteria_results_list}' is not null);
      get diagnostics v_count = row_count;
    end if;
    if v_count > 0 then
      purged_table_name := 'webhook_events';
      purged_column_name := 'raw_payload.data.analysis.{data_collection_results,evaluation_criteria_results,data_collection_results_list,evaluation_criteria_results_list}';
      rows_affected := v_count;
      dry_run := p_dry_run;
      preview_values := null;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction',
           'webhook_events.raw_payload.data.analysis.{data_collection_results,evaluation_criteria_results,data_collection_results_list,evaluation_criteria_results_list}', v_count,
           'store_transcripts and/or store_summaries is disabled (structured conversation-derived results, map and list forms)', current_user);
      end if;
    end if;
  end if;

  return;
end;
$$;

revoke all on function public.purge_disabled_storage_for_business(uuid, boolean) from public;
grant execute on function public.purge_disabled_storage_for_business(uuid, boolean) to service_role;

-- ---------------------------------------------------------------------------
-- 3. One-time backfill for rows that leaked through before this
--    migration. Audited per business, same shape as the purge's entries.
-- ---------------------------------------------------------------------------

with affected as (
  update public.webhook_events w
    set raw_payload = (w.raw_payload #- '{data,analysis,data_collection_results_list}')
                      #- '{data,analysis,evaluation_criteria_results_list}'
    from public.businesses b
    where b.business_id = w.business_id
      and not (coalesce(b.store_transcripts, false) and coalesce(b.store_summaries, false))
      and (w.raw_payload #> '{data,analysis,data_collection_results_list}' is not null
        or w.raw_payload #> '{data,analysis,evaluation_criteria_results_list}' is not null)
    returning w.business_id
)
insert into public.data_purge_audit_log
  (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
select business_id, 'storage_preference_redaction',
       'webhook_events.raw_payload.data.analysis.{data_collection_results_list,evaluation_criteria_results_list}',
       count(*)::integer,
       'one-time backfill (20260825120000): ElevenLabs webhook schema added array twins of the structured results; redacted under the same disabled-storage rule',
       current_user
  from affected
  group by business_id;
