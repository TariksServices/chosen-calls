-- Checkmate AI Receptionist — a recording key is exactly derived from its
-- own call_id, so two calls can never accidentally share one
--
-- 20260805184000 made recording keys flat and cross-tenant-safe, but
-- said nothing about uniqueness: any flat key was accepted, including
-- one two different calls in the same business both happened to use. If
-- that ever occurred, purging or expiring EITHER call would delete the
-- object the OTHER call's (still-live) recording_url still points at —
-- a real data-loss bug, not a hypothetical one, and one a plain UNIQUE
-- constraint would only detect after the fact (rejecting the second
-- INSERT/UPDATE), not prevent by construction.
--
-- Fixed the stronger way: recording_url must be EXACTLY
-- `{call_id}.{extension}` — derived from the row's own immutable primary
-- key, not a free-form value at all. Since call_id is calls' own primary
-- key (globally unique, not just per-business), this makes key collision
-- structurally impossible — no separate UNIQUE constraint is needed, or
-- would add anything a duplicate call_id couldn't already prevent on its
-- own. The extension is deliberately flexible (`[a-z0-9]{1,10}`, so
-- `.mp3`, `.wav`, `.m4a`, etc. all validate) rather than hardcoding one
-- format this project has no real recording pipeline yet to confirm.
--
-- call_id's hyphens are literal characters in a POSIX regex, not
-- metacharacters, so interpolating `call_id::text` directly into the
-- pattern is safe — a uuid can't contain regex-special characters like
-- `.`, `*`, `(`, etc.
--
-- Same derivation applied to pending_recording_deletions.storage_object_key
-- against ITS OWN call_id column, for the same reason
-- calls_recording_url_is_flat_key and
-- pending_recording_deletions_key_is_flat both exist on both tables:
-- belt-and-suspenders on both ends of the copy, not trusting the copy
-- alone to preserve an invariant enforced only at the source.
-- pending_recording_deletions.call_id is nullable (informational only,
-- see 20260805181000's comment) — both purge functions always populate
-- it today, but the constraint allows null defensively for any future
-- direct-insert path that legitimately doesn't have one.

alter table public.calls
  add constraint calls_recording_url_derived_from_call_id
    check (
      recording_url is null
      or recording_url ~ ('^' || call_id::text || '\.[a-z0-9]{1,10}$')
    );

alter table public.pending_recording_deletions
  add constraint pending_recording_deletions_key_derived_from_call_id
    check (
      call_id is null
      or storage_object_key ~ ('^' || call_id::text || '\.[a-z0-9]{1,10}$')
    );
