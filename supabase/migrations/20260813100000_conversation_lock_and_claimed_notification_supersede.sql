-- Checkmate AI Receptionist — record_post_call_result: serialize
-- same-conversation processors, and supersede CLAIMED failure
-- notifications on an error->real upgrade (audit findings #6 and #5,
-- 2026-08-13 third pass).
--
-- #6: the first-write-wins restructure (20260812210000) checked call
-- existence before the caller upsert, but two processors racing the same
-- conversation could both pass that check and both upsert the caller
-- before either inserted the call — the loser's caller mutation (or
-- orphan caller row) stayed committed even though its call write lost.
-- The comment claiming concurrent writers "carry the same extraction" was
-- an assumption, not an enforcement. Now a transaction-scoped advisory
-- lock on (business_id, conversation_id) serializes processors of the
-- same conversation outright: the existence check runs under the lock,
-- so exactly one writer ever reaches the caller upsert for a new call,
-- and the loser sees the committed row and returns before touching
-- anything. Different conversations hash to different keys and proceed
-- in parallel (a hash collision merely serializes two unrelated calls —
-- harmless). The post-insert conflict fallback is kept as a belt, but is
-- unreachable under the lock.
--
-- #5: the 20260812210000 fix deleted only PENDING, UNCLAIMED failure
-- notifications on upgrade. A row already claimed by the delivery worker
-- — but not yet past its pre-send claim renewal — survived, and an
-- upgrade carrying no replacement (empty p_notifications) never touched
-- it, so the now-false "call failed" message could still send. The
-- upgrade now supersedes ALL still-pending rows for the call (claimed or
-- not) by flipping them to delivery_status='failed' with an explicit
-- failure_reason and clearing the claim. This is safe against an
-- in-flight sender because renew_notification_claim (20260808180000)
-- requires delivery_status='pending' AND claimed_by to match: a worker
-- holding a superseded row fails its pre-send renewal and never invokes
-- the provider. The only residual window is between a worker's renewal
-- and its provider call — milliseconds, the documented irreducible
-- minimum for an external side effect outside the transaction. A
-- replacement notification of the same type re-uses the superseded row
-- via the (call_id, type) conflict update below, resetting it to
-- pending with the corrected message. Status 'failed' (not deletion)
-- keeps the audit trail: the row records that a failure message was
-- queued and why it was withdrawn.
--
-- New migration replacing the 20260812210000 version — established
-- append-only policy (20260805174000).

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
-- The OUT column `call_id` lives in plpgsql's variable namespace, which
-- would make the bare `call_id` in ON CONFLICT (call_id, ...) targets
-- below ambiguous (see 20260812210000). Every variable in this body is
-- v_/p_-prefixed, so resolving ambiguous references to columns changes
-- nothing else.
#variable_conflict use_column
declare
  v_call_id uuid;
  v_caller_id uuid;
  v_already_existed boolean := false;
  v_upgraded boolean := false;
  v_existing_outcome text;
  v_existing_business uuid;
  v_incoming_is_error boolean;
  v_contact_time timestamptz;
  v_notification jsonb;
begin
  if p_call is null then
    raise exception 'record_post_call_result: p_call is required';
  end if;

  -- #6: one writer per conversation at a time. Transaction-scoped —
  -- released automatically at commit/rollback, so no cleanup path and no
  -- leak on error.
  perform pg_advisory_xact_lock(
    hashtextextended('record_post_call_result:' || p_business_id::text || '/' || p_conversation_id, 0)
  );

  -- The caller's actual contact moment — the call's own start_time, never
  -- processing time (#19). Falls back to now() only if a caller payload
  -- arrives without a call start_time, which no current caller does.
  v_contact_time := coalesce((p_call->>'start_time')::timestamptz, now());
  v_incoming_is_error := coalesce(p_call->>'call_outcome', 'incomplete') = 'error';

  -- Existence FIRST, before any caller write (#7, 20260812210000) — now
  -- authoritative rather than best-effort, because it runs under the
  -- advisory lock above.
  select c.call_id, c.call_outcome, c.business_id
    into v_call_id, v_existing_outcome, v_existing_business
    from public.calls c
    where c.elevenlabs_conversation_id = p_conversation_id;

  if v_call_id is not null then
    if v_existing_business <> p_business_id then
      raise exception 'record_post_call_result: elevenlabs_conversation_id % already exists but not for business % — conversation_id may not be globally unique, or this event resolved to the wrong business', p_conversation_id, p_business_id;
    end if;
    v_already_existed := true;

    -- #14: an 'error' row is a placeholder written by the initiation-
    -- failure path — an incoming NON-error write is the real call and
    -- replaces it wholesale. Strictly one-way.
    v_upgraded := v_existing_outcome = 'error' and not v_incoming_is_error;

    if not v_upgraded then
      -- Ordinary duplicate: strict first-write-wins for EVERYTHING.
      return query select v_call_id, v_already_existed;
      return;
    end if;
  end if;

  -- Reached only for a genuinely new call or an error->real upgrade.
  if p_caller is not null then
    if p_caller->>'phone' is not null then
      insert into public.callers (business_id, phone, name, email, preferred_contact_time, existing_or_new, last_contact_at)
      values (
        p_business_id,
        p_caller->>'phone',
        p_caller->>'name',
        p_caller->>'email',
        p_caller->>'preferred_contact_time',
        p_caller->>'existing_or_new',
        v_contact_time
      )
      on conflict (business_id, phone) where phone is not null do update set
        name = coalesce(excluded.name, public.callers.name),
        email = coalesce(excluded.email, public.callers.email),
        preferred_contact_time = coalesce(excluded.preferred_contact_time, public.callers.preferred_contact_time),
        existing_or_new = coalesce(excluded.existing_or_new, public.callers.existing_or_new),
        last_contact_at = greatest(public.callers.last_contact_at, excluded.last_contact_at)
      returning public.callers.caller_id into v_caller_id;
    elsif p_caller->>'email' is not null then
      insert into public.callers (business_id, phone, name, email, preferred_contact_time, existing_or_new, last_contact_at)
      values (
        p_business_id,
        null,
        p_caller->>'name',
        p_caller->>'email',
        p_caller->>'preferred_contact_time',
        p_caller->>'existing_or_new',
        v_contact_time
      )
      on conflict (business_id, email) where phone is null do update set
        name = coalesce(excluded.name, public.callers.name),
        preferred_contact_time = coalesce(excluded.preferred_contact_time, public.callers.preferred_contact_time),
        existing_or_new = coalesce(excluded.existing_or_new, public.callers.existing_or_new),
        last_contact_at = greatest(public.callers.last_contact_at, excluded.last_contact_at)
      returning public.callers.caller_id into v_caller_id;
    else
      raise exception 'record_post_call_result: p_caller must include a phone or an email';
    end if;
  end if;

  if v_upgraded then
    update public.calls c set
      elevenlabs_call_sid = coalesce(p_call->>'elevenlabs_call_sid', c.elevenlabs_call_sid),
      start_time = (p_call->>'start_time')::timestamptz,
      end_time = (p_call->>'end_time')::timestamptz,
      duration_seconds = nullif(p_call->>'duration_seconds', '')::integer,
      caller_phone = p_call->>'caller_phone',
      called_phone = p_call->>'called_phone',
      caller_id = coalesce(v_caller_id, c.caller_id),
      caller_category = p_call->>'caller_category',
      confidence = nullif(p_call->>'confidence', '')::real,
      call_outcome = coalesce(p_call->>'call_outcome', 'incomplete'),
      review_status = coalesce(p_call->>'review_status', 'unreviewed'),
      transcript = case when p_call ? 'transcript' then p_call->'transcript' else null end,
      summary = p_call->>'summary'
    where c.call_id = v_call_id;

    -- #5: supersede EVERY still-pending notification for the placeholder,
    -- claimed or not (see header). The claim is cleared so the row can't
    -- pass pre-send renewal; 'failed' + reason keeps the audit trail.
    update public.notifications n
      set delivery_status = 'failed',
          failure_reason = 'superseded: error placeholder upgraded to a real call (20260813100000)',
          claimed_at = null,
          claimed_by = null
      where n.call_id = v_call_id
        and n.delivery_status = 'pending';
  else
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
      -- Unreachable under the advisory lock; kept as a belt against a
      -- future code path that bypasses it.
      select c.call_id, c.business_id into v_call_id, v_existing_business
        from public.calls c
        where c.elevenlabs_conversation_id = p_conversation_id;
      if v_call_id is null or v_existing_business <> p_business_id then
        raise exception 'record_post_call_result: conflicting concurrent write for elevenlabs_conversation_id % (business %)', p_conversation_id, p_business_id;
      end if;
      v_already_existed := true;
      return query select v_call_id, v_already_existed;
      return;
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
    on conflict (call_id) do nothing;
  end if;

  for v_notification in select * from jsonb_array_elements(coalesce(p_notifications, '[]'::jsonb))
  loop
    insert into public.notifications (business_id, call_id, type, recipient, message_body, message_subject)
    values (
      p_business_id,
      v_call_id,
      v_notification->>'type',
      v_notification->>'recipient',
      v_notification->>'message_body',
      v_notification->>'message_subject'
    )
    -- On an upgrade, a surviving row of the same type (sent, or just
    -- superseded above) gets its content replaced and delivery state
    -- reset so the corrected notification actually sends.
    on conflict (call_id, type) do update set
      recipient = excluded.recipient,
      message_body = excluded.message_body,
      message_subject = excluded.message_subject,
      delivery_status = 'pending',
      attempts = 0,
      last_attempt_at = null,
      next_attempt_at = null,
      claimed_at = null,
      claimed_by = null,
      sent_time = null,
      provider_message_id = null,
      failure_reason = null
    where v_upgraded;
  end loop;

  return query select v_call_id, v_already_existed;
end;
$$;

revoke all on function public.record_post_call_result(uuid, text, jsonb, jsonb, jsonb, jsonb) from public;
grant execute on function public.record_post_call_result(uuid, text, jsonb, jsonb, jsonb, jsonb) to service_role;
