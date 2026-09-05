-- Checkmate AI Receptionist — per-business monthly minute caps (alert-only)
--
-- Context (2026-09-05): every tenant's agent draws from ONE shared
-- ElevenLabs workspace minute pool, so a single busy client can drain
-- the minutes every other tenant (and the demo line) depends on. The
-- platform offers a per-agent DAILY call cap but no monthly limit, so
-- the monthly bound has to come from our own call data — every call's
-- duration_seconds is already recorded by the post-call pipeline.
--
-- This migration adds the tracking half only: a per-business monthly
-- minute cap plus a dedupe record of which usage alerts were already
-- sent. The worker (src/lib/usageAlerts.ts, run from the notifications
-- cron) texts the OPERATOR at 80% and 100% of the cap. Enforcement
-- (automatically zeroing the agent's daily call limit at 100%) is
-- deliberately NOT built yet — see ROADMAP.md; the operator reacts with
-- the ten-second kill switch instead (npm run agent:daily-limit -- 0).

-- NULL = no cap configured: the usage worker skips the business
-- entirely. Deliberately NOT added to APPROVED_CONFIG_SIGNED_FIELDS
-- (src/lib/approvedConfigSignature.ts): the cap changes only which
-- alerts the OPERATOR receives, never any caller-facing behavior, so
-- adjusting it must not invalidate a business's signed approval.
alter table businesses
  add column monthly_minute_cap integer
    constraint businesses_monthly_minute_cap_positive
    check (monthly_minute_cap is null or monthly_minute_cap > 0);

comment on column businesses.monthly_minute_cap is
  'Included call minutes per calendar month (UTC) for operator usage alerts. NULL = no cap tracked. Alert-only: nothing stops calls at the cap yet.';

-- One row per (business, calendar month UTC, threshold) alert. The
-- worker CLAIMS a row with insert-if-absent BEFORE sending and deletes
-- the claim if the send fails, so the 2-minute cron can neither text
-- the same crossing twice nor permanently swallow an alert whose send
-- errored. "month" is the UTC calendar month key, e.g. '2026-09'.
create table usage_alerts (
  usage_alert_id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses (business_id),
  month text not null check (month ~ '^\d{4}-(0[1-9]|1[0-2])$'),
  threshold_percent integer not null check (threshold_percent in (80, 100)),
  minutes_used numeric not null check (minutes_used >= 0),
  sent_at timestamptz not null default now(),
  unique (business_id, month, threshold_percent)
);

comment on table usage_alerts is
  'Dedupe ledger for operator monthly-minute-cap usage alerts (80%/100%). Service-role only; see src/lib/usageAlerts.ts.';

-- Service-role-only, same posture as webhook_events: operator alerting
-- state is never client-visible. RLS on with no policies denies rows
-- even if a grant ever leaks; the explicit revoke keeps the
-- client-grants catalog (audit_client_role_table_grants /
-- verify-dashboard-isolation's pinned matrix) unchanged.
alter table usage_alerts enable row level security;
revoke all on usage_alerts from anon, authenticated;
