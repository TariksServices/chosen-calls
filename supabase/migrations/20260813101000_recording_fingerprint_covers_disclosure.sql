-- Checkmate AI Receptionist — the DATABASE-side recording-approval
-- fingerprint now covers disclosure state (audit finding #3, 2026-08-13
-- third pass) — the same extension the application-side fingerprint got
-- in config.ts (audit #11, second batch): consent/disclosure state is
-- part of what a legal review of recording actually approves, so
-- changing whether the caller is told they're talking to an automated
-- system — or the reviewed disclosure wording — must invalidate the
-- database's recording_legal_review_confirmed the same way changing a
-- storage flag or retention does.
--
-- The greeting itself stays out on both sides, for the same documented
-- reason as config.ts: businesses_disclosure_phrase_in_greeting already
-- refuses any greeting that contradicts the boolean/phrase pair, so the
-- pair pins the disclosure property of the greeting transitively.
--
-- Safe to swap the constraint now: the live pilot row has
-- recording_legal_review_confirmed = false (verified 2026-08-13), so the
-- fingerprint branch is inert and no stored fingerprint value needs
-- recomputation. Whoever performs the first real approval computes the
-- fingerprint against THIS seven-field definition.

alter table public.businesses
  drop constraint businesses_recording_approval_fingerprint_matches;

alter table public.businesses
  add constraint businesses_recording_approval_fingerprint_matches
  check (
    not recording_legal_review_confirmed
    or recording_legal_review_approved_fingerprint = encode(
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
  );
