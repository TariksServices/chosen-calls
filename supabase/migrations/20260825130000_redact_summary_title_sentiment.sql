-- Checkmate AI Receptionist — redact call_summary_title and
-- sentiment_analysis (2026-08-25, follow-up to 20260825120000).
--
-- Two more conversation-derived fields ElevenLabs' new webhook schema
-- added to data.analysis:
--   - call_summary_title: a short model-written title of the call
--     ("Buyer asking about Fairfax homes") — summary-class content,
--     stripped under the SAME rule as transcript_summary (removed when
--     store_summaries is disabled).
--   - sentiment_analysis: model judgments about the conversation —
--     conversation-derived analysis, stripped under the SAME strict-AND
--     rule as the structured results (removed unless BOTH
--     store_transcripts AND store_summaries are enabled).
--
-- Three parts, mirroring 20260825120000, append-only policy
-- (20260805174000): insert-time redaction replaced, purge replaced (full
-- body restated), one-time audited backfill for rows already holding
-- either field.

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
    -- Summary-class twin (this migration): a model-written title of the
    -- call is a summary in miniature.
    v_payload := v_payload #- '{data,analysis,call_summary_title}';
  end if;

  -- Structured conversation-derived PII — map forms, array twins
  -- (20260825120000), and sentiment judgments (this migration) — kept
  -- only when BOTH content-storage flags are on.
  if not (v_store_transcripts and v_store_summaries) then
    v_payload := v_payload #- '{data,analysis,data_collection_results}';
    v_payload := v_payload #- '{data,analysis,evaluation_criteria_results}';
    v_payload := v_payload #- '{data,analysis,data_collection_results_list}';
    v_payload := v_payload #- '{data,analysis,evaluation_criteria_results_list}';
    v_payload := v_payload #- '{data,analysis,sentiment_analysis}';
  end if;

  if not v_store_recordings then
    v_payload := v_payload #- '{full_audio}';
  end if;

  new.raw_payload := v_payload;
  return new;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Purge — full body restated from 20260825120000; the changes are
--    call_summary_title joining the transcript_summary block and
--    sentiment_analysis joining the structured-results block.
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
        where business_id = p_business_id
          and (raw_payload #> '{data,analysis,transcript_summary}' is not null
            or raw_payload #> '{data,analysis,call_summary_title}' is not null);
    else
      update public.webhook_events
        set raw_payload = (raw_payload #- '{data,analysis,transcript_summary}')
                          #- '{data,analysis,call_summary_title}'
        where business_id = p_business_id
          and (raw_payload #> '{data,analysis,transcript_summary}' is not null
            or raw_payload #> '{data,analysis,call_summary_title}' is not null);
      get diagnostics v_count = row_count;
    end if;
    if v_count > 0 then
      purged_table_name := 'webhook_events';
      purged_column_name := 'raw_payload.data.analysis.{transcript_summary,call_summary_title}';
      rows_affected := v_count;
      dry_run := p_dry_run;
      preview_values := null;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction', 'webhook_events.raw_payload.data.analysis.{transcript_summary,call_summary_title}', v_count,
           'store_summaries is disabled (summary and summary-class title)', current_user);
      end if;
    end if;
  end if;

  -- Structured conversation-derived results — map forms, array twins
  -- (20260825120000), and sentiment judgments (this migration): removed
  -- unless BOTH content-storage flags are on.
  if not (v_store_transcripts and v_store_summaries) then
    if p_dry_run then
      select count(*) into v_count from public.webhook_events
        where business_id = p_business_id
          and (raw_payload #> '{data,analysis,data_collection_results}' is not null
            or raw_payload #> '{data,analysis,evaluation_criteria_results}' is not null
            or raw_payload #> '{data,analysis,data_collection_results_list}' is not null
            or raw_payload #> '{data,analysis,evaluation_criteria_results_list}' is not null
            or raw_payload #> '{data,analysis,sentiment_analysis}' is not null);
    else
      update public.webhook_events
        set raw_payload = ((((raw_payload #- '{data,analysis,data_collection_results}')
                          #- '{data,analysis,evaluation_criteria_results}')
                          #- '{data,analysis,data_collection_results_list}')
                          #- '{data,analysis,evaluation_criteria_results_list}')
                          #- '{data,analysis,sentiment_analysis}'
        where business_id = p_business_id
          and (raw_payload #> '{data,analysis,data_collection_results}' is not null
            or raw_payload #> '{data,analysis,evaluation_criteria_results}' is not null
            or raw_payload #> '{data,analysis,data_collection_results_list}' is not null
            or raw_payload #> '{data,analysis,evaluation_criteria_results_list}' is not null
            or raw_payload #> '{data,analysis,sentiment_analysis}' is not null);
      get diagnostics v_count = row_count;
    end if;
    if v_count > 0 then
      purged_table_name := 'webhook_events';
      purged_column_name := 'raw_payload.data.analysis.{data_collection_results,evaluation_criteria_results,data_collection_results_list,evaluation_criteria_results_list,sentiment_analysis}';
      rows_affected := v_count;
      dry_run := p_dry_run;
      preview_values := null;
      return next;
      if not p_dry_run then
        insert into public.data_purge_audit_log
          (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
        values
          (p_business_id, 'storage_preference_redaction',
           'webhook_events.raw_payload.data.analysis.{data_collection_results,evaluation_criteria_results,data_collection_results_list,evaluation_criteria_results_list,sentiment_analysis}', v_count,
           'store_transcripts and/or store_summaries is disabled (structured conversation-derived results and sentiment)', current_user);
      end if;
    end if;
  end if;

  return;
end;
$$;

revoke all on function public.purge_disabled_storage_for_business(uuid, boolean) from public;
grant execute on function public.purge_disabled_storage_for_business(uuid, boolean) to service_role;

-- ---------------------------------------------------------------------------
-- 3. One-time backfill for rows already holding either field. Audited
--    per business.
-- ---------------------------------------------------------------------------

-- call_summary_title: summaries rule.
with affected as (
  update public.webhook_events w
    set raw_payload = w.raw_payload #- '{data,analysis,call_summary_title}'
    from public.businesses b
    where b.business_id = w.business_id
      and not coalesce(b.store_summaries, false)
      and w.raw_payload #> '{data,analysis,call_summary_title}' is not null
    returning w.business_id
)
insert into public.data_purge_audit_log
  (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
select business_id, 'storage_preference_redaction',
       'webhook_events.raw_payload.data.analysis.call_summary_title',
       count(*)::integer,
       'one-time backfill (20260825130000): summary-class call title redacted where store_summaries is disabled',
       current_user
  from affected
  group by business_id;

-- sentiment_analysis: strict-AND rule.
with affected as (
  update public.webhook_events w
    set raw_payload = w.raw_payload #- '{data,analysis,sentiment_analysis}'
    from public.businesses b
    where b.business_id = w.business_id
      and not (coalesce(b.store_transcripts, false) and coalesce(b.store_summaries, false))
      and w.raw_payload #> '{data,analysis,sentiment_analysis}' is not null
    returning w.business_id
)
insert into public.data_purge_audit_log
  (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
select business_id, 'storage_preference_redaction',
       'webhook_events.raw_payload.data.analysis.sentiment_analysis',
       count(*)::integer,
       'one-time backfill (20260825130000): conversation-derived sentiment redacted where content storage is disabled',
       current_user
  from affected
  group by business_id;
