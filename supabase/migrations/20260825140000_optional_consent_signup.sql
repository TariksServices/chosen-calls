-- Checkmate AI Receptionist — signup rows may decline SMS consent
-- (2026-08-25).
--
-- Twilio's A2P appeals team ruled the /signup form non-compliant: a
-- submit button disabled until the consent box is checked is a "forced"
-- opt-in. Consent must be optional — signup has to complete without it.
-- This migration lets sms_consent_records store that case honestly:
--
--   sms_consent = true  -> the box was checked; consent_text holds the
--                          exact rendered disclosure; verification_status
--                          walks unverified -> verified as before. Only
--                          'verified' rows are consent evidence.
--   sms_consent = false -> the box was left unchecked; NO consent text
--                          (there is nothing they agreed to), status
--                          'consent_declined' forever. Such a row is a
--                          contact record only — it must NEVER be cited
--                          as consent and can never be verified (the
--                          shape constraint below makes the states
--                          mutually exclusive; the backend's verify
--                          endpoint additionally refuses these rows).
--
-- Notification safety: nothing in the sending path reads this table —
-- recipients come exclusively from the HMAC-signed approved business
-- config — so a declined row structurally cannot receive messages.
--
-- Existing rows predate the optional box: every one was submitted with
-- the box checked, so the sms_consent default of true is accurate.

alter table public.sms_consent_records
  add column sms_consent boolean not null default true;

comment on column public.sms_consent_records.sms_consent is
  'Whether the submitter checked the consent box. false = signup without consent: contact record only, never consent evidence, never verifiable.';

alter table public.sms_consent_records
  alter column consent_text drop not null;

alter table public.sms_consent_records
  drop constraint if exists sms_consent_records_verification_status_check;

alter table public.sms_consent_records
  add constraint sms_consent_records_verification_status_check
    check (verification_status in ('unverified', 'verified', 'consent_declined'));

-- The three states are mutually exclusive by shape: a consented row must
-- carry the disclosure text and can only be unverified/verified; a
-- declined row must carry no text and is 'consent_declined' forever.
alter table public.sms_consent_records
  add constraint sms_consent_records_consent_shape_check
    check (
      (sms_consent and consent_text is not null and verification_status in ('unverified', 'verified'))
      or (not sms_consent and consent_text is null and verification_status = 'consent_declined')
    );
