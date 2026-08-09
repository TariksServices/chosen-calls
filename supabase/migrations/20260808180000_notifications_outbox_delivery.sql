-- Checkmate AI Receptionist — notifications become a real transactional
-- outbox: frozen message content, delivery-attempt bookkeeping, and
-- atomic claiming for the sending worker
--
-- The notifications table has recorded intent ({type, recipient}) since
-- the initial schema, but nothing could actually send from it: no frozen
-- message content existed (a sender would have had to re-derive the
-- message from calls/leads rows at send time — mutable data, so the
-- message could silently differ from what was true when the call was
-- processed), and no attempt bookkeeping or concurrency-safe claiming
-- existed. This migration completes the outbox half of ARCHITECTURE.md
-- §"Idempotency — simplified"; the sending worker itself is
-- scripts/send-notifications.ts (src/lib/notificationSender.ts).
--
-- message_body/message_subject are the FROZEN copy of the notification
-- content, composed at queue time inside the same record_post_call_result
-- transaction that writes the call/lead — not a reference to mutable
-- rows. Nullable, honestly: rows queued before this migration existed
-- have no frozen content and none can be reconstructed retroactively
-- without lying about what was known at queue time — the worker marks
-- such rows failed with an explicit reason rather than improvising a
-- body. message_subject is used by email only; SMS sends body alone.
--
-- Claiming mirrors claim_pending_recording_deletions (20260805188000)
-- exactly: FOR UPDATE SKIP LOCKED + a lease (claimed_at/claimed_by), so
-- two concurrent worker runs divide the queue instead of double-sending.
-- The provider idempotency key is notification_id itself — stable across
-- retries by construction, because the (call_id, type) UNIQUE constraint
-- plus record_post_call_result's ON CONFLICT DO NOTHING means a
-- redelivered webhook can never mint a second row (and thus a second
-- key) for the same logical notification.

alter table notifications add column message_body text;
alter table notifications add column message_subject text;
alter table notifications add column attempts integer not null default 0
  check (attempts >= 0);
alter table notifications add column last_attempt_at timestamptz;
alter table notifications add column claimed_at timestamptz;
alter table notifications add column claimed_by uuid;

-- A claim is meaningless on anything but a pending row; both claim
-- columns travel together.
alter table notifications add constraint notifications_claim_columns_together
  check ((claimed_at is null) = (claimed_by is null));
alter table notifications add constraint notifications_claim_only_pending
  check (claimed_at is null or delivery_status = 'pending');

create index idx_notifications_pending
  on notifications (created_at)
  where delivery_status = 'pending';

-- p_types: the channels this worker can ACTUALLY send (i.e. has a real
-- provider configured for). Filtering here, not in the worker, prevents a
-- starvation failure mode: without it, the oldest pending rows of an
-- unprovidered channel would be claimed and released by every run
-- forever, and younger rows of a deliverable channel behind them would
-- never be reached.
create function public.claim_pending_notifications(
  p_claimant uuid,
  p_lease_seconds integer,
  p_batch_size integer,
  p_types text[]
) returns setof notifications
language plpgsql
as $$
begin
  if p_claimant is null or p_lease_seconds is null or p_lease_seconds <= 0
     or p_batch_size is null or p_batch_size <= 0 then
    raise exception 'claim_pending_notifications: claimant, positive lease_seconds, and positive batch_size are required';
  end if;
  if p_types is null or array_length(p_types, 1) is null then
    raise exception 'claim_pending_notifications: p_types must be a non-empty array of the channels this worker can actually send';
  end if;

  return query
  with claimable as (
    select n.notification_id
      from public.notifications n
      where n.delivery_status = 'pending'
        and n.type = any(p_types)
        and (n.claimed_at is null or n.claimed_at < now() - make_interval(secs => p_lease_seconds))
      order by n.created_at
      limit p_batch_size
      for update skip locked
  )
  update public.notifications n
    set claimed_at = now(), claimed_by = p_claimant
    from claimable c
    where n.notification_id = c.notification_id
    returning n.*;
end;
$$;

revoke all on function public.claim_pending_notifications(uuid, integer, integer, text[]) from public;
grant execute on function public.claim_pending_notifications(uuid, integer, integer, text[]) to service_role;

-- Pre-send lease renewal, in DATABASE time. Claim expiry above compares
-- claimed_at against the database's now(); a renewal written with the
-- WORKER HOST's clock (new Date()) would mix time authorities — skew
-- backward makes a freshly renewed claim look already expired (another
-- worker reclaims and double-sends), skew forward makes a crashed
-- worker's claim unrecoverable. One authority: this function sets
-- claimed_at = now() atomically, and doubles as the ownership check (a
-- false return means the claim is no longer the caller's — the worker
-- must not invoke the provider).
create function public.renew_notification_claim(
  p_notification_id uuid,
  p_claimant uuid
) returns boolean
language plpgsql
as $$
declare
  v_renewed boolean;
begin
  update public.notifications
    set claimed_at = now()
    where notification_id = p_notification_id
      and claimed_by = p_claimant
      and delivery_status = 'pending'
    returning true into v_renewed;
  return coalesce(v_renewed, false);
end;
$$;

revoke all on function public.renew_notification_claim(uuid, uuid) from public;
grant execute on function public.renew_notification_claim(uuid, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- record_post_call_result: freeze message content into the outbox row
-- ---------------------------------------------------------------------------
-- New migration replacing the previously-created function, not an edit to
-- 20260808140000's file — established append-only policy (20260805174000).
-- Only the notifications insert changes: each p_notifications element now
-- carries {type, recipient, message_body, message_subject}, composed by
-- src/lib/notificationMessage.ts at queue time. Everything else is
-- unchanged from 20260808140000.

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
    select c.call_id into v_call_id
      from public.calls c
      where c.elevenlabs_conversation_id = p_conversation_id
        and c.business_id = p_business_id;

    if v_call_id is null then
      raise exception 'record_post_call_result: elevenlabs_conversation_id % already exists but not for business % — conversation_id may not be globally unique, or this event resolved to the wrong business', p_conversation_id, p_business_id;
    end if;

    v_already_existed := true;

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
    -- notifications has UNIQUE(call_id, type) — DO NOTHING on retry so a
    -- redelivered webhook can never queue the same SMS/email twice, and
    -- the frozen content of the FIRST successful queueing wins (same
    -- first-write-wins posture as the calls insert above).
    on conflict (call_id, type) do nothing;
  end loop;

  return query select v_call_id, v_already_existed;
end;
$$;

revoke all on function public.record_post_call_result(uuid, text, jsonb, jsonb, jsonb, jsonb) from public;
grant execute on function public.record_post_call_result(uuid, text, jsonb, jsonb, jsonb, jsonb) to service_role;

-- ---------------------------------------------------------------------------
-- invalidate_stale_pending_notifications: clear claims on cancellation
-- ---------------------------------------------------------------------------
-- The case-2 cancellation (channel disabled → delivery_status 'failed')
-- predates the claim columns and would violate
-- notifications_claim_only_pending on a row a worker currently holds
-- claimed — clearing the claim alongside the cancellation keeps the
-- constraint honest and correctly tells the (fencing-token-scoped) worker
-- its subsequent write should match zero rows.
--
-- Case 1 (recipient corrected in place) ALSO clears the claim, for a
-- sharper reason: a worker that claimed the row before the correction
-- has the OLD recipient in memory. Clearing the claim makes the
-- worker's PRE-SEND claim renewal (src/lib/notificationSender.ts — one
-- fenced UPDATE immediately before each provider call) fail, so the
-- stale copy is never handed to the provider at all in every case
-- except one: the correction landing inside the renewal-to-invoke
-- interval itself — milliseconds, the irreducible minimum for an
-- external side effect that cannot join a database transaction. In that
-- residual case the old recipient receives one message that was
-- legitimately addressed to them when it was queued, the stale worker's
-- sent/failed transition matches zero rows (detected, recorded by the
-- new claimant's outcome only), and the corrected-recipient send is NOT
-- deduped away by the provider — the worker's idempotency key includes
-- the recipient (providerIdempotencyKey) precisely so a corrected
-- recipient is a new send, while retries to the SAME recipient still
-- dedupe. Everything
-- except the claim-clearing is unchanged from 20260805160000 (see that
-- file for the full case-1/case-2 reasoning).

create or replace function public.invalidate_stale_pending_notifications() returns trigger
language plpgsql
as $$
begin
  update public.notifications
  set delivery_status = 'failed',
      failure_reason = 'business disabled this notification channel after this notification was queued',
      claimed_at = null,
      claimed_by = null
  where business_id = new.business_id
    and delivery_status = 'pending'
    and not (type = any(new.notification_channels));

  update public.notifications
  set recipient = case type
        when 'sms' then new.notification_recipient_phone
        when 'email' then new.notification_recipient_email
      end,
      claimed_at = null,
      claimed_by = null
  where business_id = new.business_id
    and delivery_status = 'pending'
    and type = any(new.notification_channels)
    and recipient is distinct from (
      case type
        when 'sms' then new.notification_recipient_phone
        when 'email' then new.notification_recipient_email
      end
    );

  return new;
end;
$$;
