-- Checkmate AI Receptionist — quarantine post_call_audio pending
-- transcription correlation
--
-- ARCHITECTURE.md §5a documents version_id/environment only on
-- post_call_transcription payloads — post_call_audio and
-- call_initiation_failure carry neither field, so src/routes/webhooks.ts
-- has never been able to check either event type against
-- businesses.approved_agent_version_id/approved_agent_environment the way
-- it checks post_call_transcription. That was an accepted, correctly
-- scoped gap for call_initiation_failure (failure_reason + SIP metadata —
-- no caller audio, transcript, or PII; ARCHITECTURE.md §5a), but not for
-- post_call_audio, which carries the actual recorded call audio: accepting
-- it on signature + recognized agent_id alone means audio from a stale or
-- never-approved agent deployment could be silently accepted and stored,
-- with nothing in this schema ever having verified it belongs to a
-- version/environment this project actually reviewed.
--
-- Fix: post_call_audio is no longer authenticated on its own. It is
-- quarantined (`awaiting_correlation`) until it can be matched, by
-- (business_id, elevenlabs_conversation_id), to an ALREADY-`processed`
-- post_call_transcription row for the same conversation — which only
-- reaches `processed` after passing the version/environment check
-- (20260805194000). Correlating with that verified sibling event is what
-- actually authenticates the audio: it proves the audio came from the
-- same conversation as a call this project has independently confirmed
-- came from an approved agent deployment. If no such transcription
-- arrives within a bounded window, the audio ages out to `rejected`
-- rather than sitting `awaiting_correlation` forever or silently
-- defaulting to accepted.
--
-- call_initiation_failure deliberately does NOT go through this — a call
-- that failed to initiate never produces a transcript, so it could never
-- correlate with one; quarantining it here would just mean every
-- call_initiation_failure event unconditionally ages out and gets
-- rejected, which authenticates nothing and only destroys the operational
-- visibility this event type exists to provide. It keeps today's
-- signature + recognized agent_id authentication, unchanged.

alter table public.webhook_events
  drop constraint webhook_events_processing_status_check;

alter table public.webhook_events
  add constraint webhook_events_processing_status_check
    check (processing_status in ('received', 'processed', 'failed', 'awaiting_correlation', 'rejected'));

-- Replaces the three status-specific constraints below with one rule that
-- covers every status (present and future) instead of needing a new
-- constraint added by hand each time a status is added — processed_at
-- means exactly one thing: "this row reached `processed`."
alter table public.webhook_events
  drop constraint webhook_events_processed_requires_processed_at,
  drop constraint webhook_events_received_requires_no_processed_at,
  drop constraint webhook_events_failed_requires_no_processed_at;

alter table public.webhook_events
  add constraint webhook_events_processed_at_matches_status
    check ((processing_status = 'processed') = (processed_at is not null));

-- Reclaimable states, expanded: `rejected` is a terminal-but-retryable
-- verdict (same spirit as `failed`) — a genuine later redelivery of a
-- previously-rejected post_call_audio event should get a fresh
-- correlation window, not be permanently locked out by one earlier
-- delivery aging out. `awaiting_correlation` is deliberately NOT
-- reclaimable here: it is a stable waiting state that only two things may
-- resolve — correlation (promote_correlated_post_call_audio below) or
-- expiry (reject_stale_awaiting_correlation_webhook_events below).
-- Letting a plain redelivery reclaim it would reset received_at (see the
-- `do update set` below) and therefore silently restart its age-out
-- clock — a webhook provider that retries deliveries on any cadence could
-- then keep a never-approved event perpetually quarantined instead of
-- ever actually aging out.
create or replace function public.record_webhook_event(
  p_business_id uuid,
  p_event_type text,
  p_conversation_id text,
  p_raw_payload jsonb,
  p_claimant uuid,
  p_received_lease_seconds integer default 300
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
       processing_status, processing_claimed_at, processing_claimed_by)
    values
      (p_business_id, p_event_type, p_conversation_id, p_raw_payload,
       'received', now(), p_claimant)
    on conflict (elevenlabs_conversation_id, event_type)
    do update set
      raw_payload = excluded.raw_payload,
      business_id = excluded.business_id,
      processing_status = 'received',
      received_at = now(),
      processed_at = null,
      processing_claimed_at = now(),
      processing_claimed_by = p_claimant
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

-- Called once, immediately after record_webhook_event, ONLY for
-- post_call_audio. Fenced on p_claimant exactly like the mark-processed
-- step src/routes/webhooks.ts already performs for other event types
-- (`for update` below is the equivalent guarantee inside a single
-- function call instead of a separate SELECT-then-UPDATE from the app):
-- if this claim was already lost to a reclaim by the time this runs, the
-- row's processing_claimed_by no longer matches p_claimant, `for update`
-- + the WHERE clause find no row, and this returns no rows — the caller
-- must treat an empty result the same as a failed mark-processed update
-- (do not report success).
create function public.correlate_or_quarantine_post_call_audio(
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
          processing_claimed_by = null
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

-- Called once, immediately after a post_call_transcription event is
-- successfully marked `processed` (i.e. after it has passed the
-- version/environment check) — the reciprocal direction of correlation,
-- for whichever order the two webhook deliveries actually arrive in. No
-- claimant fencing needed: this only ever moves a row from
-- `awaiting_correlation` to `processed`, a transition safe to attempt
-- redundantly (a second call finds zero matching rows and is a no-op).
create function public.promote_correlated_post_call_audio(
  p_business_id uuid,
  p_conversation_id text
) returns setof public.webhook_events
language plpgsql
as $$
begin
  return query
    update public.webhook_events
    set processing_status = 'processed',
        processed_at = now()
    where business_id = p_business_id
      and elevenlabs_conversation_id = p_conversation_id
      and event_type = 'post_call_audio'
      and processing_status = 'awaiting_correlation'
    returning public.webhook_events.*;
end;
$$;

-- Ages out anything left `awaiting_correlation` past the window — the
-- explicit "no matching approved transcription ever arrived" verdict.
-- Not invoked from src/routes/webhooks.ts or anywhere else in this
-- codebase yet: like scripts/drain-recording-deletions.ts
-- (recording_deletion_queue_health, claim_pending_recording_deletions),
-- this project has no scheduled-worker infrastructure — hosting is still
-- TBD (CLAUDE.md's "Decisions Already Made") — so recurring invocation is
-- a deferred hosting decision, not something to build silently here. The
-- logic gap this migration exists to close (post_call_audio must never be
-- treated as accepted without correlation) is fully closed regardless:
-- an unmatched row simply never leaves `awaiting_correlation` until this
-- function is actually run, and nothing anywhere treats
-- `awaiting_correlation` as equivalent to `processed`.
create function public.reject_stale_awaiting_correlation_webhook_events(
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
    set processing_status = 'rejected'
    where processing_status = 'awaiting_correlation'
      and received_at < now() - make_interval(secs => p_max_age_seconds)
    returning public.webhook_events.*;
end;
$$;

-- Same reasoning as every other directly-called (non-trigger) function in
-- this project: default PUBLIC execute would let anon/authenticated
-- invoke these over RPC directly. Restricted to service_role, which is
-- the only role src/routes/webhooks.ts and any future reconciliation
-- worker ever runs as.
revoke all on function public.correlate_or_quarantine_post_call_audio(uuid, uuid) from public;
grant execute on function public.correlate_or_quarantine_post_call_audio(uuid, uuid) to service_role;

revoke all on function public.promote_correlated_post_call_audio(uuid, text) from public;
grant execute on function public.promote_correlated_post_call_audio(uuid, text) to service_role;

revoke all on function public.reject_stale_awaiting_correlation_webhook_events(integer) from public;
grant execute on function public.reject_stale_awaiting_correlation_webhook_events(integer) to service_role;
