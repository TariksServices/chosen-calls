-- Checkmate AI Receptionist — actually isolate quarantined post_call_audio
-- content, and make correlation retryable on redelivery
--
-- Finding 1: 20260805196000 quarantined post_call_audio by
-- processing_status alone (`awaiting_correlation`) while still writing
-- the FULL webhook payload — including the actual base64 call audio
-- (ARCHITECTURE.md §5a's `full_audio`) — into raw_payload at
-- record_webhook_event's initial INSERT, before
-- correlate_or_quarantine_post_call_audio ever runs. The audio was
-- therefore fully, durably stored from the first moment regardless of
-- whether it ever correlates with an approved transcription, and nothing
-- ever deleted it even after aging out to `rejected` — the quarantine was
-- a status label, not a real content barrier.
--
-- Fix: for post_call_audio only, the audio-bearing fragment of the
-- payload is split out of raw_payload at insert time into a separate
-- nullable column, quarantined_audio_payload, which:
--   - is populated (only for post_call_audio) alongside raw_payload
--     (which now holds everything EXCEPT the audio) at
--     record_webhook_event's insert;
--   - gets merged back into raw_payload (at {data,full_audio}) and
--     cleared ONLY once a match is found — either immediately
--     (correlate_or_quarantine_post_call_audio) or later
--     (retry_correlate_post_call_audio below);
--   - gets actually cleared (set to null — Postgres reclaims the
--     underlying TOAST storage once vacuumed, a real deletion of the
--     audio bytes, not a status change) when a row ages out to `rejected`
--     via reject_stale_awaiting_correlation_webhook_events.
--
-- webhook_events_quarantined_audio_lifecycle makes this a database-level
-- guarantee, not just an app-layer convention: quarantined_audio_payload
-- may only be non-null while processing_status is `received` (the brief
-- in-flight window between record_webhook_event's insert and
-- correlate_or_quarantine_post_call_audio's own finalization, two
-- separate round-trips within the same request) or `awaiting_correlation`
-- — never `processed`, `failed`, or `rejected`. A row that reaches any of
-- those three states is guaranteed to no longer be holding quarantined
-- audio content.
--
-- BEST-EFFORT FIELD PATH, same caveat as 20260805172000's redaction
-- trigger: no real ElevenLabs post_call_audio payload has ever been
-- captured in this project. ARCHITECTURE.md §5a's own prose for this
-- event type doesn't explicitly show a `data.` wrapper the way it does
-- for post_call_transcription, but src/routes/webhooks.ts's
-- parseWebhookPayload already requires `data.agent_id`/
-- `data.conversation_id` for ALL THREE event types uniformly (live-tested
-- extensively this session) — for internal consistency this migration
-- treats `full_audio` as living at `data.full_audio`, the same envelope.
-- NOTE, surfaced rather than silently worked around: this is a DIFFERENT
-- assumption than 20260805172000's redact_disabled_webhook_content
-- trigger, which strips a TOP-LEVEL `{full_audio}` path instead of
-- `{data,full_audio}` — those two migrations disagree with each other on
-- this field's actual location, and at most one is right. Not fixed
-- here: 20260805172000 is a separate, already-flagged, explicitly
-- deferred limitation; this round's scope was the quarantine mechanism,
-- not that trigger. Whoever eventually captures a real payload to resolve
-- the "best-effort" caveat should reconcile both migrations against it at
-- once.
--
-- Finding 2: a transient failure in either correlation direction was a
-- dead end. Redelivery of a `processed` post_call_transcription hits the
-- generic "already processed, duplicate, skip" short-circuit in
-- src/routes/webhooks.ts BEFORE ever reaching the promotion attempt — so
-- if promote_correlated_post_call_audio (20260805196000) failed once,
-- nothing ever retried it, even on a genuine redelivery. Symmetrically, a
-- redelivered post_call_audio event still sitting `awaiting_correlation`
-- (not reclaimable — see 20260805196000's comment on why) hits the same
-- short-circuit without ever re-attempting correlation, even if a
-- matching transcription has since been approved. retry_correlate_post_
-- call_audio below replaces promote_correlated_post_call_audio: it
-- performs its own existence check (rather than trusting the caller to
-- have already done so), making it safe to call from BOTH directions —
-- src/routes/webhooks.ts now calls it from both event types' duplicate
-- branches, not just from the fresh-arrival path.

alter table public.webhook_events
  add column quarantined_audio_payload jsonb;

alter table public.webhook_events
  add constraint webhook_events_quarantined_audio_lifecycle
    check (quarantined_audio_payload is null or processing_status in ('received', 'awaiting_correlation'));

-- Unchanged contract for every event type except the new, optional,
-- post_call_audio-only p_quarantined_audio_payload parameter (default
-- null — every other event type simply never supplies it). Reclaim path
-- now also resets this column from `excluded`, exactly like every other
-- payload-bearing column, so a genuine redelivery of a previously-
-- `failed`/stale-`received`/`rejected` post_call_audio event correctly
-- re-attaches its (re-supplied) audio content rather than leaving a
-- stale value in place.
create or replace function public.record_webhook_event(
  p_business_id uuid,
  p_event_type text,
  p_conversation_id text,
  p_raw_payload jsonb,
  p_claimant uuid,
  p_received_lease_seconds integer default 300,
  p_quarantined_audio_payload jsonb default null
) returns setof public.webhook_events
language plpgsql
as $$
begin
  if p_claimant is null then
    raise exception 'record_webhook_event: p_claimant is required';
  end if;
  if p_received_lease_seconds < 1 or p_received_lease_seconds > 3600 then
    raise exception 'record_webhook_event: p_received_lease_seconds must be between 1 and 3600';
  end if;

  return query
    insert into public.webhook_events
      (business_id, event_type, elevenlabs_conversation_id, raw_payload,
       processing_status, processing_claimed_at, processing_claimed_by,
       quarantined_audio_payload)
    values
      (p_business_id, p_event_type, p_conversation_id, p_raw_payload,
       'received', now(), p_claimant, p_quarantined_audio_payload)
    on conflict (elevenlabs_conversation_id, event_type)
    do update set
      raw_payload = excluded.raw_payload,
      business_id = excluded.business_id,
      processing_status = 'received',
      received_at = now(),
      processed_at = null,
      processing_claimed_at = now(),
      processing_claimed_by = p_claimant,
      quarantined_audio_payload = excluded.quarantined_audio_payload
    where public.webhook_events.processing_status in ('failed', 'rejected')
       or (
         public.webhook_events.processing_status = 'received'
         and (
           public.webhook_events.processing_claimed_at is null
           or public.webhook_events.processing_claimed_at
                < now() - make_interval(secs => p_received_lease_seconds)
         )
       )
    returning public.webhook_events.*;
end;
$$;

-- Same first-arrival, claim-fenced contract as before, but the "match
-- found" branch now merges quarantined_audio_payload's content back into
-- raw_payload (at {data,full_audio}) and clears the quarantine column —
-- the row's audio only ever exists in raw_payload once it's genuinely
-- authenticated.
create or replace function public.correlate_or_quarantine_post_call_audio(
  p_webhook_event_id uuid,
  p_claimant uuid
) returns setof public.webhook_events
language plpgsql
as $$
declare
  v_business_id uuid;
  v_conversation_id text;
  v_has_approved_transcription boolean;
begin
  select business_id, elevenlabs_conversation_id
    into v_business_id, v_conversation_id
    from public.webhook_events
    where webhook_event_id = p_webhook_event_id
      and processing_claimed_by = p_claimant
    for update;

  if not found then
    return;
  end if;

  select exists (
    select 1 from public.webhook_events
    where business_id = v_business_id
      and elevenlabs_conversation_id = v_conversation_id
      and event_type = 'post_call_transcription'
      and processing_status = 'processed'
  ) into v_has_approved_transcription;

  if v_has_approved_transcription then
    return query
      update public.webhook_events
      set processing_status = 'processed',
          processed_at = now(),
          processing_claimed_at = null,
          processing_claimed_by = null,
          quarantined_audio_payload = null,
          raw_payload = case
            when quarantined_audio_payload is not null
              then jsonb_set(raw_payload, '{data,full_audio}', quarantined_audio_payload -> 'full_audio')
            else raw_payload
          end
      where webhook_event_id = p_webhook_event_id
      returning public.webhook_events.*;
  else
    return query
      update public.webhook_events
      set processing_status = 'awaiting_correlation',
          processing_claimed_at = null,
          processing_claimed_by = null
      where webhook_event_id = p_webhook_event_id
      returning public.webhook_events.*;
  end if;
end;
$$;

-- Replaces promote_correlated_post_call_audio entirely — that function
-- blindly promoted any awaiting_correlation audio row for a given
-- conversation, trusting the caller to have already confirmed an approved
-- transcription exists. This version performs that check itself, which is
-- what makes it safe to call from BOTH directions (Finding 2): the
-- reciprocal sweep from a just-processed (or duplicate-redelivered)
-- post_call_transcription, AND a retry attempt from a redelivered
-- post_call_audio event still sitting `awaiting_correlation`. No claimant
-- fencing: unlike correlate_or_quarantine_post_call_audio (which owns a
-- specific claim on first arrival), a row already sitting
-- `awaiting_correlation` has no active claim to fence against (cleared
-- the moment it entered that state) — the UPDATE below is naturally
-- idempotent and safe to call redundantly from any context that knows
-- the conversation.
create function public.retry_correlate_post_call_audio(
  p_business_id uuid,
  p_conversation_id text
) returns setof public.webhook_events
language plpgsql
as $$
declare
  v_has_approved_transcription boolean;
begin
  select exists (
    select 1 from public.webhook_events
    where business_id = p_business_id
      and elevenlabs_conversation_id = p_conversation_id
      and event_type = 'post_call_transcription'
      and processing_status = 'processed'
  ) into v_has_approved_transcription;

  if not v_has_approved_transcription then
    return;
  end if;

  return query
    update public.webhook_events
    set processing_status = 'processed',
        processed_at = now(),
        quarantined_audio_payload = null,
        raw_payload = case
          when quarantined_audio_payload is not null
            then jsonb_set(raw_payload, '{data,full_audio}', quarantined_audio_payload -> 'full_audio')
          else raw_payload
        end
    where business_id = p_business_id
      and elevenlabs_conversation_id = p_conversation_id
      and event_type = 'post_call_audio'
      and processing_status = 'awaiting_correlation'
    returning public.webhook_events.*;
end;
$$;

drop function public.promote_correlated_post_call_audio(uuid, text);

-- Now also actually deletes the quarantined audio content (sets the
-- column to null — Postgres reclaims the underlying TOAST storage once
-- vacuumed) as part of the SAME update that marks the row `rejected`, not
-- a separate step someone could forget. raw_payload (which never held the
-- audio for post_call_audio in the first place — see above) remains as
-- the permanent audit trail of what was received and rejected, and why.
create or replace function public.reject_stale_awaiting_correlation_webhook_events(
  p_max_age_seconds integer default 3600
) returns setof public.webhook_events
language plpgsql
as $$
begin
  if p_max_age_seconds < 1 then
    raise exception 'reject_stale_awaiting_correlation_webhook_events: p_max_age_seconds must be positive';
  end if;

  return query
    update public.webhook_events
    set processing_status = 'rejected',
        quarantined_audio_payload = null
    where processing_status = 'awaiting_correlation'
      and received_at < now() - make_interval(secs => p_max_age_seconds)
    returning public.webhook_events.*;
end;
$$;

revoke all on function public.retry_correlate_post_call_audio(uuid, text) from public;
grant execute on function public.retry_correlate_post_call_audio(uuid, text) to service_role;
