-- Review pass 15 (2026-09-10): businesses.phone_number must be strict
-- E.164, the same rule frontdoor_number got in 20260909120000.
--
-- The live-agent check (src/lib/liveAgentConsistency.ts, finding 5 of
-- pass 14) compares this column as exact text against the number
-- ElevenLabs reports for the assigned agent. A stored "+1 555-555-0182"
-- would read as "not in the ElevenLabs workspace" — a PROVEN mismatch
-- with no grace window, which fail-closes every tenant's webhooks at
-- once. The front-door route also dials this value verbatim inside
-- TwiML. Both current rows already satisfy the rule (verified before
-- applying).

alter table public.businesses
  add constraint businesses_phone_number_e164
  check (phone_number is null or phone_number ~ '^\+[1-9][0-9]{6,14}$');
