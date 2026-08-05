-- Checkmate AI Receptionist — businesses: reconcile stale pending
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
-- Two DIFFERENT failure modes, handled two DIFFERENT ways — not one
-- generic "cancel it" response:
--
--   1. Channel still enabled, recipient is just wrong (a typo'd/outdated
--      phone or email got corrected): CORRECT the row's recipient in
--      place and leave it delivery_status = 'pending' — the business
--      still wants that channel used, just to the right address, so this
--      is "fix it, still send it," not "cancel it." Nothing has been sent
--      yet, so there's no history lost by updating the address in place —
--      unlike mutating already-happened call data (see PILOT_CONFIG.md's
--      "Disabling a storage setting on an existing business does not
--      retroactively purge..." limitation, a genuinely different,
--      higher-stakes case this deliberately does NOT do the same thing
--      for).
--   2. Channel disabled entirely: there IS no valid recipient to correct
--      to (notifications.recipient is NOT NULL, and a disabled channel
--      has no "expected" value at all), so this case genuinely has to
--      cancel — delivery_status = 'failed' with a clear failure_reason.
--
-- An earlier version of this migration cancelled BOTH cases the same way.
-- That broke case 1 specifically: notifications has UNIQUE(call_id, type)
-- as its Phase 7 webhook-retry idempotency key (see the initial schema
-- migration's comment on it) — a row cancelled to 'failed' still occupies
-- that (call_id, type) slot forever, permanently blocking any future
-- corrected insert for that same call and channel. Correcting the
-- existing row in place (case 1) rather than cancelling-and-relying-on-a-
-- fresh-insert sidesteps that entirely: there is no new insert to be
-- blocked, because there is no new row.
--
-- Case 2's cancellation is intentionally PERMANENT, not a pause — an
-- earlier version of this migration also auto-resurrected case-2 rows
-- when their channel was later re-enabled, on the theory that disabling a
-- channel is often a temporary "pause SMS for a while," not "never use
-- SMS again." That reasoning had a real flaw: notifications_recipient_check
-- (20260805150000) fires on INSERT too, so no notification can ever be
-- QUEUED while its channel is disabled — every row case 2 cancels was
-- necessarily queued BEFORE the disable, while the channel was still on,
-- not "during the pause." A channel can stay disabled for an arbitrary
-- length of time before being re-enabled — hours, or months — and
-- resurrection had no age awareness at all: re-enabling a channel would
-- silently flip every notification it had ever cancelled back to
-- 'pending', regardless of how stale the underlying call/lead context
-- had become by then, with no cutoff and no operator confirmation.
-- Sending months-old "you have a new buyer lead" information as if it
-- just happened is a real correctness problem, not just a technical one
-- — and there's no confirmed requirement anywhere in this project for
-- what "too stale to resurrect" means, so picking an arbitrary threshold
-- here would be inventing a product rule, not implementing one. Removed
-- rather than guessed at: re-enabling a channel today does nothing
-- automatic to previously cancelled notifications. If a resurrect-with-
-- staleness-awareness (or an explicit operator-approval flow) is ever
-- wanted, that's a deliberate future feature to design against a real
-- requirement — see PILOT_CONFIG.md's "Known limitations" note on this.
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
  -- Case 2 (disabled channel): no valid recipient exists to correct to,
  -- so this is unconditionally a cancellation — and, per the comment
  -- above, a permanent one. Nothing in this trigger ever reverses it.
  update public.notifications
  set delivery_status = 'failed',
      failure_reason = 'business disabled this notification channel after this notification was queued'
  where business_id = new.business_id
    and delivery_status = 'pending'
    and not (type = any(new.notification_channels));

  -- Case 1 (channel still enabled, recipient stale): correct the address
  -- in place. delivery_status is deliberately left untouched here — these
  -- rows are already 'pending' (that's what the WHERE clause selects),
  -- and they stay 'pending': nothing was cancelled, so there's nothing to
  -- reset. Updating `recipient` re-fires notifications_recipient_check
  -- (BEFORE UPDATE OF recipient) on this same statement, which is a
  -- harmless, consistent no-op here: both this trigger and that one
  -- compute "the correct recipient for this type" the same way from the
  -- same (already-current, since this is an AFTER trigger) businesses
  -- row.
  update public.notifications
  set recipient = case type
        when 'sms' then new.notification_recipient_phone
        when 'email' then new.notification_recipient_email
      end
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

-- No explicit GRANT EXECUTE needed, plain SECURITY INVOKER — same
-- reasoning as every other trigger function in this project: only
-- service_role ever writes to businesses, and it already has full,
-- RLS-bypassing access to notifications too, so no privilege escalation
-- is needed to run these UPDATEs.

create trigger businesses_invalidate_stale_pending_notifications
  after update of notification_channels, notification_recipient_phone, notification_recipient_email on businesses
  for each row
  when (
    new.notification_channels is distinct from old.notification_channels
    or new.notification_recipient_phone is distinct from old.notification_recipient_phone
    or new.notification_recipient_email is distinct from old.notification_recipient_email
  )
  execute function public.invalidate_stale_pending_notifications();
