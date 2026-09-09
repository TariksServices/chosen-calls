-- Review pass 14 (2026-09-09): businesses.frontdoor_number must be strict
-- E.164. The twilio-frontdoor webhook resolves the tenant by EXACT match
-- against Twilio's E.164 `To`; a stored "+1 555-555-0183" would never
-- match, and every call to that number would be <Reject/>ed with only a
-- warn log. Same shape the route enforces on the agent line it dials.

alter table public.businesses
  add constraint businesses_frontdoor_number_e164
  check (frontdoor_number is null or frontdoor_number ~ '^\+[1-9][0-9]{6,14}$');
