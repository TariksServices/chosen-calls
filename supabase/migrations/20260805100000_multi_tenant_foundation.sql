-- Checkmate AI Receptionist — multi-tenant foundation
--
-- Scope change (see CLAUDE.md): this project is moving from a single-
-- business pilot to a multi-tenant platform. Multiple client businesses
-- will eventually each sign in through a web app with their own account,
-- their own ElevenLabs agent/phone number, and their own isolated view of
-- their calls, transcripts, and caller information.
--
-- This migration is DATABASE FOUNDATION ONLY. No auth/login logic is built
-- here — that's explicitly the next step, not this one. It:
--   1. Adds a `businesses` table holding the settings that currently live
--      as global values in config.ts/PILOT_CONFIG.md and should eventually
--      be per-business: greeting, business hours, FAQ content, notification
--      recipient, recording/retention settings — plus a place to store
--      each business's ElevenLabs agent id and phone number, the trusted
--      mapping Phase 7's webhook handler will need.
--   2. Adds a `business_id` column (foreign key to businesses) to every
--      existing table that must be scoped per-client: calls, callers,
--      leads, notifications, webhook_events. NOT NULL, no default — code
--      that omits it fails loudly at insert time, not silently against
--      Bo's business.
--   3. Adds composite foreign keys so a lead's or notification's
--      business_id is provably the same business_id as the call it
--      belongs to, not just independently-set-and-hopefully-consistent.
--   4. Seeds a single row for Bo's business (Checkmate Group) with a
--      fixed, hardcoded business_id — so Bo's current pilot behavior is
--      completely unaffected.
--   5. Locks RLS down on `businesses` the same way as the other five
--      tables: zero anon/authenticated access. Real per-business row
--      access (a logged-in user only ever sees their own business's rows)
--      is next-step work, once an auth system exists to know which
--      business a request belongs to — see the RLS section at the bottom.
--   6. Gates enabling recording OR storing transcripts/summaries behind an
--      explicit per-business legal-review approval, bound to a fingerprint
--      of the exact settings approved — mirroring config.ts's
--      RECORDING_LEGAL_REVIEW_CONFIRMED/*_APPROVED_FINGERPRINT pattern.
--   7. Makes business_id immutable after insert on every tenant-scoped
--      table via trigger — NOT NULL and a foreign key stop a bad value at
--      insert time, but don't stop an UPDATE from moving a row to a
--      different business afterward.

-- ---------------------------------------------------------------------------
-- Fixed seed business_id for Bo's business (Checkmate Group)
-- ---------------------------------------------------------------------------
-- Hardcoded (not gen_random_uuid()) so application code can reference this
-- exact value as a constant until real per-business signup/auth exists.
-- Generated once, here, and never regenerated:
--   9d98a522-ae0d-4d32-aa5a-a22b1d4154c3

-- ---------------------------------------------------------------------------
-- Helper: array_has_duplicates
-- ---------------------------------------------------------------------------
-- Postgres CHECK constraints cannot contain subqueries directly (confirmed:
-- a bare `array(select distinct unnest(...))` inline in a CHECK fails with
-- "cannot use subquery in check constraint") — the standard workaround is
-- wrapping the subquery-based logic in a plain function instead, which a
-- CHECK constraint CAN call. Used below for
-- businesses_notification_channels_no_duplicates.
create function public.array_has_duplicates(arr text[]) returns boolean
language sql
immutable
as $$
  select count(*) <> count(distinct x) from unnest(arr) as x;
$$;

-- Explicit grants, not left to the default: a newly created function
-- grants EXECUTE to PUBLIC unless revoked, which would let any role
-- (including anon/authenticated, once they can reach this schema)
-- invoke it "for free" rather than by deliberate decision. service_role
-- is the only role that writes to `businesses` today (see the RLS section
-- at the bottom of this file and AUTH_ARCHITECTURE.md §4) — the only role
-- that actually needs EXECUTE to satisfy this CHECK constraint on insert/
-- update.
revoke execute on function public.array_has_duplicates(text[]) from public;
grant execute on function public.array_has_duplicates(text[]) to service_role;

-- ---------------------------------------------------------------------------
-- businesses
-- ---------------------------------------------------------------------------
-- One row per client business. Column groups below mirror config.ts's
-- current global sections (callHandling, notifications, faq, data) —
-- deliberately NOT the qualification-rule/appointments-CRM sections, which
-- are more structurally involved and out of scope for this migration; only
-- what CLAUDE.md's scope-change note explicitly called out (greeting,
-- business hours, FAQ content, notification recipient, recording/retention)
-- moves per-business here.
--
-- No format-validation CHECK constraints on phone/email here, matching the
-- existing pattern in this schema (calls.caller_phone, callers.email,
-- notifications.recipient are all plain, unconstrained text) — that
-- validation is application-layer (config.ts today; per-business validation
-- logic later), not enforced at the database layer.

create table businesses (
  business_id uuid primary key default gen_random_uuid(),

  -- Display name, matches config.ts's BUSINESS_NAME.
  name text not null,

  -- ElevenLabs provisioning — nullable, since provisioning is still
  -- entirely manual (see CLAUDE.md). This is the trusted mapping Phase 7's
  -- webhook handler will need to resolve an inbound ElevenLabs webhook to
  -- the business it belongs to (matching on whichever of these the
  -- webhook payload reliably includes — a question for Phase 7, not
  -- resolved here). `unique`, not just indexed: two businesses must never
  -- be able to share the same agent or number, even by an operator's
  -- data-entry mistake — Postgres treats each NULL as distinct from every
  -- other NULL, so this doesn't block leaving both unset on
  -- not-yet-provisioned businesses.
  agent_id text unique,
  phone_number text unique,

  -- Call handling / greeting — matches config.ts's callHandling section.
  greeting text not null,
  identifies_as_automated_assistant boolean not null default true,
  required_automated_disclosure_phrase text not null default 'automated assistant',

  -- Business hours — matches config.ts's callHandling.timeZone/operatingHours.
  -- operating_days stored as a text[] (subset of the fixed weekday set),
  -- not comma-separated text, so membership/length can be checked directly.
  time_zone text not null default 'America/New_York',
  operating_days text[] not null default array['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
  operating_hours_start text not null default '09:00',
  operating_hours_end text not null default '18:00',
  operating_hours_overnight boolean not null default false,

  -- FAQ content — matches config.ts's faq.approvedAnswers shape (topic ->
  -- {approved, text}), stored as jsonb rather than a separate table since
  -- the topic list itself is still a fixed, code-level allowlist
  -- (config.ts's APPROVED_FAQ_TOPICS), not yet a per-business concept.
  -- Structure/topic-allowlist enforcement stays in application code, same
  -- as today — not re-implemented as a jsonb schema check here.
  faq_content jsonb not null default '{}'::jsonb,

  -- Notifications — matches config.ts's notifications section.
  notification_channels text[] not null default array['sms', 'email'],
  notification_recipient_phone text not null,
  notification_recipient_email text not null,

  -- Recording / retention — matches config.ts's callHandling.callsRecorded
  -- and data section, including its legal-review gate. Mirrors config.ts's
  -- actual rule exactly now: RECORDING_LEGAL_REVIEW_CONFIRMED is required
  -- whenever CALLS_RECORDED/STORE_RECORDINGS is true, OR STORE_TRANSCRIPTS
  -- is true, OR STORE_SUMMARIES is true (see config.ts's
  -- computeRecordingPolicyFingerprint() and the gate around it) — not
  -- scoped to transcript/summary storage alone. A new business defaults to
  -- none of these enabled, so nothing needs approval out of the box;
  -- deliberately NOT mirroring config.ts's own pilot true/true defaults for
  -- store_transcripts/store_summaries, since those were never themselves a
  -- legal-review decision, only a placeholder pending one (see
  -- PILOT_CONFIG.md's "PLACEHOLDER — CONFIRM WITH BO" notes).
  calls_recorded boolean not null default false,
  store_recordings boolean not null default false,
  store_transcripts boolean not null default false,
  store_summaries boolean not null default false,
  recording_legal_review_confirmed boolean not null default false,
  -- The fingerprint of the five settings below (the ones actually gated —
  -- see businesses_recording_approval_fingerprint_matches) that was
  -- reviewed and approved — same pattern as config.ts's
  -- RECORDING_LEGAL_REVIEW_APPROVED_FINGERPRINT /
  -- computeRecordingPolicyFingerprint(): binds the approval to the EXACT
  -- settings snapshot it covers, not a bare yes/no flag that could keep
  -- applying after the settings it was actually about have changed.
  -- Whoever performs the approval (application code, not built yet) sets
  -- this to the matching fingerprint at approval time. If any of the five
  -- gated settings change afterward without this column also being updated
  -- to the new matching value, businesses_recording_approval_fingerprint_matches
  -- fails and the UPDATE is rejected outright — a stricter guarantee than
  -- config.ts's own version, which only fails a startup readiness check on
  -- drift; here the database itself refuses the write.
  recording_legal_review_approved_fingerprint text,
  data_retention_days integer not null default 90
    check (data_retention_days between 1 and 3650),

  created_at timestamptz not null default now(),

  constraint businesses_recording_storage_match
    check (calls_recorded = store_recordings),
  constraint businesses_recording_requires_legal_review
    check (
      recording_legal_review_confirmed
      or (
        not calls_recorded
        and not store_recordings
        and not store_transcripts
        and not store_summaries
      )
    ),
  -- digest()/encode() are plain scalar functions (from pgcrypto, already
  -- enabled at the top of the initial schema migration), not a subquery —
  -- safe to inline directly in a CHECK, unlike
  -- businesses_notification_channels_no_duplicates below.
  constraint businesses_recording_approval_fingerprint_matches
    check (
      not recording_legal_review_confirmed
      or recording_legal_review_approved_fingerprint = encode(
        digest(
          concat_ws('|',
            'calls_recorded=' || calls_recorded::text,
            'store_recordings=' || store_recordings::text,
            'store_transcripts=' || store_transcripts::text,
            'store_summaries=' || store_summaries::text,
            'data_retention_days=' || data_retention_days::text
          ),
          'sha256'
        ),
        'hex'
      )
    ),
  -- array_length(arr, 1) returns NULL (not 0) for an empty array — a bare
  -- `array_length(...) > 0` check evaluates to NULL, and Postgres CHECK
  -- constraints treat a NULL result as PASSING, not failing. That silently
  -- let `array[]::text[]` through despite the intent to require at least
  -- one entry. coalesce(..., 0) forces the NULL case to compare as 0,
  -- which correctly fails the check.
  constraint businesses_operating_days_valid
    check (
      operating_days <@ array['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      and coalesce(array_length(operating_days, 1), 0) > 0
    ),
  constraint businesses_notification_channels_valid
    check (
      notification_channels <@ array['sms', 'email']
      and coalesce(array_length(notification_channels, 1), 0) > 0
    ),
  -- Prevents e.g. ['sms', 'sms']. operating_days has the same theoretical
  -- gap (e.g. ['Mon', 'Mon']) but wasn't asked to be fixed in this round —
  -- noted, not silently left inconsistent without explanation.
  constraint businesses_notification_channels_no_duplicates
    check ( not public.array_has_duplicates(notification_channels) )
);

-- store_transcripts/store_summaries are false here (not config.ts's true/
-- true pilot default) since recording_legal_review_confirmed is also false
-- — asserting true/true here without it would fabricate a legal-review
-- confirmation that hasn't actually happened. config.ts remains the real
-- authority over the live pilot's actual behavior until this table is
-- wired into application logic; this row is schema-correctness seed data,
-- not a claim about Bo's actual current settings.
insert into businesses (
  business_id,
  name,
  greeting,
  identifies_as_automated_assistant,
  required_automated_disclosure_phrase,
  time_zone,
  operating_days,
  operating_hours_start,
  operating_hours_end,
  operating_hours_overnight,
  notification_channels,
  notification_recipient_phone,
  notification_recipient_email,
  calls_recorded,
  store_recordings,
  store_transcripts,
  store_summaries,
  data_retention_days
) values (
  '9d98a522-ae0d-4d32-aa5a-a22b1d4154c3',
  'Checkmate Group',
  'Thank you for calling Checkmate Group, this is an automated assistant. How can I help you today?',
  true,
  'automated assistant',
  'America/New_York',
  array['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
  '09:00',
  '18:00',
  false,
  array['sms', 'email'],
  -- Same fake placeholder config.ts falls back to (PLACEHOLDER_RECIPIENT_PHONE)
  -- — real values live in env config, never hardcoded here as real contact info.
  '+15555550100',
  'bo@example.com',
  false,
  false,
  false,
  false,
  90
);

-- ---------------------------------------------------------------------------
-- business_id on every client-scoped table
-- ---------------------------------------------------------------------------
-- NOT NULL with NO DEFAULT on every one of these — application code must
-- always pass business_id explicitly at insert time; there is no silent
-- fallback to Bo's business. This is only possible to apply directly
-- (rather than as a multi-step backfill-then-constrain migration) because
-- no real data has ever been written to these tables yet (see
-- supabase.ts's connectivity-check-only usage so far) — there's nothing to
-- backfill or break.

alter table calls
  add column business_id uuid not null references businesses (business_id),
  -- Composite candidate key so leads/notifications below can enforce their
  -- own business_id matches this call's business_id, not just that call_id
  -- exists — call_id alone is already unique (primary key); this adds
  -- business_id into the tuple a composite foreign key can target.
  add constraint calls_call_id_business_id_key unique (call_id, business_id);
create index idx_calls_business_id on calls (business_id);

alter table leads
  add column business_id uuid not null references businesses (business_id),
  -- Composite FK, not a plain call_id -> calls.call_id reference (removed
  -- from the initial schema migration): this rejects a lead row outright
  -- if its business_id disagrees with the business_id of the call it
  -- points to, closing off a class of bug where a lead could otherwise be
  -- inserted under the wrong business despite pointing at a real call_id.
  add constraint leads_call_id_business_id_fkey
    foreign key (call_id, business_id) references calls (call_id, business_id)
    on delete cascade;
create index idx_leads_business_id on leads (business_id);

alter table notifications
  add column business_id uuid not null references businesses (business_id),
  -- Same reasoning as leads above.
  add constraint notifications_call_id_business_id_fkey
    foreign key (call_id, business_id) references calls (call_id, business_id)
    on delete cascade;
create index idx_notifications_business_id on notifications (business_id);

alter table webhook_events
  add column business_id uuid not null references businesses (business_id);
create index idx_webhook_events_business_id on webhook_events (business_id);

-- callers is a special case: its primary key is `phone` alone, but a phone
-- number is only unique WITHIN one business, not globally — the same
-- number could call two different client businesses and must resolve to
-- two separate caller profiles, never one shared/leaked between them. The
-- old single-column primary key is dropped and replaced with a composite
-- (business_id, phone) key, rather than just adding business_id as a
-- regular column, so this is actually enforced, not just described.
-- (No composite FK to calls here — callers is deliberately NOT foreign-
-- keyed from calls at all; see the initial schema migration's comment on
-- why.)
alter table callers
  add column business_id uuid not null references businesses (business_id);
alter table callers drop constraint callers_pkey;
alter table callers add constraint callers_pkey primary key (business_id, phone);
-- No separate business_id index needed: it's the leading column of the new
-- composite primary key above, so it's already indexed for business-scoped
-- lookups.

-- ---------------------------------------------------------------------------
-- business_id immutability
-- ---------------------------------------------------------------------------
-- Once a row is written under a business, it must never be reassignable to
-- a different one afterward — that would be exactly the kind of
-- cross-tenant data movement RLS is designed to prevent, just via UPDATE
-- instead of a read leak. NOT NULL and a foreign key only constrain the
-- value at insert time; neither stops a later UPDATE from changing it.
-- Only a trigger can reject the UPDATE itself.

create function public.reject_business_id_change() returns trigger
language plpgsql
as $$
begin
  raise exception 'business_id is immutable on table % — cannot change % to %',
    TG_TABLE_NAME, old.business_id, new.business_id;
end;
$$;

-- Trigger functions are invoked internally by the executor for the row
-- being modified, not called directly by the modifying role the way a
-- CHECK constraint's functions are (see array_has_duplicates above) —
-- Postgres does not check EXECUTE privilege on a trigger function against
-- the session role performing the UPDATE, only against whoever created the
-- trigger. No additional GRANT is needed here.
--
-- The `when` clause, not an `if` inside the function body, does the actual
-- comparison: the trigger only fires at all when business_id is actually
-- changing, so the function itself can unconditionally raise.

create trigger calls_business_id_immutable
  before update on calls
  for each row
  when (new.business_id is distinct from old.business_id)
  execute function public.reject_business_id_change();

create trigger callers_business_id_immutable
  before update on callers
  for each row
  when (new.business_id is distinct from old.business_id)
  execute function public.reject_business_id_change();

create trigger leads_business_id_immutable
  before update on leads
  for each row
  when (new.business_id is distinct from old.business_id)
  execute function public.reject_business_id_change();

create trigger notifications_business_id_immutable
  before update on notifications
  for each row
  when (new.business_id is distinct from old.business_id)
  execute function public.reject_business_id_change();

create trigger webhook_events_business_id_immutable
  before update on webhook_events
  for each row
  when (new.business_id is distinct from old.business_id)
  execute function public.reject_business_id_change();

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
-- Same lockdown as the five tables in the initial schema migration: enable
-- RLS with no policies for anon/authenticated (default-deny), plus an
-- explicit REVOKE ALL as defense-in-depth. Only service_role — our
-- backend — can read or write `businesses` at all; it always bypasses RLS
-- by design.
--
-- What this migration deliberately does NOT do: give one business's
-- eventual logged-in user access to only their own rows. That requires an
-- auth system that can identify which business_id a request belongs to
-- (e.g. Supabase Auth + a policy like `business_id = auth.jwt() ->>
-- 'business_id'`), which doesn't exist yet — CLAUDE.md's scope-change note
-- is explicit that auth/login is the next step, not this one. Until then,
-- every table stays reachable only through the backend's service_role key,
-- exactly as before this migration. See AUTH_ARCHITECTURE.md for the
-- actual per-business RLS policies once auth is implemented.

alter table businesses enable row level security;
revoke all on businesses from anon, authenticated;
