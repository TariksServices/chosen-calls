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

Each file except `concurrent_settings_race.sh` wraps its entire body in
`BEGIN; ... ROLLBACK;` — every test business/call/notification/webhook
event it creates is undone unconditionally at the end, whether the
assertions pass or fail, so running these leaves nothing behind in a real
project and they're safe to re-run repeatedly.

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
  for business A after it or for business B at any point.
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
  `20260805179000`'s 1-day age floor on the sweep — the mid-ingestion
  race the floor exists to protect against.
- `phone_number_history.sql` — the history table and rewritten
  `calls_called_phone_check`: a number reassignment closes the old
  assignment and opens a new one automatically, a call timestamped during
  the FORMER assignment period still validates correctly (the actual bug
  this feature fixes), a call timestamped outside any assignment period is
  rejected, the EXCLUDE constraint rejects an attempt to assign the same
  number to two businesses over an overlapping period, and an UPDATE that
  changes ONLY `start_time` (never touching `called_phone`) is now also
  re-validated and rejected when it moves outside the assignment period —
  the trigger-scope gap closed by `20260805174000`.
- `concurrent_settings_race.sh` — the `FOR SHARE` locking added across
  `calls_storage_preference_check`, `calls_called_phone_check`, and
  `notifications_recipient_check`: a concurrent business-settings UPDATE
  genuinely blocks while a validating transaction holds the lock, rather
  than racing past it.
