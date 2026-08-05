-- Checkmate AI Receptionist — shared data-purge audit log
--
-- One append-only table, reused by every deliberate data-destruction path
-- this project has (storage-preference redaction, retention-expiry purge,
-- and any future one) rather than a separate ad-hoc log per feature — the
-- whole point of an audit trail is that there's one place to look, not
-- several. Records WHAT was purged (table/column-ish label, row count,
-- criteria) and WHEN/BY WHOM, deliberately NOT the actual purged content
-- or row identifiers — an audit log that itself stores the PII it's
-- documenting the removal of would defeat the purpose.

create table data_purge_audit_log (
  audit_id uuid primary key default gen_random_uuid(),

  -- NOT NULL: every purge this project performs is tenant-scoped — both
  -- the explicit storage-preference workflow (20260805171000) and the
  -- retention worker (20260805173000) operate one business at a time, so
  -- there is always a specific business to attribute a row to. `on delete
  -- cascade` so a (hypothetical, not currently possible via any built
  -- path) business deletion doesn't leave orphaned audit rows referencing
  -- nothing.
  business_id uuid not null references businesses (business_id) on delete cascade,

  purge_type text not null
    check (purge_type in ('storage_preference_redaction', 'retention_expiry')),

  -- Free text, not a foreign key to information_schema or an enum — this
  -- is a human-readable label ("calls.transcript", "webhook_events"), not
  -- a live schema reference, matching failure_reason's precedent
  -- elsewhere in this project (unstructured text, not a coded enum).
  table_name text not null,

  rows_affected integer not null check (rows_affected >= 0),

  -- What the purge searched for, in words ("store_transcripts is
  -- disabled", "start_time older than 90 days") — enough for a human
  -- auditor to understand why these particular rows were selected,
  -- without re-deriving it from the calling code/cron job.
  criteria_description text not null,

  -- Who/what triggered this — 'service_role' for a direct operator call
  -- via purge_disabled_storage_for_business(), 'pg_cron:<job-name>' for
  -- the scheduled retention worker. Free text for the same reason
  -- table_name is: this is a human-readable record, not a foreign key.
  performed_by text not null,

  performed_at timestamptz not null default now()
);

create index idx_data_purge_audit_log_business_id on data_purge_audit_log (business_id);

-- Same lockdown as every other table in this schema: RLS enabled, no
-- policy for anon/authenticated, explicit REVOKE as defense-in-depth.
-- Only service_role (direct purge calls) and whatever role runs the
-- pg_cron job (the database owner, on Supabase) ever write here; nothing
-- outside the backend has any reason to read it yet either — a future
-- per-business audit-log dashboard view would need its own deliberately
-- scoped read policy at that point, the same "not built ahead of when
-- it's needed" reasoning AUTH_ARCHITECTURE.md already applies elsewhere.
alter table data_purge_audit_log enable row level security;
revoke all on data_purge_audit_log from anon, authenticated;
