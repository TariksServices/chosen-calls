-- Checkmate AI Receptionist — durable operational key/value state
-- (2026-08-14: live-agent verification blind-streak persistence).
--
-- The live-agent consistency check's 6-hour error grace window was
-- tracked only in process memory: Render restarts on every deploy and
-- free-tier services spin down when idle, so the blind-streak clock
-- reset constantly and a persistent verification failure could stay
-- fail-open indefinitely — the bound has to be real, not per-process.
-- This table gives small operational facts a durable home. Generic
-- key/value (jsonb) deliberately: the next process-memory clock that
-- needs to survive restarts uses a new key here, not a new table.
--
-- Internal operational state: no RLS grant to authenticated/anon (same
-- posture as reconciliation_state / webhook_events — service workers
-- only).

create table public.operational_state (
  key text primary key,
  value jsonb not null,
  updated_at timestamptz not null default now()
);

alter table public.operational_state enable row level security;

revoke all on public.operational_state from public;
revoke all on public.operational_state from anon;
revoke all on public.operational_state from authenticated;
grant all on public.operational_state to service_role;
