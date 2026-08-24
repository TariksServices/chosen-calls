-- Checkmate AI Receptionist — service functions are not client-callable.
--
-- Found by the Phase 14 isolation test's strict RPC probe (2026-08-24):
-- calling record_post_call_result & co. as an `authenticated` user with
-- well-formed arguments reached the FUNCTION BODY and failed only at
-- table access ("permission denied for table calls"). Supabase's default
-- privileges grant EXECUTE on new public-schema functions to anon and
-- authenticated explicitly, and the existing `revoke ... from public`
-- lines do not remove role-specific grants — so every service RPC was
-- executable by any signed-in dashboard user, protected only by the
-- single remaining layer (SECURITY INVOKER table grants). Defense in
-- depth restored: clients should be stopped at the function boundary,
-- not inside it.
--
-- Blanket revoke over every function currently in the public schema:
-- no public-schema function is meant to be called by anon or
-- authenticated (the one client-facing helper, get_my_business_ids,
-- lives in the `private` schema with its own explicit grant and is
-- untouched). Also rewrites the default privileges so FUTURE functions
-- created by the migration role start without those grants; the
-- isolation test's strict probe stands as the regression net either way.

do $$
declare
  fn record;
begin
  for fn in
    select p.oid::regprocedure as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
  loop
    execute format('revoke execute on function %s from anon, authenticated', fn.signature);
  end loop;
end $$;

alter default privileges in schema public revoke execute on functions from anon, authenticated;
