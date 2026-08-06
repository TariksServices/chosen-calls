-- Checkmate AI Receptionist — atomic insert-or-reclaim for inbound
-- ElevenLabs webhook events
--
-- webhook_events' UNIQUE(elevenlabs_conversation_id, event_type)
-- constraint (20260805000000) is the dedupe key ARCHITECTURE.md §5a
-- specifies, but that same migration's own "Phase 7 note" comment already
-- warns against the naive interpretation: hitting the constraint on a
-- retried delivery does NOT always mean "already processed, skip." The
-- existing row could be `processed` (genuinely done — skip is correct),
-- but could also be `received` (a prior attempt logged the event and then
-- crashed before finishing) or `failed` (a prior attempt tried and
-- failed). Treating either of those last two as "already handled" would
-- permanently lose exactly the events this dedupe mechanism exists to
-- protect — ElevenLabs' retry becomes the ONLY remaining chance to
-- recover them, and a naive ON CONFLICT DO NOTHING throws that chance
-- away.
--
-- This has to be one atomic statement, not a SELECT-then-INSERT-or-UPDATE
-- from application code: two concurrent deliveries of the same retried
-- event (plausible — ElevenLabs' exact retry guarantee isn't documented,
-- see §5a) would otherwise race between the check and the act, the same
-- class of bug this project has repeatedly fixed elsewhere with `FOR
-- SHARE`/`FOR UPDATE` locking. `INSERT ... ON CONFLICT ... DO UPDATE ...
-- WHERE ... RETURNING` is Postgres's own atomic version of exactly this
-- "insert, or conditionally reclaim" pattern — the WHERE clause on the
-- DO UPDATE is the key part: it only fires the update (and only then
-- returns a row) when the existing row's processing_status is `received`
-- or `failed`. If it's `processed`, the WHERE clause doesn't match, the
-- UPDATE is skipped, and RETURNING yields zero rows — the caller can tell
-- "already done" from "just claimed it to (re)process" purely from
-- whether a row came back, with no separate read needed.
--
-- business_id is intentionally re-set on every reclaim (`excluded.
-- business_id`), not left untouched — in the normal case this is a
-- no-op (the same agent_id resolves to the same business_id every time),
-- but if it ever legitimately differed, webhook_events_business_id_
-- immutable (20260805100000) is a BEFORE UPDATE trigger that fires
-- immediately and rejects the whole statement outright, which is the
-- correct, safe outcome for a business_id genuinely trying to change
-- underneath an existing event row — not something this function
-- silently allows or silently ignores.
--
-- SECURITY INVOKER (the default) — only ever called by the webhook
-- handler using the service_role client, which already bypasses RLS; no
-- privilege escalation is needed.

create function public.record_webhook_event(
  p_business_id uuid,
  p_event_type text,
  p_conversation_id text,
  p_raw_payload jsonb
) returns setof public.webhook_events
language sql
as $$
  insert into public.webhook_events
    (business_id, event_type, elevenlabs_conversation_id, raw_payload, processing_status)
  values
    (p_business_id, p_event_type, p_conversation_id, p_raw_payload, 'received')
  on conflict (elevenlabs_conversation_id, event_type)
  do update set
    raw_payload = excluded.raw_payload,
    business_id = excluded.business_id,
    processing_status = 'received',
    received_at = now(),
    processed_at = null
  where public.webhook_events.processing_status in ('received', 'failed')
  returning public.webhook_events.*;
$$;

revoke all on function public.record_webhook_event(uuid, text, text, jsonb) from public;
grant execute on function public.record_webhook_event(uuid, text, text, jsonb) to service_role;
