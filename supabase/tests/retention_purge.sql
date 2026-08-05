-- Invariant tests for purge_expired_data()
-- (supabase/migrations/20260805173000_retention_enforcement.sql)
--
-- Everything below runs inside one transaction and is rolled back
-- unconditionally at the end — see supabase/tests/README.md.

begin;

-- Business A: short retention (1 day), so a call from 2 days ago is
-- expired and a call from today is not. Business B: long retention (365
-- days), used purely for cross-tenant isolation — its old-looking call
-- must survive even though business A's purge runs in the same
-- statement.
insert into businesses (business_id, name, greeting, notification_recipient_phone, notification_recipient_email, data_retention_days)
values
  ('00000000-0000-0000-0000-0000000000d1', 'Retention Test A', 'Hi, this is an automated assistant.', '+15555550100', 'a@example.com', 1),
  ('00000000-0000-0000-0000-0000000000d2', 'Retention Test B', 'Hi, this is an automated assistant.', '+15555550100', 'b@example.com', 365);

-- Business A: one expired call (2 days old), one fresh call (today).
insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
values
  ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-0000000000d1', 'test-retention-expired', now() - interval '2 days', '+15555550100', 'buyer'),
  ('00000000-0000-0000-0000-0000000000f2', '00000000-0000-0000-0000-0000000000d1', 'test-retention-fresh', now(), '+15555550100', 'buyer');

-- Business B: a call that LOOKS old by absolute age (2 days) but is well
-- within B's own 365-day retention window — must survive. This is the
-- actual point of "tenant-scoped": age alone doesn't determine expiry,
-- age relative to THAT business's own setting does.
insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
values
  ('00000000-0000-0000-0000-0000000000f3', '00000000-0000-0000-0000-0000000000d2', 'test-retention-b-old-but-fresh', now() - interval '2 days', '+15555550100', 'buyer');

-- A lead and a notification on the expired call, to confirm cascade
-- deletion actually happens rather than leaving orphaned rows.
insert into leads (lead_id, business_id, call_id, lead_type)
values ('00000000-0000-0000-0000-000000001a1', '00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000f1', 'buyer');

insert into notifications (notification_id, business_id, call_id, type, recipient)
values ('00000000-0000-0000-0000-000000001a2', '00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000f1', 'sms', '+15555550100');

-- A caller profile, to confirm this table is genuinely untouched (no
-- expiry logic exists for it — see the migration's comment on why).
insert into callers (business_id, phone, created_at)
values ('00000000-0000-0000-0000-0000000000d1', '+15555559999', now() - interval '400 days');

-- An expired webhook_events row on business A.
insert into webhook_events (webhook_event_id, business_id, event_type, elevenlabs_conversation_id, received_at, raw_payload)
values ('00000000-0000-0000-0000-000000001a3', '00000000-0000-0000-0000-0000000000d1', 'post_call_transcription', 'test-retention-webhook', now() - interval '2 days', '{}'::jsonb);

select public.purge_expired_data();

-- ---------------------------------------------------------------------
-- Test 1: the expired call is gone; the fresh call in the SAME business
-- survives.
-- ---------------------------------------------------------------------
do $$
declare
  v_expired_exists boolean;
  v_fresh_exists boolean;
begin
  select exists(select 1 from calls where call_id = '00000000-0000-0000-0000-0000000000f1') into v_expired_exists;
  select exists(select 1 from calls where call_id = '00000000-0000-0000-0000-0000000000f2') into v_fresh_exists;

  if v_expired_exists then
    raise exception 'TEST FAILED: expired call (2 days old, 1-day retention) should have been deleted';
  end if;
  if not v_fresh_exists then
    raise exception 'TEST FAILED: fresh call (today, 1-day retention) should NOT have been deleted';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 2: cascade — the lead and notification on the expired call are
-- gone too, with no separate purge logic needed for them.
-- ---------------------------------------------------------------------
do $$
declare
  v_lead_exists boolean;
  v_notification_exists boolean;
begin
  select exists(select 1 from leads where lead_id = '00000000-0000-0000-0000-000000001a1') into v_lead_exists;
  select exists(select 1 from notifications where notification_id = '00000000-0000-0000-0000-000000001a2') into v_notification_exists;

  if v_lead_exists then
    raise exception 'TEST FAILED: lead attached to an expired call should have cascade-deleted';
  end if;
  if v_notification_exists then
    raise exception 'TEST FAILED: notification attached to an expired call should have cascade-deleted';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 3: cross-tenant isolation — business B's old-but-within-window
-- call must survive, even though business A's shorter retention purged
-- something in the same function call.
-- ---------------------------------------------------------------------
do $$
declare
  v_b_call_exists boolean;
begin
  select exists(select 1 from calls where call_id = '00000000-0000-0000-0000-0000000000f3') into v_b_call_exists;
  if not v_b_call_exists then
    raise exception 'TEST FAILED (cross-tenant isolation): business B call is 2 days old but B''s retention is 365 days — must not have been deleted';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 4: callers is never touched — no expiry logic exists for it.
-- ---------------------------------------------------------------------
do $$
declare
  v_caller_exists boolean;
begin
  select exists(select 1 from callers where business_id = '00000000-0000-0000-0000-0000000000d1' and phone = '+15555559999') into v_caller_exists;
  if not v_caller_exists then
    raise exception 'TEST FAILED: callers must never be purged by this function (see the migration''s comment on why) — the 400-day-old caller profile was deleted anyway';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 5: expired webhook_events row is deleted, and the purge was
-- actually logged to data_purge_audit_log.
-- ---------------------------------------------------------------------
do $$
declare
  v_webhook_exists boolean;
  v_audit_calls_count integer;
  v_audit_webhook_count integer;
begin
  select exists(select 1 from webhook_events where webhook_event_id = '00000000-0000-0000-0000-000000001a3') into v_webhook_exists;
  if v_webhook_exists then
    raise exception 'TEST FAILED: expired webhook_events row should have been deleted';
  end if;

  select count(*) into v_audit_calls_count from data_purge_audit_log
    where business_id = '00000000-0000-0000-0000-0000000000d1' and purge_type = 'retention_expiry' and table_name = 'calls';
  select count(*) into v_audit_webhook_count from data_purge_audit_log
    where business_id = '00000000-0000-0000-0000-0000000000d1' and purge_type = 'retention_expiry' and table_name = 'webhook_events';

  if v_audit_calls_count is distinct from 1 or v_audit_webhook_count is distinct from 1 then
    raise exception 'TEST FAILED: expected exactly one audit row each for calls and webhook_events, got % and %', v_audit_calls_count, v_audit_webhook_count;
  end if;
end;
$$;

rollback;
