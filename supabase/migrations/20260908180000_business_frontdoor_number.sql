-- Google Voice front-door number (2026-09-08).
--
-- The "keep your number" workaround, proven live the same day: Google
-- Voice cannot forward a call to an auto-answering AI, because Google
-- plays an un-disableable "press 1 to accept" prompt on every forwarded
-- call and an AI line cannot press it. A Twilio number CAN: it answers,
-- sends DTMF "1", and bridges the caller onward. Each client business
-- that wants their existing Google Voice number answered by the AI gets
-- one dedicated Twilio "front-door" number; their Google Voice forwards
-- to it, and src/routes/twilioFrontdoor.ts bridges the caller to the
-- business's ElevenLabs line (businesses.phone_number), preserving the
-- caller's real caller ID (verified live: Google passes it through).
--
-- NULL = this business has no front-door number (calls to their
-- ElevenLabs line directly are unaffected). The route fails closed: a
-- call to a Twilio number no business row claims is rejected, never
-- guessed onto a tenant.
--
-- Deliberately NOT in APPROVED_CONFIG_SIGNED_FIELDS: it is routing
-- plumbing (which wire leads to the agent), not caller-facing behavior
-- (what the agent says or stores). Same reasoning as monthly_minute_cap.

alter table public.businesses
  add column frontdoor_number text;

comment on column public.businesses.frontdoor_number is
  'Dedicated Twilio number this business''s Google Voice forwards to; the twilio-frontdoor webhook answers it, presses 1 past Google''s forwarded-call prompt, and bridges the caller to phone_number (the ElevenLabs line). NULL = no front-door provisioned. E.164.';

-- Two businesses must never claim the same front-door number — the
-- webhook resolves the tenant by exact match on the called number, and a
-- duplicate would make that resolution ambiguous (tenant-isolation
-- hazard). Partial: many businesses legitimately have no front-door.
create unique index businesses_frontdoor_number_key
  on public.businesses (frontdoor_number)
  where frontdoor_number is not null;
