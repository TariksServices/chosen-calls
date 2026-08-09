-- Checkmate AI Receptionist — backfill business_phone_number_history for
-- phone numbers that were already assigned when the history table appeared
--
-- 20260805140000 created business_phone_number_history and the
-- businesses-side sync trigger, but only for FUTURE inserts/updates — it
-- never backfilled a history row for a business whose phone_number was
-- already populated when that migration ran. For any such business the
-- consequence chain is total: businesses.phone_number stays populated, no
-- open history interval exists, every subsequent call fails
-- calls_called_phone_check, the webhook event is marked failed and
-- retried forever, and the business's calls and leads remain unrecorded
-- until someone happens to reassign the number (which finally opens a
-- history row via the sync trigger). A fresh database is unaffected (the
-- seed business starts with a null phone_number, so later provisioning
-- goes through the sync trigger normally) — this defect specifically hits
-- upgrades of a database where numbers already existed.
--
-- New migration, not an edit to 20260805140000 — that file is applied
-- history (established append-only policy, see 20260805174000's comment).
-- Running this at the END of the chain also makes it correct for a fresh
-- replay: by the time it runs it backfills whatever rows exist, and is a
-- clean no-op when none do.
--
-- effective_from choice (an explicit data-migration decision, not a
-- default): the business's own created_at — the earliest instant a call
-- could legitimately have arrived for this business's number, so a
-- delayed webhook or future reconciliation-worker backfill for a call
-- predating this migration's deployment still validates. Migration time
-- (now()) was rejected for exactly that reason. created_at may predate
-- the REAL Twilio assignment (the true assignment start is unknowable
-- from this database), which errs on the permissive side for this
-- business's own early window — acceptable: calls_called_phone_check
-- exists to catch cross-business misattribution and reassignment
-- staleness, not to litigate the days before a business's first call.
--
-- Guarded against the exclusion constraint
-- (business_phone_number_history_no_overlap): if the same phone_number
-- already has history rows (e.g. it was held by another business and
-- released post-migration), the backfilled interval starts no earlier
-- than the latest existing effective_until for that number. A genuinely
-- OPEN row for the same number held by a DIFFERENT business is a real
-- data-integrity conflict this migration must not paper over — the
-- insert would (correctly) fail the exclusion constraint and abort,
-- loudly, for a human to resolve.
--
-- Known unrecoverable sub-case, documented rather than guessed at: a
-- business that held number X at 20260805140000 time and changed to Y
-- BEFORE this backfill ran has an open history row only for Y (the sync
-- trigger's close-out matched zero rows for X, silently). X's historical
-- window is unknowable — no row is invented for it here, so a delayed
-- webhook for a call under X stays rejected. Nothing in this database
-- records when X was held; fabricating an interval would be worse.

insert into public.business_phone_number_history (business_id, phone_number, effective_from)
select
  b.business_id,
  b.phone_number,
  greatest(
    b.created_at,
    coalesce(
      (
        select max(h.effective_until)
        from public.business_phone_number_history h
        where h.phone_number = b.phone_number
          and h.effective_until is not null
      ),
      b.created_at
    )
  )
from public.businesses b
where b.phone_number is not null
  and not exists (
    select 1
    from public.business_phone_number_history h
    where h.business_id = b.business_id
      and h.phone_number = b.phone_number
      and h.effective_until is null
  );
