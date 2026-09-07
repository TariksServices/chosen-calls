-- Checkmate AI Receptionist — per-business dashboard lead-field hiding
-- (2026-09-07, Sabrina onboarding follow-up)
--
-- A business whose question path deliberately never asks a field (e.g.
-- Sabrina's buyer path excludes budget and preapproval by her explicit
-- choice) otherwise shows "not asked on this call" on EVERY lead —
-- which reads as breakage, not configuration. This column lists the
-- leads columns the call-detail page should hide FOR THIS BUSINESS
-- when the value is NULL. A hidden field that somehow HAS a value (a
-- caller volunteering a budget unprompted — the extraction still
-- captures it) is still shown: hiding data that exists would be worse
-- than the cosmetic problem this solves.
--
-- Display-only, operator-set; deliberately NOT part of
-- APPROVED_CONFIG_SIGNED_FIELDS (same reasoning as monthly_minute_cap:
-- it changes nothing caller-facing and must not invalidate a signed
-- approval).
alter table businesses
  add column dashboard_hidden_lead_fields text[] not null default '{}';

comment on column businesses.dashboard_hidden_lead_fields is
  'leads columns the dashboard call-detail page hides for this business when NULL (question paths that never ask them). A non-NULL value always shows. Display-only; not signature-covered.';
