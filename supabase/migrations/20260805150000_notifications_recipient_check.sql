-- Checkmate AI Receptionist — notifications: recipient/businesses check
--
-- Rejects an insert/update to notifications where NEW.recipient doesn't
-- match the referenced business's configured recipient for NEW.type — the
-- business's notification_recipient_phone for an 'sms' notification, or
-- notification_recipient_email for an 'email' one. Same cross-table-lookup
-- reasoning as the two calls triggers above: a CHECK constraint cannot
-- join to businesses, so this has to be a trigger.
--
-- Deliberately type-aware, not "matches either configured recipient": a
-- weaker "recipient is one of notification_recipient_phone OR
-- notification_recipient_email, regardless of type" check would still let
-- an 'sms' notification through with an email address as its recipient
-- (or vice versa) as long as SOME business field happened to equal it —
-- exactly the kind of misrouted-notification bug this trigger exists to
-- catch, not paper over.

create function public.reject_notification_recipient_mismatch() returns trigger
language plpgsql
as $$
declare
  v_notification_recipient_phone text;
  v_notification_recipient_email text;
  v_expected text;
begin
  select notification_recipient_phone, notification_recipient_email
    into v_notification_recipient_phone, v_notification_recipient_email
    from public.businesses
    where business_id = new.business_id;

  -- Same reasoning as the calls triggers' "not found" guard: FK
  -- enforcement runs AFTER before-row triggers, not before, so a
  -- nonexistent business_id can still reach this function's body.
  if not found then
    raise exception 'notifications row references business_id % which does not exist in businesses', new.business_id;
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
    raise exception 'notification % has recipient % (type %) which does not match business %''s configured % recipient %', new.notification_id, new.recipient, new.type, new.business_id, new.type, v_expected;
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
