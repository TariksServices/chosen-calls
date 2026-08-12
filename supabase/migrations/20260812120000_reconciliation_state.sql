-- Checkmate AI Receptionist — durable reconciliation watermark (audit
-- finding #17).
--
-- The reconciliation worker queried a fixed 24-hour lookback with no
-- durable record of its last successful pass: any gap longer than 24
-- hours (worker down, credentials broken, ElevenLabs or database
-- outage) put older missed conversations permanently outside every
-- future query — defeating the one backstop for dropped webhook
-- deliveries. This table records, per business, when a reconciliation
-- pass last completed successfully; the worker stretches its lookback
-- to cover the full gap since that watermark (with a safety margin), so
-- an outage of any length is recovered from on the next successful run.
--
-- Internal operational state: no RLS grant to authenticated/anon (same
-- posture as webhook_events / pending_recording_deletions — service
-- workers only).

create table public.reconciliation_state (
  business_id uuid primary key references public.businesses (business_id) on delete cascade,
  last_success_at timestamptz not null,
  updated_at timestamptz not null default now()
);

alter table public.reconciliation_state enable row level security;

revoke all on public.reconciliation_state from public;
revoke all on public.reconciliation_state from anon;
revoke all on public.reconciliation_state from authenticated;
grant all on public.reconciliation_state to service_role;
