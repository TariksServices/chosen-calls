-- Invariant tests for redact_disabled_webhook_content()
-- (supabase/migrations/20260805172000_webhook_payload_redaction.sql)
--
-- Everything below runs inside one transaction and is rolled back
-- unconditionally at the end — see supabase/tests/README.md.

begin;

-- Business with every storage flag disabled (the table default) and one
-- with every flag enabled, so both directions are checked, not just "it
-- redacts something."
insert into businesses (business_id, name, greeting, notification_recipient_phone, notification_recipient_email)
values
  ('00000000-0000-0000-0000-0000000000b1', 'Redact Test — disabled', 'Hi, this is an automated assistant.', '+15555550100', 'a@example.com');

insert into businesses (
  business_id, name, greeting, notification_recipient_phone, notification_recipient_email,
  calls_recorded, store_recordings, store_transcripts, store_summaries,
  recording_legal_review_confirmed, recording_legal_review_approved_fingerprint
)
values (
  '00000000-0000-0000-0000-0000000000b2', 'Redact Test — enabled', 'Hi, this is an automated assistant.', '+15555550100', 'b@example.com',
  true, true, true, true, true,
  encode(digest(concat_ws('|', 'calls_recorded=true', 'store_recordings=true', 'store_transcripts=true', 'store_summaries=true', 'data_retention_days=90'), 'sha256'), 'hex')
);

-- ---------------------------------------------------------------------
-- Test 1: every disabled-flag path is stripped before the row is ever
-- readable (BEFORE INSERT — the row we read back already reflects it).
-- ---------------------------------------------------------------------
do $$
declare
  v_payload jsonb;
begin
  insert into webhook_events (webhook_event_id, business_id, event_type, elevenlabs_conversation_id, raw_payload)
  values (
    '00000000-0000-0000-0000-0000000000e1',
    '00000000-0000-0000-0000-0000000000b1',
    'post_call_transcription',
    'test-redact-disabled',
    '{"type": "post_call_transcription", "data": {"transcript": ["turn one", "turn two"], "analysis": {"transcript_summary": "a short summary", "call_successful": true}}, "full_audio": "not-actually-base64-audio"}'::jsonb
  );

  select raw_payload into v_payload from webhook_events where webhook_event_id = '00000000-0000-0000-0000-0000000000e1';

  if v_payload #> '{data,transcript}' is not null then
    raise exception 'TEST FAILED: data.transcript should have been stripped, got %', v_payload #> '{data,transcript}';
  end if;
  if v_payload #> '{data,analysis,transcript_summary}' is not null then
    raise exception 'TEST FAILED: data.analysis.transcript_summary should have been stripped, got %', v_payload #> '{data,analysis,transcript_summary}';
  end if;
  if v_payload #> '{full_audio}' is not null then
    raise exception 'TEST FAILED: full_audio should have been stripped, got %', v_payload #> '{full_audio}';
  end if;
  -- A sibling field NOT covered by any storage flag must survive —
  -- redaction should be surgical, not "wipe the whole payload."
  if v_payload #>> '{data,analysis,call_successful}' is distinct from 'true' then
    raise exception 'TEST FAILED: unrelated field data.analysis.call_successful should survive untouched, got %', v_payload #>> '{data,analysis,call_successful}';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 2: with every flag enabled, the same content survives untouched.
-- ---------------------------------------------------------------------
do $$
declare
  v_payload jsonb;
begin
  insert into webhook_events (webhook_event_id, business_id, event_type, elevenlabs_conversation_id, raw_payload)
  values (
    '00000000-0000-0000-0000-0000000000e2',
    '00000000-0000-0000-0000-0000000000b2',
    'post_call_transcription',
    'test-redact-enabled',
    '{"type": "post_call_transcription", "data": {"transcript": ["turn one"], "analysis": {"transcript_summary": "a summary"}}, "full_audio": "some-base64-audio"}'::jsonb
  );

  select raw_payload into v_payload from webhook_events where webhook_event_id = '00000000-0000-0000-0000-0000000000e2';

  if v_payload #> '{data,transcript}' is null then
    raise exception 'TEST FAILED: transcript should survive when store_transcripts is enabled';
  end if;
  if v_payload #>> '{data,analysis,transcript_summary}' is distinct from 'a summary' then
    raise exception 'TEST FAILED: transcript_summary should survive when store_summaries is enabled, got %', v_payload #>> '{data,analysis,transcript_summary}';
  end if;
  if v_payload #>> '{full_audio}' is distinct from 'some-base64-audio' then
    raise exception 'TEST FAILED: full_audio should survive when store_recordings is enabled, got %', v_payload #>> '{full_audio}';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 3: a payload missing an expected path is a safe no-op, not an
-- error — e.g. a call_initiation_failure payload has none of the paths
-- this trigger targets at all.
-- ---------------------------------------------------------------------
do $$
declare
  v_payload jsonb;
begin
  insert into webhook_events (webhook_event_id, business_id, event_type, elevenlabs_conversation_id, raw_payload)
  values (
    '00000000-0000-0000-0000-0000000000e3',
    '00000000-0000-0000-0000-0000000000b1',
    'call_initiation_failure',
    'test-redact-missing-paths',
    '{"agent_id": "agent-123", "conversation_id": "conv-123", "failure_reason": "no answer"}'::jsonb
  );

  select raw_payload into v_payload from webhook_events where webhook_event_id = '00000000-0000-0000-0000-0000000000e3';

  if v_payload #>> '{failure_reason}' is distinct from 'no answer' then
    raise exception 'TEST FAILED: a payload with none of the redacted paths present should pass through unchanged, got %', v_payload;
  end if;
end;
$$;

rollback;
