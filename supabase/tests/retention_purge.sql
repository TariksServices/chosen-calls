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
-- Business A also has calls_recorded/store_recordings enabled (with the
-- matching legal-review fingerprint, same pattern as
-- storage_preference_purge.sql) so its expired call below can legally
-- carry a recording_url — needed to exercise the retention purge's
-- recording-deletion enqueue (20260805183000).
insert into businesses (
  business_id, name, greeting, notification_recipient_phone, notification_recipient_email, data_retention_days,
  calls_recorded, store_recordings, recording_legal_review_confirmed, recording_legal_review_approved_fingerprint
)
values
  ('00000000-0000-0000-0000-0000000000d1', 'Retention Test A', 'Hi, this is an automated assistant.', '+15555550100', 'a@example.com', 1,
   true, true, true,
   encode(digest(concat_ws('|', 'calls_recorded=true', 'store_recordings=true', 'store_transcripts=false', 'store_summaries=false', 'data_retention_days=1'), 'sha256'), 'hex')),
  ('00000000-0000-0000-0000-0000000000d2', 'Retention Test B', 'Hi, this is an automated assistant.', '+15555550100', 'b@example.com', 365,
   false, false, false, null);

-- Business A's caller profiles are inserted BEFORE its calls so the
-- calls can reference them via caller_id — since 20260808150000 the
-- callers sweep keys on the calls.caller_id linkage (not a phone-column
-- comparison) and ages against last_contact_at (not created_at), so the
-- seeds must set exactly those two things. Both profiles are equally
-- "old" by last_contact_at (400 days — far past A's 1-day retention
-- floor): only their relationship to a surviving call may decide their
-- fate. caller-c9 is linked ONLY to the expired call (f1) and should be
-- swept once that call is gone; caller-c7 is linked to the FRESH call
-- (f2) and must survive despite the identical age.
insert into callers (caller_id, business_id, phone, created_at, last_contact_at)
values
  ('00000000-0000-0000-0000-0000000000c9', '00000000-0000-0000-0000-0000000000d1', '+15555559999', now() - interval '400 days', now() - interval '400 days'),
  ('00000000-0000-0000-0000-0000000000c7', '00000000-0000-0000-0000-0000000000d1', '+15555557777', now() - interval '400 days', now() - interval '400 days');

-- Business A: one expired call (2 days old, linked to caller-c9 who has
-- NO other calls — their profile should be swept), one fresh call
-- (today, linked to caller-c7 who should survive because this call
-- does). The expired call carries a recording_url — the pointer the
-- retention purge must enqueue for real deletion before it deletes this
-- row. recording_url is a flat object key (20260805184000), never a path.
insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_phone, caller_category, recording_url, caller_id)
values
  ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-0000000000d1', 'test-retention-expired', now() - interval '2 days', '+15555550100', '+15555559999', 'buyer', '00000000-0000-0000-0000-0000000000f1.mp3', '00000000-0000-0000-0000-0000000000c9'),
  ('00000000-0000-0000-0000-0000000000f2', '00000000-0000-0000-0000-0000000000d1', 'test-retention-fresh', now(), '+15555550100', '+15555557777', 'buyer', null, '00000000-0000-0000-0000-0000000000c7');

-- Business B: a call that LOOKS old by absolute age (2 days) but is well
-- within B's own 365-day retention window — must survive. This is the
-- actual point of "tenant-scoped": age alone doesn't determine expiry,
-- age relative to THAT business's own setting does.
insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
values
  ('00000000-0000-0000-0000-0000000000f3', '00000000-0000-0000-0000-0000000000d2', 'test-retention-b-old-but-fresh', now() - interval '2 days', '+15555550100', 'buyer');

-- A caller on business B (20260805180000, the tenant-scoped floor fix):
-- last contact 100 days ago, zero remaining calls. Under the OLD fixed
-- 1-day floor this would have been swept (100 days > 1 day). Under B's
-- own 365-day retention, it must survive — this is the exact case the
-- fix exists for, distinct from Test 4's age-doesn't-matter point below
-- (which uses business A, whose 1-day retention happens to equal the old
-- fixed floor's value and so can't distinguish the two).
-- last_contact_at is set explicitly: since 20260808150000 the sweep's
-- age floor reads it, not created_at (which defaults last_contact_at to
-- now() and would make this test vacuous).
insert into callers (business_id, phone, created_at, last_contact_at)
values
  ('00000000-0000-0000-0000-0000000000d2', '+15555556666', now() - interval '100 days', now() - interval '100 days');

-- A lead and a notification on the expired call, to confirm cascade
-- deletion actually happens rather than leaving orphaned rows.
insert into leads (lead_id, business_id, call_id, lead_type)
values ('00000000-0000-0000-0000-0000000001a1', '00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000f1', 'buyer');

insert into notifications (notification_id, business_id, call_id, type, recipient)
values ('00000000-0000-0000-0000-0000000001a2', '00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000f1', 'sms', '+15555550100');

-- (caller-c9 / caller-c7 — the equally-old linked pair Test 4 checks —
-- are seeded ABOVE the calls insert so f1/f2 can reference them by
-- caller_id.)
-- A third profile (20260805179000): freshly created, zero calls at all —
-- the mid-ingestion race the age-floor guard exists to protect against.
-- Without the floor, this caller would be swept by the same "zero
-- remaining calls" logic as caller-c9 above despite being seconds old.
-- last_contact_at takes its now() default — the floor reads it.
insert into callers (business_id, phone, created_at)
values
  ('00000000-0000-0000-0000-0000000000d1', '+15555558888', now());

-- An expired webhook_events row on business A.
insert into webhook_events (webhook_event_id, business_id, event_type, elevenlabs_conversation_id, received_at, raw_payload)
values ('00000000-0000-0000-0000-0000000001a3', '00000000-0000-0000-0000-0000000000d1', 'post_call_transcription', 'test-retention-webhook', now() - interval '2 days', '{}'::jsonb);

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
  select exists(select 1 from leads where lead_id = '00000000-0000-0000-0000-0000000001a1') into v_lead_exists;
  select exists(select 1 from notifications where notification_id = '00000000-0000-0000-0000-0000000001a2') into v_notification_exists;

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
-- Test 4: callers is swept based on "any remaining calls linked via
-- caller_id" (20260808150000), not age. Both profiles here are equally
-- "old" by last_contact_at (400 days) — only their relationship to a
-- surviving call determines the outcome.
-- ---------------------------------------------------------------------
do $$
declare
  v_orphaned_caller_exists boolean;
  v_linked_caller_exists boolean;
  v_audit_callers_count integer;
begin
  select exists(select 1 from callers where business_id = '00000000-0000-0000-0000-0000000000d1' and phone = '+15555559999') into v_orphaned_caller_exists;
  if v_orphaned_caller_exists then
    raise exception 'TEST FAILED: caller +15555559999 (caller-c9) was only ever linked to the now-expired call (f1) and should have been swept — last_contact_at age alone (400 days) is not the deciding signal, "no remaining linked calls" is';
  end if;

  select exists(select 1 from callers where business_id = '00000000-0000-0000-0000-0000000000d1' and phone = '+15555557777') into v_linked_caller_exists;
  if not v_linked_caller_exists then
    raise exception 'TEST FAILED: caller +15555557777 (caller-c7) is linked via caller_id to the FRESH call (f2), which survives — their profile must survive too, despite an equally old last_contact_at';
  end if;

  select count(*) into v_audit_callers_count from data_purge_audit_log
    where business_id = '00000000-0000-0000-0000-0000000000d1' and purge_type = 'retention_expiry' and table_name = 'callers';
  if v_audit_callers_count is distinct from 1 then
    raise exception 'TEST FAILED: expected exactly 1 audit row for the callers sweep, got %', v_audit_callers_count;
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
  select exists(select 1 from webhook_events where webhook_event_id = '00000000-0000-0000-0000-0000000001a3') into v_webhook_exists;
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

-- ---------------------------------------------------------------------
-- Test 5b (20260805181000/20260805183000): the expired call's
-- recording_url was enqueued into pending_recording_deletions BEFORE the
-- calls row that carried it was deleted — proving the retention purge
-- doesn't lose the pointer the way a bare DELETE would. The fresh call
-- (f2, recording_url null) contributes nothing to the queue.
-- ---------------------------------------------------------------------
do $$
declare
  v_pending_count integer;
  v_pending_path text;
  v_pending_reason text;
begin
  select count(*) into v_pending_count
    from pending_recording_deletions
    where business_id = '00000000-0000-0000-0000-0000000000d1';
  if v_pending_count is distinct from 1 then
    raise exception 'TEST FAILED: expected exactly 1 pending_recording_deletions row (the expired call''s recording), got %', v_pending_count;
  end if;

  select storage_object_key, reason into v_pending_path, v_pending_reason
    from pending_recording_deletions
    where business_id = '00000000-0000-0000-0000-0000000000d1';
  if v_pending_path is distinct from '00000000-0000-0000-0000-0000000000f1.mp3' then
    raise exception 'TEST FAILED: pending_recording_deletions.storage_object_key should be the expired call''s real recording_url, got %', v_pending_path;
  end if;
  if v_pending_reason is distinct from 'retention_expiry' then
    raise exception 'TEST FAILED: pending_recording_deletions.reason should be retention_expiry, got %', v_pending_reason;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 6 (20260805179000, the age-floor guard): a caller created moments
-- ago with zero calls at all must survive this run, even though "zero
-- remaining calls" is exactly the predicate that swept caller +15555559999
-- above. Only their age differs — this is the mid-ingestion race the
-- floor exists to protect against.
-- ---------------------------------------------------------------------
do $$
declare
  v_fresh_caller_exists boolean;
begin
  select exists(select 1 from callers where business_id = '00000000-0000-0000-0000-0000000000d1' and phone = '+15555558888') into v_fresh_caller_exists;
  if not v_fresh_caller_exists then
    raise exception 'TEST FAILED: a caller created moments ago with zero calls should NOT be swept — the age floor exists precisely to protect a profile that hasn''t had time to get its call row written yet';
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 7 (20260805180000, the tenant-scoped floor fix): a 100-day-old,
-- call-less caller on business B (365-day retention) must survive —
-- proving the floor now tracks each business's own data_retention_days,
-- not a fixed global value that would have swept this caller at 1 day.
-- ---------------------------------------------------------------------
do $$
declare
  v_b_caller_exists boolean;
begin
  select exists(select 1 from callers where business_id = '00000000-0000-0000-0000-0000000000d2' and phone = '+15555556666') into v_b_caller_exists;
  if not v_b_caller_exists then
    raise exception 'TEST FAILED: a 100-day-old, call-less caller on a business with 365-day retention should NOT be swept — the floor must track the business''s own data_retention_days, not a fixed value shorter than that';
  end if;
end;
$$;

rollback;
