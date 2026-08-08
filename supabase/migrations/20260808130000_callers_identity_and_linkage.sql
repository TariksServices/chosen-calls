-- Checkmate AI Receptionist — callers get a stable identity (caller_id),
-- calls get a deterministic link to it, and callers can exist with an
-- email but no phone
--
-- Three related gaps closed together because they share one root cause:
-- callers' primary key was (business_id, phone), which made the
-- caller-supplied phone number both the row's identity and its only
-- possible join key.
--
-- 1. calls → callers linkage. calls.caller_phone is the CARRIER-reported
--    caller ID (which line the call came from); callers.phone is the
--    number the caller STATED and had confirmed back to them as their
--    callback number (see postCallProcessing.ts's comment on why these
--    are deliberately different concepts). Nothing linked a call to the
--    caller profile it created — any consumer (dashboard, notification
--    worker, the retention purge) had to guess by comparing those two
--    different-concept phone columns, which can legitimately never match
--    for a caller who phones from one line and asks to be called back on
--    another. calls.caller_id is the deterministic link, populated by
--    record_post_call_result (20260808140000) at insert time from the
--    caller upsert it performs in the same transaction.
--
-- 2. Email-only callers. callers.phone was the PK, so a vendor or
--    unclear caller who gave only an email address could not be recorded
--    at all and was silently dropped from structured records entirely
--    (their info survived only inside calls.transcript, if stored).
--    phone is now nullable with a CHECK that at least one of phone/email
--    exists.
--
-- 3. last_contact_at. callers only had created_at (set once at first
--    contact, never bumped), so the retention purge's age floor
--    (20260805179000/180000) measured "time since FIRST contact," not
--    "time since LAST contact" — a loyal repeat caller's profile aged
--    against a timestamp their continued calls never refreshed.
--    record_post_call_result now bumps last_contact_at on every upsert,
--    and the purge (20260808150000) keys its age floor off it.
--
-- Uniqueness after this migration:
--   - caller_id is the PK (surrogate, stable, safe to reference from
--     calls without leaking a phone number into the FK).
--   - (business_id, caller_id) UNIQUE — exists solely as the target of
--     calls' composite FK, which includes business_id so a call can never
--     link to another tenant's caller row even by caller_id collision.
--   - (business_id, phone) UNIQUE where phone is not null — the same
--     one-profile-per-phone-per-business rule as the old PK, now partial.
--   - (business_id, email) UNIQUE where phone is null — the upsert key
--     for email-only profiles. Deliberately partial on phone-is-null: a
--     caller who gave a phone on one call and only an email on another
--     produces two rows (one phone-keyed, one email-keyed) rather than
--     this migration guessing they're the same person. Merging profiles
--     across contact methods is a human/CRM judgment, not a uniqueness
--     constraint.

alter table callers add column caller_id uuid not null default gen_random_uuid();
alter table callers add column last_contact_at timestamptz not null default now();

alter table callers drop constraint callers_pkey;
alter table callers add constraint callers_pkey primary key (caller_id);
alter table callers add constraint callers_business_caller_unique unique (business_id, caller_id);

alter table callers alter column phone drop not null;
alter table callers add constraint callers_has_contact_method
  check (phone is not null or email is not null);

create unique index callers_business_phone_key on callers (business_id, phone)
  where phone is not null;
create unique index callers_business_email_only_key on callers (business_id, email)
  where phone is null;

-- The deterministic call → caller link. Nullable: wrong_number/spam calls
-- never create a caller row, and a caller who declined to give any
-- contact method has no row to link to. Composite FK through
-- (business_id, caller_id) so the link is tenant-safe by construction.
-- ON DELETE SET NULL (caller_id): if a caller profile is ever purged
-- while a call still references it (the retention purge's own not-exists
-- guard prevents this in its path, but nothing forces every future
-- deletion path through that guard), the call record survives with the
-- link cleared — never cascade-deleting call history because a profile
-- was removed. The column list on SET NULL (PostgreSQL 15+) nulls only
-- caller_id, leaving business_id untouched.
alter table calls add column caller_id uuid;
alter table calls add constraint calls_caller_id_fkey
  foreign key (business_id, caller_id)
  references callers (business_id, caller_id)
  on delete set null (caller_id);

-- Best-effort backfill for rows written before this migration existed:
-- the only association previously available is the very
-- carrier-ID-vs-stated-number comparison described above, so this links
-- only the calls where the two numbers happen to agree. Rows it cannot
-- match stay unlinked (caller_id null) rather than being guessed — the
-- purge fix (20260808150000) accounts for this by keying the caller
-- age floor off last_contact_at, which this migration just initialized
-- to now() for every existing row, so no pre-existing profile is
-- eligible for purge until a full retention window has passed under the
-- new linkage.
update calls
  set caller_id = c.caller_id
  from callers c
  where calls.business_id = c.business_id
    and calls.caller_phone = c.phone
    and calls.caller_id is null;
