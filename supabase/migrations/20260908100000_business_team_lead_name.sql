-- Checkmate AI Receptionist — businesses.team_lead_name
--
-- Review pass 13 (2026-09-08), finding 1: the callback_from_bo /
-- bo_requested_transfer evidence check in src/lib/postCallExtraction.ts
-- matched call summaries against the HARDCODED literal name "bo" — dead
-- since the 2026-08-24 identity change (demo team lead "Alex", live
-- client team lead "Sabrina"), which made a verified urgent
-- owner-callback structurally impossible for every current tenant: the
-- claim always downgraded to "unclear" and the notification never said
-- "call back as soon as possible."
--
-- This column is the per-tenant replacement for that literal: the team
-- lead's spoken name, as callers would say it ("Sabrina asked me to
-- call her back"). NULL is fail-safe, not fail-open — with no name
-- configured, the privileged urgent claims can never verify and
-- downgrade to "unclear" exactly as unsupported evidence does; they are
-- never matched against a stale or wrong name.
--
-- Deliberately NOT in APPROVED_CONFIG_SIGNED_FIELDS: the name only
-- influences urgency labeling of a notification that fires either way —
-- it gates no consent-, recording-, or recipient-critical behavior.
-- (Adding a field to the signed set would also invalidate every
-- existing signature, forcing a re-approval cycle for a display-tier
-- value.)

alter table public.businesses add column team_lead_name text;

comment on column public.businesses.team_lead_name is
  'Spoken name of the team lead, matched (word-bounded, case-insensitive) against call summaries by the callback_from_bo/bo_requested_transfer evidence check. NULL = urgent owner-callback claims cannot verify for this tenant (fail-safe downgrade to unclear).';
