-- Checkmate AI Receptionist — grants-catalog audit function (2026-09-03).
--
-- Why this exists: the business_members over-grant (20260903100000) sat
-- undetected through ten review passes because every isolation probe
-- tests BEHAVIOR through PostgREST, where RLS compensates for a bad
-- grant — an unexercisable privilege (TRUNCATE especially, which RLS
-- does not govern) is invisible to behavioral tests. This function lets
-- the isolation harness read the actual privilege catalog and pin it to
-- an exact expected matrix, so default-privilege drift on ANY new or
-- existing public table fails the suite the day it appears.
--
-- SECURITY DEFINER is required, not convenience: information_schema
-- views only show grants involving the CALLER's enabled roles, so
-- service_role querying as itself cannot see what anon/authenticated
-- hold. The function is read-only over the catalog, takes no arguments,
-- and is executable by service_role only — clients get the same
-- revoke-execute treatment as 20260824120000.

create function public.audit_client_role_table_grants()
returns table (table_name text, grantee text, privileges text)
language sql
security definer
set search_path = ''
as $$
  select
    g.table_name::text,
    g.grantee::text,
    string_agg(g.privilege_type::text, ',' order by g.privilege_type::text) as privileges
  from information_schema.role_table_grants g
  where g.table_schema = 'public'
    and g.grantee in ('anon', 'authenticated')
  group by g.table_name, g.grantee
  order by 1, 2;
$$;

revoke execute on function public.audit_client_role_table_grants() from public;
revoke execute on function public.audit_client_role_table_grants() from anon;
revoke execute on function public.audit_client_role_table_grants() from authenticated;
grant execute on function public.audit_client_role_table_grants() to service_role;
