# Database-level invariant tests

Plain SQL, not pgTAP — this project has no SQL test framework dependency
yet, and adding one is its own decision; these use nothing beyond a `DO $$
... RAISE EXCEPTION ... $$` block per assertion, runnable against any
Postgres/Supabase instance with `psql` and no extra tooling.

**Not yet executed.** Same standing limitation as every migration in this
project so far: no live Supabase project or local Postgres/Docker has been
available in the environment these were written in. These are authored and
ready to run, not run-and-passing.

## Running the sequential tests

Each file except `concurrent_settings_race.sh` and
`phone_number_history.sql` wraps its entire body in `BEGIN; ... ROLLBACK;`
— every test business/call/notification/webhook event it creates is undone
unconditionally at the end, whether the assertions pass or fail, so
running these leaves nothing behind in a real project and they're safe to
re-run repeatedly.

`phone_number_history.sql` is the exception among the sequential files:
its first transaction genuinely COMMITS, because the sync trigger
(`20260808170000`) decides "did this transaction create this assignment?"
by transaction identity (the row's `xmin` vs `pg_current_xact_id()`), so
the cross-transaction close path is unreachable from inside a single
rolled-back transaction no matter how timestamps are staged. It cleans up
after itself explicitly instead (idempotent pre-clean at the top — which
also sweeps residue from a previous FAILED run, since `ON_ERROR_STOP`
aborts before the post-clean — plus a post-clean at the end), so it
remains safe to re-run, but a failed run can briefly leave its two
fixed-UUID test businesses behind until the next run's pre-clean.

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/storage_preference_purge.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/webhook_payload_redaction.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/retention_purge.sql
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/tests/phone_number_history.sql
```

A silent, zero-output, zero-exit-code run means every assertion in that
file passed. `-v ON_ERROR_STOP=1` is required — without it, `psql` keeps
going after a failed statement instead of stopping at the first broken
assertion.

## Running the concurrency test

`concurrent_settings_race.sh` is different in kind, not just packaging: the
invariant it checks (does `FOR SHARE` actually serialize two transactions
against each other) cannot be observed from a single session running
statements sequentially — by definition, a single session never has two
transactions in flight at once. It needs two real, separately-connected
`psql` processes with one deliberately paused mid-transaction while the
other attempts a conflicting write, which is what the script does via
background processes and `pg_sleep`-based synchronization. See that file's
own header comment for the exact mechanics and what a pass/fail looks like.

```bash
DATABASE_URL="postgres://..." ./supabase/tests/concurrent_settings_race.sh
```

## Verifying the whole migration chain applies cleanly

`verify_migrations_apply_cleanly.sh` is different again: it doesn't test
any single invariant, it tests that `supabase/migrations/*.sql` can be
applied *in order, from empty*, at all. This is the only way to catch a
migration that's individually well-formed but fails against the state the
previous migrations left behind (see that script's header comment for the
CREATE OR REPLACE / return-type bug this caught).

```bash
DATABASE_URL="postgres://..." ./supabase/tests/verify_migrations_apply_cleanly.sh
```

Run this first, against a scratch/throwaway database, before running any
of the tests above — they all assume the schema already exists.

## What's covered where

- `storage_preference_purge.sql` — `purge_disabled_storage_for_business()`:
  dry-run doesn't mutate, real run only touches columns whose flag is
  actually disabled — in BOTH `calls` (transcript/recording_url/summary)
  and `webhook_events.raw_payload` (the same three paths, added by
  `20260805175000`) — audit log gets exactly the rows a real purge should
  produce, and a business A purge never touches business B's rows in
  either table (cross-tenant isolation). Setup deliberately writes content
  while storage flags are enabled, then disables them afterward, matching
  the only way this schema allows prohibited content to exist in the
  first place. Also covers `20260805177000`'s dry-run `preview_values`
  (populated with the real pending URL/audio-field values for
  `recording_url`/`full_audio`, the two external-storage pointers, and
  left null for `transcript`/`summary`, which have nothing external left
  to clean up once redacted), and `20260805178000`'s
  `list_unpurged_disabled_storage()`, which must surface business A's
  full pending set fleet-wide before the real purge and nothing at all
  for business A after it or for business B at any point. Also covers
  `20260805182000`: the real purge enqueues the actual pre-purge
  `recording_url` into `pending_recording_deletions` (reason
  `storage_preference_redaction`) before nulling it, and no dry run —
  including the several run in this same file before the real purge —
  ever writes to that queue. `recording_url`/`storage_object_key` values
  throughout this file are flat keys derived from their own call's
  `call_id` (e.g. `00000000-0000-0000-0000-0000000000c1.mp3`), matching
  `20260805184000`/`20260805190000`'s convention. Also covers, all added
  this round or the previous one: `20260805184000`'s flat-key CHECK
  constraints (both `calls.recording_url` and `pending_recording_
  deletions.storage_object_key` reject a value containing `/` or `..`);
  `20260805190000`'s call_id-derivation CHECK (a value that's perfectly
  flat but doesn't match the row's own `call_id` is still rejected — flat
  alone isn't enough to prevent two calls from sharing a key);
  `20260805188000`'s `claim_pending_recording_deletions()` (a second
  claimant gets nothing while a claim's lease is live, and can reclaim
  once it's forced to look expired); `20260805191000`'s
  `renew_pending_recording_deletion_claims()` (pushes `claimed_at`
  forward for the calling claimant's own rows only, touches nothing for a
  claimant holding nothing); `20260805189000`'s
  `recording_deletion_queue_health()` (reflects the one still-unresolved
  row from the real purge); and `20260805187000`'s trigger blocking a
  business from being deleted while it still has an unresolved
  `pending_recording_deletions` row.
- `webhook_payload_redaction.sql` — `redact_disabled_webhook_content()`:
  disabled-flag paths are stripped before the row is ever readable,
  enabled-flag content survives untouched, and a payload missing an
  expected path doesn't error (the `#-` no-op behavior the migration's
  comment describes).
- `retention_purge.sql` — `purge_expired_data()`: an expired call is
  deleted and cascades to its lead/notification, a call within the
  retention window survives, and business A's retention window purging
  never touches business B's still-fresh data even when B's
  `data_retention_days` is longer (cross-tenant isolation). `callers` is
  swept based on whether they have any remaining `calls` row after the
  same run's calls purge (added by `20260805176000`) — asserted with two
  equally-"old" caller profiles that resolve oppositely depending only on
  whether their own call survived, proving `created_at` age isn't what's
  actually deciding the outcome. A third profile, created moments before
  the purge runs with zero calls at all, must survive thanks to
  `20260805179000`'s age floor on the sweep — the mid-ingestion race the
  floor exists to protect against. A fourth profile, 100 days old with
  zero calls on a business with 365-day retention, must also survive —
  proving `20260805180000`'s fix actually ties that floor to each
  business's own `data_retention_days` rather than a fixed value that
  would have swept it. Also covers `20260805183000`: an expiring call's
  `recording_url` is enqueued into `pending_recording_deletions` (reason
  `retention_expiry`) before the calls row carrying it is deleted, so
  retention expiry never silently drops the pointer either — the enqueued
  `storage_object_key` is a flat key (`20260805184000`), not a path.
- `phone_number_history.sql` — the history table, the rewritten
  `calls_called_phone_check`, and `20260808170000`'s same-transaction
  semantics: initial provisioning opens exactly one assignment effective
  at transaction time (never the future — the abandoned +1µs design's
  defect, asserted explicitly); a same-transaction provisioning
  correction with no dependent calls COLLAPSES the never-observable
  intermediate assignment; a call at plain `now()` under the corrected
  assignment validates in that same transaction (the future-cutoff
  regression); a same-transaction number change AFTER a call was
  recorded under the current assignment is rejected rather than
  orphaning that call; a cross-transaction reassignment (transaction 2,
  against transaction 1's committed row) CLOSES the old assignment and
  opens the new one exactly adjacent; a call timestamped during the
  FORMER assignment period still validates (the actual bug the history
  table fixes); a call timestamped outside any assignment period is
  rejected; the EXCLUDE constraint rejects assigning the same number to
  two businesses over an overlapping period; and an UPDATE that changes
  ONLY `start_time` is re-validated and rejected when it moves outside
  the assignment period (`20260805174000`). NOT covered, and not
  coverable sequentially: the concurrent-assignment conflict branch (a
  long-running transaction renumbering after a newer transaction
  committed an assignment — needs two overlapping sessions, the
  `concurrent_settings_race.sh` category) and the
  subtransaction-provisioned edge, both of which fail loudly by design
  rather than corrupting history.
- `concurrent_settings_race.sh` — the `FOR SHARE` locking added across
  `calls_storage_preference_check`, `calls_called_phone_check`, and
  `notifications_recipient_check`: a concurrent business-settings UPDATE
  genuinely blocks while a validating transaction holds the lock, rather
  than racing past it.

## What's deliberately NOT covered here

`scripts/drain-recording-deletions.ts` (the script that actually calls
Supabase Storage to delete a `pending_recording_deletions` row's object)
has no SQL test, and can't: it makes a real HTTP call to the Storage API,
which is outside what a `psql`-only test can exercise. What these SQL
tests verify is the half that's actually theirs to verify — that the
right row lands in the queue, with the right path and reason, at the
right time relative to the DB mutation that would otherwise have lost it.
Whether the script itself correctly drains that queue against a real
Storage bucket is unverified here, same standing limitation as
everything else in this project that needs a live Supabase project. That
includes the script's own concurrency-safety logic added this round —
periodic lease renewal and fencing-token-scoped writes (both in
`scripts/drain-recording-deletions.ts`, see its header comment) — which
only matters across two real, separately-running processes, the same
category of thing `concurrent_settings_race.sh` exists to test for
database-level locking. No equivalent two-process test exists for this
script; `renew_pending_recording_deletion_claims()` and
`claim_pending_recording_deletions()`'s own SQL-level behavior are
covered above, but a real race between two live `npm run
purge:recordings` processes is not.
