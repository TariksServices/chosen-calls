-- Checkmate AI Receptionist — SMS consent records (A2P opt-in evidence).
--
-- The public /signup form (legal-site/signup.html) is the opt-in path we
-- declared to carriers for A2P 10DLC campaign verification. Until now it
-- displayed "you have opted in" without recording anything — a false
-- consent state (external audit, 2026-08-24). This table is the durable
-- record: who consented, when, and the EXACT consent text shown at the
-- moment of submission, frozen per row so later wording changes never
-- rewrite history.
--
-- Deliberately NOT business_id-scoped: submitters are prospects, not
-- tenants — there is no businesses row for them yet. When onboarding
-- becomes self-serve this table links forward (a nullable business_id
-- added by that migration), not backward.
--
-- Writes arrive ONLY through the backend's POST /public/sms-consent
-- (service_role) — same posture as operational_state: no RLS grants to
-- anon/authenticated; the browser never touches the database directly.

create table public.sms_consent_records (
  consent_id uuid primary key default gen_random_uuid(),
  business_name text not null,
  contact_name text not null,
  -- E.164, validated by the backend before insert (normalizePhoneNumber)
  mobile_number text not null,
  -- The exact consent label text displayed to the submitter, whitespace-
  -- collapsed; the backend rejects submissions whose displayed text does
  -- not match the canonical wording, so a row here proves the submitter
  -- saw the approved disclosure.
  consent_text text not null,
  consented_at timestamptz not null default now(),
  source text not null default 'web_signup_form'
);

alter table public.sms_consent_records enable row level security;

revoke all on public.sms_consent_records from public;
revoke all on public.sms_consent_records from anon;
revoke all on public.sms_consent_records from authenticated;
grant all on public.sms_consent_records to service_role;
