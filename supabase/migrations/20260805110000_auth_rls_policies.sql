-- Checkmate AI Receptionist — auth: business_members + per-business RLS
--
-- Implements the design confirmed in AUTH_ARCHITECTURE.md §2/§3: Supabase
-- Auth logins are mapped to a business via a new business_members join
-- table, and every client-scoped table gets a real per-business read policy
-- for the `authenticated` role (replacing the default-deny-only RLS the
-- previous two migrations left in place while no auth system existed yet).
--
-- This migration does NOT add any write policy for `authenticated` on any
-- table — see AUTH_ARCHITECTURE.md §4: writes stay backend-mediated
-- (service_role only) so config.ts-equivalent validation isn't duplicated
-- or allowed to drift. business_members itself is also read-only for
-- `authenticated` — membership is only ever written by the backend via the
-- invite flow in §5.
--
-- Critical detail carried over from AUTH_ARCHITECTURE.md's "finding that
-- matters most": GRANT and RLS are two separate gates, and both must pass.
-- Every policy added below is paired with an explicit GRANT SELECT — a
-- policy with no matching grant is a silent no-op (looks identical to a
-- correctly-locked-down table), not an error.

-- ---------------------------------------------------------------------------
-- business_members
-- ---------------------------------------------------------------------------
-- Links a Supabase Auth user (auth.users, not owned/migrated by us) to the
-- business/businesses they belong to. Composite primary key on the pair
-- itself — there's nothing else to reference this row by. Many-to-many
-- capable (a business can have multiple members, a user could technically
-- belong to more than one business) even though nothing in this project
-- currently exercises either side of that — see AUTH_ARCHITECTURE.md §2.

create table business_members (
  user_id     uuid not null references auth.users (id) on delete cascade,
  business_id uuid not null references businesses (business_id) on delete cascade,

  -- Not consumed by any RLS policy below — every policy only checks
  -- membership existence, not role. Stored now so a future "only an owner
  -- can invite/remove teammates" rule has something to key off without a
  -- schema change later.
  role text not null default 'member' check (role in ('owner', 'member')),

  created_at timestamptz not null default now(),

  primary key (user_id, business_id)
);

-- ---------------------------------------------------------------------------
-- private.get_my_business_ids() — required to avoid RLS self-recursion
-- ---------------------------------------------------------------------------
-- business_members' own policy needs to look up "which businesses does the
-- current user belong to" — but that lookup is itself a query against
-- business_members. A policy that queries its own table this way hits a
-- documented Postgres/Supabase footgun: "infinite recursion detected in
-- policy for relation business_members". The fix is a SECURITY DEFINER
-- function, which runs with its owner's privileges and so bypasses RLS on
-- its own internal query, breaking the cycle. Reused by every policy below
-- (not just business_members') to avoid duplicating the subquery six times
-- and to get the same per-statement caching benefit as `(select auth.uid())`,
-- since it's marked `stable`.
--
-- `private` is not exposed to PostgREST's API (unlike `public`), so this
-- function can only ever be invoked from inside a policy, never called
-- directly by a client over supabase-js/RPC. `set search_path = ''` plus
-- fully schema-qualified names inside the function body is standard
-- hardening for any SECURITY DEFINER function, so it can't be tricked into
-- resolving business_members to some other, attacker-controlled object
-- earlier in a manipulated search path.

create schema if not exists private;

create function private.get_my_business_ids()
returns setof uuid
language sql
security definer
stable
set search_path = ''
as $$
  select business_id from public.business_members
  where user_id = (select auth.uid());
$$;

-- CREATE FUNCTION grants EXECUTE to PUBLIC unless revoked — since
-- `authenticated` (and `anon`) are implicitly members of PUBLIC, that
-- default alone would already make this callable by both, entirely by
-- accident. Revoking first and granting only to `authenticated` explicitly
-- makes the dependency deliberate: without this grant, every policy using
-- this function would fail closed with a permission error instead of the
-- intended row-filtering behavior — a much harder failure mode to notice
-- than "returns zero rows."
revoke execute on function private.get_my_business_ids() from public;
grant execute on function private.get_my_business_ids() to authenticated;

-- ---------------------------------------------------------------------------
-- business_members RLS
-- ---------------------------------------------------------------------------
-- Confirmed in AUTH_ARCHITECTURE.md §2: isolation is between businesses,
-- not within one — a member sees every business_members row for any
-- business they belong to (their teammates included), not just their own
-- row. No INSERT/UPDATE/DELETE policy: membership is backend/service_role
-- only.

alter table business_members enable row level security;
grant select on business_members to authenticated;

create policy "members can view business_members rows for their own business(es)"
  on business_members
  for select
  to authenticated
  using ( business_id in (select private.get_my_business_ids()) );

-- ---------------------------------------------------------------------------
-- businesses RLS
-- ---------------------------------------------------------------------------
-- RLS was already enabled on businesses (multi-tenant foundation
-- migration) with no policy for authenticated — that migration was
-- explicit this was a placeholder pending auth. This adds the real policy.
-- No write policy: business settings stay backend-mediated (§4).

grant select on businesses to authenticated;

create policy "members can view their own business"
  on businesses
  for select
  to authenticated
  using ( business_id in (select private.get_my_business_ids()) );

-- ---------------------------------------------------------------------------
-- calls, leads, notifications, callers RLS
-- ---------------------------------------------------------------------------
-- Identical shape on all four — read-only for authenticated, scoped to the
-- caller's own business_id(s). No write policy on any of these: they're
-- populated exclusively by the backend's webhook-processing pipeline
-- (Phase 7), never directly by a dashboard user.

grant select on calls to authenticated;

create policy "members can view their own business's calls"
  on calls
  for select
  to authenticated
  using ( business_id in (select private.get_my_business_ids()) );

grant select on leads to authenticated;

create policy "members can view their own business's leads"
  on leads
  for select
  to authenticated
  using ( business_id in (select private.get_my_business_ids()) );

grant select on notifications to authenticated;

create policy "members can view their own business's notifications"
  on notifications
  for select
  to authenticated
  using ( business_id in (select private.get_my_business_ids()) );

grant select on callers to authenticated;

create policy "members can view their own business's callers"
  on callers
  for select
  to authenticated
  using ( business_id in (select private.get_my_business_ids()) );

-- ---------------------------------------------------------------------------
-- webhook_events — deliberately NOT exposed to authenticated at all
-- ---------------------------------------------------------------------------
-- Per AUTH_ARCHITECTURE.md's note on this table: raw_payload is the full,
-- unprocessed ElevenLabs webhook body — strictly more data than what ends
-- up in calls/leads after our own processing decides what's safe/relevant
-- to keep. It's an internal reconciliation/idempotency table, not something
-- a client dashboard has a legitimate reason to read. No GRANT, no policy —
-- it stays exactly as locked down as the previous migrations left it
-- (service_role only). No SQL needed here; this comment documents the
-- deliberate omission so it isn't mistaken for an oversight later.
