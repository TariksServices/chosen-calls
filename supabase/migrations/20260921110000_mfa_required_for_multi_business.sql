-- In-app two-factor authentication (authorized security assessment,
-- 2026-09-21, finding 1). An account that belongs to MORE THAN ONE
-- business (today: the operator) can see every client's caller data
-- with one password. The dashboard now offers TOTP enrollment
-- (Supabase Auth MFA) and this migration makes the second factor
-- ENFORCED where it matters — in row-level security, not just in the
-- UI:
--
--   private.get_my_business_ids() — the helper every client policy is
--   built on — now returns NO rows for a multi-business account whose
--   session is not at AAL2 (the JWT's `aal` claim, set by Supabase only
--   after a successful TOTP challenge). Bypassing the middleware
--   therefore yields nothing. Single-business accounts (each client)
--   are untouched: `aal1` sessions keep working exactly as before.
--
--   public.my_mfa_requirement() lets the signed-in user's own session
--   ask "does this account need 2FA, and is it satisfied?" so the
--   middleware can route to enrollment or the code prompt. SECURITY
--   DEFINER so it reads membership even while the RLS helper above is
--   returning nothing; it discloses only a count and the caller's own
--   `aal` claim. authenticated only (anon/public revoked) — the daily
--   exposure census allowlists exactly this.

create or replace function private.get_my_business_ids()
returns setof uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.business_id
    from public.business_members m
   where m.user_id = (select auth.uid())
     and (
       (select count(*) from public.business_members m2 where m2.user_id = (select auth.uid())) <= 1
       or coalesce((select auth.jwt() ->> 'aal'), 'aal1') = 'aal2'
     );
$$;

create or replace function public.my_mfa_requirement()
returns table (required boolean, business_count integer, aal text)
language sql
stable
security definer
set search_path = ''
as $$
  select (count(*) > 1) as required,
         count(*)::integer as business_count,
         coalesce((select auth.jwt() ->> 'aal'), 'aal1') as aal
    from public.business_members m
   where m.user_id = (select auth.uid());
$$;

revoke all on function public.my_mfa_requirement() from public, anon;
grant execute on function public.my_mfa_requirement() to authenticated, service_role;
