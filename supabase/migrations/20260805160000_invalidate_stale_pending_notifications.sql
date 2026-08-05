-- Checkmate AI Receptionist — businesses: cascade-invalidate stale pending
-- notifications on a notification-config change
--
-- notifications_recipient_check (20260805150000) only validates a
-- notifications row at the moment it's inserted or its own recipient/type
-- is updated — it says nothing about what happens when the BUSINESS's
-- notification_channels / notification_recipient_phone /
-- notification_recipient_email change afterward. Without this migration, a
-- notification queued (delivery_status = 'pending') under the old config
-- stays exactly as it was: if an operator corrects a mistaken recipient or
-- disables a channel, that already-queued row still has the OLD recipient
-- and would still be sent to it once the (not yet built) Phase 11 sending
-- worker processes it — sending caller information to a recipient the
-- business no longer intends to receive it, or a channel it's no longer
-- using. Silently doing nothing here would be strictly worse than the RLS
-- gap this whole file's siblings exist to close: the caller-data leak
-- would happen through the CORRECT, RLS-approved backend path, not a
-- policy bug.
--
-- The fix cancels the affected pending rows rather than deleting them:
-- setting delivery_status = 'failed' with a clear failure_reason is a
-- status change on a not-yet-sent row, not a deletion of real data — no
-- data-loss risk the way retroactively purging already-stored calls data
-- would carry (see PILOT_CONFIG.md's "Disabling a storage setting on an
-- existing business does not retroactively purge..." limitation, which
-- deliberately does NOT do this for that different, higher-stakes case).
-- The row stays in the table, fully auditable, and — because
-- delivery_status is no longer 'pending' — the future sending worker has
-- no reason to ever pick it up.
--
-- AFTER, not BEFORE: this is a side effect on a DIFFERENT table
-- (notifications), not a validation of the businesses row being written —
-- the standard split between BEFORE triggers (validate/modify the row
-- itself) and AFTER triggers (react to a row that's already committed
-- within the transaction).

create function public.invalidate_stale_pending_notifications() returns trigger
language plpgsql
as $$
begin
  update public.notifications
  set delivery_status = 'failed',
      failure_reason = 'business notification configuration (channel or recipient) changed after this notification was queued — cancelled to avoid delivering to a stale recipient'
  where business_id = new.business_id
    and delivery_status = 'pending'
    and (
      not (type = any(new.notification_channels))
      or recipient is distinct from (
        case type
          when 'sms' then new.notification_recipient_phone
          when 'email' then new.notification_recipient_email
        end
      )
    );
  return new;
end;
$$;

-- No explicit GRANT EXECUTE needed, plain SECURITY INVOKER — same
-- reasoning as every other trigger function in this project: only
-- service_role ever writes to businesses, and it already has full,
-- RLS-bypassing access to notifications too, so no privilege escalation
-- is needed to run this UPDATE.

create trigger businesses_invalidate_stale_pending_notifications
  after update of notification_channels, notification_recipient_phone, notification_recipient_email on businesses
  for each row
  when (
    new.notification_channels is distinct from old.notification_channels
    or new.notification_recipient_phone is distinct from old.notification_recipient_phone
    or new.notification_recipient_email is distinct from old.notification_recipient_email
  )
  execute function public.invalidate_stale_pending_notifications();
