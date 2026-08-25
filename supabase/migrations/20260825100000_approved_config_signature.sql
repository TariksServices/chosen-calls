-- Checkmate AI Receptionist — per-business signed approved configs
-- (multi-tenant consistency gate, replacing the exactly-one-row env<->DB
-- comparison in src/lib/configDbConsistency.ts).
--
-- The old gate proved integrity by comparing THE businesses row against
-- env values — structurally single-tenant (it errored on any second
-- row, taking down every enforcement point for all tenants). The new
-- model: each row carries an HMAC-SHA256 signature over its
-- security-critical fields, keyed by APPROVED_CONFIG_HMAC_KEY, which
-- exists only in the deployment environment. A database-only writer
-- cannot forge a signature without the env key; an env-only writer
-- cannot retarget anything without a database write — the same
-- two-domain property, now per business. Verification happens at use
-- time (webhook processing, notification send, reconciliation), and an
-- invalid/unsigned business fail-closes ALONE; other tenants continue.
--
-- The signature is computed application-side (src/lib/
-- approvedConfigSignature.ts) — the database cannot compute it (the key
-- must never live here; that's the point).

alter table public.businesses
  add column approved_config_signature text,
  add column approved_config_signed_at timestamptz;

comment on column public.businesses.approved_config_signature is
  'HMAC-SHA256 (hex) over the security-critical config fields, keyed by the env-only APPROVED_CONFIG_HMAC_KEY. NULL = not approved; the business fail-closes at every use site until an operator runs approve:business.';

-- Belt-and-suspenders: any change to a covered field that does not
-- simultaneously present a NEW signature clears the old one, so a
-- tampered row can never coast on its previous approval even if some
-- future code path forgets to verify. The operator tool sets the fields
-- and the fresh signature in one UPDATE, which passes through untouched.
create function public.clear_stale_approved_config_signature() returns trigger
language plpgsql
as $$
begin
  if new.approved_config_signature is not distinct from old.approved_config_signature then
    new.approved_config_signature := null;
    new.approved_config_signed_at := null;
  end if;
  return new;
end;
$$;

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
    recording_legal_review_confirmed
  on public.businesses
  for each row
  execute function public.clear_stale_approved_config_signature();

-- Same client-lockdown posture as every service function (20260824120000
-- set the default privileges, but be explicit for this one too).
revoke execute on function public.clear_stale_approved_config_signature() from anon, authenticated;
