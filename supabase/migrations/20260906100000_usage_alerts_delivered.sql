-- Checkmate AI Receptionist — usage alert claim durability
-- (review pass 12, finding 2 — applied 2026-09-06 rather than carried
-- into the first real client)
--
-- Before this, a usage_alerts row was claim AND proof in one: a process
-- death in the window between claiming the row and the Twilio send left
-- the threshold looking sent forever, with no text ever delivered.
--
-- Now the row is only the claim (intent); delivered_at is the proof,
-- set after the provider accepts the send. The worker treats an
-- UNDELIVERED claim older than its staleness window as a crashed pass
-- and takes it over (an atomic conditional UPDATE, so concurrent passes
-- cannot both win). Residual, accepted: a crash AFTER the provider
-- accepted but BEFORE delivered_at was written duplicates that one
-- text on retry — the same at-least-once stance as the notifications
-- outbox (see src/lib/notificationProviders.ts's header).
alter table usage_alerts
  add column delivered_at timestamptz;

comment on column usage_alerts.delivered_at is
  'When the alert SMS was accepted by the provider (or the row was deliberately suppressed, e.g. the 80% row of a both-thresholds jump). NULL = claimed but not yet proven sent; stale NULL claims are retried.';

-- Any pre-migration row was written by the claim-then-delete flow and
-- only survived a SUCCESSFUL send — mark them delivered so none get
-- retried as a "crashed" claim.
update usage_alerts set delivered_at = sent_at where delivered_at is null;
