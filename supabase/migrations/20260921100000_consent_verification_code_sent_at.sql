-- Authorized security assessment (2026-09-21), finding 3: the public
-- consent form starts a Twilio Verify SMS to whatever number is typed
-- in. The only cost bound was an in-memory 100/day counter that reset
-- on every deploy and said nothing per number, so one victim could be
-- texted repeatedly by rotating IPs. Record WHEN a code was actually
-- sent so both caps (global per day, per number per day) are computed
-- from the database and survive restarts and multiple instances.
alter table public.sms_consent_records
  add column verification_code_sent_at timestamptz;

create index idx_sms_consent_code_sent_at
  on public.sms_consent_records (verification_code_sent_at)
  where verification_code_sent_at is not null;

create index idx_sms_consent_number_code_sent_at
  on public.sms_consent_records (mobile_number, verification_code_sent_at)
  where verification_code_sent_at is not null;
