-- 2026-09-11: SMS delivery receipts — "sent" stops meaning "delivered".
--
-- Incident: a lead text left Twilio at 09:44 ET, Twilio accepted it, and
-- the recipient's carrier refused it (error 30007, carrier violation).
-- The notifications row said "sent"; nothing anywhere noticed. A client
-- losing a lead and never knowing is the worst outcome this product can
-- have, so the provider's delivery receipt now lands here:
--
--   delivered_at     when the carrier confirmed delivery (receipt time)
--   provider_status  the provider's last reported status, verbatim
--   'undelivered'    a NEW delivery_status: the provider ACCEPTED the
--                    message (sent_time stays) and later reported it
--                    undelivered/failed. Distinct from 'failed', which
--                    means the provider never accepted it.
--
-- Receipts are applied through apply_sms_delivery_receipt(), keyed by
-- provider_message_id, fenced on the current status so an out-of-order
-- or duplicate callback can never regress a row (a 'delivered' receipt
-- after 'undelivered' is a no-op, and vice versa). Undelivered rows are
-- NOT re-queued automatically: the same content into the same carrier
-- filter bounces again and burns sender reputation. The receiver route
-- (src/routes/twilioSmsStatus.ts) texts the operator instead; the row's
-- failure_reason carries the provider's error for the dashboard.

alter table public.notifications
  add column delivered_at timestamptz,
  add column provider_status text;

comment on column public.notifications.delivered_at is
  'Provider delivery receipt time (Twilio StatusCallback "delivered"). NULL = no confirmation yet; sent_time alone means only that the provider accepted the message.';
comment on column public.notifications.provider_status is
  'Last provider-reported message status, verbatim (queued/sent/delivered/undelivered/failed). Informational; delivery_status is the authoritative state.';

alter table public.notifications
  drop constraint notifications_delivery_status_check,
  drop constraint notifications_failure_reason_implies_failed;

alter table public.notifications
  add constraint notifications_delivery_status_check
    check (delivery_status in ('pending', 'sent', 'failed', 'undelivered')),
  -- failure_reason is non-null exactly when the row is failed OR undelivered.
  add constraint notifications_failure_reason_implies_failed
    check (failure_reason is null or delivery_status in ('failed', 'undelivered')),
  add constraint notifications_undelivered_requires_sent_time_and_reason
    check (delivery_status <> 'undelivered' or (sent_time is not null and failure_reason is not null)),
  add constraint notifications_delivered_requires_sent
    check (delivered_at is null or delivery_status = 'sent');

create index idx_notifications_provider_message_id
  on public.notifications (provider_message_id)
  where provider_message_id is not null;

create function public.apply_sms_delivery_receipt(
  p_provider_message_id text,
  p_provider_status text,
  p_error_code text,
  p_error_message text
) returns table (notification_id uuid, business_id uuid, call_id uuid, sent_time timestamptz, transition text)
language plpgsql
as $$
declare
  v_row public.notifications%rowtype;
  v_transition text;
begin
  if p_provider_message_id is null or p_provider_message_id = '' or p_provider_status is null then
    return;
  end if;
  select * into v_row
    from public.notifications n
   where n.provider_message_id = p_provider_message_id
     and n.type = 'sms'
   for update;
  if not found then
    return;
  end if;

  if p_provider_status = 'delivered' then
    if v_row.delivery_status = 'sent' and v_row.delivered_at is null then
      update public.notifications n
         set delivered_at = now(), provider_status = 'delivered'
       where n.notification_id = v_row.notification_id;
      v_transition := 'delivered';
    else
      v_transition := 'noop';
    end if;
  elsif p_provider_status in ('undelivered', 'failed') then
    if v_row.delivery_status = 'sent' and v_row.delivered_at is null then
      update public.notifications n
         set delivery_status = 'undelivered',
             provider_status = p_provider_status,
             failure_reason = format(
               'provider reported %s%s%s',
               p_provider_status,
               case when p_error_code is not null and p_error_code <> '' then ' (error ' || p_error_code || ')' else '' end,
               case when p_error_message is not null and p_error_message <> '' then ': ' || p_error_message else '' end
             )
       where n.notification_id = v_row.notification_id;
      v_transition := 'undelivered';
    else
      v_transition := 'noop';
    end if;
  else
    -- queued / sending / sent: informational only, never a state change.
    update public.notifications n
       set provider_status = p_provider_status
     where n.notification_id = v_row.notification_id
       and n.delivery_status = 'sent'
       and n.delivered_at is null;
    v_transition := 'noop';
  end if;

  return query select v_row.notification_id, v_row.business_id, v_row.call_id, v_row.sent_time, v_transition;
end;
$$;

-- Same client-lockdown posture as every service function.
revoke execute on function public.apply_sms_delivery_receipt(text, text, text, text) from anon, authenticated;
