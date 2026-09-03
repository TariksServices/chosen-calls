-- Checkmate AI Receptionist — business_members: revoke the default-
-- privilege over-grant (2026-09-03, found by the review pass's grants-
-- catalog audit; same class as call_seen_marks, 20260827110000).
--
-- Supabase's ALTER DEFAULT PRIVILEGES granted ALL (including TRUNCATE)
-- on business_members to BOTH anon and authenticated at table creation,
-- and no revoke was ever issued. RLS blocked every write path via the
-- API (the table's only policy is SELECT, and a missing write policy
-- means deny) — but TRUNCATE is NOT governed by RLS at all: only
-- PostgREST's lack of a truncate endpoint stood between the public anon
-- key and emptying the user↔business membership table. The privilege
-- layer must say what it means: this table is read-only for signed-in
-- users, invisible to anon, written only by service_role.

revoke all on public.business_members from anon;
revoke all on public.business_members from authenticated;
grant select on public.business_members to authenticated;
