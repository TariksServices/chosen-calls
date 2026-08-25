# Chosen Calls — Roadmap (recorded, not scheduled)

Items here are **deliberately not being built yet**. Two hard
preconditions gate almost everything below:

1. **Stripe** — no billing exists anywhere in the codebase (per
   CLAUDE.md's rule: don't build billing unless explicitly asked).
2. **A2P campaign approval** — outbound notification SMS is blocked by
   carriers (error 30034) until Twilio's review clears.

Prices referenced here must stay in sync with the live pricing page
(legal-site/pricing.html): Agent $399/mo · 225 min · 1 recipient; Team
$699/mo · 1,100 min · 4 recipients; Brokerage $1,299/mo · 3,500 min ·
6 recipients; extra recipient $35/mo.

## Self-serve onboarding (needs Stripe first)

- Register → pick tier → pay → automated provisioning
- Auto-buy a Twilio number per client
- Auto-create their ElevenLabs agent
- Setup wizard: business name, hours, FAQs, notification recipients
- Auto-run `approve:business` once the wizard completes (the wizard's
  final confirmation IS the client's sign-off, so the signed
  approved-config gate arms without an operator step)
- The homepage's "Get started" button (currently → /pricing → mailto)
  becomes the entry point to this flow — see the code comment in
  legal-site/index.html

## Per-tier enforcement

- Lead-text recipient limits enforced by tier (1 / 4 / 6)
- Adding recipients beyond the tier limit charges $35/mo each,
  automatically via Stripe
- Minute tracking per business per billing period
  (calls.duration_seconds is already recorded per call — the raw data
  exists today; only the aggregation/billing-period logic is future)
- 80% usage warning text to the business owner
- At-limit behavior (decided during pricing design, 2026-08-23): NO
  per-minute overage charges — at 100% of included minutes the service
  pauses answering and offers an upgrade, with a small grace margin
  (5–10%) so a call in progress never cuts off mid-sentence

## Usage page in the dashboard

- Minutes used this month vs. included
- Recipients used vs. tier limit
- Current plan, and a plain-language explanation of what happens at the
  limit

## Also parked (pre-existing, kept here so one list rules them all)

- Phase 2 of the multi-tenant gate: per-business live-agent checks
  (per-tenant agent/prompt registry; today's live-agent gate covers only
  the single demo agent)
- Custom SMTP is done; self-serve password reset works — but the
  /signup consent form should become part of the real onboarding wizard
  so the carrier-declared opt-in path and the actual client flow stay
  the same thing
- Calendar booking add-on ($89/mo) and additional language support
  ($75/mo) — listed "coming soon" on /pricing; neither exists yet
- SMS delivery-status ingestion (today "sent" means Twilio accepted, not
  that the carrier delivered)
