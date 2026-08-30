# Chosen Calls — Roadmap (recorded, not scheduled)

Items here are **deliberately not being built yet**. Two hard
preconditions gate almost everything below:

1. **Stripe** — no billing exists anywhere in the codebase (per
   CLAUDE.md's rule: don't build billing unless explicitly asked).
2. **A2P campaign approval** — outbound notification SMS is blocked by
   carriers (error 30034) until Twilio's review clears.

Prices referenced here must stay in sync with the live pricing page
(legal-site/pricing.html): Agent $399/mo · 225 min · 1 recipient; Team
$699/mo · 1,100 min · 3 recipients; Brokerage $1,299/mo · 3,500 min ·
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

- Lead-text recipient limits enforced by tier (1 / 3 / 6)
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

## Required go-live step: flip Render's APP_MODE to `production`

Discovered during the 2026-08-26 review: the deployed backend runs with
`APP_MODE=development` in the Render env group, so every "gated
environment" protection is in its soft mode on the live line — a proven
live-agent mismatch (drifted prompt, recording flipped on, wrong
greeting) does NOT block request processing and does not degrade
/health's status; the 6-hour blind-streak bound does not block; the
HMAC-key requirement falls back to the known dev key if the env var is
ever removed; workers warn instead of refusing. Acceptable as a
deliberate pre-launch stance (soft gates made the 2026-08-25 prompt-drift
window testable instead of hard-blocked), but it MUST flip before any
real client goes live.

The flip is its own deploy-and-verify cycle, not a casual env edit:
setting `APP_MODE=production` arms stricter required-env enforcement and
turns every gate's warn path into a refuse path, so it needs: the env
change, a redeploy, /health verified green under the armed gates, a
test call end-to-end, and a deliberate check that all three cron
workers still start clean.

Two security-review items (2026-08-27) ride this same batch:
- HSTS header on the Render backend (both Vercel properties already
  send it automatically; the backend sends none — one Fastify onSend
  hook or reply decoration).
- Login attack-protection hardening: enable Supabase Auth's CAPTCHA /
  leaked-password options rather than hand-rolling account lockout
  (Supabase rate-limits auth endpoints by IP but has no per-account
  lockout).

## Agent limits (DONE 2026-08-27 — kept as the record of what's armed)

Applied via update:agent-limits, gate re-armed on
agtvrsn_6801m12ffm48fe6vnr0225g23vma, API-confirmed live:
- bursting_enabled: false (no 2x-rate overflow calls)
- daily_limit: 50 calls/day per agent (platform-side abuse bound)
- max_duration_seconds: 300
- silence_end_call_timeout: 15s (hangup backstop — an unfired end_call
  after a goodbye now ends in a bounded ~15s pause, not an open line)
These are agent-level: any dashboard edit to them publishes a new
version and trips the approval gate — change only via a patch script +
re-arm.

## Queued for the NEXT agent prompt patch (ride along, don't burn a cycle)

- Off-task wrap-up rule (2026-08-30, from the prompt-injection test
  call): if the caller repeatedly makes off-task requests (asking the
  agent to change how it speaks, do arithmetic, echo words) after two
  polite deflections, wrap up — thank them, confirm any collected info,
  and end the call. The agent already deflects correctly; this only
  bounds how long it keeps deflecting. Backend self-number guard for
  the same call class shipped separately (2026-08-30).
- Re-ask after a deflection (2026-08-30, from the lost-Fairfax call):
  when the Section 6 fallback line fires while one of the agent's own
  questions is still unanswered (the caller's turn was a hedge plus a
  question back, e.g. "I don't know exactly, do you?"), the agent must
  re-ask that SAME question in gentler words ("No problem — are there
  any towns or counties you're leaning toward?") instead of moving on
  to the next one. Recovers real answers lost to ASR garble; Section
  6's fallback rule itself is intact and needs no change.
- Maryland + lead-source ASR keywords (2026-08-30, from the four-garble
  test evening): the agent's ASR keyword-boost list (agent-level,
  conversation_config.asr.keywords — currently Northern-Virginia-only)
  should add the Maryland market the prospecting actually targets —
  Hanover, Severn, Odenton, Crofton, Glen Burnie, Columbia, Annapolis,
  Pasadena, Anne Arundel, Howard County, Baltimore — plus lead-source
  phrases ("saw an ad", "Zillow", "Google"). Boosting biases the
  transcriber toward these words on 8kHz phone audio; it cannot rescue
  mumbles ("Fairfax" was already boosted and still lost once), so this
  is a marginal-accuracy item, not a fix for telephony ASR's ceiling.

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
