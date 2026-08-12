-- Checkmate AI Receptionist — record_webhook_event: the retention anchor
-- survives reclaims (audit finding #18).
--
-- The reclaim path reset received_at = now() on every conflict-reclaim
-- of a failed or stale-claimed event, while the retention purge expires
-- webhook_events on received_at age. A permanently-unprocessable event
-- that keeps being redelivered therefore perpetually restarted its own
-- retention clock — its transcript, analysis, and contact data could
-- outlive the tenant's retention policy indefinitely, and failed events
-- are exactly the ones retried most. received_at now records the FIRST
-- receipt only; redeliveries still refresh the payload and the claim,
-- but never the retention anchor. The stale-claim expiry predicate keys
-- on processing_claimed_at (unchanged), so lease semantics are
-- unaffected.
--
-- New migration replacing the 20260805198000 version — established
-- append-only policy (20260805174000).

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
      -- received_at deliberately NOT reset (#18): it is the retention
      -- anchor and must reflect first receipt, not latest redelivery.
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
