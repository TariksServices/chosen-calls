-- Checkmate AI Receptionist — notifications: store the provider's
-- returned message identifier
--
-- Neither Twilio (Message SID) nor SendGrid (X-Message-Id) offers a
-- native send-side idempotency key, and no delivery-status webhook
-- receiver exists yet (a deliberate, phase-scale deferral — see
-- PILOT_CONFIG.md / ARCHITECTURE.md: provider ACCEPTANCE is not
-- confirmed DELIVERY). Storing the provider's own identifier now is the
-- cheap half that makes the future receiver (and any manual
-- reconciliation against provider logs in the meantime) possible at
-- all: without it, a "sent" row has no way to be matched to what the
-- provider actually did with it. Nullable — pre-existing rows, failed
-- sends, and providers/responses that returned no id.

alter table notifications add column provider_message_id text;
