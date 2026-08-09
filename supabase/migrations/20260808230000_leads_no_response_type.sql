-- Checkmate AI Receptionist — leads: add 'no_response' lead_type
--
-- A completely silent call (connected, but the caller never spoke and no
-- Data Collection field yielded any value) previously produced a lead
-- labeled with the generic catch-all 'other' — indistinguishable from a
-- real vendor/existing-client/unclear lead when scanning the leads table.
-- Decision (2026-08-09): keep the lead row as the call's placeholder
-- record, but label it distinctly so "call connected, caller never spoke"
-- is visible from lead_type alone. postCallProcessing.ts assigns it only
-- when the category is unclear AND every extracted caller field is null;
-- its follow_up_action carries the honest description ("No response from
-- caller ...").
--
-- New migration rather than editing 20260805000000 — established
-- append-only policy (20260805174000). The initial schema's inline CHECK
-- got the default generated name leads_lead_type_check.

alter table public.leads
  drop constraint leads_lead_type_check;

alter table public.leads
  add constraint leads_lead_type_check
  check (lead_type in ('buyer', 'seller', 'other', 'no_response'));
