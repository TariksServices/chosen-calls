-- Checkmate AI Receptionist — phone-number history survives same-
-- transaction assignment changes, without future-dated validity, without
-- erasing concurrent history, and without orphaning recorded calls
--
-- sync_business_phone_number_history (20260805140000) used now() — which
-- is TRANSACTION time, constant for the whole transaction — for both ends
-- of an assignment interval. Assigning a number and then changing it
-- inside one transaction therefore closed the first interval with
-- effective_until exactly equal to its effective_from, violating the
-- business_phone_number_history_valid_period CHECK
-- (effective_until > effective_from) and aborting the whole statement.
-- Real consequences: provisioning code that creates a business and
-- corrects its number before committing fails; two number changes in one
-- transaction fail; bulk administrative updates can unexpectedly roll
-- back.
--
-- Two earlier, never-committed versions of this file fixed that wrongly:
--   1. Closing at effective_from + 1 microsecond pushed the replacement
--      assignment's validity to now() + 1 microsecond — into the FUTURE
--      relative to transaction time — so a call inserted later in the
--      same transaction with start_time = now() was incorrectly rejected
--      by calls_called_phone_check.
--   2. Collapsing (deleting) the superseded assignment when
--      effective_from >= now() confused timestamps with transaction
--      identity: a long-running transaction that renumbers a business
--      AFTER a newer transaction committed an assignment sees that
--      committed row's effective_from as >= its own frozen now(), and
--      would have silently erased externally observable history. It also
--      ignored that calls inserted earlier in the SAME transaction may
--      have already validated against the assignment being collapsed —
--      deleting it would leave those calls referencing an association no
--      history interval supports, silently falsifying the invariant the
--      whole mechanism exists to enforce.
--
-- The design that ships:
--   - Same-transaction ownership is determined by TRANSACTION IDENTITY,
--     not timestamps: the open row's xmin system column against
--     pg_current_xact_id()::xid. A row is collapsed (deleted outright,
--     because no other transaction can ever have observed it) only when
--     this transaction itself created it — and even then only if no
--     calls in this transaction have validated against it; otherwise the
--     number change is REJECTED loudly, because collapsing would orphan
--     those calls and no interval can honestly support both the calls
--     and the correction.
--   - A genuinely pre-existing (committed) assignment closes at now(),
--     and the replacement opens at that same now() — adjacent [a, T) /
--     [T, b), so neither the CHECK nor the no-overlap EXCLUDE constraint
--     can fire from this trigger's own writes, and the final assignment
--     is never future-dated: a call at start_time = now() later in the
--     same transaction validates. Closing is likewise REJECTED if any
--     visible call under the old number has start_time >= now() — a
--     close at now() would strand it outside the half-open interval.
--   - A foreign open row whose effective_from is at/after this
--     transaction's now() (the long-running-transaction race above, or a
--     row created by a SUBTRANSACTION of this transaction, whose subxact
--     xid does not match the top-level id) cannot be closed coherently
--     at a timestamp that precedes its start — that raises a specific
--     exception instead of erasing or corrupting history. For the
--     subtransaction case this means "provision inside a savepoint, then
--     renumber" still aborts — the same failure class as the original
--     bug, accepted and documented, never silent corruption.
--
-- New migration replacing a previously-created function, not an edit to
-- 20260805140000's file — established append-only policy, see
-- 20260805174000's comment.

create or replace function public.sync_business_phone_number_history() returns trigger
language plpgsql
as $$
declare
  v_open record;
begin
  if TG_OP = 'UPDATE' and old.phone_number is not null and old.phone_number is distinct from new.phone_number then
    -- At most one row can match: two open intervals for the same number
    -- would already violate the EXCLUDE constraint. FOR UPDATE so a
    -- concurrent renumber of the same business serializes against this
    -- decision rather than racing it.
    select h.assignment_id, h.effective_from, h.xmin as created_by_xid
      into v_open
      from public.business_phone_number_history h
      where h.business_id = new.business_id
        and h.phone_number = old.phone_number
        and h.effective_until is null
      for update;

    if found then
      if v_open.created_by_xid = pg_current_xact_id()::xid then
        -- This transaction's own, still-uncommitted assignment — never
        -- externally observable, so it can be collapsed without trace,
        -- UNLESS calls in this same transaction already validated
        -- against it (they are the only calls that can have: the row is
        -- invisible to every other transaction).
        if exists (
          select 1 from public.calls c
          where c.business_id = new.business_id
            and c.called_phone = old.phone_number
            and c.start_time >= v_open.effective_from
        ) then
          raise exception 'cannot change phone_number for business % away from the number ending in "%": calls were already recorded under that assignment in this same transaction, and collapsing it would orphan them — commit the current assignment first, or remove those calls', new.business_id, public.redact_last_2(old.phone_number);
        end if;
        delete from public.business_phone_number_history
          where assignment_id = v_open.assignment_id;
      elsif v_open.effective_from >= now() then
        -- Not ours, but starting at/after this transaction's frozen
        -- now(): either a concurrently committed assignment (this
        -- transaction started before it existed) or a subtransaction of
        -- this transaction created it. Closing it at now() would create
        -- a zero/negative-length interval and rewrite observable
        -- history — fail loudly instead.
        raise exception 'phone-number assignment conflict for business %: the open assignment for the number ending in "%" begins at %, at or after this transaction''s own timestamp % — it was created by a concurrently committed transaction (or a subtransaction of this one) and cannot be coherently closed here; retry the change in a new transaction', new.business_id, public.redact_last_2(old.phone_number), v_open.effective_from, now();
      else
        -- Committed, externally observable assignment: close it at
        -- transaction time — strictly after its effective_from, so the
        -- CHECK cannot fire. Refuse if that would strand a call: the
        -- half-open [from, now()) excludes start_time >= now().
        if exists (
          select 1 from public.calls c
          where c.business_id = new.business_id
            and c.called_phone = old.phone_number
            and c.start_time >= now()
        ) then
          raise exception 'cannot change phone_number for business % away from the number ending in "%": calls recorded under it have start_time at or after this transaction''s timestamp %, and closing the assignment here would strand them outside its validity interval', new.business_id, public.redact_last_2(old.phone_number), now();
        end if;
        update public.business_phone_number_history
          set effective_until = now()
          where assignment_id = v_open.assignment_id;
      end if;
    end if;
  end if;

  -- Open the (possibly final — see the collapse above) assignment for
  -- the new number at plain transaction time, on initial provisioning
  -- (INSERT with a phone_number already set) or a genuine change (UPDATE
  -- where the number actually differs). Never in the future: a call
  -- inserted later in this same transaction with start_time = now()
  -- falls inside [now(), null) and validates.
  if new.phone_number is not null and (TG_OP = 'INSERT' or old.phone_number is distinct from new.phone_number) then
    insert into public.business_phone_number_history (business_id, phone_number, effective_from)
    values (new.business_id, new.phone_number, now());
  end if;

  return new;
end;
$$;

-- Trigger unchanged (still businesses_sync_phone_number_history on
-- businesses); no grants needed — trigger functions are invoked
-- internally by the executor, same reasoning as 20260805140000.
