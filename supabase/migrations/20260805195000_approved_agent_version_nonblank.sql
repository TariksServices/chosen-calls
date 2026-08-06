-- 20260805192000 introduced approved_agent_version_id without rejecting a
-- blank value. Blank already fails closed in the webhook handler, but it is
-- not a meaningful approval state and should be rejected at the boundary,
-- matching approved_agent_environment's invariant from 20260805194000.

alter table public.businesses
  add constraint businesses_approved_agent_version_nonblank
    check (approved_agent_version_id is null or btrim(approved_agent_version_id) <> '');
