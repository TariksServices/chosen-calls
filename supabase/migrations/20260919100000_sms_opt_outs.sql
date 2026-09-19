-- SMS opt-out register (review pass 19, 2026-09-19, finding 14).
--
-- Nothing recorded a recipient replying STOP. Twilio blocks the number
-- on its side, every later lead text is refused with error 21610, the
-- sender marks each one failed (one operator alert per lost lead), and
-- new rows keep queueing to the blocked number. This table is the
-- source of truth the sender consults BEFORE calling the provider:
-- an opted-out recipient's row is failed at once with a plain reason,
-- and the operator is told once, when the STOP arrives, via
-- /webhooks/twilio-sms-inbound (src/routes/twilioSmsInbound.ts).
--
-- One row per E.164 number. revoked_at set = they texted START (or an
-- operator cleared it); a later STOP resets it. source records how we
-- learned: the inbound webhook, or Twilio's 21610 on a send (the
-- webhook was not configured yet, or the reply went elsewhere).
--
-- Service role only. RLS enabled with no policies: the dashboard roles
-- never read this (the exposure census sees no client grant).

create table public.sms_opt_outs (
  phone text primary key,
  opted_out_at timestamptz not null default now(),
  source text not null check (source in ('inbound_stop', 'provider_21610', 'operator')),
  last_keyword text,
  revoked_at timestamptz,
  updated_at timestamptz not null default now(),
  constraint sms_opt_outs_phone_e164 check (phone ~ '^\+[1-9][0-9]{6,14}$')
);

alter table public.sms_opt_outs enable row level security;
revoke all on table public.sms_opt_outs from public, anon, authenticated;
grant all on table public.sms_opt_outs to service_role;
