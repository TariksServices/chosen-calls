-- Checkmate AI Receptionist — calls: called_phone validated against
-- phone-number assignment HISTORY, not just the business's current number
--
-- Originally this trigger compared calls.called_phone directly against
-- businesses.phone_number (the single current value). That has a real
-- correctness problem, flagged explicitly in PILOT_CONFIG.md's
-- "businesses.phone_number has no change history" limitation: if a
-- business's number is ever reassigned, every call that came in under the
-- FORMER number — correctly, at the time — starts failing this check
-- retroactively, and Phase 7's (not yet built) reconciliation worker,
-- which is expected to retry/recover calls after a delay, would reject a
-- perfectly legitimate delayed webhook for the former number the moment
-- it arrives after the reassignment. This migration replaces "does
-- called_phone match the CURRENT number" with "did this business own
-- called_phone AT THE TIME of this call" — which requires knowing the
-- full assignment history, not just the current value.
--
-- business_phone_number_history is the source of truth for that history.
-- businesses.phone_number remains as a denormalized "current" convenience
-- column (existing code/RLS/other triggers already reference it directly,
-- and most reads only ever want "the current number," not a query against
-- the history table) — kept in sync automatically by
-- sync_business_phone_number_history below, not something calling code
-- has to remember to update in two places.

create extension if not exists btree_gist;

create table business_phone_number_history (
  assignment_id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses (business_id) on delete cascade,
  phone_number text not null,

  -- Half-open interval [effective_from, effective_until) — effective_until
  -- NULL means "still current." A row's phone_number is considered valid
  -- for a call whose timestamp falls anywhere in this range.
  effective_from timestamptz not null default now(),
  effective_until timestamptz,

  created_at timestamptz not null default now(),

  constraint business_phone_number_history_valid_period
    check (effective_until is null or effective_until > effective_from),

  -- THE constraint this whole table exists for: no phone_number may have
  -- two assignment rows (to the same business or, critically, to two
  -- DIFFERENT businesses) with overlapping [effective_from, effective_until)
  -- ranges. Requires btree_gist (enabled above) to combine a plain
  -- equality comparison (phone_number) with a range-overlap comparison
  -- (the tstzrange built from the two timestamp columns) in one GiST
  -- index — a plain UNIQUE/btree index cannot express "no two ranges
  -- overlap," only "no two values are identical."
  constraint business_phone_number_history_no_overlap
    exclude using gist (
      phone_number with =,
      tstzrange(effective_from, effective_until, '[)') with &&
    )
);

create index idx_business_phone_number_history_business_id
  on business_phone_number_history (business_id);

-- Same lockdown as every other table in this schema.
alter table business_phone_number_history enable row level security;
revoke all on business_phone_number_history from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Keep business_phone_number_history in sync with businesses.phone_number
-- ---------------------------------------------------------------------------
-- AFTER, not BEFORE: this is a side effect on a DIFFERENT table, the
-- same split every other cross-table reaction trigger in this project
-- uses (see invalidate_stale_pending_notifications's comment for the
-- fuller version of this reasoning).

create function public.sync_business_phone_number_history() returns trigger
language plpgsql
as $$
begin
  -- Close out the previous assignment for this business's OLD number, if
  -- one is open. Only relevant on UPDATE (a fresh INSERT has no prior
  -- assignment to close).
  if TG_OP = 'UPDATE' and old.phone_number is not null and old.phone_number is distinct from new.phone_number then
    update public.business_phone_number_history
    set effective_until = now()
    where business_id = new.business_id
      and phone_number = old.phone_number
      and effective_until is null;
  end if;

  -- Open a new assignment for the new number — on initial provisioning
  -- (INSERT with a phone_number already set) or a genuine change
  -- (UPDATE where the number actually differs). now() is transaction-
  -- timestamp, not statement-timestamp, in Postgres — so the closed row
  -- above and this new row share the EXACT same instant as one's
  -- effective_until and the other's effective_from. That's correct, not
  -- a bug: [a, x) and [x, b) are adjacent, not overlapping, so this can
  -- never itself trip business_phone_number_history_no_overlap.
  if new.phone_number is not null and (TG_OP = 'INSERT' or old.phone_number is distinct from new.phone_number) then
    insert into public.business_phone_number_history (business_id, phone_number, effective_from)
    values (new.business_id, new.phone_number, now());
  end if;

  return new;
end;
$$;

create trigger businesses_sync_phone_number_history
  after insert or update of phone_number on businesses
  for each row
  execute function public.sync_business_phone_number_history();

-- ---------------------------------------------------------------------------
-- redact_last_2 — unchanged from the original version of this migration
-- ---------------------------------------------------------------------------
-- Shared by every trigger error message in this and later migrations that
-- would otherwise put a full phone number or email address into a raised
-- exception — which Postgres logs, and which could surface in monitoring/
-- error-tracking tooling never designed to hold contact PII. Mirrors
-- config.ts's own redactLast2() (src/config/config.ts) exactly: shows at
-- most the last 2 characters, "**" for a value 2 characters or shorter,
-- "(empty)" for null/zero-length — same three cases, same behavior,
-- applied consistently rather than each trigger inventing its own
-- redaction. No explicit GRANT/REVOKE needed: a pure string transform with
-- no table access has no privilege implications, so the default implicit
-- EXECUTE grant to PUBLIC (unlike private.get_my_business_ids(), which
-- specifically needs that revoked — see the auth_rls_policies migration)
-- is fine left as-is.
create function public.redact_last_2(value text) returns text
language sql
immutable
as $$
  select case
    when value is null or length(value) = 0 then '(empty)'
    when length(value) <= 2 then '**'
    else '**' || right(value, 2)
  end;
$$;

-- ---------------------------------------------------------------------------
-- calls_called_phone_check — now validated against history + timestamp
-- ---------------------------------------------------------------------------

create function public.reject_called_phone_mismatch() returns trigger
language plpgsql
as $$
declare
  v_business_found boolean;
  v_assignment_found boolean;
begin
  -- Confirm the business itself exists first — same "FK enforcement runs
  -- after BEFORE triggers, not before" reasoning as every other trigger
  -- here, and gives a clearer, more specific error than falling through
  -- to the assignment-history check below with a business_id that was
  -- never valid in the first place. `for share`: closes the same
  -- check-then-act race described in calls_storage_preference_check's
  -- comment — without it, this could validate against a business row a
  -- concurrent UPDATE is about to change out from under it.
  select true into v_business_found
    from public.businesses
    where business_id = new.business_id
    for share;

  if not found then
    raise exception 'calls row references business_id % which does not exist in businesses', new.business_id;
  end if;

  -- The actual check: did THIS business own called_phone at the moment
  -- THIS call happened (new.start_time), per the assignment history —
  -- not "does it own that number right now." `for share` on the matching
  -- history row(s) for the same reason as above: a concurrent
  -- reassignment (which closes one history row and opens another via
  -- sync_business_phone_number_history) must not be able to race past a
  -- call validating against the assignment that was current when the
  -- call actually happened.
  select true into v_assignment_found
    from public.business_phone_number_history
    where business_id = new.business_id
      and phone_number = new.called_phone
      and tstzrange(effective_from, effective_until, '[)') @> new.start_time
    for share;

  if not found then
    raise exception 'call % has called_phone ending in "%" which was not assigned to business % at % (its start_time)', new.call_id, public.redact_last_2(new.called_phone), new.business_id, new.start_time;
  end if;

  return new;
end;
$$;

-- No explicit GRANT EXECUTE needed — same reasoning as
-- reject_business_id_change() (multi-tenant foundation migration) and
-- reject_storage_preference_violation() (20260805130000): trigger
-- functions are invoked internally by the executor, not called directly
-- by the writing role. Plain SECURITY INVOKER (the default): only
-- service_role ever writes to calls, and it already bypasses RLS with
-- full table access, so no privilege escalation is needed here.

create trigger calls_called_phone_check
  before insert or update of called_phone on calls
  for each row
  execute function public.reject_called_phone_mismatch();
