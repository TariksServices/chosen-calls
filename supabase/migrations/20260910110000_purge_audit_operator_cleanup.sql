-- 2026-09-10: data_purge_audit_log.purge_type gains 'operator_cleanup'.
--
-- Operator-run deletions (test calls removed from a client's dashboard
-- before onboarding, first used for Sabrina's business today) must be
-- logged in the same audit table as the automated purges — the CHECK
-- only allowed the two cron purge types, so the first such cleanup was
-- refused (and correctly rolled back) for lack of a valid label.

alter table public.data_purge_audit_log
  drop constraint data_purge_audit_log_purge_type_check;

alter table public.data_purge_audit_log
  add constraint data_purge_audit_log_purge_type_check
  check (purge_type in ('storage_preference_redaction', 'retention_expiry', 'operator_cleanup'));
