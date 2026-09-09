-- Review pass 14 (2026-09-09): the recording-approval fingerprint CHECK
-- passed vacuously when the fingerprint was NULL.
--
--   check (not confirmed or fingerprint = encode(digest(...)))
--
-- With recording_legal_review_confirmed = true and a NULL fingerprint the
-- expression is (false OR NULL) = NULL, and a CHECK treats NULL as pass —
-- so `update businesses set calls_recorded = true, store_recordings =
-- true, recording_legal_review_confirmed = true` (fingerprint forgotten)
-- was accepted, and the "approval is bound to the exact reviewed
-- settings" guarantee the column comments promise was a no-op for NULL.
-- Same seven-field digest as 20260813101000; only the NULL guard is new.
-- Both current rows are unconfirmed with a NULL fingerprint, which the
-- tightened constraint accepts unchanged.

alter table public.businesses
  drop constraint businesses_recording_approval_fingerprint_matches;

alter table public.businesses
  add constraint businesses_recording_approval_fingerprint_matches
  check (
    not recording_legal_review_confirmed
    or (
      recording_legal_review_approved_fingerprint is not null
      and recording_legal_review_approved_fingerprint = encode(
        digest(
          concat_ws('|',
            'calls_recorded=' || calls_recorded::text,
            'store_recordings=' || store_recordings::text,
            'store_transcripts=' || store_transcripts::text,
            'store_summaries=' || store_summaries::text,
            'data_retention_days=' || data_retention_days::text,
            'identifies_as_automated_assistant=' || identifies_as_automated_assistant::text,
            'required_automated_disclosure_phrase=' || required_automated_disclosure_phrase
          ),
          'sha256'
        ),
        'hex'
      )
    )
  );
