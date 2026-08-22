-- Test: record_post_call_result treats a JSON null transcript as SQL NULL
-- (20260822100000).
--
-- Regression test for the first-real-call failure (2026-08-22): the
-- TypeScript caller always includes the `transcript` key in p_call,
-- setting it to JSON null when store_transcripts is disabled. The
-- pre-fix expression checked only key presence, wrote jsonb 'null'
-- (which is NOT SQL NULL) into calls.transcript, and
-- calls_storage_preference_check rejected the whole insert for any
-- store_transcripts=false business — every real call failed processing.
--
-- Verifies, against a REAL database:
--   1. the RPC succeeds for a store_transcripts=false business when
--      p_call carries {"transcript": null},
--   2. the written calls.transcript is SQL NULL.
--
-- Self-rolling-back: the block always ends in RAISE EXCEPTION, so
-- nothing it writes persists — safe to run against the live project.
-- store_transcripts is forced false inside the transaction so the test
-- is meaningful regardless of the business's current setting.
--
-- Run via psql or the Supabase MCP execute_sql. Expected output: an
-- exception whose message reads
-- TRANSCRIPT_JSON_NULL_TEST: rpc_ok=t transcript_is_null=t
do $$
declare
  v_biz uuid;
  v_phone text;
  v_call uuid;
  v_transcript_is_null boolean;
begin
  select business_id, phone_number into v_biz, v_phone
    from public.businesses limit 1;
  if v_biz is null then
    raise exception 'no businesses row exists to test against';
  end if;

  -- Force the precondition that triggered the original failure.
  update public.businesses set store_transcripts = false
    where business_id = v_biz;

  select r.call_id into v_call
    from public.record_post_call_result(
      v_biz,
      'test-transcript-json-null-001',
      jsonb_build_object(
        'elevenlabs_call_sid', null,
        'recording_url', null,
        'start_time', now()::text,
        'end_time', (now() + interval '10 seconds')::text,
        'duration_seconds', 10,
        'caller_phone', null,
        'called_phone', v_phone,
        'caller_category', 'unclear',
        'confidence', null,
        'call_outcome', 'message_taken',
        'review_status', 'unreviewed',
        'transcript', null,
        'summary', null
      ),
      null, null, '[]'::jsonb
    ) r;

  if v_call is null then
    raise exception 'TRANSCRIPT_JSON_NULL_TEST: rpc returned no call_id';
  end if;

  select c.transcript is null into v_transcript_is_null
    from public.calls c where c.call_id = v_call;

  -- Always raise: assertions in the message, writes rolled back.
  raise exception 'TRANSCRIPT_JSON_NULL_TEST: rpc_ok=t transcript_is_null=%',
    v_transcript_is_null;
end $$;
