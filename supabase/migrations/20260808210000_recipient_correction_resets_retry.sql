-- Checkmate AI Receptionist — recipient correction resets the retry
-- schedule
--
-- 20260808200000 added next_attempt_at backoff, but the recipient-
-- correction path (invalidate_stale_pending_notifications case 1, last
-- replaced in 20260808180000) left it untouched: a wrong phone/email
-- corrected while its row was backed off stayed invisible to the claim
-- query until the OLD destination's delay expired — up to an hour of
-- silence on a lead notification the operator just fixed.
--
-- The correction now resets next_attempt_at (immediately eligible) AND
-- attempts, an explicit decision, not an accident: the attempt history
-- belonged to the wrong destination — every one of those failures was
-- against an address the business never intended — so the corrected
-- destination gets the full retry budget rather than inheriting
-- another address's failures. Case 2 (channel disabled → cancelled) is
-- unchanged: a cancelled row has no retry schedule left to reset.
--
-- New migration replacing a previously-created function, not an edit —
-- established append-only policy (20260805174000). Everything except
-- the two reset columns is unchanged from 20260808180000's version
-- (see that file for the full case-1/case-2 and claim-clearing
-- reasoning).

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
      claimed_by = null,
      next_attempt_at = null,
      attempts = 0,
      -- Consistent audit state: zero attempts must not coexist with a
      -- last-attempt timestamp from the wrong destination's history.
      last_attempt_at = null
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
