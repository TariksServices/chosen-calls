-- Review pass 17 (2026-09-13), findings 1 and 6.
--
-- (1) previous_approved_agent_version_id + approved_agent_version_armed_at:
-- a conversation stamped with the version that was approved when it
-- STARTED is accepted even if a newer version was armed before it ended
-- (src/lib/approvalGate.ts). Both are written by armAgentVersion.ts in
-- the same update as the version, and both are SIGNED — unsigned, a
-- database-only writer could set previous = any old version and have
-- old calls accepted under it.
--
-- (6) frontdoor_number and phone_number join the signature: the front
-- door resolves the tenant by frontdoor_number and bridges to
-- phone_number; re-pointing either routes one tenant's callers into
-- another tenant's agent and data with no signature invalidation. The
-- front-door route now verifies the signature before bridging.
--
-- Deploy note: every existing signature is invalid the moment the
-- application computes over the wider list — run
-- `npm run approve:business -- <id>` for each business right after the
-- deploy (fail-closed in between; webhooks retry, reconcile backstops).

alter table public.businesses
  add column previous_approved_agent_version_id text,
  add column approved_agent_version_armed_at timestamptz;

comment on column public.businesses.previous_approved_agent_version_id is
  'The version approved_agent_version_id replaced. Accepted by the deployment gate only for conversations that started before approved_agent_version_armed_at. Signed.';
comment on column public.businesses.approved_agent_version_armed_at is
  'When approved_agent_version_id was last armed (armAgentVersion.ts). Signed.';

drop trigger if exists businesses_covered_change_clears_signature on public.businesses;

create trigger businesses_covered_change_clears_signature
  before update of
    greeting,
    notification_recipient_phone,
    notification_recipient_email,
    notification_channels,
    store_transcripts,
    store_recordings,
    store_summaries,
    data_retention_days,
    identifies_as_automated_assistant,
    required_automated_disclosure_phrase,
    calls_recorded,
    recording_legal_review_confirmed,
    agent_id,
    approved_agent_version_id,
    approved_agent_environment,
    previous_approved_agent_version_id,
    approved_agent_version_armed_at,
    frontdoor_number,
    phone_number
  on public.businesses
  for each row
  execute function public.clear_stale_approved_config_signature();
