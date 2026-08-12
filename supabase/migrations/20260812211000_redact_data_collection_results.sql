-- Checkmate AI Receptionist — webhook_events.raw_payload: redact
-- data_collection_results when conversation-content storage is disabled
-- (audit finding #9, 2026-08-12 second batch).
--
-- The 20260805172000 redaction only removed data.transcript,
-- data.analysis.transcript_summary, and full_audio — but
-- data.analysis.data_collection_results carries most of the same
-- conversation-derived caller PII in structured form: names, phone
-- numbers, email addresses, property addresses, budgets, timelines,
-- reasons for calling, plus per-field model rationales that quote the
-- conversation. A business with transcript AND summary storage disabled
-- still had all of that sitting in raw_payload until general retention
-- expired — "do not store what was said" was only being honored for the
-- verbatim forms, not the structured one.
--
-- Redaction rule: data_collection_results is removed unless BOTH
-- store_transcripts AND store_summaries are enabled — its values are
-- model-written strings derived from the conversation (summary-class
-- content) and its rationales can quote the transcript verbatim, so it
-- straddles both flags; the strict AND honors whichever is disabled.
--
-- Safe to strip at insert time: every processing path (the webhook route
-- and the reconciliation worker) extracts from the IN-MEMORY payload it
-- was handed, never by re-reading webhook_events.raw_payload — verified
-- against src/routes/webhooks.ts and src/lib/reconciliation.ts before
-- this migration was written. The structured results the business is
-- entitled to keep (caller contact info for the promised callback, lead
-- fields) are persisted in callers/leads/calls by that same processing,
-- under their own rules — raw_payload is audit/debug storage, not the
-- system of record for them.
--
-- New migration replacing the 20260805172000 function — established
-- append-only policy (20260805174000). The trigger itself is unchanged
-- and keeps pointing at this function name.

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

  -- #9: structured conversation-derived PII (names, numbers, addresses,
  -- budgets, rationales quoting the transcript) — kept only when BOTH
  -- content-storage flags are on.
  if not (v_store_transcripts and v_store_summaries) then
    v_payload := v_payload #- '{data,analysis,data_collection_results}';
  end if;

  if not v_store_recordings then
    v_payload := v_payload #- '{full_audio}';
  end if;

  new.raw_payload := v_payload;
  return new;
end;
$$;
