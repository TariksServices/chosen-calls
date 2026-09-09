-- Review pass 14 (2026-09-09): agent_id, approved_agent_version_id and
-- approved_agent_environment join the approved-config signature.
--
-- The 20260825100000 signature covered recipients, storage and consent
-- fields but not the ROUTING fields. A database-only writer could
-- therefore re-point a tenant's agent_id (another tenant's calls,
-- transcripts and leads would land in its rows and be texted to its
-- still-validly-signed recipients) or set approved_agent_version_id to
-- anything — the one field the webhook gate and the drift cron key on
-- — without invalidating the signature. Signing them closes that. The
-- cost, accepted deliberately: arming a new version must re-sign, so
-- it needs APPROVED_CONFIG_HMAC_KEY — src/lib/armAgentVersion.ts is now
-- the only sanctioned writer (a raw UPDATE of the version clears the
-- signature via this trigger and fail-closes the business).
--
-- Deploy note: every existing signature is invalid the moment the
-- application computes over the wider field list — re-run
-- `npm run approve:business -- <id>` for each business immediately
-- after the deploy (fail-closed in between; webhooks retry, the
-- reconciliation cron backstops).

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
    approved_agent_environment
  on public.businesses
  for each row
  execute function public.clear_stale_approved_config_signature();
