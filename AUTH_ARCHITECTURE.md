# Authentication Architecture

Research-only document, written before any authentication code exists —
same process as [ARCHITECTURE.md](ARCHITECTURE.md)'s ElevenLabs research.
Claims about how Supabase Auth and RLS actually behave are checked against
Supabase's current documentation (fetched directly; sources listed at the
bottom), not asserted from memory, since the exact grant/RLS interaction in
particular is easy to get subtly wrong and this is the single most
safety-critical piece of the whole multi-tenant effort — a mistake here
leaks one client's calls, transcripts, and leads to another client.

**No code has been written.** This is a proposed design, ending with a
request for confirmation before implementation starts, as asked.

---

## Bottom line

- **Primary candidate confirmed: Supabase Auth**, using its built-in
  email/password flow. Nothing about our situation argues for building
  auth from scratch — we already run on Supabase, RLS already gates every
  table we have, and Supabase Auth's `authenticated` Postgres role plugs
  directly into that existing RLS mechanism with no separate auth service
  to run or secure.
- **A login maps to a business via a new `business_members` join table**
  (`user_id`, `business_id`, `role`), not a `business_id` column on the
  user directly. **Confirmed**: no business needs more than one team
  member right now, but the table stays many-to-many capable for when that
  changes — no logic anywhere assumes "exactly one member per business."
  See §2 and §5.
- **RLS policies are straightforward per-table subqueries against
  `business_members`** — same shape on every table, shown in full in §3 —
  but a policy alone does nothing without a matching `GRANT`. This is the
  single most important finding of this research: **`REVOKE ALL ... FROM
  authenticated`, which every table in this schema already has, silently
  defeats any RLS policy for that role** unless a `GRANT SELECT` is added
  back alongside it. A correctly-written policy on a table that still has
  the blanket revoke from the last migration would return zero rows for
  everyone, always — passing every "does it leak" test by accident, for
  the wrong reason, which is arguably worse than an obvious failure. §3
  covers exactly which grants this migration will need to add.
- **Anon key + RLS is sufficient for the dashboard's reads**, confirmed
  directly against Supabase's own documentation (§4) — but I'm
  recommending **writes stay backend-mediated**, not because RLS can't
  restrict writes too, but because `config.ts`'s existing validation
  (E.164 format, disclosure-phrase symmetry, recording/storage invariants,
  retention bounds) has no equivalent yet at the database layer, and
  duplicating it as CHECK constraints risks the two drifting apart.
  Keeping one authoritative validation path (the backend) avoids that.
- **Recommended account creation: we (the operator) create each business's
  account**, using Supabase Admin's invite-by-email flow, not public
  self-service sign-up — see §5 for the reasoning and its explicit
  future-revisit condition.
- **Confirmed: a real free-tier Supabase project will be stood up and both
  migrations plus these RLS policies will be live-verified against it**
  before this design is considered final — not accepted as a standing
  disclosed limitation the way lower-stakes gaps have been elsewhere in
  this project. §3's verification plan is the actual test procedure that
  will run.

---

## 1. How Supabase Auth works end-to-end

Supabase Auth (GoTrue) is a separate managed service bundled with every
Supabase project. It maintains its own `auth.users` table (in a schema we
don't own or migrate — see §2) and issues standard JWTs that PostgREST (the
API layer our existing `@supabase/supabase-js` client already talks to)
verifies on every request to determine which Postgres role and user id a
request runs as.

### Sign-up
Two supported flows; which one applies depends on whether email
confirmation is required and how the app is built:
- **Implicit flow** (plain client-side app): call `supabase.auth.signUp()`
  with email/password. Supabase sends a confirmation email; the user
  clicking it lands them back in the app already holding a valid session.
- **PKCE flow** (server-rendered app): same `signUp()` call, but the
  confirmation email contains a token hash instead of a direct session.
  The app needs its own `/auth/confirm`-style endpoint that calls
  `verifyOtp()` to exchange that hash for a session.

**Built-in:** email delivery, password hashing, confirmation email
templates, the confirmation token itself.
**We would build:** the confirmation exchange endpoint (PKCE only),
redirect URLs, and (per §5's recommendation) we don't end up using this
flow's *public* entry point at all — see the invite-based flow instead.

### Login
`supabase.auth.signInWithPassword({ email, password })`. Returns a session
containing a short-lived JWT access token and a longer-lived refresh
token. Nothing custom to build here beyond the login form itself.

### Session / token handling
The JWT's `sub` claim is the user's id (what `auth.uid()` reads inside RLS
policies, per §3) and its `role` claim is `authenticated` once logged in
(vs. `anon` for an unauthenticated request — confirmed in §4). Access
tokens are short-lived by design; the JS client SDK handles storing the
session (`localStorage` by default in a browser) and silently refreshing
it before expiry — this is entirely inside `@supabase/supabase-js`, not
something we implement. Our backend never needs to hold or manage a user
session at all: it only ever talks to Supabase with the `service_role`
key (see `src/lib/supabase.ts`), which has no session/JWT concept.

### Password reset
`resetPasswordForEmail()` triggers a reset email containing a recovery
link/token; the app's reset page calls `updateUser({ password })` once the
user lands there with a valid recovery session.
**Built-in:** reset email delivery, token generation/verification.
**We would build:** the actual reset-password page/form.

### Net new frontend surface this implies
A future dashboard needs, at minimum: a login page, a reset-password page,
and — per §5's invite-based recommendation, not the public sign-up flow —
an "accept invite / set your password" page. No public "create account"
page.

---

## 2. Linking a Supabase Auth user to a business_id

### Why not a `business_id` column directly on the user
There's no application table to put it on — `auth.users` is Supabase-owned
schema, not one we migrate. Supabase's own documentation is explicit that
while a foreign key *to* `auth.users(id)` is safe (its primary key is
guaranteed stable even though other internals of that schema can change
without notice), the recommended pattern for *attaching our own data* to a
user is a table we own, not writing into `auth.users` itself.

### The `business_members` join table
```sql
create table business_members (
  user_id     uuid not null references auth.users (id) on delete cascade,
  business_id uuid not null references businesses (business_id) on delete cascade,

  -- Not consumed by any RLS policy yet (see §3) — every policy below only
  -- checks membership existence, not role. Stored now so a future
  -- "only an owner can invite/remove teammates" rule has something to key
  -- off without a schema change later. Two values only, deliberately
  -- narrow, matching this project's existing "don't build the future
  -- logic now, just leave room for it" pattern (see DATA_RETENTION_DAYS's
  -- created_at-for-a-later-deletion-worker precedent).
  role text not null default 'member' check (role in ('owner', 'member')),

  created_at timestamptz not null default now(),

  primary key (user_id, business_id)
);
```

A composite primary key on `(user_id, business_id)` — not a synthetic
`member_id` — because the pair itself is the natural key and there's
nothing else to reference this row by yet.

**This shape supports many-to-many**: one business can have multiple
members, and — though nothing in this design currently uses it — one user
could technically belong to more than one business. **Confirmed**: no
business needs more than one team member right now; this table stays
many-to-many capable for when that changes, but no logic anywhere is built
assuming multiple members exist — it just isn't excluded by the schema
either.

**Confirmed: isolation is between businesses, not within one.** Once a
business does have more than one member, every member sees all of that
business's data — there's no per-member data partitioning inside a single
business. This directly shapes §3's `business_members` policy below: a
member can see their teammates' rows (who else has access to their
business), not just their own membership row.

**Direct FK to `auth.users(id)`, not a mirrored `public.profiles` table**:
Supabase's own docs recommend a `profiles` mirror table specifically for
storing *additional* user data (display name, avatar) via a
signup-time trigger — that's not a need we have; `business_members`
doesn't need to know anything about a user beyond their id and which
business they belong to. Referencing `auth.users(id)` directly is
explicitly safe per that same documentation (primary keys are guaranteed
stable), so adding a `profiles` table and a signup trigger now would be
exactly the kind of premature abstraction this project avoids elsewhere —
flagged here as a deliberate "not yet," not an oversight, in case a future
dashboard needs a display name and this gets revisited.

---

## 3. RLS policies using auth.uid()

### The finding that matters most here
Confirmed directly against Supabase's Postgres RLS documentation: **GRANT
and RLS are two separate gates, and both must pass.** A `REVOKE ALL ... FROM
authenticated` (which every one of our six existing tables already has,
from the initial schema migration) means the `authenticated` role has no
table-level privilege at all — a subsequently-added, perfectly-correct
`SELECT` policy still returns nothing, for anyone, ever. This migration
must explicitly `GRANT SELECT ... TO authenticated` on every table a
logged-in user should be able to read, alongside adding the policy — one
without the other is either a leak (grant with no policy — not applicable
here, since we'd never add a grant without also writing its policy in the
same migration) or a silent, indistinguishable-from-correct no-op (policy
with no grant). Every block below does both together, deliberately.

The other confirmed detail worth calling out: `auth.uid()` is re-evaluated
per row unless wrapped as `(select auth.uid())`, at which point Postgres's
planner caches it once per statement instead — a real, documented, sizeable
performance difference (Supabase's own benchmarks cite ~95%+ improvements),
not a stylistic preference. Every policy below uses the wrapped form.

### A required helper function, not just a style choice
`business_members`' own policy needs to look up "which businesses does the
current user belong to" — but that lookup is itself a query against
`business_members`. A policy that queries its own table this way is a
**documented Postgres/Supabase footgun**: it errors at query time with
`infinite recursion detected in policy for relation "business_members"`,
confirmed against real reports of this exact error in Supabase's own
community discussions. The fix, also confirmed there as the standard
solution: a `SECURITY DEFINER` function, which runs with its owner's
privileges and so bypasses RLS on its own internal query, breaking the
cycle. One function, defined once, is used by every policy below —
`business_members`' own policy needs it to avoid the recursion error
outright; the other five tables don't strictly need it (their policies
query a *different* table, not themselves), but reusing the same function
avoids duplicating this subquery six times and gets the same per-statement
caching benefit as the `(select auth.uid())` wrapping above, since it's
marked `stable`.
```sql
-- A schema not exposed to PostgREST's API (unlike `public`), so this
-- function can only ever be called from inside a policy, never directly
-- by a client over supabase-js/RPC. `set search_path = ''` plus fully
-- schema-qualified names inside the function body is standard hardening
-- for any SECURITY DEFINER function, so it can't be tricked into
-- resolving `business_members` to some other, attacker-controlled object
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
-- accident, on top of whatever the `private` schema's non-exposure to
-- PostgREST already provides. Revoking first and granting only to
-- `authenticated` explicitly (the only role any policy below actually
-- needs to invoke this for) makes the dependency deliberate: every policy
-- using this function relies on `authenticated` having EXECUTE — without
-- this grant, every one of them would fail closed with a permission error
-- instead of the intended row-filtering behavior, which is a much harder
-- failure mode to notice than "returns zero rows."
revoke execute on function private.get_my_business_ids() from public;
grant execute on function private.get_my_business_ids() to authenticated;
```

### business_members
```sql
alter table business_members enable row level security;
grant select on business_members to authenticated;

create policy "members can view business_members rows for their own business(es)"
  on business_members
  for select
  to authenticated
  using ( business_id in (select private.get_my_business_ids()) );
```
**Confirmed**: a member sees every `business_members` row for any business
they belong to — their teammates included, not just their own row —
matching "isolation is between businesses, not within one." No
INSERT/UPDATE/DELETE policy for `authenticated`: membership is only ever
written by the backend via `service_role`, driven by the invite flow in
§5, never directly by a client.

### businesses
```sql
alter table businesses enable row level security;
grant select on businesses to authenticated;

create policy "members can view their own business"
  on businesses
  for select
  to authenticated
  using ( business_id in (select private.get_my_business_ids()) );
```
No write policy — business settings (greeting, hours, FAQ content,
notification recipient, recording/retention) are exactly the fields §4
recommends stay backend-mediated, for the `config.ts`-parity reason given
there.

### calls, leads, notifications, callers
Identical shape on all four — only the table name changes:
```sql
alter table calls enable row level security;          -- already enabled; restated for clarity
grant select on calls to authenticated;

create policy "members can view their own business's calls"
  on calls
  for select
  to authenticated
  using ( business_id in (select private.get_my_business_ids()) );
```
(repeat verbatim for `leads`, `notifications`, `callers`, substituting the
table name in both the `grant`/policy target and the policy's name). No
write policy on any of these four — they're populated exclusively by the
backend's webhook-processing pipeline (Phase 7), never directly by a
dashboard user.

### webhook_events — recommended to NOT expose to authenticated at all
This is a deliberate call, not an oversight: `webhook_events.raw_payload`
is the full, unprocessed ElevenLabs webhook body — strictly more data than
what ends up in `calls`/`leads` after our own processing decides what's
safe/relevant to keep. It's an internal reconciliation/idempotency table
(see the initial migration's comment on it), not something a client
dashboard has a legitimate reason to read. No `GRANT`, no policy — it stays
exactly as locked down as it is today (`service_role` only). Flagging this
explicitly since "add business_id, therefore add the same RLS policy as
everywhere else" was the more obvious default, and I'm deliberately not
doing that here.

### How this gets verified — not just written
A policy that *looks* right is not the same as one that's *proven* right,
especially given the GRANT/RLS interaction above, where a wrong setup fails
silently (returns zero rows, not an error) rather than loudly. The concrete
plan:

1. **Seed two businesses** (A, B), each with one row in every client-scoped
   table (a `calls` row, a `leads` row tied to it, a `notifications` row, a
   `callers` row).
2. **Create two real Supabase Auth users**, one membership row each: user
   A → business A only, user B → business B only.
3. **Log in as user A** (via `signInWithPassword`, using the anon key —
   the actual client-side codepath, not a shortcut), then for every
   client-scoped table run an unfiltered `select *` and assert: only
   business A's row(s) come back, and business B's are never present —
   not filtered client-side, actually absent from the response.
4. **Explicitly probe cross-tenant access**, not just absence in a bulk
   list: as user A, query business B's `calls` row by its exact known
   `call_id`. Assert the result is an empty array — importantly, *not* an
   error. This is the behavior worth testing on purpose, since it's easy
   to wrongly assume a denied cross-tenant read throws; RLS just filters
   it out of the result set silently, and any future code path that
   interprets "empty result" as "must be a bad id, let me retry/fallback"
   instead of "this row isn't yours" would be a real bug this test is
   specifically meant to catch.
5. **Attempt writes** as an authenticated user against every table
   (`insert`, `update`, `delete`) and assert every one is rejected —
   confirming no write policy was accidentally left in place or implied by
   a permissive default.
6. **Repeat the read tests fully logged out** (anon key, no session) and
   assert zero rows everywhere, including `businesses` — confirming the
   revoke-then-selectively-grant approach didn't accidentally leave
   `anon` with access meant only for `authenticated`.
7. Package steps 1–6 as a small repeatable script (plain
   `@supabase/supabase-js` calls against a real project, not mocked) so
   this is re-run — not re-derived from memory — every time an RLS policy
   on any of these tables changes in the future, the same way this
   project already treats connectivity-check behavior as something to
   verify live rather than trust by inspection.

**This cannot be executed right now** — no live Postgres/Supabase project
has ever been available in this environment, the same disclosed gap the
schema migration itself carries. Given that a mistake here specifically
means one client sees another client's leads and transcripts, I don't
think this should stay unverified once implementation happens the way the
migration's general "not tested against a real instance" gap has stayed
open for lower-stakes schema work — **this is the one thing in this whole
effort I'd actually push to unblock with a real (free-tier is enough)
Supabase project before calling auth "done,"** rather than accepting it as
a standing disclosed limitation the way we have elsewhere. Flagging this
as something to decide, not deciding it myself, since standing up any new
external account/resource is its own small build-vs-buy-shaped call.

---

## 4. Is anon key + RLS enough for the dashboard, or does it need our backend?

Confirmed directly against Supabase's own API-keys documentation: when a
logged-in user's browser sends a request using the anon key plus their
session JWT, PostgREST evaluates RLS as the `authenticated` role, not
`anon` — the anon key itself grants nothing beyond what `anon`-role
policies allow; it's `authenticated`'s policies (§3) that actually govern
a logged-in request. The anon key does not bypass RLS in any way, and is
explicitly designed to be safe to ship in a browser as long as RLS is
correctly configured (§3's verification plan is exactly "correctly
configured," proven rather than assumed).

**Reads: yes, direct anon-key + RLS is sufficient.** The dashboard can
query `businesses`, `calls`, `leads`, `notifications`, `callers` straight
through `@supabase/supabase-js` using the logged-in user's session, no
backend round-trip needed — this is the standard, Supabase-supported
pattern, not a workaround.

**Writes: recommend backend-mediated, not because RLS technically can't
restrict them** (it can — §3 simply doesn't grant any write policy),
**but because of where validation logic already lives.** `config.ts`
currently enforces real business rules no CHECK constraint replicates yet:
E.164 phone format, the greeting/disclosure-phrase symmetry check, the
calls-recorded/store-recordings invariant, retention-day bounds, the
readiness/recording-policy fingerprints. If a future "edit your business
settings" dashboard page wrote straight to `businesses` via RLS-gated
anon-key access, either that validation gets duplicated in the database
(a second copy to keep in sync, the exact kind of drift this project has
consistently avoided — see the duration-tolerance and disclosure-phrase
symmetry work already done in `config.ts`) or it doesn't exist at the
database layer at all and a malformed value can be written directly. Kept
backend-mediated instead: the dashboard calls our own API, our backend
validates with the same logic `config.ts` already has (adapted to be
per-business instead of global — a `config.ts`-adjacent refactor this
implies but that isn't part of this document's scope), and only then
writes using `service_role`. This also naturally covers `calls` / `leads`
/ `notifications` / `webhook_events`, which per §3 have no write policy
for `authenticated` at all — they're backend-pipeline-owned, full stop.

---

## 5. Account creation: self-serve sign-up vs. operator-created

**Recommended: we (the operator) create each business's account**, using
Supabase's admin invite flow — confirmed as a `service_role`-only, backend-
only operation (never callable from a browser, by design): the backend
calls `supabase.auth.admin.inviteUserByEmail(email)`, Supabase sends an
invite email containing a link, and the invited person sets their own
password by following it — we create the account's existence but never
see, choose, or transmit their actual password.

**Why not public self-serve sign-up, for now:** provisioning a new
client's ElevenLabs agent and phone number is entirely manual today (per
CLAUDE.md — Twilio/phone provisioning isn't automated, and no code path
creates an ElevenLabs agent programmatically). A stranger completing a
public sign-up form would get a working login with nothing functional
behind it — no agent, no phone number, no calls ever landing in their
dashboard — which is confusing for them and pure support burden for us,
not a real self-service capability. This is the same category of "reserved
for a future phase" flag `config.ts` already uses for appointment
scheduling and CRM integration (both explicitly rejected at the config
layer until real implementations exist) — same reasoning, applied here to
sign-up.

**The concrete operator-created flow this implies:**
1. We create the `businesses` row (name, greeting, hours, etc. — same
   fields as Bo's seeded row today).
2. We provision that business's ElevenLabs agent/phone number (manual,
   unchanged from today).
3. We call `inviteUserByEmail` for the client's email, then insert their
   `business_members` row (`role: 'owner'`) once they accept.
4. Revisit self-serve sign-up only once agent/phone provisioning is itself
   automated — a distinct, larger future project, not something this
   document is proposing to solve now.

### Open questions — confirmed
- **Does any business need more than one logged-in team member right
  now?** No. `business_members` stays many-to-many capable (§2) for when
  that changes, but nothing is built assuming it does.
- **Should a member see their teammates' rows** in `business_members`?
  Yes — confirmed isolation is between businesses, not within one (§2);
  §3's policy reflects this (any `business_members` row for a business
  you belong to, not just your own).
- **Should `role` (`owner` vs `member`) gate anything yet?** No. The
  column exists and defaults to `'member'`, but no policy or application
  logic reads it yet.

---

## What's built-in vs. what we build — summary

| Capability | Built into Supabase Auth | We build |
|---|---|---|
| Password hashing, storage | Yes | — |
| Login/session issuance | Yes | Login form |
| Session refresh | Yes (client SDK) | — |
| Password reset email/token | Yes | Reset-password page |
| Invite-by-email | Yes (admin API) | Backend call + accept/set-password page |
| Linking a user to a business | — | `business_members` table (§2) |
| Per-business row isolation | RLS mechanism (`auth.uid()`) | The policies + grants themselves (§3) |
| Business-settings write validation | — | Backend endpoint reusing `config.ts`-style rules (§4) |
| Public self-service sign-up | Available, not used | Not built — explicitly deferred (§5) |

---

## Sources

Fetched directly from Supabase's current documentation as part of this
research, not recalled from training data:
- [Row Level Security](https://supabase.com/docs/guides/database/postgres/row-level-security) — GRANT/RLS interaction, `auth.uid()`, `(select auth.uid())` performance guidance
- [Passwords (email/password auth)](https://supabase.com/docs/guides/auth/passwords) — sign-up (implicit/PKCE), login, password reset
- [Managing user data](https://supabase.com/docs/guides/auth/managing-user-data) — `auth.users` FK stability guarantee, recommended profile-mirroring pattern
- [Admin: inviteUserByEmail](https://supabase.com/docs/reference/javascript/auth-admin-inviteuserbyemail) — service_role-only, backend-only, invite/set-password flow
- [API Keys (anon vs service_role)](https://supabase.com/docs/guides/api/api-keys) — `authenticated` vs `anon` role resolution, anon key safety in browser apps, `service_role`'s `BYPASSRLS`
- [Supabase RLS Policy Recursion Issue discussion](https://github.com/stackblitz/bolt.new/issues/4477) and [related Supabase GitHub discussions](https://github.com/orgs/supabase/discussions/3328) — confirms the `business_members` self-referencing-policy recursion error and the `SECURITY DEFINER` function fix used in §3

---

## Status

Design confirmed: Supabase Auth, the `business_members` join table,
backend-mediated writes, operator-created accounts via invite, and all
three open questions in §5 are resolved (above).

**§3's live RLS verification against a real Supabase project has NOT been
run yet.** This is a required precondition before this design is used for
anything real — confirmed explicitly, not deferred as an accepted
limitation the way lower-stakes gaps have been elsewhere in this project —
not a precondition for committing the schema groundwork itself (this
migration's changes are needed regardless of auth's timeline, and were
reviewed independently in Part A). An attempt to run the verification via
a Supabase MCP connector was unsuccessful (the connector wasn't reachable
in that session); the verification SQL and script referenced in §3 are
prepared and waiting, not yet executed. Do not treat any part of this
design — especially the RLS policies in §3 — as proven correct until that
run actually happens and its PASS/FAIL output has been reviewed.

**One more distinction worth stating explicitly, independent of whether
§3's verification has run yet: a green `/health` and a passing
`verify:rls` run are two separate, non-substitutable guarantees.**
`src/lib/supabase.ts`'s connectivity check
(`verifySupabaseConnectivity`/`getSupabaseConnectivityState`, what
`/health` reports) runs as `service_role`, which bypasses RLS entirely by
design — a passing `/health` proves the expected tables exist and are
reachable, and nothing more. It proves nothing about whether the RLS
policies in this migration actually restrict `anon`/`authenticated` access
correctly, because `service_role` structurally cannot answer that
question — it never goes through RLS in the first place.
`scripts/verify-rls.ts` (`npm run verify:rls`) is the separate mechanism
that actually answers it, by signing in as real `authenticated` users
through the anon key and exercising the exact codepath a dashboard user
would. Neither check can stand in for the other.
