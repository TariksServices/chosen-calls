-- Checkmate AI Receptionist — webhook_events.raw_payload: redact
-- evaluation_criteria_results when conversation-content storage is
-- disabled (2026-08-15, closing the gap Codex's final pass named).
--
-- The 20260812211000 redaction covered data_collection_results but not
-- data.analysis.evaluation_criteria_results — a map of per-criteria
-- results whose rationale strings are model-written text that can quote
-- the conversation verbatim (the documented payload shape
-- src/lib/postCallExtraction.ts extracts from). Same class of
-- conversation-derived content, same rule: removed unless BOTH
-- store_transcripts AND store_summaries are enabled. Same safety
-- argument: every processing path extracts from the in-memory payload,
-- never by re-reading raw_payload.
--
-- New migration replacing the 20260812211000 function — established
-- append-only policy (20260805174000). The trigger itself is unchanged.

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

  -- Structured conversation-derived PII (#9, second batch) AND the
  -- per-criteria evaluation rationales that can quote the transcript
  -- (this migration) — kept only when BOTH content-storage flags are on.
  if not (v_store_transcripts and v_store_summaries) then
    v_payload := v_payload #- '{data,analysis,data_collection_results}';
    v_payload := v_payload #- '{data,analysis,evaluation_criteria_results}';
  end if;

  if not v_store_recordings then
    v_payload := v_payload #- '{full_audio}';
  end if;

  new.raw_payload := v_payload;
  return new;
end;
$$;
