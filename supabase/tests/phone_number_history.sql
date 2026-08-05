-- Invariant tests for business_phone_number_history,
-- sync_business_phone_number_history, and the rewritten
-- calls_called_phone_check
-- (supabase/migrations/20260805140000_calls_called_phone_check.sql)
--
-- Everything below runs inside one transaction and is rolled back
-- unconditionally at the end — see supabase/tests/README.md.

begin;

insert into businesses (business_id, name, greeting, notification_recipient_phone, notification_recipient_email, phone_number)
values ('00000000-0000-0000-0000-000000002b1', 'Phone History Test', 'Hi, this is an automated assistant.', '+15555550100', 'a@example.com', '+15555550001');

-- ---------------------------------------------------------------------
-- Test 1: creating a business with a phone_number opens exactly one
-- open-ended history row.
-- ---------------------------------------------------------------------
do $$
declare
  v_row_count integer;
  v_effective_until timestamptz;
begin
  select count(*), max(effective_until) into v_row_count, v_effective_until
    from business_phone_number_history
    where business_id = '00000000-0000-0000-0000-000000002b1' and phone_number = '+15555550001';

  if v_row_count is distinct from 1 then
    raise exception 'TEST FAILED: expected exactly 1 history row after initial provisioning, got %', v_row_count;
  end if;
  if v_effective_until is not null then
    raise exception 'TEST FAILED: the initial assignment should be open-ended (effective_until null), got %', v_effective_until;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 2: a call during the CURRENT assignment period validates fine.
-- ---------------------------------------------------------------------
do $$
begin
  insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
  values ('00000000-0000-0000-0000-000000002c1', '00000000-0000-0000-0000-000000002b1', 'test-phone-history-current', now(), '+15555550001', 'buyer');
exception
  when others then
    raise exception 'TEST FAILED: a call using the CURRENT phone_number during the current assignment period should be accepted, got: %', sqlerrm;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 3: renumbering closes the old assignment and opens a new one —
-- exactly two rows now exist for this business, one closed, one open.
-- ---------------------------------------------------------------------
do $$
declare
  v_old_row_count integer;
  v_new_row_count integer;
  v_old_effective_until timestamptz;
begin
  update businesses set phone_number = '+15555550002' where business_id = '00000000-0000-0000-0000-000000002b1';

  select count(*), max(effective_until) into v_old_row_count, v_old_effective_until
    from business_phone_number_history
    where business_id = '00000000-0000-0000-0000-000000002b1' and phone_number = '+15555550001';
  if v_old_row_count is distinct from 1 or v_old_effective_until is null then
    raise exception 'TEST FAILED: old number assignment should be exactly 1 row, now closed (effective_until set) — got count=%, effective_until=%', v_old_row_count, v_old_effective_until;
  end if;

  select count(*) into v_new_row_count
    from business_phone_number_history
    where business_id = '00000000-0000-0000-0000-000000002b1' and phone_number = '+15555550002' and effective_until is null;
  if v_new_row_count is distinct from 1 then
    raise exception 'TEST FAILED: new number should have exactly 1 open-ended assignment row, got %', v_new_row_count;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 4 (THE actual bug this feature fixes): a call timestamped DURING
-- the FORMER number's valid period still validates correctly, even
-- though businesses.phone_number is now the NEW number — this is exactly
-- the delayed-reconciliation scenario that used to fail.
-- ---------------------------------------------------------------------
do $$
begin
  insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
  values (
    '00000000-0000-0000-0000-000000002c2',
    '00000000-0000-0000-0000-000000002b1',
    'test-phone-history-delayed-reconciliation',
    now() - interval '1 hour',  -- back when the OLD number was still current
    '+15555550001',             -- the OLD (former) number
    'buyer'
  );
exception
  when others then
    raise exception 'TEST FAILED: a call timestamped during the FORMER number''s valid assignment period must still validate — this is the delayed-reconciliation case the history table exists to fix. Got: %', sqlerrm;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 5: a call using the OLD number but timestamped AFTER the
-- reassignment (i.e. genuinely outside any valid period for that number)
-- is correctly rejected.
-- ---------------------------------------------------------------------
do $$
begin
  insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
  values (
    '00000000-0000-0000-0000-000000002c3',
    '00000000-0000-0000-0000-000000002b1',
    'test-phone-history-genuinely-invalid',
    now(),               -- current time, after the reassignment
    '+15555550001',      -- the OLD number — no longer valid at "now"
    'buyer'
  );
  raise exception 'TEST FAILED: a call using the OLD number timestamped AFTER reassignment should have been rejected';
exception
  when others then
    if sqlerrm not like '%was not assigned to business%' then
      raise exception 'TEST FAILED: expected a "was not assigned to business" rejection, got: %', sqlerrm;
    end if;
    -- expected — swallow and continue.
end;
$$;

-- ---------------------------------------------------------------------
-- Test 6: the EXCLUDE constraint rejects assigning the SAME number to a
-- DIFFERENT business during an overlapping (here: fully open-ended,
-- maximally overlapping) period.
-- ---------------------------------------------------------------------
do $$
begin
  insert into businesses (business_id, name, greeting, notification_recipient_phone, notification_recipient_email, phone_number)
  values ('00000000-0000-0000-0000-000000002b2', 'Phone History Test — Conflicting', 'Hi, this is an automated assistant.', '+15555550100', 'c@example.com', '+15555550002');
  raise exception 'TEST FAILED: assigning a number that''s already currently assigned to another business should have been rejected by the EXCLUDE constraint';
exception
  when exclusion_violation then
    null; -- expected
  when others then
    raise exception 'TEST FAILED: expected an exclusion_violation, got a different error: %', sqlerrm;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 7 (the start_time-only-update gap, fixed by 20260805174000): a
-- call is inserted VALID under the current number, then updated to move
-- ONLY its start_time back to before that number was ever assigned —
-- without touching called_phone at all. Before the fix, the trigger
-- never fired on a start_time-only UPDATE and this silently succeeded;
-- it must now be rejected.
-- ---------------------------------------------------------------------
do $$
begin
  insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
  values (
    '00000000-0000-0000-0000-000000002c4',
    '00000000-0000-0000-0000-000000002b1',
    'test-phone-history-start-time-bypass',
    now(),                -- valid right now, under the CURRENT number
    '+15555550002',
    'buyer'
  );

  begin
    update calls set start_time = now() - interval '1 day' where call_id = '00000000-0000-0000-0000-000000002c4';
    raise exception 'TEST FAILED: moving start_time (alone, called_phone untouched) to before the current number was ever assigned should have been rejected — this is the exact bypass the start_time trigger-scope fix closes';
  exception
    when others then
      if sqlerrm not like '%was not assigned to business%' then
        raise exception 'TEST FAILED: expected a "was not assigned to business" rejection from the start_time-only update, got: %', sqlerrm;
      end if;
      -- expected — swallow and continue.
  end;
end;
$$;

rollback;
