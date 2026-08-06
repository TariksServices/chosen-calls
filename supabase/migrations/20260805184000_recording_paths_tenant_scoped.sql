-- Checkmate AI Receptionist — recording deletion can never cross tenants,
-- structurally, not just by convention
--
-- pending_recording_deletions.storage_object_path was documented (in
-- 20260805181000's comment) as holding the FULL bucket path, expected to
-- be prefixed with the owning business_id — but nothing ever enforced
-- that. calls.recording_url is unrestricted text; a bug anywhere upstream
-- (or a hand-crafted value) could put business A's call_id under
-- business B's prefix — or no prefix at all — and
-- scripts/drain-recording-deletions.ts would delete exactly whatever
-- string it was given, no cross-check against the row's own business_id.
--
-- Fixed the way the finding recommended as ideal: stop storing a
-- business-id-prefixed path at all. Rename storage_object_path to
-- storage_object_key — going forward this column (and calls.recording_url,
-- the value it's copied from) holds ONLY a flat object key scoped to
-- that call (e.g. `{call_id}.mp3`), never a path. The tenant prefix is
-- never read from stored data — it's always constructed by the caller
-- from the row's own, already-trusted business_id column, both when
-- enqueueing (20260805185000/20260805186000) and when actually deleting
-- (scripts/drain-recording-deletions.ts). A corrupted or malicious key
-- value can, at absolute worst, cause a wrong DELETE within the
-- correct business's own prefix — it structurally cannot reach into
-- another business's prefix, because that prefix is never sourced from
-- the key itself.
--
-- The CHECK constraints below are defense-in-depth on top of that
-- structural fix, not the primary guarantee: they reject anything that
-- looks like a path (a `/`) or a traversal attempt (`..`) outright, so a
-- malformed value is caught at INSERT/UPDATE time instead of silently
-- accepted and only mattering later. Applied to both calls.recording_url
-- (the source) and pending_recording_deletions.storage_object_key (the
-- copy) — belt-and-suspenders on both ends of the copy, matching the
-- finding's "enforce at database insertion and again in the worker."
--
-- New migration, not edits to 20260805181000/20260805100000's files —
-- established policy, see 20260805174000's comment. `alter table ...
-- rename column` and `add constraint` are both safe, additive DDL; no
-- data exists anywhere to migrate (nothing has ever written to either
-- column — Phase 7 doesn't exist yet).

alter table public.pending_recording_deletions
  rename column storage_object_path to storage_object_key;

alter table public.pending_recording_deletions
  add constraint pending_recording_deletions_key_is_flat
    check (
      storage_object_key !~ '/'
      and position('..' in storage_object_key) = 0
    );

alter table public.calls
  add constraint calls_recording_url_is_flat_key
    check (
      recording_url is null
      or (recording_url !~ '/' and position('..' in recording_url) = 0)
    );
