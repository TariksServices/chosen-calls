-- Checkmate AI Receptionist — real recording storage: a private Supabase
-- Storage bucket, and a durable queue for its deletions
--
-- Every prior round's "recording purge" finding boiled down to the same
-- root cause: this schema never had an actual storage backend to delete
-- from. calls.recording_url has been "just a text column" since the
-- initial schema migration. That's now resolved at the provider level —
-- recordings will live in Supabase Storage (chosen over a third-party
-- bucket or ElevenLabs-hosted storage: zero new vendor, the service_role
-- key this project already uses can call it directly, and it's the same
-- product already chosen for the database).
--
-- Two things land in this migration:
--
-- 1. The `recordings` bucket itself. Supabase Storage's bucket registry
--    is a real Postgres table (`storage.buckets`, maintained by the
--    Storage service that ships with every Supabase project) — creating
--    a bucket via a plain INSERT in a migration is the standard way to
--    provision one declaratively instead of via the dashboard/CLI.
--    Private (`public = false`): recordings are call audio, potentially
--    containing caller PII, gated by each business's own
--    `store_recordings` setting — there is no scenario in this schema
--    where a recording should be publicly fetchable by URL. Playback
--    requires generating a short-lived signed URL on demand (via
--    `supabase.storage.from('recordings').createSignedUrl(...)`), not
--    exposing a permanent link — application code doing that is Phase 7
--    work, not attempted here.
--
--    CONVENTION CHANGE, worth stating explicitly since nothing currently
--    populates this column (Phase 7's webhook handler doesn't exist
--    yet): calls.recording_url is now understood to hold the STORAGE
--    OBJECT PATH within this bucket (e.g. `{business_id}/{call_id}.mp3`)
--    — not a public URL, despite the column's name (kept as-is rather
--    than renamed, since no code depends on it either way yet and a
--    rename right now would be churn with no functional benefit). The
--    business_id-prefixed path mirrors the multi-tenant scoping already
--    used everywhere else in this schema.
--
-- 2. pending_recording_deletions — a durable queue, not a fire-and-forget
--    call. Actually deleting an object from Supabase Storage requires
--    calling its REST API, which plain SQL/plpgsql cannot do — pg_cron
--    (already used for the retention purge) only ever runs SQL inside
--    Postgres, it cannot make outbound HTTP calls to the Storage service.
--    So neither purge_disabled_storage_for_business nor purge_expired_data
--    can delete the actual file themselves; what they CAN do, safely and
--    entirely in SQL, is durably record "this object needs to be deleted"
--    before they destroy their own reference to it (recording_url column,
--    or the whole calls row on retention expiry). A separate process —
--    scripts/drain-recording-deletions.ts (added alongside this
--    migration), using the same @supabase/supabase-js Storage client
--    this project already depends on — drains the queue: calls Storage's
--    remove() for each pending row, and only marks a row done once that
--    call actually succeeds. A row that fails stays pending and gets
--    retried the next time the script runs; delete_attempts/
--    last_attempt_error make failures visible rather than silent.
--
--    Deliberately its own table, not folded into data_purge_audit_log:
--    that table is an append-only record of what already happened,
--    explicitly designed to never store the purged content or enough to
--    reconstruct it. This table's whole job is the opposite — durably
--    hold the exact value (a storage path) needed to finish the deletion
--    — so it needs real per-row mutable state (deleted_at,
--    delete_attempts) that an append-only audit log shouldn't have.
--
--    No FK from call_id to calls: by the time a retention-expiry row is
--    enqueued, the calls row it references is about to be deleted in the
--    same transaction (see 20260805183000) — call_id here is informational
--    only, matching how elevenlabs_call_sid is documented as
--    "retained for reference/debugging" without being an enforced FK.

insert into storage.buckets (id, name, public)
values ('recordings', 'recordings', false)
on conflict (id) do nothing;

create table public.pending_recording_deletions (
  pending_deletion_id uuid primary key default gen_random_uuid(),

  business_id uuid not null references public.businesses (business_id) on delete cascade,

  -- Informational only — see header comment for why this isn't a FK.
  call_id uuid,

  -- The path within the `recordings` bucket, exactly as it was in
  -- calls.recording_url at the moment this row was enqueued.
  storage_object_path text not null,

  reason text not null
    check (reason in ('storage_preference_redaction', 'retention_expiry')),

  created_at timestamptz not null default now(),

  -- NULL = still pending. Set by scripts/drain-recording-deletions.ts
  -- once Storage confirms the object is gone (or was already absent —
  -- deletion is idempotent from the queue's point of view).
  deleted_at timestamptz,

  delete_attempts integer not null default 0,
  last_attempt_error text
);

create index idx_pending_recording_deletions_business_id on public.pending_recording_deletions (business_id);

-- Partial index: the drain script only ever queries for pending rows
-- (deleted_at is null) — no reason to index the ever-growing set of
-- already-completed ones.
create index idx_pending_recording_deletions_pending on public.pending_recording_deletions (created_at) where deleted_at is null;

-- Same lockdown as every other operational table in this schema: RLS
-- enabled, no policy for anon/authenticated, explicit REVOKE as
-- defense-in-depth. Only service_role (the purge functions, and the
-- drain script using the service_role key) ever touches this table.
alter table public.pending_recording_deletions enable row level security;
revoke all on public.pending_recording_deletions from anon, authenticated;
grant all on public.pending_recording_deletions to service_role;
