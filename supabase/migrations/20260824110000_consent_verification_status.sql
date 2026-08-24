-- Checkmate AI Receptionist — consent rows carry a verification status.
--
-- External audit (2026-08-24): POST /public/sms-consent records whatever
-- phone number it is given — nothing proves the number's holder made the
-- submission, so a bare row is NOT consent evidence. Until a submission
-- passes SMS code verification (Twilio Verify, next migration/feature),
-- its row is 'unverified' and must never be cited as evidence of consent.
--
-- verification_status: 'unverified' -> 'verified' (one-way, set by the
-- backend when the submitter enters the correct SMS code). Existing rows
-- default to 'unverified' — honest about what they always were.

alter table public.sms_consent_records
  add column verification_status text not null default 'unverified'
    check (verification_status in ('unverified', 'verified')),
  add column verified_at timestamptz;

comment on column public.sms_consent_records.verification_status is
  'Only ''verified'' rows (submitter proved control of the number via SMS code) count as consent evidence.';
