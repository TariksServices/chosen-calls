-- Checkmate AI Receptionist — record_post_call_result: atomic
-- calls/callers/leads/notifications writer for the post-call webhook
--
-- Closes the gap the initial-schema migration's own "Phase 7 note" flagged
-- explicitly: a webhook_events row + the calls/leads insert + a
-- notifications row (when qualified/urgent) "must all succeed or all fail
-- together... Sequential separate client calls from the webhook handler...
-- do NOT give this guarantee." This function wraps the calls/callers/leads/
-- notifications writes in one transaction, called via Supabase RPC from
-- src/routes/webhooks.ts (see src/lib/postCallProcessing.ts).
--
-- webhook_events' own status transition (received -> processed/failed) is
-- deliberately NOT folded into this same function — it stays a separate
-- client-side UPDATE in webhooks.ts, exactly as record_webhook_event's
-- claim/insert already is. This does not reopen the atomicity gap the
-- comment above describes: this function is fully idempotent (every insert
-- below is ON CONFLICT DO NOTHING/DO UPDATE against a stable key), so if a
-- crash happens between this function succeeding and webhooks.ts's
-- follow-up UPDATE marking webhook_events processed, the row is left
-- `received` with an expired claim, ElevenLabs redelivers (or the not-yet-
-- built reconciliation worker recovers it), record_webhook_event reclaims
-- it, and this function runs again — safely producing zero duplicate rows
-- and returning already_existed = true, rather than a second copy of the
-- same call. True single-transaction atomicity across all four tables
-- would need webhook_event_id/claimant threaded into this function too;
-- deferred as unnecessary complexity given the idempotency already
-- described covers the actual failure mode (duplicate/lost rows on retry),
-- not just theoretical single-transaction purity.
--
-- p_call/p_caller/p_lead are jsonb rather than a long flat parameter list —
-- easier to keep in sync with CallsInsert/CallersInsert/LeadsInsert in
-- src/lib/supabase.ts as columns are added later, at the cost of the
-- explicit ->>'field' extraction below (no compile-time check that a typo'd
-- key silently reads as null instead of failing — src/lib/
-- postCallProcessing.ts's own TypeScript types are what catches that on the
-- calling side). p_caller/p_lead may each be sql null: p_caller when no
-- usable phone number was ever obtained (callers.phone is part of its
-- primary key, so there's nothing to key a row on), p_lead when the caller
-- type has no qualification detail to record (wrong_number/spam).
-- p_notifications is a jsonb array of {type, recipient} objects, possibly
-- empty.

create function public.record_post_call_result(
  p_business_id uuid,
  p_conversation_id text,
  p_call jsonb,
  p_caller jsonb,
  p_lead jsonb,
  p_notifications jsonb
) returns table (call_id uuid, already_existed boolean)
language plpgsql
as $$
declare
  v_call_id uuid;
  v_already_existed boolean := false;
  v_notification jsonb;
begin
  if p_call is null then
    raise exception 'record_post_call_result: p_call is required';
  end if;

  -- Idempotent on calls.elevenlabs_conversation_id (already UNIQUE, see the
  -- initial schema migration). ON CONFLICT DO NOTHING, not DO UPDATE: a
  -- retry should not silently overwrite a call record already written by an
  -- earlier successful attempt with values re-derived a second time (which
  -- could legitimately differ if, e.g., ElevenLabs' analysis populated
  -- further between attempts) — the first successful write wins; it's the
  -- leads/notifications sub-inserts below that get a genuine second chance
  -- to complete on retry, keyed off whatever call_id the first attempt
  -- already established.
  insert into public.calls (
    business_id, elevenlabs_conversation_id, elevenlabs_call_sid, start_time,
    end_time, duration_seconds, caller_phone, called_phone, caller_category,
    confidence, call_outcome, review_status, transcript, summary
  )
  select
    p_business_id,
    p_conversation_id,
    p_call->>'elevenlabs_call_sid',
    (p_call->>'start_time')::timestamptz,
    (p_call->>'end_time')::timestamptz,
    nullif(p_call->>'duration_seconds', '')::integer,
    p_call->>'caller_phone',
    p_call->>'called_phone',
    p_call->>'caller_category',
    nullif(p_call->>'confidence', '')::real,
    coalesce(p_call->>'call_outcome', 'incomplete'),
    coalesce(p_call->>'review_status', 'unreviewed'),
    case when p_call ? 'transcript' then p_call->'transcript' else null end,
    p_call->>'summary'
  on conflict (elevenlabs_conversation_id) do nothing
  returning public.calls.call_id into v_call_id;

  if v_call_id is null then
    -- Scoped to business_id, not just elevenlabs_conversation_id: this
    -- project has never independently confirmed that ElevenLabs
    -- conversation IDs are globally unique across every business/agent
    -- (only assumed, the same way calls.elevenlabs_conversation_id's plain
    -- UNIQUE constraint assumes it) — see this file's header comment on
    -- why that assumption isn't verified here. Without this filter, a
    -- collision (or any future change to how conversation IDs are
    -- generated/assigned) could silently return a DIFFERENT business's
    -- call_id, which — for a delivery that inserts no caller/lead/
    -- notification rows to trip the composite foreign-key checks on those
    -- tables — would otherwise be returned to the caller and marked
    -- processed with no error at all.
    select c.call_id into v_call_id
      from public.calls c
      where c.elevenlabs_conversation_id = p_conversation_id
        and c.business_id = p_business_id;

    if v_call_id is null then
      raise exception 'record_post_call_result: elevenlabs_conversation_id % already exists but not for business % — conversation_id may not be globally unique, or this event resolved to the wrong business', p_conversation_id, p_business_id;
    end if;

    v_already_existed := true;
  end if;

  if p_caller is not null then
    insert into public.callers (business_id, phone, name, email, preferred_contact_time, existing_or_new)
    values (
      p_business_id,
      p_caller->>'phone',
      p_caller->>'name',
      p_caller->>'email',
      p_caller->>'preferred_contact_time',
      p_caller->>'existing_or_new'
    )
    -- DO UPDATE, unlike calls above: callers is an accumulating profile
    -- across multiple calls by design (initial schema migration's own
    -- comment — "repeat callers accumulate one running profile rather than
    -- a new row per call"), so a newer non-null value should win, but never
    -- overwrite a previously-known value with a blank from a call that
    -- simply didn't re-collect it.
    on conflict (business_id, phone) do update set
      name = coalesce(excluded.name, public.callers.name),
      email = coalesce(excluded.email, public.callers.email),
      preferred_contact_time = coalesce(excluded.preferred_contact_time, public.callers.preferred_contact_time),
      existing_or_new = coalesce(excluded.existing_or_new, public.callers.existing_or_new);
  end if;

  if p_lead is not null then
    insert into public.leads (
      business_id, call_id, lead_type, areas_of_interest, budget, timeline,
      preapproval_status, property_address, listing_status, urgency,
      callback_reason, follow_up_action
    )
    values (
      p_business_id, v_call_id,
      p_lead->>'lead_type', p_lead->>'areas_of_interest', p_lead->>'budget',
      p_lead->>'timeline', p_lead->>'preapproval_status', p_lead->>'property_address',
      p_lead->>'listing_status', p_lead->>'urgency', p_lead->>'callback_reason',
      p_lead->>'follow_up_action'
    )
    -- leads.call_id is UNIQUE (exactly one lead per call, initial schema
    -- migration) — DO NOTHING on retry, same non-overwrite reasoning as
    -- calls above.
    on conflict (call_id) do nothing;
  end if;

  for v_notification in select * from jsonb_array_elements(coalesce(p_notifications, '[]'::jsonb))
  loop
    insert into public.notifications (business_id, call_id, type, recipient)
    values (p_business_id, v_call_id, v_notification->>'type', v_notification->>'recipient')
    -- notifications has UNIQUE(call_id, type) — DO NOTHING on retry so a
    -- redelivered webhook can never queue the same SMS/email twice.
    on conflict (call_id, type) do nothing;
  end loop;

  return query select v_call_id, v_already_existed;
end;
$$;

-- Called directly via supabase.rpc(...) from src/lib/postCallProcessing.ts
-- (service_role client) — same explicit revoke/grant pattern as
-- record_webhook_event, not the "no grant needed" reasoning that applies to
-- trigger functions invoked internally by the executor.
revoke all on function public.record_post_call_result(uuid, text, jsonb, jsonb, jsonb, jsonb) from public;
grant execute on function public.record_post_call_result(uuid, text, jsonb, jsonb, jsonb, jsonb) to service_role;
