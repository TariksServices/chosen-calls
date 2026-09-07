-- Invariant tests for business_phone_number_history,
-- sync_business_phone_number_history, and the rewritten
-- calls_called_phone_check
-- (supabase/migrations/20260805140000_calls_called_phone_check.sql and
-- 20260808170000_phone_history_same_transaction_fix.sql)
--
-- UNLIKE the other sequential test files, this one does NOT run entirely
-- inside one rolled-back transaction — it cannot: the sync trigger
-- decides "did this transaction create this assignment?" by transaction
-- identity (the row's xmin vs pg_current_xact_id()), so the
-- cross-transaction CLOSE path is unreachable from inside the same
-- transaction that provisioned the number, no matter how timestamps are
-- staged. Transaction 1 below therefore COMMITS, transaction 2 exercises
-- the cross-transaction behavior and rolls back, and explicit cleanup
-- runs at both ends (the pre-clean also sweeps residue left by a
-- previous FAILED run, since ON_ERROR_STOP aborts before the
-- post-clean). See supabase/tests/README.md.
--
-- Timing discipline: calls are timestamped with plain now() wherever the
-- scenario is "a call arriving under the current assignment" —
-- deliberately, because an earlier revision of these tests shifted call
-- timestamps into the future to dodge a real trigger bug (assignments
-- becoming valid at now() + 1 microsecond), which is exactly the class
-- of bug this suite exists to catch.

-- Pre-clean: idempotent, also handles residue from a previous failed run.
delete from calls where business_id = '00000000-0000-0000-0000-0000000002b1';
delete from businesses where business_id in ('00000000-0000-0000-0000-0000000002b1', '00000000-0000-0000-0000-0000000002b2');

-- =====================================================================
-- TRANSACTION 1 — same-transaction provisioning behavior (COMMITS)
-- =====================================================================
begin;

insert into businesses (business_id, name, greeting, notification_recipient_phone, notification_recipient_email, phone_number)
values ('00000000-0000-0000-0000-0000000002b1', 'Phone History Test', 'Hi, this is an automated assistant.', '+15555550100', 'a@example.com', '+15555550001');

-- ---------------------------------------------------------------------
-- Test 1: creating a business with a phone_number opens exactly one
-- open-ended history row, effective from transaction time — never the
-- future (a future effective_from is the exact defect the abandoned
-- +1-microsecond design had).
-- ---------------------------------------------------------------------
do $$
declare
  v_row_count integer;
  v_effective_until timestamptz;
  v_effective_from timestamptz;
begin
  select count(*), max(effective_until), max(effective_from)
    into v_row_count, v_effective_until, v_effective_from
    from business_phone_number_history
    where business_id = '00000000-0000-0000-0000-0000000002b1' and phone_number = '+15555550001';

  if v_row_count is distinct from 1 then
    raise exception 'TEST FAILED: expected exactly 1 history row after initial provisioning, got %', v_row_count;
  end if;
  if v_effective_until is not null then
    raise exception 'TEST FAILED: the initial assignment should be open-ended (effective_until null), got %', v_effective_until;
  end if;
  if v_effective_from > now() then
    raise exception 'TEST FAILED: the initial assignment must not begin in the future (effective_from % > now %)', v_effective_from, now();
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 2: same-transaction provisioning correction (no calls yet)
-- COLLAPSES the intermediate assignment — the never-observable number
-- leaves no history row, and the corrected number is effective at plain
-- now(). (Under 20260805140000 this UPDATE aborted outright with a
-- zero-length-interval CHECK violation.)
-- ---------------------------------------------------------------------
do $$
declare
  v_old_row_count integer;
  v_new_row_count integer;
  v_new_effective_from timestamptz;
begin
  update businesses set phone_number = '+15555550002' where business_id = '00000000-0000-0000-0000-0000000002b1';

  select count(*) into v_old_row_count
    from business_phone_number_history
    where business_id = '00000000-0000-0000-0000-0000000002b1' and phone_number = '+15555550001';
  if v_old_row_count is distinct from 0 then
    raise exception 'TEST FAILED: an assignment superseded within its own transaction (with no dependent calls) was never observable and must be collapsed to 0 rows, got %', v_old_row_count;
  end if;

  select count(*), max(effective_from) into v_new_row_count, v_new_effective_from
    from business_phone_number_history
    where business_id = '00000000-0000-0000-0000-0000000002b1' and phone_number = '+15555550002' and effective_until is null;
  if v_new_row_count is distinct from 1 then
    raise exception 'TEST FAILED: corrected number should have exactly 1 open-ended assignment row, got %', v_new_row_count;
  end if;
  if v_new_effective_from > now() then
    raise exception 'TEST FAILED: corrected assignment must be effective at transaction now(), not pushed into the future — got %', v_new_effective_from;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 3 (the future-cutoff regression): a call inserted later in the
-- SAME transaction, timestamped plain now(), under the just-corrected
-- number, must validate. Under the abandoned +1-microsecond design the
-- assignment began at now() + 1 microsecond and this exact insert was
-- incorrectly rejected.
-- ---------------------------------------------------------------------
do $$
begin
  insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
  values ('00000000-0000-0000-0000-0000000002c1', '00000000-0000-0000-0000-0000000002b1', 'test-phone-history-current', now(), '+15555550002', 'buyer');
exception
  when others then
    raise exception 'TEST FAILED: a call at now() under the current assignment (provisioned/corrected in this same transaction) must be accepted, got: %', sqlerrm;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 4 (the orphaned-calls regression): now that a call exists under
-- the current same-transaction assignment, changing the number again in
-- this transaction must be REJECTED — collapsing the assignment would
-- leave that call with no supporting history interval. Assert both the
-- rejection and that nothing about the history changed.
-- ---------------------------------------------------------------------
do $$
declare
  v_current_open integer;
  v_attempted integer;
begin
  begin
    update businesses set phone_number = '+15555550009' where business_id = '00000000-0000-0000-0000-0000000002b1';
    raise exception 'TEST FAILED: changing phone_number in the same transaction AFTER a call was recorded under the current assignment should have been rejected — collapsing it would orphan that call';
  exception
    when others then
      if sqlerrm not like '%calls were already recorded under that assignment%' then
        raise exception 'TEST FAILED: expected the orphaned-calls rejection, got: %', sqlerrm;
      end if;
      -- expected — swallow and continue.
  end;

  select count(*) into v_current_open
    from business_phone_number_history
    where business_id = '00000000-0000-0000-0000-0000000002b1' and phone_number = '+15555550002' and effective_until is null;
  if v_current_open is distinct from 1 then
    raise exception 'TEST FAILED: the current assignment must survive the rejected change untouched, got % open rows', v_current_open;
  end if;

  select count(*) into v_attempted
    from business_phone_number_history
    where business_id = '00000000-0000-0000-0000-0000000002b1' and phone_number = '+15555550009';
  if v_attempted is distinct from 0 then
    raise exception 'TEST FAILED: the rejected number must have no history rows, got %', v_attempted;
  end if;
end;
$$;

commit;

-- Guarantee transaction 2's now() is strictly later than transaction
-- 1's — sub-millisecond back-to-back transactions could otherwise
-- (theoretically) share a transaction timestamp and muddy the
-- adjacency assertions below.
select pg_sleep(0.001);

-- =====================================================================
-- TRANSACTION 2 — cross-transaction behavior (ROLLS BACK)
-- =====================================================================
begin;

-- ---------------------------------------------------------------------
-- Test 5: renumbering an assignment committed by an EARLIER transaction
-- CLOSES it (no collapse — it was externally observable; the trigger
-- knows by transaction identity, not timestamps) and opens the new
-- number at now(), exactly adjacent.
-- ---------------------------------------------------------------------
do $$
declare
  v_old_row_count integer;
  v_old_effective_until timestamptz;
  v_new_row_count integer;
  v_new_effective_from timestamptz;
begin
  update businesses set phone_number = '+15555550003' where business_id = '00000000-0000-0000-0000-0000000002b1';

  select count(*), max(effective_until) into v_old_row_count, v_old_effective_until
    from business_phone_number_history
    where business_id = '00000000-0000-0000-0000-0000000002b1' and phone_number = '+15555550002';
  if v_old_row_count is distinct from 1 or v_old_effective_until is null then
    raise exception 'TEST FAILED: a committed assignment should be closed, not collapsed — got count=%, effective_until=%', v_old_row_count, v_old_effective_until;
  end if;

  select count(*), max(effective_from) into v_new_row_count, v_new_effective_from
    from business_phone_number_history
    where business_id = '00000000-0000-0000-0000-0000000002b1' and phone_number = '+15555550003' and effective_until is null;
  if v_new_row_count is distinct from 1 then
    raise exception 'TEST FAILED: new number should have exactly 1 open-ended assignment row, got %', v_new_row_count;
  end if;
  if v_new_effective_from is distinct from v_old_effective_until then
    raise exception 'TEST FAILED: closed old interval and new open interval must be exactly adjacent (no gap, no overlap) — old closes %, new opens %', v_old_effective_until, v_new_effective_from;
  end if;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 6 (THE actual bug the history table fixes): a call timestamped
-- DURING the FORMER number's valid period — here, at the exact
-- (inclusive) start of the interval transaction 1 committed — still
-- validates even though businesses.phone_number is now the NEW number.
-- This is the delayed-reconciliation scenario, on real timestamps.
-- ---------------------------------------------------------------------
do $$
begin
  insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
  values (
    '00000000-0000-0000-0000-0000000002c2',
    '00000000-0000-0000-0000-0000000002b1',
    'test-phone-history-delayed-reconciliation',
    (select effective_from from business_phone_number_history
       where business_id = '00000000-0000-0000-0000-0000000002b1' and phone_number = '+15555550002'),
    '+15555550002',
    'buyer'
  );
exception
  when others then
    raise exception 'TEST FAILED: a call timestamped during the FORMER number''s valid assignment period must still validate — this is the delayed-reconciliation case the history table exists to fix. Got: %', sqlerrm;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 7: a call using the OLD number timestamped at plain now() — after
-- the reassignment, realistic timing — is correctly rejected: the old
-- interval is half-open and now() is already outside it.
-- ---------------------------------------------------------------------
do $$
begin
  insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
  values (
    '00000000-0000-0000-0000-0000000002c3',
    '00000000-0000-0000-0000-0000000002b1',
    'test-phone-history-genuinely-invalid',
    now(),               -- current time — after the reassignment
    '+15555550002',      -- the OLD number — no longer valid at now()
    'buyer'
  );
  raise exception 'TEST FAILED: a call using the OLD number timestamped after reassignment should have been rejected';
exception
  when others then
    if sqlerrm not like '%was not assigned to business%' then
      raise exception 'TEST FAILED: expected a "was not assigned to business" rejection, got: %', sqlerrm;
    end if;
    -- expected — swallow and continue.
end;
$$;

-- ---------------------------------------------------------------------
-- Test 8: the EXCLUDE constraint rejects assigning the SAME number to a
-- DIFFERENT business during an overlapping (here: fully open-ended,
-- maximally overlapping) period.
-- ---------------------------------------------------------------------
do $$
begin
  insert into businesses (business_id, name, greeting, notification_recipient_phone, notification_recipient_email, phone_number)
  values ('00000000-0000-0000-0000-0000000002b2', 'Phone History Test — Conflicting', 'Hi, this is an automated assistant.', '+15555550100', 'c@example.com', '+15555550003');
  raise exception 'TEST FAILED: assigning a number that''s already currently assigned to another business should have been rejected by the EXCLUDE constraint';
exception
  when exclusion_violation then
    null; -- expected
  when others then
    raise exception 'TEST FAILED: expected an exclusion_violation, got a different error: %', sqlerrm;
end;
$$;

-- ---------------------------------------------------------------------
-- Test 9 (the start_time-only-update gap, fixed by 20260805174000): a
-- call inserted VALID at plain now() under the current number, then
-- updated to move ONLY its start_time back to before that number was
-- ever assigned — without touching called_phone. Must be rejected.
-- ---------------------------------------------------------------------
do $$
begin
  insert into calls (call_id, business_id, elevenlabs_conversation_id, start_time, called_phone, caller_category)
  values (
    '00000000-0000-0000-0000-0000000002c4',
    '00000000-0000-0000-0000-0000000002b1',
    'test-phone-history-start-time-bypass',
    now(),                -- valid right now, under the CURRENT number
    '+15555550003',
    'buyer'
  );

  begin
    update calls set start_time = now() - interval '1 day' where call_id = '00000000-0000-0000-0000-0000000002c4';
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

-- Post-clean: remove transaction 1's committed artifacts. (calls first —
-- calls.business_id has a plain, non-cascading FK; history rows cascade
-- with the business.)
delete from calls where business_id = '00000000-0000-0000-0000-0000000002b1';
delete from businesses where business_id = '00000000-0000-0000-0000-0000000002b1';
