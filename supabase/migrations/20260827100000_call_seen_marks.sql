-- Checkmate AI Receptionist — per-user seen marks for calls
-- (2026-08-27): the dashboard's calls list shows which leads a signed-in
-- user has already opened; opening a call's detail page records a mark.
--
-- This is the dashboard's FIRST authenticated write path — until now
-- `authenticated` held SELECT grants only. The write surface is kept as
-- narrow as the read surface is:
--   - INSERT only (no UPDATE/DELETE grants): a mark is append-only
--     UI state; ON CONFLICT DO NOTHING needs no UPDATE privilege.
--   - user_id is FORCED to auth.uid() by the WITH CHECK — a user cannot
--     mark a call seen "as" another user.
--   - business_id must be one of the user's own businesses AND the
--     composite FK (call_id, business_id) -> calls guarantees the call
--     actually belongs to that business — a forged foreign call_id
--     fails the FK even if the business_id lies.
--   - SELECT is scoped to the user's own marks in their own businesses:
--     seen state is per-user; teammates' marks are invisible.
--
-- Rows ride calls' lifecycle: the composite FK cascades, so retention
-- purges of calls take their marks with them. No PII: three ids and a
-- timestamp.

create table public.call_seen_marks (
  call_id uuid not null,
  business_id uuid not null references public.businesses (business_id),
  user_id uuid not null default auth.uid(),
  seen_at timestamptz not null default now(),
  primary key (call_id, user_id),
  foreign key (call_id, business_id) references public.calls (call_id, business_id) on delete cascade
);

comment on table public.call_seen_marks is
  'Per-user "I have opened this call" marks for the dashboard''s unseen indicator. Append-only UI state, not business data.';

-- Same immutability discipline as every tenant-scoped table.
create trigger call_seen_marks_business_id_immutable
  before update of business_id on call_seen_marks
  for each row
  execute function public.reject_business_id_change();

alter table public.call_seen_marks enable row level security;

revoke all on public.call_seen_marks from public;
revoke all on public.call_seen_marks from anon;
grant select, insert on public.call_seen_marks to authenticated;
grant all on public.call_seen_marks to service_role;

create policy "users see only their own seen marks in their own businesses"
  on public.call_seen_marks
  for select
  to authenticated
  using (
    user_id = auth.uid()
    and business_id in (select private.get_my_business_ids())
  );

create policy "users mark calls seen only as themselves in their own businesses"
  on public.call_seen_marks
  for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and business_id in (select private.get_my_business_ids())
  );
