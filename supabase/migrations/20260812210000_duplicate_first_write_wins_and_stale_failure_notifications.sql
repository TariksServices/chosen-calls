-- Checkmate AI Receptionist — record_post_call_result: make first-write-
-- wins actually cover the CALLER, and cancel stale failure notifications
-- on an error->real upgrade (audit findings #7 and #5, 2026-08-12 second
-- batch).
--
-- #7: the previous version upserted the caller (mutating name/email/
-- preferred_contact_time on conflict) BEFORE discovering that the call
-- already existed, and then relinked the existing call's caller_id on an
-- ordinary (non-upgrade) duplicate. So "first-write-wins" held for the
-- calls row but not for the caller profile attached to it: a duplicate
-- or divergent retry could overwrite the caller's profile fields, create
-- an orphaned caller row, and re-point the historical call at a
-- different caller while its immutable lead/notifications still described
-- the first one. Now the call's existence is determined FIRST; an
-- ordinary duplicate returns immediately — no caller upsert, no relink,
-- no lead or notification writes of any kind. Only a genuinely new call
-- or a one-way error->real upgrade touches anything else.
--
-- #5: an initiation failure always queues "call failed" notifications,
-- but the upgrade path only REPLACED notification types present in the
-- incoming p_notifications array. When the corrected real call is a
-- category that should not notify, that array is empty — and the false
-- "call failed" message stayed queued and would still send. The upgrade
-- now deletes the call's still-pending, unclaimed notifications first;
-- the insert loop then re-adds (or, for already-sent rows of the same
-- type, resets and corrects) whatever the upgrade actually wants sent.
-- A notification already claimed by the delivery worker is in flight and
-- is deliberately not yanked mid-send — same reasoning as a message that
-- already went out: it was honest when composed, and the corrected
-- message (if any) supersedes it.
--
-- New migration replacing the 20260812100000 version — established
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
-- makes the bare `call_id` in ON CONFLICT (call_id, ...) targets below
-- ambiguous — plpgsql refuses at first execution of those statements
-- (caught by the live rolled-back behavioral test for this migration;
-- latent in every prior version of this function, where the notification
-- loop had never yet executed with a non-empty array). use_column makes
-- ambiguous references resolve to the table column; every variable in
-- this body is v_/p_-prefixed, so nothing else changes meaning.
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

  -- The caller's actual contact moment — the call's own start_time, never
  -- processing time (#19). Falls back to now() only if a caller payload
  -- arrives without a call start_time, which no current caller does.
  v_contact_time := coalesce((p_call->>'start_time')::timestamptz, now());
  v_incoming_is_error := coalesce(p_call->>'call_outcome', 'incomplete') = 'error';

  -- #7: existence FIRST, before any caller write. A concurrent insert can
  -- still slip between this select and the insert below — that race is
  -- closed by the calls insert's own on-conflict handling further down,
  -- and in that narrow window both writers carry the same extraction of
  -- the same conversation, so the caller upsert both may perform is
  -- idempotent in practice.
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
    -- failure path, not a record of a real conversation — an incoming
    -- NON-error write for the same conversation is the real call and
    -- replaces the placeholder's content wholesale. Strictly one-way:
    -- error -> real upgrades; real -> anything stays first-write-wins.
    v_upgraded := v_existing_outcome = 'error' and not v_incoming_is_error;

    if not v_upgraded then
      -- Ordinary duplicate: strict first-write-wins for EVERYTHING —
      -- return before any caller/lead/notification statement runs.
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

    -- #5: the placeholder's queued "call failed" notifications are now
    -- provably wrong — remove every still-pending, unclaimed one BEFORE
    -- the insert loop below re-adds what the upgrade actually wants. An
    -- already-claimed row is in flight (or already sent) and is left for
    -- the loop's conflict-reset to correct where a replacement of the
    -- same type exists.
    delete from public.notifications n
      where n.call_id = v_call_id
        and n.delivery_status = 'pending'
        and n.claimed_at is null;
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
      -- Lost the concurrent-insert race described above: the other
      -- writer's row is the first write and wins — same strict duplicate
      -- handling as the pre-checked path.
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
    -- On an error->real upgrade a surviving (sent or in-flight) row of the
    -- same type gets its frozen failure message replaced and delivery
    -- state reset so the corrected lead notification actually sends — Bo
    -- already got (or was being sent) a "call failed" text the upgrade
    -- proves wrong. On the new-call path this conflict cannot fire (the
    -- call row was just created), so v_upgraded gating keeps it exact.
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
