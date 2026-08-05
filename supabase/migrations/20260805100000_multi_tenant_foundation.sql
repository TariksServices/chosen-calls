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
--      recipient, recording/retention settings.
--   2. Adds a `business_id` column (foreign key to businesses) to every
--      existing table that must be scoped per-client: calls, callers,
--      leads, notifications, webhook_events.
--   3. Seeds a single row for Bo's business (Checkmate Group) with a fixed,
--      hardcoded business_id, and defaults every new business_id column to
--      it — so Bo's current pilot behavior is completely unaffected.
--   4. Locks RLS down on `businesses` the same way as the other five
--      tables: zero anon/authenticated access. Real per-business row
--      access (a logged-in user only ever sees their own business's rows)
--      is next-step work, once an auth system exists to know which
--      business a request belongs to — see the RLS section at the bottom.

-- ---------------------------------------------------------------------------
-- Fixed seed business_id for Bo's business (Checkmate Group)
-- ---------------------------------------------------------------------------
-- Hardcoded (not gen_random_uuid()) so application code can reference this
-- exact value as a constant until real per-business signup/auth exists.
-- Generated once, here, and never regenerated:
--   9d98a522-ae0d-4d32-aa5a-a22b1d4154c3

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
  -- and data section. Same "both off or both on" invariant config.ts
  -- enforces between callsRecorded/storeRecordings, kept here too since
  -- it's a data-integrity rule, not just a startup-time check.
  calls_recorded boolean not null default false,
  store_recordings boolean not null default false,
  store_transcripts boolean not null default true,
  store_summaries boolean not null default true,
  data_retention_days integer not null default 90
    check (data_retention_days between 1 and 3650),

  created_at timestamptz not null default now(),

  constraint businesses_recording_storage_match
    check (calls_recorded = store_recordings),
  constraint businesses_operating_days_valid
    check (
      operating_days <@ array['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
      and array_length(operating_days, 1) > 0
    ),
  constraint businesses_notification_channels_valid
    check (
      notification_channels <@ array['sms', 'email']
      and array_length(notification_channels, 1) > 0
    )
);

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
  true,
  true,
  90
);

-- ---------------------------------------------------------------------------
-- business_id on every client-scoped table
-- ---------------------------------------------------------------------------
-- All five existing tables default to Bo's seeded business_id so existing
-- (and any not-yet-migrated) application code that doesn't pass business_id
-- explicitly keeps working exactly as before. NOT NULL is safe to apply
-- immediately since no real data has ever been written to these tables yet
-- (see supabase.ts's connectivity-check-only usage so far) — there's
-- nothing to backfill.

alter table calls
  add column business_id uuid not null default '9d98a522-ae0d-4d32-aa5a-a22b1d4154c3'
    references businesses (business_id);
create index idx_calls_business_id on calls (business_id);

alter table leads
  add column business_id uuid not null default '9d98a522-ae0d-4d32-aa5a-a22b1d4154c3'
    references businesses (business_id);
create index idx_leads_business_id on leads (business_id);

alter table notifications
  add column business_id uuid not null default '9d98a522-ae0d-4d32-aa5a-a22b1d4154c3'
    references businesses (business_id);
create index idx_notifications_business_id on notifications (business_id);

alter table webhook_events
  add column business_id uuid not null default '9d98a522-ae0d-4d32-aa5a-a22b1d4154c3'
    references businesses (business_id);
create index idx_webhook_events_business_id on webhook_events (business_id);

-- callers is a special case: its primary key is `phone` alone, but a phone
-- number is only unique WITHIN one business, not globally — the same
-- number could call two different client businesses and must resolve to
-- two separate caller profiles, never one shared/leaked between them. The
-- old single-column primary key is dropped and replaced with a composite
-- (business_id, phone) key, rather than just adding business_id as a
-- regular column, so this is actually enforced, not just described.
alter table callers
  add column business_id uuid not null default '9d98a522-ae0d-4d32-aa5a-a22b1d4154c3'
    references businesses (business_id);
alter table callers drop constraint callers_pkey;
alter table callers add constraint callers_pkey primary key (business_id, phone);
-- No separate business_id index needed: it's the leading column of the new
-- composite primary key above, so it's already indexed for business-scoped
-- lookups.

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
-- exactly as before this migration.

alter table businesses enable row level security;
revoke all on businesses from anon, authenticated;
