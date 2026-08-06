-- Checkmate AI Receptionist — storage-preference purge now enqueues the
-- real object deletion, not just nulling the pointer
--
-- Now that a real storage backend exists (20260805181000: the
-- `recordings` bucket + pending_recording_deletions queue),
-- purge_disabled_storage_for_business's recording_url branch can do more
-- than null the column and hope an operator captures the preview value in
-- time. Before nulling recording_url for real (p_dry_run = false), it now
-- inserts one pending_recording_deletions row per affected call, carrying
-- the exact path that's about to be lost. scripts/drain-recording-
-- deletions.ts is what actually calls Storage to delete the object —
-- this function still cannot make that HTTP call itself (see
-- 20260805181000's header comment for why), it only guarantees the
-- request to delete it is never lost.
--
-- Scoped to calls.recording_url only, not webhook_events' full_audio
-- path — that path's content shape is still unverified (see
-- 20260805172000/20260805177000's comments: no real ElevenLabs payload
-- has ever been captured, so whether full_audio is a storage pointer or
-- embedded audio bytes is genuinely unknown). Enqueueing an unverified
-- value as a `recordings` bucket path would be actively wrong if it turns
-- out not to be one. That path keeps its existing dry-run preview and
-- direct-null behavior, unchanged by this migration.
--
-- The dry-run branch (p_dry_run = true) is unchanged — a dry run must
-- never write anything, including to this new queue.
--
-- New migration altering a previously-created function (again), not an
-- edit to 20260805171000/20260805175000/20260805177000's files —
-- established policy, see 20260805174000's comment.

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
    -- calls.recording_url is now a path into the `recordings` Storage
    -- bucket (20260805181000). Enqueue the real deletion BEFORE nulling
    -- the column for real, so the path is never lost — the SELECT and
    -- UPDATE below share the same WHERE predicate and run in the same
    -- transaction, so what gets enqueued is exactly what gets nulled.
    if p_dry_run then
      select count(*), array_agg(recording_url) into v_count, v_preview from public.calls
        where business_id = p_business_id and recording_url is not null;
    else
      insert into public.pending_recording_deletions (business_id, call_id, storage_object_path, reason)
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

    -- webhook_events' full_audio path — unchanged, see this migration's
    -- header comment for why it's not enqueued alongside recording_url.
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

-- Grant unchanged from 20260805171000/20260805175000/20260805177000
-- (CREATE OR REPLACE preserves existing grants on a function, but this
-- restates the intent explicitly rather than relying on that implicitly).
revoke all on function public.purge_disabled_storage_for_business(uuid, boolean) from public;
grant execute on function public.purge_disabled_storage_for_business(uuid, boolean) to service_role;
