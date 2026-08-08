-- Checkmate AI Receptionist — record_post_call_result links calls to
-- callers, accepts email-only callers, and refreshes last_contact_at
--
-- Companion to 20260808130000 (callers identity/linkage): the caller
-- upsert now runs FIRST and returns caller_id, which the calls insert
-- records as the deterministic call → caller link. Two upsert keys,
-- matching that migration's partial unique indexes:
--   - phone present  → on conflict (business_id, phone) where phone is
--     not null — the same one-profile-per-phone rule as before.
--   - phone absent, email present → on conflict (business_id, email)
--     where phone is null — an email-only caller (vendor/unclear who
--     declined a number but gave an email) now gets a real profile row
--     instead of being silently dropped.
-- Both branches bump last_contact_at on repeat contact, which the
-- retention purge's age floor (20260808150000) keys off — a repeat
-- caller's profile now ages against their most recent contact, not their
-- first.
--
-- On the call-already-exists path (retried/reconciled delivery), the
-- existing call is RELINKED to the caller profile this delivery resolved,
-- if it differs from the one currently linked: a corrected phone/email in
-- a retried payload upserts a different/updated profile, and leaving the
-- call pointing at the stale caller_id while a newer, disconnected
-- profile exists would break the one guarantee the linkage exists to
-- provide (a call deterministically traces to its correct, current
-- caller). The call's own data columns still follow first-write-wins
-- (ON CONFLICT DO NOTHING, unchanged) — only the link is refreshed, and
-- only when this delivery actually resolved a caller (a retry carrying
-- no caller never unlinks an existing one).
--
-- New migration replacing a previously-created function, not an edit to
-- 20260808120000's file — established policy, see 20260805174000's
-- comment. Everything not mentioned above is unchanged from 20260808120000,
-- including its idempotency reasoning (see that file's header comment).

create or replace function public.record_post_call_result(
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
  v_caller_id uuid;
  v_already_existed boolean := false;
  v_notification jsonb;
begin
  if p_call is null then
    raise exception 'record_post_call_result: p_call is required';
  end if;

  -- Caller upsert first (moved from after the calls insert in
  -- 20260808120000) so v_caller_id exists before the calls insert that
  -- records it. Running this ahead of the idempotency check is safe: the
  -- upsert itself is idempotent, and a retried delivery re-bumping
  -- last_contact_at by the retry interval is harmless.
  if p_caller is not null then
    if p_caller->>'phone' is not null then
      insert into public.callers (business_id, phone, name, email, preferred_contact_time, existing_or_new)
      values (
        p_business_id,
        p_caller->>'phone',
        p_caller->>'name',
        p_caller->>'email',
        p_caller->>'preferred_contact_time',
        p_caller->>'existing_or_new'
      )
      -- DO UPDATE: callers is an accumulating profile across multiple
      -- calls by design — a newer non-null value wins, but never
      -- overwrites a previously-known value with a blank from a call
      -- that simply didn't re-collect it.
      on conflict (business_id, phone) where phone is not null do update set
        name = coalesce(excluded.name, public.callers.name),
        email = coalesce(excluded.email, public.callers.email),
        preferred_contact_time = coalesce(excluded.preferred_contact_time, public.callers.preferred_contact_time),
        existing_or_new = coalesce(excluded.existing_or_new, public.callers.existing_or_new),
        last_contact_at = now()
      returning public.callers.caller_id into v_caller_id;
    elsif p_caller->>'email' is not null then
      insert into public.callers (business_id, phone, name, email, preferred_contact_time, existing_or_new)
      values (
        p_business_id,
        null,
        p_caller->>'name',
        p_caller->>'email',
        p_caller->>'preferred_contact_time',
        p_caller->>'existing_or_new'
      )
      on conflict (business_id, email) where phone is null do update set
        name = coalesce(excluded.name, public.callers.name),
        preferred_contact_time = coalesce(excluded.preferred_contact_time, public.callers.preferred_contact_time),
        existing_or_new = coalesce(excluded.existing_or_new, public.callers.existing_or_new),
        last_contact_at = now()
      returning public.callers.caller_id into v_caller_id;
    else
      -- The TypeScript side never builds p_caller without at least one
      -- contact method — fail loud rather than writing a row
      -- callers_has_contact_method would reject with a less specific
      -- error anyway.
      raise exception 'record_post_call_result: p_caller must include a phone or an email';
    end if;
  end if;

  insert into public.calls (
    business_id, elevenlabs_conversation_id, elevenlabs_call_sid, start_time,
    end_time, duration_seconds, caller_phone, called_phone, caller_id,
    caller_category, confidence, call_outcome, review_status, transcript, summary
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
    v_caller_id,
    p_call->>'caller_category',
    nullif(p_call->>'confidence', '')::real,
    coalesce(p_call->>'call_outcome', 'incomplete'),
    coalesce(p_call->>'review_status', 'unreviewed'),
    case when p_call ? 'transcript' then p_call->'transcript' else null end,
    p_call->>'summary'
  on conflict (elevenlabs_conversation_id) do nothing
  returning public.calls.call_id into v_call_id;

  if v_call_id is null then
    -- Scoped to business_id, not just elevenlabs_conversation_id — see
    -- 20260808120000's comment on why (conversation-ID global uniqueness
    -- is assumed, never independently confirmed).
    select c.call_id into v_call_id
      from public.calls c
      where c.elevenlabs_conversation_id = p_conversation_id
        and c.business_id = p_business_id;

    if v_call_id is null then
      raise exception 'record_post_call_result: elevenlabs_conversation_id % already exists but not for business % — conversation_id may not be globally unique, or this event resolved to the wrong business', p_conversation_id, p_business_id;
    end if;

    v_already_existed := true;

    -- Relink to the current caller profile — see this file's header
    -- comment. IS DISTINCT FROM (not <>) so a null existing link is also
    -- repaired; the v_caller_id null-check keeps a caller-less retry from
    -- ever unlinking an existing association.
    if v_caller_id is not null then
      update public.calls c
        set caller_id = v_caller_id
        where c.call_id = v_call_id
          and c.caller_id is distinct from v_caller_id;
    end if;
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
    -- leads.call_id is UNIQUE (exactly one lead per call) — DO NOTHING on
    -- retry, same non-overwrite reasoning as calls above.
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

-- Grants unchanged from 20260808120000 (create or replace preserves them),
-- restated for self-containedness of this file's review.
revoke all on function public.record_post_call_result(uuid, text, jsonb, jsonb, jsonb, jsonb) from public;
grant execute on function public.record_post_call_result(uuid, text, jsonb, jsonb, jsonb, jsonb) to service_role;
