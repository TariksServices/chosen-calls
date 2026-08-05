-- Checkmate AI Receptionist — initial schema (Phase 6)
--
-- Tables: calls, callers, leads, notifications, webhook_events.
-- No "transfers" table — this pilot has no live in-call transfer (see
-- ARCHITECTURE.md and PILOT_CONFIG.md). Every call ends in the same
-- take-a-message-and-notify fallback, never a live handoff.
--
-- Field choices below are driven by config.ts's existing fixed allowlists
-- (ALLOWED_CALLER_CATEGORIES, ALLOWED_URGENT_CATEGORIES, NOTIFICATION_CHANNELS)
-- and ARCHITECTURE.md's proposed post-call Data Collection fields
-- (caller_category, callback_reason). Where ARCHITECTURE.md explicitly
-- says a value doesn't exist as enforced code yet (callback_reason's
-- allowlist — see ARCHITECTURE.md §4 and "Consequences for config.ts"),
-- the CHECK constraint here still encodes the intended vocabulary, since
-- the schema has to exist before Phase 8/9 builds the code that populates
-- it — but that CHECK constraint is the first real enforcement of it.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- calls
-- ---------------------------------------------------------------------------
-- One row per completed ElevenLabs conversation. Rows are inserted from the
-- post_call_transcription webhook handler (Phase 7) or the reconciliation
-- worker (ARCHITECTURE.md, "Recommended architecture" — both write through
-- the same path), never from the call-setup-time personalization webhook —
-- per ARCHITECTURE.md §5, that webhook no longer persists anything, since
-- there's no live transfer left to correlate a call_sid against.

create table calls (
  call_id uuid primary key default gen_random_uuid(),

  -- elevenlabs_call_sid is retained for reference/debugging (e.g. cross-
  -- referencing Twilio's own call logs) even though ARCHITECTURE.md §5
  -- notes the architecture itself no longer needs it for correlation —
  -- nullable since it depends on the personalization webhook having fired
  -- and been captured, which isn't guaranteed for every recovered call.
  elevenlabs_conversation_id text not null unique,
  elevenlabs_call_sid text,

  start_time timestamptz not null,
  end_time timestamptz,
  duration_seconds integer,

  -- Caller ID can be withheld/blocked by the caller's carrier — nullable,
  -- not a defect. called_phone is our own business line and should always
  -- be known.
  caller_phone text,
  called_phone text not null,

  -- Matches config.ts's ALLOWED_CALLER_CATEGORIES exactly (NOTIFY_ON_CATEGORIES'
  -- allowlist). NOT NULL, no default: the inserting code must always
  -- explicitly classify the call, falling back to 'unclear' itself rather
  -- than letting this column silently default — same "no implicit safe
  -- default" convention config.ts uses everywhere.
  caller_category text not null
    check (caller_category in (
      'buyer', 'seller', 'existing_client', 'vendor',
      'wrong_number', 'spam', 'unclear'
    )),

  -- Confidence signal for the classification above, [0, 1] scale — the
  -- same scale ARCHITECTURE.md §4 discusses (Success Evaluation's
  -- per-criterion result, or an equivalent extraction-confidence signal),
  -- not a hard gate the way the removed TRANSFER_CONFIDENCE_THRESHOLD was.
  -- Nullable: this signal may not exist yet at insert time until Phase 8/9
  -- defines exactly where it comes from.
  confidence real check (confidence is null or (confidence >= 0 and confidence <= 1)),

  -- Free-form initial vocabulary — not yet defined by config.ts or
  -- ARCHITECTURE.md at the schema level, since call-outcome handling is
  -- Phase 8/9 work. Extend this CHECK when that phase defines the real
  -- set, rather than leaving it unconstrained free text.
  call_outcome text not null default 'incomplete'
    check (call_outcome in ('message_taken', 'no_action_needed', 'incomplete', 'error')),

  -- For the human-review safety net ARCHITECTURE.md's "Requirements
  -- carried into implementation" item 3 requires (confident-but-wrong
  -- spam/wrong_number suppression) — not yet wired to anything, but the
  -- column needs to exist before that mechanism can be built.
  review_status text not null default 'unreviewed'
    check (review_status in ('unreviewed', 'reviewed', 'flagged')),

  -- Nullable per spec: CALLS_RECORDED may be false, or Zero Retention Mode
  -- may mean no recording is ever available.
  recording_url text,

  -- Full structured transcript (turns, speaker role, timing) as delivered
  -- by ElevenLabs' post_call_transcription webhook — jsonb, not text, so
  -- the structure survives rather than being flattened.
  transcript jsonb,
  summary text,

  created_at timestamptz not null default now(),

  -- Impossible-chronology guards. All three are permissive when the
  -- relevant columns are null (nothing to contradict yet) and strict when
  -- present. calls_duration_non_negative is independent of end_time
  -- deliberately — a negative duration is nonsensical on its own, even
  -- before end_time exists to cross-check it against (e.g. a row still
  -- being assembled, or a future recovery path that sets duration_seconds
  -- ahead of end_time).
  constraint calls_end_time_not_before_start_time
    check (end_time is null or end_time >= start_time),
  constraint calls_duration_non_negative
    check (duration_seconds is null or duration_seconds >= 0),
  -- Tolerance, not exact equality — a provider (ElevenLabs, Twilio) can
  -- round or measure call duration slightly differently than a raw
  -- timestamp subtraction on our side would, and a legitimate call record
  -- shouldn't fail this constraint over a 1-second rounding difference.
  -- 2 seconds is a deliberately small allowance for exactly that, not a
  -- loophole — anything larger than genuine rounding drift still fails.
  constraint calls_duration_matches_start_end
    check (
      end_time is null or duration_seconds is null
      or abs(duration_seconds - extract(epoch from (end_time - start_time))) <= 2
    )
);

create index idx_calls_caller_phone on calls (caller_phone);
create index idx_calls_called_phone on calls (called_phone);
-- call_id (primary key) and elevenlabs_conversation_id (unique) are
-- already indexed automatically by their constraints above.

-- ---------------------------------------------------------------------------
-- callers
-- ---------------------------------------------------------------------------
-- A phone-keyed caller identity/profile, distinct from any single call —
-- upserted (insert-or-update on phone) each time a call from that number
-- completes, so repeat callers accumulate one running profile rather than
-- a new row per call. Deliberately NOT foreign-keyed from calls.caller_phone:
-- a spam or wrong-number call may never produce a resolvable name/email,
-- and a call record must never be blocked on a caller profile existing.

create table callers (
  phone text primary key,
  name text,
  email text,
  preferred_contact_time text,

  -- Whether this person was already a known client before this call —
  -- distinct from caller_category on calls (which classifies this call,
  -- not the person's history).
  existing_or_new text check (existing_or_new in ('existing', 'new')),

  created_at timestamptz not null default now()
);
-- phone (primary key) is already indexed automatically.

-- ---------------------------------------------------------------------------
-- leads
-- ---------------------------------------------------------------------------
-- Qualification detail for a single call. Exactly one-to-one with calls,
-- enforced (not just described): call_id is UNIQUE below, so a second
-- lead insert for the same call_id fails at the database level rather than
-- silently creating a duplicate.

create table leads (
  lead_id uuid primary key default gen_random_uuid(),
  -- Referential integrity to calls is enforced by a composite foreign key
  -- added in the multi-tenant foundation migration (call_id, business_id)
  -- -> calls (call_id, business_id) — not a plain single-column reference
  -- here, so a lead can never carry a business_id that disagrees with its
  -- own call's business_id. `unique` still enforces one lead per call.
  call_id uuid not null unique,

  lead_type text not null check (lead_type in ('buyer', 'seller', 'other')),

  -- Free text throughout: these are LLM-extracted answers to spoken
  -- questions (config.ts's BUYER_REQUIRED_QUESTIONS/SELLER_REQUIRED_QUESTIONS
  -- etc.), not structured input — forcing a stricter type (numeric budget,
  -- enumerated area) would mean silently discarding whatever the caller
  -- actually said whenever it doesn't parse cleanly.
  areas_of_interest text,
  budget text,
  timeline text,
  preapproval_status text,
  property_address text,
  listing_status text,

  -- Follow-up prioritization for Bo's team — a distinct concept from
  -- config.ts's URGENT_CATEGORIES (which flags a *notification* as
  -- high-priority, not a lead's general follow-up urgency).
  urgency text check (urgency in ('low', 'medium', 'high')),

  -- Mirrors ARCHITECTURE.md §4's proposed callback_reason vocabulary, plus
  -- 'unclear' as an explicit fail-closed fallback — the same role it plays
  -- in calls.caller_category. Without 'unclear' in this list, a malformed
  -- or ambiguous extraction had only two options: force one of the 5 real
  -- values (wrong) or leave the column NULL (loses the distinction between
  -- "not applicable" and "we tried to classify this and couldn't"). NOT
  -- yet enforced anywhere in config.ts (that allowlist was removed with
  -- the transfer cleanup — see "Consequences for config.ts") — this CHECK
  -- constraint is the first real enforcement of it, ahead of the Phase 8/9
  -- code that will actually populate it.
  callback_reason text check (callback_reason in (
    'qualified_buyer', 'qualified_seller', 'existing_client_urgent',
    'callback_from_bo', 'bo_requested_transfer', 'unclear'
  )),

  follow_up_action text,

  created_at timestamptz not null default now()
);
-- call_id (unique) is already indexed automatically by the constraint above.

-- ---------------------------------------------------------------------------
-- notifications
-- ---------------------------------------------------------------------------
-- The transactional-outbox table ARCHITECTURE.md's "Recommended
-- architecture" describes: intent to notify is persisted here (status
-- 'pending') in the same transaction as the calls/leads insert, and a
-- separate worker (Phase 11) sends the actual SMS/email afterward and
-- updates the row in its own transaction. UNIQUE(call_id, type) is this
-- table's idempotency key — the same call can't queue two SMS
-- notifications or two email notifications, satisfying ARCHITECTURE.md's
-- "stable idempotency key" requirement without a separate synthetic
-- column. An explicit retry-attempt counter is left for Phase 11 to add if
-- the sending worker needs one — not designed here.

create table notifications (
  notification_id uuid primary key default gen_random_uuid(),
  -- Same reasoning as leads.call_id above: referential integrity to calls
  -- is enforced by a composite foreign key added in the multi-tenant
  -- foundation migration (call_id, business_id) -> calls (call_id,
  -- business_id), not a plain single-column reference here.
  call_id uuid not null,

  -- Matches config.ts's NOTIFICATION_CHANNELS allowlist exactly.
  type text not null check (type in ('sms', 'email')),
  recipient text not null,

  sent_time timestamptz,
  delivery_status text not null default 'pending'
    check (delivery_status in ('pending', 'sent', 'failed')),
  failure_reason text,

  created_at timestamptz not null default now(),

  unique (call_id, type),

  -- Status/field consistency guards — prevent a row claiming to be "sent"
  -- with no send time, "pending" with a send time already recorded, a
  -- failure reason attached to a status other than "failed", or a "failed"
  -- row missing the failure reason it should have or still carrying a send
  -- time from an attempt that didn't actually succeed. Together, the last
  -- two constraints make failure_reason non-null exactly when
  -- delivery_status = 'failed' — an if-and-only-if, not just one direction.
  constraint notifications_sent_requires_sent_time
    check (delivery_status <> 'sent' or sent_time is not null),
  constraint notifications_pending_requires_no_sent_time
    check (delivery_status <> 'pending' or sent_time is null),
  constraint notifications_failure_reason_implies_failed
    check (failure_reason is null or delivery_status = 'failed'),
  constraint notifications_failed_requires_no_sent_time
    check (delivery_status <> 'failed' or sent_time is null),
  constraint notifications_failed_requires_failure_reason
    check (delivery_status <> 'failed' or failure_reason is not null)
);
-- The UNIQUE(call_id, type) constraint above already creates a composite
-- index with call_id as its leading column, which also serves lookups
-- filtered by call_id alone — no separate index needed.

-- ---------------------------------------------------------------------------
-- webhook_events
-- ---------------------------------------------------------------------------
-- The dedupe/reconciliation table ARCHITECTURE.md's idempotency design and
-- reconciliation worker depend on. Every inbound ElevenLabs webhook gets a
-- row here before processing begins; UNIQUE(elevenlabs_conversation_id,
-- event_type) is the "(webhook_type, conversation_id) unique constraint"
-- ARCHITECTURE.md §5a specifies — a retried webhook delivery either hits
-- this constraint (already processed, skip) or proceeds normally. The
-- reconciliation worker uses elevenlabs_conversation_id + processing_status
-- to find calls with no corresponding row here at all (§"Reconciliation
-- worker" in ARCHITECTURE.md).

create table webhook_events (
  webhook_event_id uuid primary key default gen_random_uuid(),

  -- The three webhook types ARCHITECTURE.md §5a documents.
  event_type text not null
    check (event_type in ('post_call_transcription', 'post_call_audio', 'call_initiation_failure')),
  elevenlabs_conversation_id text not null,

  -- received_at doubles as this table's created_at — a call was received
  -- the moment this row was inserted, so a separate column would be
  -- redundant.
  received_at timestamptz not null default now(),
  processed_at timestamptz,

  -- The full webhook body, for audit/replay/debugging — never re-derive
  -- from a partial extraction when the original payload is this cheap to
  -- keep.
  raw_payload jsonb not null,

  processing_status text not null default 'received'
    check (processing_status in ('received', 'processed', 'failed')),

  -- Leading with elevenlabs_conversation_id (rather than event_type) so
  -- this constraint's index also serves the "find this conversation's
  -- webhook events" lookup the reconciliation worker needs, not just the
  -- dedupe check.
  unique (elevenlabs_conversation_id, event_type),

  -- Status/field consistency guards, same reasoning as notifications above.
  -- No failure_reason column exists on this table, so unlike notifications
  -- there's only one direction to add for "failed": it must not carry a
  -- processed_at from a processing attempt that didn't actually succeed.
  constraint webhook_events_processed_requires_processed_at
    check (processing_status <> 'processed' or processed_at is not null),
  constraint webhook_events_received_requires_no_processed_at
    check (processing_status <> 'received' or processed_at is null),
  constraint webhook_events_failed_requires_no_processed_at
    check (processing_status <> 'failed' or processed_at is null)
);

-- ---------------------------------------------------------------------------
-- Phase 7 note: atomicity requirement, not solved here
-- ---------------------------------------------------------------------------
-- Per ARCHITECTURE.md §5a, a webhook_events row + the calls/leads insert +
-- a notifications row (when qualified/urgent) must all succeed or all fail
-- together — a webhook marked "processed" while its call record silently
-- failed to insert (or vice versa) would be exactly the kind of drift this
-- schema's constraints are otherwise designed to prevent. Sequential
-- separate client calls from the webhook handler (insert webhook_events,
-- then insert calls, then leads, then notifications, each as its own
-- round-trip) do NOT give this guarantee — a crash or error partway
-- through leaves the database in an inconsistent state no CHECK constraint
-- here can catch, since the problem is *between* tables, not within one.
--
-- This is explicitly Phase 7 work (the webhook handler), not solved in
-- this migration: a single atomic Postgres function (e.g. a `plpgsql`
-- function called via Supabase RPC, wrapping all four writes in one
-- transaction) needs to replace whatever sequence of individual
-- `.from(...).insert(...)` client calls would otherwise be written first.
-- Flagging this now so it isn't lost or rediscovered as a surprise once
-- Phase 7 starts.
--
-- A specific corollary of the above, easy to get wrong: hitting the
-- webhook_events UNIQUE(elevenlabs_conversation_id, event_type) constraint
-- on a retried delivery does NOT always mean "already processed, skip."
-- It means a row with this key already exists — which could be
-- `processed` (genuinely done, safe to skip), but could also be
-- `received` (a prior attempt logged the event and then crashed/errored
-- before finishing) or `failed` (a prior attempt tried and failed). Phase
-- 7's atomic function must branch on the EXISTING row's processing_status,
-- not just the fact that a row exists: `processed` → skip; `received` or
-- `failed` → atomically reclaim and retry processing for that same row,
-- not silently drop the call. Treating any uniqueness conflict as "already
-- handled" would permanently lose exactly the calls this dedupe mechanism
-- was built to protect.
--
-- Separately, also Phase 7 work: `notifications` has no column capturing
-- the actual content/payload of a queued notification — only `recipient`,
-- `type`, and status fields (see the notifications table above). A retry
-- (per the transactional outbox pattern in ARCHITECTURE.md's "Recommended
-- architecture") currently has nothing immutable to resend from; it would
-- have to reconstruct message content from the (mutable) calls/leads/
-- callers rows at retry time, which can have changed since the
-- notification was originally queued. Phase 7 needs to add an immutable
-- payload/content snapshot column to `notifications` when it builds the
-- real outbox logic — deliberately not designed here, since guessing at
-- its shape (plain text? structured jsonb matching a template?) before
-- Phase 7 defines the actual notification-composition logic would mean
-- designing it twice.

-- ---------------------------------------------------------------------------
-- Row Level Security
-- ---------------------------------------------------------------------------
-- In plain English: none of these tables are readable or writable by a
-- public/browser client, ever. Supabase's "anon" key (safe to ship in a
-- browser) and "authenticated" role (a logged-in end-user session) get
-- ZERO access to any row in any of these five tables — enabling Row Level
-- Security with no matching policy for those roles means Postgres denies
-- them by default, not "denies unless a policy allows." Only our backend,
-- connecting with the "service_role" key (a server-side-only secret, never
-- exposed to a browser — see .env.example's SUPABASE_SERVICE_ROLE_KEY),
-- can read or write these tables at all: Supabase's service_role always
-- bypasses Row Level Security entirely, by design, regardless of policies.
--
-- The explicit REVOKEs below are belt-and-suspenders, not strictly
-- required once RLS is enabled with no policies — but they remove any
-- ambiguity about table-level grants existing underneath the row-level
-- rules, rather than relying solely on RLS's default-deny behavior.
--
-- There is no dashboard or other authenticated-user read path yet (Phase
-- 15 in the build plan) — when one exists, it needs its own deliberately
-- scoped read-only policy for the "authenticated" role at that point, not
-- assumed or built ahead of that phase.

alter table calls enable row level security;
alter table callers enable row level security;
alter table leads enable row level security;
alter table notifications enable row level security;
alter table webhook_events enable row level security;

revoke all on calls from anon, authenticated;
revoke all on callers from anon, authenticated;
revoke all on leads from anon, authenticated;
revoke all on notifications from anon, authenticated;
revoke all on webhook_events from anon, authenticated;
