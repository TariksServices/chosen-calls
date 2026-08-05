-- Checkmate AI Receptionist — tenant-scoped retention enforcement
--
-- data_retention_days is validated (1-3650) and bound into
-- computedRecordingPolicyFingerprint, but nothing has ever actually
-- deleted or expired anything based on it — flagged explicitly in
-- PILOT_CONFIG.md as "data_retention_days is validated and
-- fingerprinted but has no enforcement." This migration closes it.
--
-- WHICH TIMESTAMP CONTROLS EXPIRY, PER TABLE, AND WHY:
--   - calls: `start_time` (when the call actually happened), NOT
--     `created_at` (when the row was inserted, which can lag behind due
--     to webhook retries/reconciliation). A retention policy is about how
--     long we keep data about an EVENT, counted from when the event
--     happened — not from whenever our own pipeline got around to
--     recording it.
--   - webhook_events: `received_at` — there is no equivalent "when did
--     the underlying event happen" timestamp on this table distinct from
--     when we received the webhook about it; `received_at` doubles as
--     this table's created_at by design (see the initial schema
--     migration's comment on it).
--   - leads, notifications: NOT purged independently — both have a
--     composite FK to `calls` (`call_id`, `business_id`) with `ON DELETE
--     CASCADE` (added in the multi-tenant foundation migration), so
--     deleting an expired `calls` row already removes its lead and
--     notification rows automatically. Referential integrity is
--     preserved by construction, not by remembering to purge three
--     tables in the right order.
--   - callers: DELIBERATELY NOT PURGED by this migration. A caller
--     profile represents an ongoing identity (repeat callers accumulate
--     one running profile — see the initial schema migration's comment),
--     and the only timestamp this table has is `created_at`, set once at
--     first contact and never updated on repeat calls (there is no
--     `last_call_at`/`updated_at` column). Purging by `created_at` alone
--     would delete an actively-relevant caller's entire profile just
--     because their FIRST-EVER call happened to be old, even if they
--     called again yesterday — a real, harmful correctness bug, not a
--     conservative simplification. Correctly expiring `callers` needs a
--     last-contact timestamp that gets bumped on every call, which
--     requires the Phase 7 caller-upsert logic that doesn't exist yet to
--     actually maintain it. Adding an unmaintained column now would be
--     worse than not adding one — dead schema nobody keeps correct.
--     Left as a known, explicitly reasoned gap (see PILOT_CONFIG.md).
--
-- SCHEDULING: pg_cron — the only scheduling mechanism available inside
-- Postgres itself, already a first-class Supabase-supported extension,
-- and consistent with keeping enforcement at the database layer the same
-- way every other trigger/constraint in this project does, rather than
-- introducing an external worker process/deploy target this project has
-- no infrastructure for yet. PILOT_CONFIG.md previously flagged "pg_cron
-- vs. an external worker" as an undecided build-vs-buy call; pg_cron is
-- the one that requires zero new infrastructure, so it's the default
-- here now that enforcement is being built. Revisit if a real external
-- worker/queue is ever introduced for other reasons.
--
-- TENANT-SCOPED: loops one business at a time, using THAT business's own
-- data_retention_days — not a single global cutoff. Looping (rather than
-- one set-based cross-tenant DELETE) is deliberate for auditability: it
-- produces one audit_log row per business per table per run, not one
-- opaque aggregate row spanning every tenant at once.

create extension if not exists pg_cron;

create function public.purge_expired_data() returns void
language plpgsql
as $$
declare
  v_business record;
  v_calls_deleted integer;
  v_webhook_events_deleted integer;
begin
  for v_business in
    select business_id, data_retention_days from public.businesses
  loop
    delete from public.calls
      where business_id = v_business.business_id
        and start_time < now() - (v_business.data_retention_days || ' days')::interval;
    get diagnostics v_calls_deleted = row_count;

    delete from public.webhook_events
      where business_id = v_business.business_id
        and received_at < now() - (v_business.data_retention_days || ' days')::interval;
    get diagnostics v_webhook_events_deleted = row_count;

    if v_calls_deleted > 0 then
      insert into public.data_purge_audit_log
        (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
      values
        (v_business.business_id, 'retention_expiry', 'calls', v_calls_deleted,
         format('start_time older than %s days (leads/notifications cascade-deleted with their call)', v_business.data_retention_days),
         'pg_cron:purge-expired-data');
    end if;

    if v_webhook_events_deleted > 0 then
      insert into public.data_purge_audit_log
        (business_id, purge_type, table_name, rows_affected, criteria_description, performed_by)
      values
        (v_business.business_id, 'retention_expiry', 'webhook_events', v_webhook_events_deleted,
         format('received_at older than %s days', v_business.data_retention_days),
         'pg_cron:purge-expired-data');
    end if;
  end loop;
end;
$$;

-- Same lockdown reasoning as purge_disabled_storage_for_business: this
-- performs real, unconditional deletion and must not be callable by
-- anon/authenticated over RPC.
revoke all on function public.purge_expired_data() from public;
grant execute on function public.purge_expired_data() to service_role;

-- Runs once daily at 03:00 UTC — a default, not a researched-and-approved
-- operational schedule; adjust once real call volume and acceptable
-- purge-latency are known. cron.schedule() runs as the role that owns
-- the pg_cron extension (the database owner on Supabase, which bypasses
-- RLS the same way service_role does), so purge_expired_data() needs no
-- SECURITY DEFINER to reach every business's rows here.
select cron.schedule(
  'purge-expired-data-daily',
  '0 3 * * *',
  $$ select public.purge_expired_data(); $$
);
