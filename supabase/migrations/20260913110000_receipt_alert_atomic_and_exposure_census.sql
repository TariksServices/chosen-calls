-- Review pass 17 (2026-09-13), findings 3, 5 (function side), 8, 12, 14.
--
-- (3) apply_sms_delivery_receipt now INSERTS the operator alert itself,
-- in the same transaction as the row flip, and returns its alert_id.
-- The route used to flip the row through this function and then
-- enqueue the alert in a second HTTP write; a failure between the two
-- lost the alert for good, because the flip is fenced and no later
-- receipt reaches that branch again. p_operator_recipient NULL = no
-- alert row (the caller logs that loudly).
-- (5) the same function is what the receipt SWEEP applies Twilio-polled
-- statuses through (src/lib/receiptSweep.ts) — one fencing rule.
-- (8) operator_alerts gets row-level security (no policies: service
-- role only, like data_purge_audit_log), and client_role_exposure()
-- lets the daily drift cron compare what anon/authenticated can touch
-- against the allowlist — the project's defaults hand dashboard roles
-- privileges on every new object unless someone remembers the revoke
-- (changing those defaults was refused by the platform: 42501).
-- (12) claim_operator_alert(p_alert_id): the immediate-send claim in
-- database time, not the worker's clock.
-- (14) provider_message_id becomes UNIQUE (partial) so a double write
-- is an error, never a receipt applied to an arbitrary row.

alter table public.operator_alerts enable row level security;

drop index if exists public.idx_notifications_provider_message_id;
create unique index idx_notifications_provider_message_id
  on public.notifications (provider_message_id)
  where provider_message_id is not null;

create function public.claim_operator_alert(p_alert_id uuid, p_lease_seconds integer)
returns setof public.operator_alerts
language sql
as $$
  update public.operator_alerts a
     set next_attempt_at = now() + make_interval(secs => greatest(30, p_lease_seconds))
   where a.alert_id = p_alert_id
     and a.delivery_status = 'pending'
     and a.next_attempt_at <= now()
  returning a.*;
$$;
revoke all on function public.claim_operator_alert(uuid, integer) from public, anon, authenticated;
grant execute on function public.claim_operator_alert(uuid, integer) to service_role;

drop function public.apply_sms_delivery_receipt(text, text, text, text);

create function public.apply_sms_delivery_receipt(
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
        values ('sms-undelivered:' || v_row.notification_id::text, 'sms_undelivered', p_operator_recipient, v_body)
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

-- Zero-window deploy: the web service still running the previous code
-- calls the 4-argument form until it redeploys. Keep it as a thin
-- wrapper (no operator alert — the new code passes the recipient) so no
-- receipt fails for lack of a function during the rollout.
create function public.apply_sms_delivery_receipt(
  p_provider_message_id text,
  p_provider_status text,
  p_error_code text,
  p_error_message text
) returns table (notification_id uuid, business_id uuid, call_id uuid, sent_time timestamptz, transition text)
language sql
as $$
  select r.notification_id, r.business_id, r.call_id, r.sent_time, r.transition
    from public.apply_sms_delivery_receipt(p_provider_message_id, p_provider_status, p_error_code, p_error_message, null) r;
$$;
revoke all on function public.apply_sms_delivery_receipt(text, text, text, text) from public, anon, authenticated;
grant execute on function public.apply_sms_delivery_receipt(text, text, text, text) to service_role;

-- What the dashboard roles can touch, for the daily census. Trigger
-- functions (uncallable directly) and extension-owned functions are
-- excluded; everything else is reported and compared in TypeScript
-- against the allowlist (src/lib/agentDriftAlert.ts).
create function public.client_role_exposure()
returns table (kind text, object_name text, detail text)
language sql
stable
as $$
  select 'rls_disabled'::text, c.relname::text, ''::text
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity
  union all
  select 'table_grant', c.relname::text, r.role_name || ':' || p.priv
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    cross join (values ('anon'), ('authenticated')) as r(role_name)
    cross join (values ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) as p(priv)
   where n.nspname = 'public' and c.relkind in ('r', 'v', 'm')
     and has_table_privilege(r.role_name, c.oid, p.priv)
  union all
  select 'function_exec', n.nspname || '.' || pr.proname || '(' || pg_get_function_identity_arguments(pr.oid) || ')', r.role_name
    from pg_proc pr join pg_namespace n on n.oid = pr.pronamespace
    cross join (values ('anon'), ('authenticated')) as r(role_name)
   where n.nspname in ('public', 'private')
     and pr.prorettype <> 'trigger'::regtype
     and not exists (select 1 from pg_depend d where d.objid = pr.oid and d.deptype = 'e')
     and has_function_privilege(r.role_name, pr.oid, 'execute');
$$;
revoke all on function public.client_role_exposure() from public, anon, authenticated;
grant execute on function public.client_role_exposure() to service_role;
