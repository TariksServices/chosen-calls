-- Checkmate AI Receptionist — dry-run preview values for external-storage
-- pointers, so purging doesn't destroy the only lookup key an operator has
--
-- purge_disabled_storage_for_business's dry_run=true mode only ever
-- returned counts. That's enough to preview calls.transcript/summary and
-- the webhook_events transcript/summary jsonb paths — nulling those *is*
-- the complete redaction, there's nothing external left to clean up. It is
-- NOT enough for calls.recording_url or webhook_events' full_audio path:
-- both are (or, once a storage provider is wired in, will be) pointers to
-- audio that lives outside this database. Nulling the pointer doesn't
-- delete the audio — it deletes the only record this project keeps of
-- where the audio is, making an already-orphaned file actively harder to
-- find and clean up later (see the caveat added to PILOT_CONFIG.md).
--
-- Fixed by adding a `preview_values text[]` output column, populated ONLY
-- for the two external-storage-pointer targets (calls.recording_url,
-- webhook_events.raw_payload's full_audio path) and ONLY when
-- p_dry_run = true — giving an operator the actual values to capture and
-- hand to a manual (or future automated) deletion step before running the
-- real purge. Left null everywhere else, deliberately: the real purge
-- (p_dry_run = false) never populates it either, so no purged value is
-- ever returned once a purge has actually happened, and
-- calls.transcript/summary and the webhook transcript/summary paths are
-- genuinely nothing-left-to-do-externally once redacted, so previewing
-- their content would just be a needless copy of PII with no purpose.
--
-- New migration altering a previously-created function (again), not an
-- edit to 20260805171000/20260805175000's files — established policy,
-- see 20260805174000's comment.
--
-- CORRECTION (caught before this ever ran anywhere — see the second
-- paragraph below): the first version of this migration used `create or
-- replace function`. Postgres does not allow CREATE OR REPLACE to change
-- a function's return type, and adding a column to a RETURNS TABLE list
-- is a return-type change — it would have failed with "cannot change
-- return type of existing function" the moment anyone tried to apply it,
-- taking every later migration down with it since none would ever run.
-- Fixed by dropping the old signature first, then creating the new one,
-- same pattern 20260805174000 already uses for a trigger it couldn't
-- ALTER in place.
--
-- Editing this file directly (rather than adding yet another migration
-- on top) is a deliberate, narrow exception to the "never edit an
-- already-created migration" policy from 20260805174000: that policy
-- exists to protect against silent drift on a migration that could have
-- been genuinely, successfully applied to some database somewhere. A
-- migration that cannot execute at all — Postgres would reject the
-- CREATE OR REPLACE statement outright, atomically, before any of its
-- side effects landed — could never have been "applied" by that
-- definition; there is no state to drift from. Nothing in this project
-- has ever been deployed anywhere (same standing fact restated in every
-- migration that says so), so this file, as originally written, is
-- provably something no live database has ever run successfully.

drop function if exists public.purge_disabled_storage_for_business(uuid, boolean);

create function public.purge_disabled_storage_for_business(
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
    -- calls.recording_url is a pointer to audio that lives outside this
    -- database (or will, once a storage provider is wired in). Preview it
    -- on dry runs so an operator has the real URLs in hand before the
    -- real purge destroys the only record of where they point.
    if p_dry_run then
      select count(*), array_agg(recording_url) into v_count, v_preview from public.calls
        where business_id = p_business_id and recording_url is not null;
    else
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
           'store_recordings is disabled', current_user);
      end if;
    end if;

    -- Same reasoning for webhook_events' full_audio path — same kind of
    -- pointer/content that a real storage provider will eventually own.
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

-- Grant unchanged from 20260805171000/20260805175000 (CREATE OR REPLACE
-- preserves existing grants on a function, but this restates the intent
-- explicitly rather than relying on that implicitly).
revoke all on function public.purge_disabled_storage_for_business(uuid, boolean) from public;
grant execute on function public.purge_disabled_storage_for_business(uuid, boolean) to service_role;
