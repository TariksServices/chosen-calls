-- Invariant tests for purge_disabled_storage_for_business()
-- (supabase/migrations/20260805171000_storage_preference_purge_workflow.sql)
--
-- Everything below runs inside one transaction and is rolled back
-- unconditionally at the end — see supabase/tests/README.md.

begin;

-- Two businesses, so cross-tenant isolation can be checked directly, not
-- just asserted in prose. Both start with store_transcripts/recordings/
-- summaries at their table default (false).
insert into businesses (business_id, name, greeting, notification_recipient_phone, notification_recipient_email)
values
  ('00000000-0000-0000-0000-0000000000a1', 'Test Business A', 'Hi, this is an automated assistant.', '+15555550100', 'a@example.com'),
  ('00000000-0000-0000-0000-0000000000a2', 'Test Business B', 'Hi, this is an automated assistant.', '+15555550100', 'b@example.com');

-- One call each, inserted with service_role-equivalent privileges (this
-- script is assumed to run as a role that bypasses RLS / has full table
-- access, e.g. the Postgres superuser or service_role — the same
-- assumption every migration in this project already makes about who
-- writes to these tables).
insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category, transcript, recording_url, summary)
values
  ('00000000-0000-0000-0000-0000000000c1', '00000000-0000-0000-0000-0000000000a1', 'test-purge-a', now(), '+15555550100', 'buyer', 'call A transcript', 'https://example.com/a.mp3', 'call A summary'),
  ('00000000-0000-0000-0000-0000000000c2', '00000000-0000-0000-0000-0000000000a2', 'test-purge-b', now(), '+15555550100', 'buyer', 'call B transcript', 'https://example.com/b.mp3', 'call B summary');

-- ---------------------------------------------------------------------
-- Test 1: dry_run = true reports counts but does NOT mutate anything.
-- ---------------------------------------------------------------------
do $$
declare
  v_rows_reported integer;
  v_transcript_after text;
begin
  select rows_affected into v_rows_reported
    from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a1', true)
    where purged_column_name = 'transcript';

  if v_rows_reported is distinct from 1 then
    raise exception 'TEST FAILED: dry run should report 1 affected row for calls.transcript, got %', v_rows_reported;
  end if;

  select transcript into v_transcript_after from calls where call_id = '00000000-0000-0000-0000-0000000000c1';
  if v_transcript_after is distinct from 'call A transcript' then
    raise exception 'TEST FAILED: dry run must not mutate data — transcript changed to %', v_transcript_after;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 2: a real (non-dry-run) purge nulls exactly the disabled columns,
-- and only for the targeted business — cross-tenant isolation.
-- ---------------------------------------------------------------------
do $$
declare
  v_a_transcript text;
  v_a_recording text;
  v_a_summary text;
  v_b_transcript text;
begin
  perform * from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a1', false);

  select transcript, recording_url, summary into v_a_transcript, v_a_recording, v_a_summary
    from calls where call_id = '00000000-0000-0000-0000-0000000000c1';

  if v_a_transcript is not null or v_a_recording is not null or v_a_summary is not null then
    raise exception 'TEST FAILED: business A call should have all three columns nulled (store_transcripts/recordings/summaries all default false), got transcript=%, recording_url=%, summary=%',
      v_a_transcript, v_a_recording, v_a_summary;
  end if;

  select transcript into v_b_transcript from calls where call_id = '00000000-0000-0000-0000-0000000000c2';
  if v_b_transcript is distinct from 'call B transcript' then
    raise exception 'TEST FAILED (cross-tenant isolation): purging business A must not touch business B — transcript changed to %', v_b_transcript;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 3: the real purge wrote exactly the expected audit log rows.
-- ---------------------------------------------------------------------
do $$
declare
  v_audit_count integer;
begin
  select count(*) into v_audit_count
    from data_purge_audit_log
    where business_id = '00000000-0000-0000-0000-0000000000a1'
      and purge_type = 'storage_preference_redaction';

  if v_audit_count is distinct from 3 then
    raise exception 'TEST FAILED: expected exactly 3 audit rows (transcript, recording_url, summary), got %', v_audit_count;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 4: purging a business whose settings are already all-enabled (no
-- disabled column) reports and mutates nothing.
-- ---------------------------------------------------------------------
do $$
declare
  v_row_count integer;
begin
  update businesses
    set calls_recorded = true, store_recordings = true, store_transcripts = true, store_summaries = true,
        recording_legal_review_confirmed = true,
        recording_legal_review_approved_fingerprint = encode(
          digest(concat_ws('|', 'calls_recorded=true', 'store_recordings=true', 'store_transcripts=true', 'store_summaries=true', 'data_retention_days=90'), 'sha256'),
          'hex'
        )
    where business_id = '00000000-0000-0000-0000-0000000000a2';

  select count(*) into v_row_count from purge_disabled_storage_for_business('00000000-0000-0000-0000-0000000000a2', false);
  if v_row_count is distinct from 0 then
    raise exception 'TEST FAILED: a business with everything enabled should have nothing to purge, got % rows reported', v_row_count;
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
