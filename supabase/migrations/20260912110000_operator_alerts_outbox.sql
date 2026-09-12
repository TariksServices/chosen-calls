-- Review pass 16 (2026-09-12), findings 2 and 7.
--
-- (2) operator_alerts: a small outbox for texts to the OPERATOR
-- (undelivered lead text, later drift/usage if wanted). The receipt
-- route used to send its warning inline, once; a failed send or a
-- restart between the row flip and the send was dropped with no retry,
-- and the receipt fence made the next callback a no-op — so the "loud"
-- half of the delivery-receipt fix was best-effort. Rows here are
-- drained by the notifications cron (every 2 minutes) with the same
-- claim-and-lease shape as the notifications outbox, and dedupe_key
-- makes an enqueue idempotent (one alert per notification).
--
-- These are NOT client notifications: no business recipient check, no
-- call_id, operator-only. Client rows can't live here and operator rows
-- can't live in notifications (its recipient trigger would reject them).
--
-- (7) apply_sms_delivery_receipt keeps the PUBLIC execute grant Postgres
-- gives every new function; anon/authenticated inherit it (probe-
-- verified: has_function_privilege = true for both). Not exploitable —
-- SECURITY INVOKER, and the roles lack UPDATE on notifications — but
-- every other service function revokes from PUBLIC and grants
-- service_role. Aligned.

create table public.operator_alerts (
  alert_id uuid primary key default gen_random_uuid(),
  dedupe_key text not null unique,
  kind text not null,
  recipient text not null,
  body text not null,
  delivery_status text not null default 'pending'
    check (delivery_status in ('pending', 'sent', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  -- Doubles as the claim lease: a claim pushes it forward so a crashed
  -- worker's row becomes claimable again after the lease.
  next_attempt_at timestamptz not null default now(),
  last_error text,
  provider_message_id text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  constraint operator_alerts_sent_requires_sent_at
    check (delivery_status <> 'sent' or sent_at is not null),
  constraint operator_alerts_failed_requires_error
    check (delivery_status <> 'failed' or last_error is not null)
);

create index idx_operator_alerts_pending
  on public.operator_alerts (next_attempt_at)
  where delivery_status = 'pending';

revoke all on table public.operator_alerts from public, anon, authenticated;
grant all on table public.operator_alerts to service_role;

-- Claim up to p_batch pending rows that are due, leasing them for
-- p_lease_seconds by pushing next_attempt_at forward. FOR UPDATE SKIP
-- LOCKED keeps concurrent drains from double-sending.
create function public.claim_pending_operator_alerts(p_batch integer, p_lease_seconds integer)
returns setof public.operator_alerts
language sql
as $$
  with due as (
    select alert_id from public.operator_alerts
     where delivery_status = 'pending' and next_attempt_at <= now()
     order by next_attempt_at
     limit greatest(1, least(p_batch, 100))
     for update skip locked
  )
  update public.operator_alerts a
     set next_attempt_at = now() + make_interval(secs => greatest(30, p_lease_seconds))
    from due
   where a.alert_id = due.alert_id
  returning a.*;
$$;

revoke all on function public.claim_pending_operator_alerts(integer, integer) from public, anon, authenticated;
grant execute on function public.claim_pending_operator_alerts(integer, integer) to service_role;

revoke all on function public.apply_sms_delivery_receipt(text, text, text, text) from public, anon, authenticated;
grant execute on function public.apply_sms_delivery_receipt(text, text, text, text) to service_role;
