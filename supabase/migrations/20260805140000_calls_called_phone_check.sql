-- Checkmate AI Receptionist — calls: called_phone/businesses.phone_number check
--
-- Rejects an insert/update to calls where NEW.called_phone doesn't match
-- the referenced business's phone_number. Same cross-table-lookup
-- reasoning as calls_storage_preference_check (20260805130000): a CHECK
-- constraint cannot join to another table, so this has to be a trigger.
--
-- In the real Phase 7 flow, business_id itself is resolved BY matching an
-- inbound webhook's called-phone number against businesses.phone_number —
-- so a calls row whose called_phone disagrees with its own business_id's
-- phone_number should never happen from that codepath. This trigger turns
-- "should never happen" into "structurally can't happen," the same
-- backstop role calls_storage_preference_check plays for the storage-
-- preference settings.
--
-- `for share` on the businesses lookup below closes the same check-then-
-- act race calls_storage_preference_check's identical comment describes:
-- without it, a call insert can validate against the business's CURRENT
-- phone_number while a concurrent `UPDATE businesses SET phone_number =
-- ...` commits first, leaving a call permanently attributed to a number
-- the business no longer has on file — both transactions can succeed
-- under READ COMMITTED with no lock forcing them to serialize. See that
-- migration's comment for the full mechanics; identical reasoning here.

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

create function public.reject_called_phone_mismatch() returns trigger
language plpgsql
as $$
declare
  v_phone_number text;
begin
  select phone_number
    into v_phone_number
    from public.businesses
    where business_id = new.business_id
    for share;

  -- Same reasoning as calls_storage_preference_check's "not found" guard:
  -- FK enforcement runs AFTER before-row triggers, not before, so a
  -- nonexistent business_id can still reach this function's body.
  if not found then
    raise exception 'calls row references business_id % which does not exist in businesses', new.business_id;
  end if;

  -- `is distinct from`, not `<>`, deliberately: businesses.phone_number is
  -- nullable (provisioning is still manual — see the multi-tenant
  -- foundation migration's comment on that column), and a plain `<>`
  -- against a NULL v_phone_number would evaluate to NULL, which plpgsql's
  -- IF treats as false — silently letting ANY called_phone through for a
  -- not-yet-provisioned business instead of rejecting it. `is distinct
  -- from` treats NULL as a real, comparable value, so a not-yet-
  -- provisioned business (phone_number NULL) correctly rejects every
  -- called_phone, since calls.called_phone is itself NOT NULL — there is
  -- no such thing as a legitimate call for a business with no configured
  -- number yet.
  if new.called_phone is distinct from v_phone_number then
    raise exception 'call % has called_phone ending in "%" which does not match business %''s configured phone_number ending in "%"', new.call_id, public.redact_last_2(new.called_phone), new.business_id, public.redact_last_2(v_phone_number);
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
