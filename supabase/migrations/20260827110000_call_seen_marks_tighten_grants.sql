-- Checkmate AI Receptionist — call_seen_marks: revoke the default-
-- privilege over-grant (2026-08-27, caught by the isolation matrix's
-- new adversarial rows within minutes of the table's creation).
--
-- 20260827100000 revoked from public/anon and granted select+insert to
-- authenticated — but Supabase's ALTER DEFAULT PRIVILEGES had ALREADY
-- granted authenticated ALL on the new table, and a revoke never issued
-- is a revoke that didn't happen: authenticated held UPDATE/DELETE/
-- TRUNCATE the whole time. Zero-row RLS matching meant no row was
-- touchable, but the privilege layer must say what it means.

revoke all on public.call_seen_marks from authenticated;
grant select, insert on public.call_seen_marks to authenticated;
