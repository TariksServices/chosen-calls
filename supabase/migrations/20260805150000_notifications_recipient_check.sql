-- Checkmate AI Receptionist — notifications: recipient/businesses check
--
-- Rejects an insert/update to notifications where either:
--   1. the business hasn't enabled NEW.type as a notification channel at
--      all (NEW.type not present in businesses.notification_channels), or
--   2. NEW.recipient doesn't match the business's configured recipient for
--      NEW.type — notification_recipient_phone for 'sms', or
--      notification_recipient_email for 'email'.
-- These are different failure modes (channel never enabled at all, vs.
-- channel enabled but the address is wrong) and are checked — and raise —
-- separately, rather than folded into one generic mismatch. Same cross-
-- table-lookup reasoning as the two calls triggers above: a CHECK
-- constraint cannot join to businesses, so this has to be a trigger.
--
-- Deliberately type-aware for the recipient check, not "matches either
-- configured recipient": a weaker "recipient is one of
-- notification_recipient_phone OR notification_recipient_email, regardless
-- of type" check would still let an 'sms' notification through with an
-- email address as its recipient (or vice versa) as long as SOME business
-- field happened to equal it — exactly the kind of misrouted-notification
-- bug this trigger exists to catch, not paper over.
--
-- redact_last_2() (defined in 20260805140000_calls_called_phone_check.sql)
-- keeps recipient values out of raised/logged exception text — see that
-- migration's comment on it.
--
-- `for share` on the businesses lookup below closes the same check-then-
-- act race calls_storage_preference_check's comment describes in full,
-- with one extra consequence specific to this table: without the lock, a
-- notification insert can validate against the OLD recipient while a
-- concurrent business-config UPDATE (and its AFTER trigger,
-- invalidate_stale_pending_notifications, 20260805160000) runs and
-- completes first — that AFTER trigger cannot see this transaction's
-- still-uncommitted row, so it has nothing to correct/cancel, and once
-- THIS transaction commits afterward, the stale-recipient row is
-- permanently in the table with no later event that will ever reconcile
-- it. `for share` forces the ordering: either the config change commits
-- first and this insert (once unblocked) validates against the NEW
-- config, or this insert commits first and the config-change transaction
-- — now free to proceed — runs its AFTER trigger against a database state
-- that already includes this row, exactly as that trigger assumes.

create function public.reject_notification_recipient_mismatch() returns trigger
language plpgsql
as $$
declare
  v_notification_recipient_phone text;
  v_notification_recipient_email text;
  v_notification_channels text[];
  v_expected text;
begin
  select notification_recipient_phone, notification_recipient_email, notification_channels
    into v_notification_recipient_phone, v_notification_recipient_email, v_notification_channels
    from public.businesses
    where business_id = new.business_id
    for share;

  -- Same reasoning as the calls triggers' "not found" guard: FK
  -- enforcement runs AFTER before-row triggers, not before, so a
  -- nonexistent business_id can still reach this function's body.
  if not found then
    raise exception 'notifications row references business_id % which does not exist in businesses', new.business_id;
  end if;

  -- Checked before the recipient-address match below, and raised
  -- separately: a business that hasn't enabled a channel at all shouldn't
  -- get a notification through it regardless of whether the recipient
  -- address happens to be correct. Channel names ('sms'/'email') aren't
  -- contact info, so no redaction needed on this branch.
  if not (new.type = any(v_notification_channels)) then
    raise exception 'notification % has type % but business % has not enabled that notification channel (enabled channels: %)', new.notification_id, new.type, new.business_id, v_notification_channels;
  end if;

  -- notifications.type is itself constrained to 'sms'/'email' by the
  -- initial schema migration's CHECK constraint, so this CASE is
  -- exhaustive in practice; no ELSE needed — a SQL CASE expression (unlike
  -- a plpgsql CASE *statement*) returns NULL rather than raising when
  -- nothing matches, and NULL is handled correctly by the `is distinct
  -- from` check below (recipient is NOT NULL, so it always registers as a
  -- mismatch against a NULL expected value — fails closed either way).
  v_expected := case new.type
    when 'sms' then v_notification_recipient_phone
    when 'email' then v_notification_recipient_email
  end;

  -- `is distinct from`, not `<>`: notification_recipient_phone/email are
  -- both NOT NULL on businesses, so v_expected can only be NULL here via
  -- the "no matching CASE branch" fallback above — `is distinct from`
  -- keeps that case failing closed the same way it does for the calls
  -- triggers, rather than relying on `<>`'s NULL-propagates-to-false trap.
  if new.recipient is distinct from v_expected then
    raise exception 'notification % has recipient ending in "%" (type %) which does not match business %''s configured % recipient ending in "%"', new.notification_id, public.redact_last_2(new.recipient), new.type, new.business_id, new.type, public.redact_last_2(v_expected);
  end if;

  return new;
end;
$$;

-- No explicit GRANT EXECUTE needed, plain SECURITY INVOKER — same
-- reasoning as the two calls triggers above.

create trigger notifications_recipient_check
  before insert or update of recipient, type on notifications
  for each row
  execute function public.reject_notification_recipient_mismatch();
