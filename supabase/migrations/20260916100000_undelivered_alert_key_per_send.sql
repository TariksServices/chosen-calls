-- Review pass 18 (2026-09-16), finding 3: the undelivered-text operator
-- alert was keyed on notification_id alone. record_post_call_result
-- REUSES a notification row on an error->real upgrade (resets it to
-- pending with a fresh send and a fresh Twilio SID). So: placeholder
-- "call failed" text bounces (alert fires, key taken) -> real transcript
-- arrives -> the REAL lead text is sent and bounces -> the insert hits
-- the conflict, alert_id comes back null, and the route can only log
-- "operator alert NOT queued". The one text that mattered was lost with
-- no text to the operator.
--
-- Fix: key the alert per SEND — notification_id plus the provider
-- message SID. Every send has its own SID, so each bounce alerts once;
-- a duplicate receipt for the same SID still dedupes (and the
-- 'sent'-only fencing above it already makes that a noop). Everything
-- else in the function is unchanged from 20260913110000.

create or replace function public.apply_sms_delivery_receipt(
  p_provider_message_id text,
  p_provider_status text,
  p_error_code text,
  p_error_message text,
  p_operator_recipient text
) returns table (notification_id uuid, business_id uuid, call_id uuid, sent_time timestamptz, transition text, alert_id uuid)
language plpgsql
as $$
declare
  v_row public.notifications%rowtype;
  v_transition text;
  v_alert_id uuid;
  v_business_name text;
  v_body text;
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

      if p_operator_recipient is not null and p_operator_recipient <> '' then
        select b.name into v_business_name from public.businesses b where b.business_id = v_row.business_id;
        -- GSM-7 by construction: plain hyphens, no emoji. No caller data.
        v_body :=
          'Chosen Calls ALERT (' || to_char(now() at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC): a lead text to '
          || coalesce(nullif(v_business_name, ''), 'a client') || ' was NOT delivered.' || chr(10)
          || 'Carrier/provider result: ' || p_provider_status
          || case when p_error_code is not null and p_error_code <> '' then ' (Twilio error ' || p_error_code || ')' else '' end
          || '. Sent at ' || coalesce(to_char(v_row.sent_time at time zone 'UTC', 'YYYY-MM-DD HH24:MI') || ' UTC', 'unknown time') || '.' || chr(10)
          || 'The row is marked undelivered and is NOT auto-retried. Open the call in the dashboard and reach the client another way now.' || chr(10)
          || 'Reply STOP to opt out.';
        insert into public.operator_alerts (dedupe_key, kind, recipient, body)
        values ('sms-undelivered:' || v_row.notification_id::text || ':' || p_provider_message_id, 'sms_undelivered', p_operator_recipient, v_body)
        on conflict (dedupe_key) do nothing
        returning operator_alerts.alert_id into v_alert_id;
      end if;
    else
      v_transition := 'noop';
    end if;
  else
    update public.notifications n
       set provider_status = p_provider_status
     where n.notification_id = v_row.notification_id
       and n.delivery_status = 'sent'
       and n.delivered_at is null;
    v_transition := 'noop';
  end if;

  return query select v_row.notification_id, v_row.business_id, v_row.call_id, v_row.sent_time, v_transition, v_alert_id;
end;
$$;
revoke all on function public.apply_sms_delivery_receipt(text, text, text, text, text) from public, anon, authenticated;
grant execute on function public.apply_sms_delivery_receipt(text, text, text, text, text) to service_role;
