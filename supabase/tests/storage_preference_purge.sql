-- Invariant tests for purge_disabled_storage_for_business()
-- (supabase/migrations/20260805171000_storage_preference_purge_workflow.sql,
-- extended by 20260805175000_purge_disabled_storage_webhook_events.sql to
-- also cover webhook_events.raw_payload).
--
-- Everything below runs inside one transaction and is rolled back
-- unconditionally at the end — see supabase/tests/README.md.
--
-- Setup deliberately creates businesses with storage flags ENABLED
-- first, inserts content while they're enabled (satisfying
-- calls_storage_preference_check, which would otherwise reject writing
-- non-null transcript/recording_url/summary against a disabled flag —
-- content can only ever legitimately exist in this schema because it was
-- written while the corresponding flag was still true), THEN disables
-- the flags via a plain settings UPDATE — which does NOT retroactively
-- touch existing rows, the exact realistic scenario
-- purge_disabled_storage_for_business exists to clean up afterward.

begin;

-- Two businesses, so cross-tenant isolation can be checked directly, not
-- just asserted in prose. Both start with every storage flag ENABLED —
-- required for the calls/webhook_events inserts below to be legal at
-- all under calls_storage_preference_check.
insert into businesses (
  business_id, name, greeting, notification_recipient_phone, notification_recipient_email,
  calls_recorded, store_recordings, store_transcripts, store_summaries,
  recording_legal_review_confirmed, recording_legal_review_approved_fingerprint
)
values
  ('00000000-0000-0000-0000-0000000000a1', 'Test Business A', 'Hi, this is an automated assistant.', '+15555550100', 'a@example.com',
   true, true, true, true, true,
   encode(digest(concat_ws('|', 'calls_recorded=true', 'store_recordings=true', 'store_transcripts=true', 'store_summaries=true', 'data_retention_days=90'), 'sha256'), 'hex')),
  ('00000000-0000-0000-0000-0000000000a2', 'Test Business B', 'Hi, this is an automated assistant.', '+15555550100', 'b@example.com',
   true, true, true, true, true,
   encode(digest(concat_ws('|', 'calls_recorded=true', 'store_recordings=true', 'store_transcripts=true', 'store_summaries=true', 'data_retention_days=90'), 'sha256'), 'hex'));

-- One call each, WITH content — legal at insert time since every flag is
-- currently enabled.
insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category, transcript, recording_url, summary)
values
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a1', 'test-purge-a', now(), '+15555550100', 'buyer', 'call A transcript', 'https://example.com/a.mp3', 'call A summary'),
  ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-0000000000a2', 'test-purge-b', now(), '+15555550100', 'buyer', 'call B transcript', 'https://example.com/b.mp3', 'call B summary');

-- One webhook_events row each, WITH content at all three redaction-target
-- paths — also legal/untouched at insert time since every flag is
-- currently enabled (redact_disabled_webhook_content has nothing to
-- strip when the flags say the content is allowed).
insert into webhook_events (webhook_event_id, business_id, event_type, elevenlabs_conversation_id, raw_payload)
values
  ('00000000-0000-0000-0000-0000000000w1', '00000000-0000-0000-0000-0000000000a1', 'post_call_transcription', 'test-purge-webhook-a',
   '{"data": {"transcript": ["a"], "analysis": {"transcript_summary": "sum a"}}, "full_audio": "audio-a"}'::jsonb),
  ('00000000-0000-0000-0000-0000000000w2', '00000000-0000-0000-0000-0000000000a2', 'post_call_transcription', 'test-purge-webhook-b',
   '{"data": {"transcript": ["b"], "analysis": {"transcript_summary": "sum b"}}, "full_audio": "audio-b"}'::jsonb);

-- Now disable every storage flag for business A only — a plain settings
-- UPDATE, which does NOT retroactively touch the rows just inserted
-- above. This is the realistic "prohibited data left behind" state
-- purge_disabled_storage_for_business exists to clean up.
update businesses
  set calls_recorded = false, store_recordings = false, store_transcripts = false, store_summaries = false
  where business_id = '00000000-0000-0000-0000-0000000000a1';

-- ---------------------------------------------------------------------
-- Test 1: dry_run = true reports counts but does NOT mutate anything —
-- for both calls and webhook_events.
-- ---------------------------------------------------------------------
do $$
declare
  v_calls_rows_reported integer;
  v_webhook_rows_reported integer;
  v_transcript_after text;
  v_webhook_payload_after jsonb;
begin
  select rows_affected into v_calls_rows_reported
    from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a1', true)
    where purged_table_name = 'calls' and purged_column_name = 'transcript';
  if v_calls_rows_reported is distinct from 1 then
    raise exception 'TEST FAILED: dry run should report 1 affected row for calls.transcript, got %', v_calls_rows_reported;
  end if;

  select rows_affected into v_webhook_rows_reported
    from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a1', true)
    where purged_table_name = 'webhook_events' and purged_column_name = 'raw_payload.data.transcript';
  if v_webhook_rows_reported is distinct from 1 then
    raise exception 'TEST FAILED: dry run should report 1 affected row for webhook_events.raw_payload.data.transcript, got %', v_webhook_rows_reported;
  end if;

  select transcript into v_transcript_after from calls where call_id = '00000000-0000-0000-0000-0000000000c1';
  if v_transcript_after is distinct from 'call A transcript' then
    raise exception 'TEST FAILED: dry run must not mutate calls data — transcript changed to %', v_transcript_after;
  end if;

  select raw_payload into v_webhook_payload_after from webhook_events where webhook_event_id = '00000000-0000-0000-0000-0000000000w1';
  if v_webhook_payload_after #> '{data,transcript}' is null then
    raise exception 'TEST FAILED: dry run must not mutate webhook_events data — transcript path was removed';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 1b (20260805177000): dry-run preview_values carries the actual
-- external-storage pointer values for recording_url/full_audio — the
-- exact thing an operator needs to capture before those pointers are
-- destroyed — but stays null for transcript/summary, which have nothing
-- external left to clean up once redacted.
-- ---------------------------------------------------------------------
do $$
declare
  v_recording_preview text[];
  v_audio_preview text[];
  v_transcript_preview text[];
  v_summary_preview text[];
begin
  select preview_values into v_recording_preview
    from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a1', true)
    where purged_table_name = 'calls' and purged_column_name = 'recording_url';
  if v_recording_preview is distinct from array['https://example.com/a.mp3'] then
    raise exception 'TEST FAILED: dry run preview_values for calls.recording_url should be the actual pending URL, got %', v_recording_preview;
  end if;

  select preview_values into v_audio_preview
    from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a1', true)
    where purged_table_name = 'webhook_events' and purged_column_name = 'raw_payload.full_audio';
  if v_audio_preview is distinct from array['audio-a'] then
    raise exception 'TEST FAILED: dry run preview_values for webhook_events.raw_payload.full_audio should be the actual pending audio field, got %', v_audio_preview;
  end if;

  select preview_values into v_transcript_preview
    from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a1', true)
    where purged_table_name = 'calls' and purged_column_name = 'transcript';
  if v_transcript_preview is not null then
    raise exception 'TEST FAILED: dry run preview_values for calls.transcript should stay null (nulling is the complete redaction), got %', v_transcript_preview;
  end if;

  select preview_values into v_summary_preview
    from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a1', true)
    where purged_table_name = 'calls' and purged_column_name = 'summary';
  if v_summary_preview is not null then
    raise exception 'TEST FAILED: dry run preview_values for calls.summary should stay null (nulling is the complete redaction), got %', v_summary_preview;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 1c (20260805178000): list_unpurged_disabled_storage() surfaces
-- business A's 6 still-pending rows fleet-wide (no per-business call
-- needed), and does NOT surface business B at all — B's flags are still
-- all enabled, so it has nothing pending.
-- ---------------------------------------------------------------------
do $$
declare
  v_a_pending_count integer;
  v_b_pending_count integer;
begin
  select count(*) into v_a_pending_count
    from list_unpurged_disabled_storage()
    where business_id = '00000000-0000-0000-0000-0000000000a1';
  if v_a_pending_count is distinct from 6 then
    raise exception 'TEST FAILED: list_unpurged_disabled_storage() should surface all 6 pending rows for business A, got %', v_a_pending_count;
  end if;

  select count(*) into v_b_pending_count
    from list_unpurged_disabled_storage()
    where business_id = '00000000-0000-0000-0000-0000000000a2';
  if v_b_pending_count is distinct from 0 then
    raise exception 'TEST FAILED: list_unpurged_disabled_storage() should not surface business B (still fully enabled), got % rows', v_b_pending_count;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 1d (20260805182000): every dry run so far (Test 1, 1b, 1c all
-- called purge_disabled_storage_for_business with dry_run=true) must
-- never have written to pending_recording_deletions — a preview must
-- stay a preview.
-- ---------------------------------------------------------------------
do $$
declare
  v_pending_count integer;
begin
  select count(*) into v_pending_count from pending_recording_deletions;
  if v_pending_count is distinct from 0 then
    raise exception 'TEST FAILED: no dry run should ever write to pending_recording_deletions, got % row(s) before any real purge ran', v_pending_count;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 2: a real (non-dry-run) purge redacts exactly the disabled
-- columns in BOTH calls and webhook_events, only for the targeted
-- business — cross-tenant isolation across both tables.
-- ---------------------------------------------------------------------
do $$
declare
  v_a_transcript text;
  v_a_recording text;
  v_a_summary text;
  v_b_transcript text;
  v_a_payload jsonb;
  v_b_payload jsonb;
begin
  perform * from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a1', false);

  select transcript, recording_url, summary into v_a_transcript, v_a_recording, v_a_summary
    from calls where call_id = '00000000-0000-0000-0000-0000000000c1';
  if v_a_transcript is not null or v_a_recording is not null or v_a_summary is not null then
    raise exception 'TEST FAILED: business A call should have all three columns nulled, got transcript=%, recording_url=%, summary=%',
      v_a_transcript, v_a_recording, v_a_summary;
  end if;

  select transcript into v_b_transcript from calls where call_id = '00000000-0000-0000-0000-0000000000c2';
  if v_b_transcript is distinct from 'call B transcript' then
    raise exception 'TEST FAILED (cross-tenant isolation): purging business A must not touch business B calls — transcript changed to %', v_b_transcript;
  end if;

  select raw_payload into v_a_payload from webhook_events where webhook_event_id = '00000000-0000-0000-0000-0000000000w1';
  if v_a_payload #> '{data,transcript}' is not null
    or v_a_payload #> '{data,analysis,transcript_summary}' is not null
    or v_a_payload #> '{full_audio}' is not null
  then
    raise exception 'TEST FAILED: business A webhook_events.raw_payload should have all three paths stripped, got %', v_a_payload;
  end if;

  select raw_payload into v_b_payload from webhook_events where webhook_event_id = '00000000-0000-0000-0000-0000000000w2';
  if v_b_payload #> '{data,transcript}' is null then
    raise exception 'TEST FAILED (cross-tenant isolation): purging business A must not touch business B webhook_events — transcript path was removed';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 2b (20260805178000): after the real purge, business A no longer
-- appears in list_unpurged_disabled_storage() at all — confirming the
-- fleet-wide view reflects post-purge state, not a stale snapshot.
-- ---------------------------------------------------------------------
do $$
declare
  v_a_pending_count integer;
begin
  select count(*) into v_a_pending_count
    from list_unpurged_disabled_storage()
    where business_id = '00000000-0000-0000-0000-0000000000a1';
  if v_a_pending_count is distinct from 0 then
    raise exception 'TEST FAILED: business A should have nothing pending in list_unpurged_disabled_storage() after the real purge, got % rows', v_a_pending_count;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 2c (20260805181000/20260805182000): the real purge enqueued the
-- actual recording_url into pending_recording_deletions BEFORE nulling
-- it — this is what scripts/drain-recording-deletions.ts later drains to
-- perform real Storage deletion. Exactly one row, for business A, with
-- the real path and reason='storage_preference_redaction'; business B
-- (never purged) has none.
-- ---------------------------------------------------------------------
do $$
declare
  v_a_pending_deletion_count integer;
  v_a_pending_path text;
  v_a_pending_reason text;
  v_b_pending_deletion_count integer;
begin
  select count(*) into v_a_pending_deletion_count
    from pending_recording_deletions
    where business_id = '00000000-0000-0000-0000-0000000000a1';
  if v_a_pending_deletion_count is distinct from 1 then
    raise exception 'TEST FAILED: expected exactly 1 pending_recording_deletions row for business A, got %', v_a_pending_deletion_count;
  end if;

  select storage_object_path, reason into v_a_pending_path, v_a_pending_reason
    from pending_recording_deletions
    where business_id = '00000000-0000-0000-0000-0000000000a1';
  if v_a_pending_path is distinct from 'https://example.com/a.mp3' then
    raise exception 'TEST FAILED: pending_recording_deletions.storage_object_path should be the real pre-purge recording_url, got %', v_a_pending_path;
  end if;
  if v_a_pending_reason is distinct from 'storage_preference_redaction' then
    raise exception 'TEST FAILED: pending_recording_deletions.reason should be storage_preference_redaction, got %', v_a_pending_reason;
  end if;

  select count(*) into v_b_pending_deletion_count
    from pending_recording_deletions
    where business_id = '00000000-0000-0000-0000-0000000000a2';
  if v_b_pending_deletion_count is distinct from 0 then
    raise exception 'TEST FAILED (cross-tenant isolation): business B was never purged, should have 0 pending_recording_deletions rows, got %', v_b_pending_deletion_count;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 3: the real purge wrote exactly the expected audit log rows — 3
-- for calls (transcript/recording_url/summary) + 3 for webhook_events
-- (the same three, prefixed with raw_payload.*).
-- ---------------------------------------------------------------------
do $$
declare
  v_audit_count integer;
begin
  select count(*) into v_audit_count
    from data_purge_audit_log
    where business_id = '00000000-0000-0000-0000-0000000000a1'
      and purge_type = 'storage_preference_redaction';

  if v_audit_count is distinct from 6 then
    raise exception 'TEST FAILED: expected exactly 6 audit rows (3 calls columns + 3 webhook_events paths), got %', v_audit_count;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 4: purging a business whose settings are still all-enabled (no
-- disabled column) reports and mutates nothing.
-- ---------------------------------------------------------------------
do $$
declare
  v_row_count integer;
begin
  select count(*) into v_row_count from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a2', false);
  if v_row_count is distinct from 0 then
    raise exception 'TEST FAILED: a business with everything still enabled should have nothing to purge, got % rows reported', v_row_count;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 5: purging a nonexistent business_id raises, not silently no-ops.
-- ---------------------------------------------------------------------
do $$
begin
  perform * from purge_disabled_storage_for_business('00000000-0000-0000-0000-000000000999', false);
  raise exception 'TEST FAILED: purging a nonexistent business_id should have raised an exception';
exception
  when others then
    if sqlerrm not like '%does not exist%' then
      raise exception 'TEST FAILED: expected a "does not exist" error, got: %', sqlerrm;
    end if;
    -- expected — swallow and continue.
end;
$$;

rollback;
