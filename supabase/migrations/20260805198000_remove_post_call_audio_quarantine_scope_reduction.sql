-- Checkmate AI Receptionist — remove the post_call_audio quarantine/
-- correlation machinery: deliberate scope reduction, not a bug fix
--
-- 20260805196000 through 20260805197500 built a quarantine/correlation
-- system to authenticate post_call_audio (it carries no version_id/
-- environment field to check against approved_agent_version_id/
-- approved_agent_environment, unlike post_call_transcription). Every
-- round of hardening on that system (196000's status-only quarantine,
-- 197000's content isolation and retry-on-redelivery fixes) was real
-- progress on ITS OWN premise, but that premise was never actually
-- confirmed: the entire mechanism assumed `full_audio` lives at
-- `data.full_audio` in ElevenLabs' real webhook payload, a guess never
-- checked against an actual delivery, because no ElevenLabs agent has
-- ever been connected to this project (CLAUDE.md: "Voice platform:
-- ElevenLabs Agents" is a decision, but the actual connection/agent
-- provisioning hasn't happened yet). No further trigger or column
-- engineering can fix a design built on an unconfirmed field path — only
-- capturing one real payload can. Removed rather than left half-built,
-- silently guessing at a shape nobody has verified.
--
-- Going forward (src/routes/webhooks.ts): only post_call_transcription is
-- recorded/processed at all — its payload shape IS the one
-- ARCHITECTURE.md §5a actually documents in detail and this project has
-- exercised. post_call_audio and call_initiation_failure are
-- acknowledged (signature verified, business resolved, logged, 200
-- returned) and otherwise dropped: nothing is written to webhook_events
-- for them. See ARCHITECTURE.md §5a and PILOT_CONFIG.md's "Webhook
-- ingestion" section for the full reasoning and what it will take to
-- lift this restriction (a real ElevenLabs connection and a captured
-- payload).

drop function public.retry_correlate_post_call_audio(uuid, text);
drop function public.correlate_or_quarantine_post_call_audio(uuid, uuid);
drop function public.reject_stale_awaiting_correlation_webhook_events(integer);

alter table public.webhook_events
  drop constraint webhook_events_quarantined_audio_lifecycle;

alter table public.webhook_events
  drop column quarantined_audio_payload;

-- Any row still sitting `awaiting_correlation`/`rejected` at this point
-- must be resolved before the narrower CHECK constraint below can
-- validate against existing data — otherwise the ADD CONSTRAINT
-- statement fails outright and aborts this entire migration (a migration
-- file runs as one transaction; a *later*-timestamped migration cannot
-- rescue a statement that already aborted this one, so this cannot be
-- deferred to a follow-up the way 20260805197500 fixed 20260805197000's
-- stray function overload). This project's own live database briefly had
-- rows in both these statuses during this session's testing, cleaned up
-- manually before this migration was first applied — meaning this is not
-- a theoretical hazard, just one this particular database happened to
-- dodge by hand. Since post_call_audio is no longer recorded at all
-- under this design, there is no meaningful status to convert such rows
-- to; delete them. (Edited into this already-applied migration file
-- rather than deferred to a new one, as a deliberate, narrow exception to
-- this project's usual "don't edit applied migrations" practice: doing
-- so has zero effect on this database, which already has zero such rows
-- and will not re-run this file, but is necessary for the file itself to
-- be correct if ever replayed against a database that does have them.)
delete from public.webhook_events where processing_status in ('awaiting_correlation', 'rejected');

-- `awaiting_correlation`/`rejected` (20260805196000) existed only to
-- support the now-removed quarantine mechanism — nothing sets either
-- value anymore. Shrunk back to the three statuses this simplified
-- design actually uses.
alter table public.webhook_events
  drop constraint webhook_events_processing_status_check;

alter table public.webhook_events
  add constraint webhook_events_processing_status_check
    check (processing_status in ('received', 'processed', 'failed'));

-- Reverts to the pre-20260805197000 six-argument signature (no
-- p_quarantined_audio_payload) and to reclaiming only `failed` (not
-- `rejected`, which no longer exists as a possible status). The prior
-- 7-argument version must be dropped explicitly first — CREATE OR
-- REPLACE FUNCTION does not replace a function whose parameter list
-- differs; it creates a second overload instead (the exact mistake
-- 20260805197500 already had to clean up once this session; not
-- repeating it here).
drop function public.record_webhook_event(uuid, text, text, jsonb, uuid, integer, jsonb);

create function public.record_webhook_event(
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
    where public.webhook_events.processing_status = 'failed'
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

revoke all on function public.record_webhook_event(uuid, text, text, jsonb, uuid, integer) from public;
grant execute on function public.record_webhook_event(uuid, text, text, jsonb, uuid, integer) to service_role;
