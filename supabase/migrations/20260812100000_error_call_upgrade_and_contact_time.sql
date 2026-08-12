-- Checkmate AI Receptionist — record_post_call_result: upgrade error
-- placeholder calls when the real transcription arrives, and anchor
-- caller retention to actual contact time (audit findings #14 and #19).
--
-- #14: call_initiation_failure and post_call_transcription deduplicate
-- webhook_events separately, but both write calls rows keyed only on
-- elevenlabs_conversation_id. A failure event arriving first created an
-- 'error' call whose first-write-wins conflict handling then silently
-- discarded a later REAL transcription's outcome, category, transcript,
-- lead, and notifications — while marking that webhook processed. Now:
-- when the existing row is an 'error' record and the incoming write is
-- not, the row is UPGRADED in place (all call fields), and the
-- notifications loop replaces the frozen failure message content and
-- resets delivery state so the corrected lead notification actually
-- sends. The reverse order (real call first, failure event second)
-- remains first-write-wins: a failure can never downgrade a real call.
--
-- #19: the caller upsert stamped last_contact_at = now() on every
-- conflict, before the calls insert discovered the conversation already
-- existed — so replaying an old call granted the caller profile a fresh
-- retention window with no new contact. last_contact_at now derives from
-- the CALL's own start_time with greatest() semantics: replays and
-- out-of-order reconciliation can never move it forward falsely (or
-- backward), and the column finally means what its name says.
--
-- New migration replacing the 20260808180000 version — established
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
declare
  v_call_id uuid;
  v_caller_id uuid;
  v_already_existed boolean := false;
  v_upgraded boolean := false;
  v_existing_outcome text;
  v_contact_time timestamptz;
  v_notification jsonb;
begin
  if p_call is null then
    raise exception 'record_post_call_result: p_call is required';
  end if;

  -- The caller's actual contact moment — the call's own start_time, never
  -- processing time (#19). Falls back to now() only if a caller payload
  -- arrives without a call start_time, which no current caller does.
  v_contact_time := coalesce((p_call->>'start_time')::timestamptz, now());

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
    select c.call_id, c.call_outcome into v_call_id, v_existing_outcome
      from public.calls c
      where c.elevenlabs_conversation_id = p_conversation_id
        and c.business_id = p_business_id;

    if v_call_id is null then
      raise exception 'record_post_call_result: elevenlabs_conversation_id % already exists but not for business % — conversation_id may not be globally unique, or this event resolved to the wrong business', p_conversation_id, p_business_id;
    end if;

    v_already_existed := true;

    -- #14: an 'error' row is a placeholder written by the initiation-
    -- failure path, not a record of a real conversation — an incoming
    -- NON-error write for the same conversation is the real call and
    -- replaces the placeholder's content wholesale. Strictly one-way:
    -- error -> real upgrades; real -> anything stays first-write-wins.
    if v_existing_outcome = 'error' and coalesce(p_call->>'call_outcome', 'incomplete') <> 'error' then
      v_upgraded := true;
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
    elsif v_caller_id is not null then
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
    -- First-write-wins on ordinary retries (DO NOTHING semantics via the
    -- false WHERE), but on an error->real upgrade the frozen failure
    -- message is replaced and delivery state reset so the corrected lead
    -- notification actually sends — Bo already got (or was queued) a
    -- "call failed" text that the upgrade proves wrong.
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
