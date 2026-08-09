-- Checkmate AI Receptionist — notifications: retry backoff in database
-- time
--
-- Two fixes to the outbox claiming/retry loop (20260808180000):
--
-- 1. next_attempt_at: a retryable failure previously released the row
--    with no retry delay — eligible again on the very next run, so eight
--    worker invocations during one short provider outage could exhaust
--    the whole MAX_SEND_ATTEMPTS budget and permanently fail a real
--    lead's notification. The claim now skips rows whose retry time has
--    not arrived, and release_notification_for_retry() writes the
--    backoff in DATABASE time (same single-time-authority reasoning as
--    renew_notification_claim — a worker-clock timestamp could skew the
--    delay). The delay itself is chosen by the worker (exponential
--    backoff, or the provider's own Retry-After when supplied).
--
-- 2. The sender now claims PER CHANNEL (one call per configured
--    channel) rather than one mixed batch — see notificationSender.ts:
--    with a shared oldest-first batch, ten old rows of a broken channel
--    could occupy the whole batch on every run and starve the other,
--    working channel forever. No SQL change is needed for that beyond
--    the existing p_types filter; recorded here because this file
--    replaces the claim function and the two fixes ship together.
--
-- New migration replacing previously-created functions, not an edit to
-- 20260808180000's file — established append-only policy (20260805174000).

alter table notifications add column next_attempt_at timestamptz;

create or replace function public.claim_pending_notifications(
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
        and (n.next_attempt_at is null or n.next_attempt_at <= now())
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

-- Fenced, verified (boolean), database-time retry release: schedules the
-- next eligibility and (usually) bumps the attempt count. Mirrors
-- renew_notification_claim's ownership semantics.
--   - p_retry_at: an ABSOLUTE provider-specified retry time (Retry-After
--     HTTP-date form) — used as-is, floored at now(); the worker never
--     converts it to a relative delay with its own clock. When null,
--     p_delay_seconds (relative) is applied against the database's now().
--   - p_count_attempt: false for a long provider-instructed park (the
--     provider told us not to try — waiting is obedience, not a failed
--     attempt, and must not consume the retry budget).
create function public.release_notification_for_retry(
  p_notification_id uuid,
  p_claimant uuid,
  p_delay_seconds integer,
  p_retry_at timestamptz default null,
  p_count_attempt boolean default true
) returns boolean
language plpgsql
as $$
declare
  v_released boolean;
begin
  if p_retry_at is null and (p_delay_seconds is null or p_delay_seconds < 0) then
    raise exception 'release_notification_for_retry: p_delay_seconds must be a non-negative integer when p_retry_at is null';
  end if;
  update public.notifications
    set attempts = attempts + (case when coalesce(p_count_attempt, true) then 1 else 0 end),
        last_attempt_at = now(),
        next_attempt_at = coalesce(greatest(p_retry_at, now()), now() + make_interval(secs => p_delay_seconds)),
        claimed_at = null,
        claimed_by = null
    where notification_id = p_notification_id
      and claimed_by = p_claimant
      and delivery_status = 'pending'
    returning true into v_released;
  return coalesce(v_released, false);
end;
$$;

revoke all on function public.release_notification_for_retry(uuid, uuid, integer, timestamptz, boolean) from public;
grant execute on function public.release_notification_for_retry(uuid, uuid, integer, timestamptz, boolean) to service_role;
