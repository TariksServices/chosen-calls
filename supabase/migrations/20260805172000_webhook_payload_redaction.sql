-- Checkmate AI Receptionist — webhook_events.raw_payload redaction
--
-- calls_storage_preference_check (20260805130000) only guards the derived
-- columns on `calls` (transcript / recording_url / summary) — it says
-- nothing about webhook_events.raw_payload, which stores the FULL,
-- unprocessed ElevenLabs webhook body (see the initial schema migration's
-- comment on that column) and can contain the same transcript/summary/
-- recording content, and more, regardless of what the business's storage
-- flags say. Flagged explicitly as a known gap in PILOT_CONFIG.md ("Raw
-- webhook payloads bypass storage preferences"). This migration closes it
-- at the database layer, on webhook_events itself — deliberately not
-- relying on calls_storage_preference_check alone, since that trigger
-- only ever sees whatever a future Phase 7 webhook handler chooses to
-- copy out of raw_payload into calls; raw_payload itself would still hold
-- the full original content underneath regardless of what calls ends up
-- with.
--
-- BEST-EFFORT FIELD PATHS — READ BEFORE CHANGING ANYTHING ELSE HERE:
-- The exact JSON shape below is transcribed from ARCHITECTURE.md §5a's
-- documented (not live-confirmed) description of ElevenLabs' webhook
-- payloads — no real payload has ever been received or inspected in this
-- project (Phase 7's webhook handler doesn't exist yet). Specifically:
--   - `post_call_transcription` payloads: top-level `data`, containing a
--     `transcript` field (full turn-by-turn transcript) and an `analysis`
--     object containing `transcript_summary`.
--   - `post_call_audio` payloads: a top-level `full_audio` field
--     (base64-encoded MP3) — there is no separate "recording URL" field
--     anywhere in ElevenLabs' documented shape; `recording_url` on
--     `calls` presumably gets populated by wherever Phase 7 ends up
--     storing that decoded audio, not copied directly from this payload.
-- jsonb path-deletion (`#-`) is a safe no-op when a path doesn't exist, so
-- this degrades gracefully (skips silently) if the real payload shape
-- turns out to differ — but "degrades gracefully" here means "redacts
-- nothing for a field it doesn't recognize," not "definitely safe."
-- MUST be revisited against a real captured payload before this is
-- trusted as a complete redaction, not just a best-effort one.
--
-- Also unresolved by this migration, and worth stating plainly rather
-- than implying it's solved: there is no per-business "don't store caller
-- PII" setting anywhere in this schema (store_transcripts/recordings/
-- summaries cover recording-adjacent content specifically, not e.g. a
-- caller's name or phone number that might appear inside
-- conversation_initiation_client_data or dynamic_variables) — this
-- migration cannot conditionally redact something with no corresponding
-- business setting to condition on. Caller PII inside raw_payload remains
-- an open gap.

create function public.redact_disabled_webhook_content() returns trigger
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

  if not v_store_recordings then
    v_payload := v_payload #- '{full_audio}';
  end if;

  new.raw_payload := v_payload;
  return new;
end;
$$;

-- No explicit GRANT EXECUTE needed — same reasoning as every other
-- trigger function in this project: invoked internally by the executor,
-- not called directly by the writing role. Plain SECURITY INVOKER: only
-- service_role ever writes to webhook_events, and it already bypasses
-- RLS with full table access.
--
-- BEFORE, not AFTER: redaction must happen before the row is ever
-- written to disk — an AFTER trigger would mean the unredacted payload
-- was briefly (or not so briefly, depending on WAL/replication) actually
-- persisted before being cleaned up, which defeats "before persistence."
-- `for share` closes the same check-then-act race described in
-- calls_storage_preference_check's comment: without it, a webhook insert
-- could redact against stale (about-to-change) settings while a
-- concurrent business UPDATE races past it.
create trigger webhook_events_redact_disabled_content
  before insert or update of raw_payload on webhook_events
  for each row
  execute function public.redact_disabled_webhook_content();
