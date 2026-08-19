-- Test: purge_disabled_storage_for_business directly targets structured
-- conversation-derived results (20260818100000).
--
-- Verifies, against a REAL database, that a historical webhook payload
-- holding data_collection_results/evaluation_criteria_results but NO
-- transcript or summary (the row shape the pre-20260818100000 purge
-- silently skipped and under-counted):
--   1. is counted by the dry run,
--   2. is stripped by the real run,
--   3. produces a data_purge_audit_log row.
--
-- Self-rolling-back: the block always ends in RAISE EXCEPTION, so
-- nothing it writes persists — safe to run against the live project.
-- The insert-time redaction trigger is disabled inside the transaction
-- to fabricate the "historical unredacted row" precondition (rows
-- written before a redaction rule existed); it is re-enabled before the
-- assertions and rolled back with everything else regardless.
--
-- Run via psql or the Supabase MCP execute_sql as a superuser/owner
-- role. Expected output: an exception whose message reads
-- PURGE_STRUCTURED_RESULTS_TEST: dry_run_count=<N>=1 stripped=t audit_rows=>=1
-- (dry_run_count >= 1: on a database holding OTHER historical
-- unredacted rows, the count includes them — first executed live
-- 2026-08-18, where it found and led to purging 20 real pre-redaction
-- rows.)

do $$
declare
  v_biz uuid;
  v_dry integer;
  v_stripped boolean;
  v_audit integer;
begin
  select business_id into v_biz from public.businesses limit 1;
  if v_biz is null then
    raise exception 'no businesses row exists to test against';
  end if;

  alter table public.webhook_events disable trigger webhook_events_redact_disabled_content;
  insert into public.webhook_events (business_id, event_type, elevenlabs_conversation_id, raw_payload)
  values (
    v_biz, 'post_call_transcription', 'purge-structured-test-1',
    jsonb_build_object('type', 'post_call_transcription', 'data', jsonb_build_object(
      'analysis', jsonb_build_object(
        'data_collection_results', jsonb_build_object('caller_name', 'Test Person', 'buyer_phone_number', '555-000-1111'),
        'evaluation_criteria_results', jsonb_build_object('crit', jsonb_build_object('rationale', 'caller said 123 Main St'))
      )
    ))
  );
  alter table public.webhook_events enable trigger webhook_events_redact_disabled_content;

  -- 1. Dry run must COUNT the structured-results-only row.
  select coalesce(sum(rows_affected), 0) into v_dry
    from public.purge_disabled_storage_for_business(v_biz, true)
    where purged_column_name like '%data_collection_results%';

  -- 2. Real run must strip both paths.
  perform public.purge_disabled_storage_for_business(v_biz, false);
  select (raw_payload #> '{data,analysis,data_collection_results}') is null
     and (raw_payload #> '{data,analysis,evaluation_criteria_results}') is null
    into v_stripped
    from public.webhook_events
    where elevenlabs_conversation_id = 'purge-structured-test-1';

  -- 3. The audit log must record it.
  select count(*) into v_audit from public.data_purge_audit_log
    where business_id = v_biz and table_name like '%data_collection_results%';

  raise exception 'PURGE_STRUCTURED_RESULTS_TEST: dry_run_count=% stripped=% audit_rows=%',
    v_dry, v_stripped, v_audit;
end $$;
