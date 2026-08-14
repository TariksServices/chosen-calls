-- Checkmate AI Receptionist — renew_notification_claim also freezes the
-- destination (audit #2, 2026-08-14 eighth pass).
--
-- The sender previously captured row.recipient when the batch was
-- CLAIMED, then renewed its claim, then invoked the provider — so a
-- recipient correction landing between claim and provider call could
-- still send caller information to the OLD recipient: the renewal
-- proved ownership but returned only a boolean, and the stale recipient
-- copy in worker memory was what got dialed. The renewal now returns
-- the row's recipient AS OF the renewal instant, in the same atomic
-- UPDATE that re-verifies ownership — the sender must use THAT value
-- for the provider call, never its earlier copy. This shrinks the
-- stale-recipient window to the interval between this statement and the
-- provider call — milliseconds, the documented irreducible minimum for
-- an external side effect that cannot join a database transaction (the
-- recipient-correction trigger clears claims, so a correction in that
-- residual window additionally causes the fenced markSent to report a
-- lost claim and the corrected row to be re-sent to the right
-- recipient; the idempotency key is recipient-scoped, so that re-send
-- is not deduped away).
--
-- Return-type change requires DROP + CREATE (create or replace cannot
-- change a function's return type). Empty result set = claim lost —
-- the worker must not invoke the provider.

drop function public.renew_notification_claim(uuid, uuid);

create function public.renew_notification_claim(
  p_notification_id uuid,
  p_claimant uuid
) returns table (recipient text)
language plpgsql
as $$
begin
  return query
  update public.notifications n
    set claimed_at = now()
    where n.notification_id = p_notification_id
      and n.claimed_by = p_claimant
      and n.delivery_status = 'pending'
    returning n.recipient;
end;
$$;

revoke all on function public.renew_notification_claim(uuid, uuid) from public;
grant execute on function public.renew_notification_claim(uuid, uuid) to service_role;
