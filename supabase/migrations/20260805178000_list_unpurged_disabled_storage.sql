-- Checkmate AI Receptionist — surface businesses stuck in "disabled but
-- unpurged" storage state, without auto-purging them
--
-- purge_disabled_storage_for_business (20260805171000, extended by
-- 20260805175000/20260805177000) is deliberately NOT wired to the
-- businesses settings UPDATE — an ordinary settings change must never
-- silently delete real call history (see that migration's comment and
-- the matching PILOT_CONFIG.md bullet). But that safety choice has a real
-- cost: if the follow-up purge call is forgotten, or fails, or nobody
-- remembers it was ever required, a business can sit indefinitely with a
-- storage flag disabled while the content it's supposed to have removed
-- is still sitting in calls/webhook_events — invisible unless someone
-- thinks to run a per-business dry run and check.
--
-- This does not change that safety decision — nothing here deletes
-- anything. It closes the "invisible" half of the gap: a single
-- fleet-wide query an operator or a monitoring job can run to see every
-- business currently in that state, reusing
-- purge_disabled_storage_for_business's own dry-run path (guaranteed
-- non-mutating, per that function's own logic) as the single source of
-- truth for what "unpurged" means, rather than re-deriving the same six
-- predicates a second time and risking drift between the two.
--
-- Deliberately a function, not a view: iterating businesses and calling
-- another function per row (dry-run, so no risk) is natural in plpgsql
-- and keeps the "what counts as pending" logic in exactly one place.
-- Wiring this to an actual alert/notification channel is not attempted
-- here — this project has no notification-channel infrastructure at the
-- application layer yet (see PILOT_CONFIG.md's "Notifications" open
-- decisions), so alerting on this function's output is future work for
-- whichever operational tooling ends up polling it.

create function public.list_unpurged_disabled_storage() returns table (
  business_id uuid,
  business_name text,
  purged_table_name text,
  purged_column_name text,
  rows_affected integer
)
language plpgsql
as $$
declare
  v_business record;
begin
  for v_business in select b.business_id, b.name from public.businesses b loop
    return query
      select v_business.business_id, v_business.name, r.purged_table_name, r.purged_column_name, r.rows_affected
      from public.purge_disabled_storage_for_business(v_business.business_id, true) r;
  end loop;
  return;
end;
$$;

revoke all on function public.list_unpurged_disabled_storage() from public;
grant execute on function public.list_unpurged_disabled_storage() to service_role;
