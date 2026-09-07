# Sabrina (Keller Williams) — first real client, onboarding notes

Started 2026-09-07. This directory is the source of truth for Sabrina's
agent, exactly as `agent/checkmate-group/` is for the demo agent.

## Confirmed decisions (from Tarik, 2026-09-07)

- AI answers EVERY call (Google Voice line 443-333-9581 will forward to
  her dedicated AI number once live — Phase 6, not before).
- Lead notifications: SMS-only, to +14433339581. No email recipient, no
  backup recipient for now.
- Transcripts/summaries: OFF (same as demo — `store_transcripts` /
  `store_summaries` false on her row; avoids opening the legal-review
  question with a first client).
- Urgency: demo defaults.
- Buyer questions: name, phone, best way to contact, bedrooms/bathrooms
  + must-haves, area. **NO budget (explicit), no preapproval, no
  agent-status, no reason-for-calling.** Timeline pending her yes/no —
  see [pending-timeline-question.md](pending-timeline-question.md).
- Seller and rental paths: unchanged from demo.
- No calendar booking (no Cal.com tools on her agent, no Section 4.9).
- Pricing: free first 100 calls — tracked as `monthly_minute_cap` ≈ 250
  (100 calls × ~2.5 min); exact call counts come from the calls table.
- APP_MODE=production flip is part of this onboarding, BEFORE she
  forwards her line (ROADMAP's go-live cycle).

## Open items blocking a push

1. **Business name** — every `⟦BUSINESS NAME⟧` token in
   [system-prompt.md](system-prompt.md). Push tooling must REFUSE to
   push while `⟦` appears anywhere in the spoken prompt.
2. **Timeline question** — her yes/no; see the pending file.
3. **Service-areas FAQ** — pending wording from her (fallback line
   until then).
4. Her greeting wording sign-off once the name lands.

## Phase 2 setup notes (agent creation — not yet done)

- Create her agent by COPYING the demo agent's config via API (same
  LLM, voice unless she wants different, ASR keywords, call limits:
  bursting off / daily 50 / max duration 300s / silence timeout 15s),
  with THIS file's spoken prompt and these differences:
  - **No Cal.com tools** (`get_available_slots`, `book_meeting`) and no
    `{{system__time_utc}}` line (it existed only for booking date math).
  - Extraction fields: copy the demo's set. `buyer_property_requirements`
    is where bedrooms/bathrooms land (its description already covers
    this). Her "best way to reach you" answer should be captured via
    the notes/preferred-contact wording of the existing field set — do
    NOT add a new extraction field without checking the 25-field cap.
    Fields her path never asks (budget, preapproval, timeline unless
    approved, agent status) stay configured but will simply extract
    null — harmless, and it keeps the field set identical to the
    demo's for the shared backend.
- New Twilio number (Tarik buys), imported to ElevenLabs, attached to
  her agent. Her GV number is the FORWARDING SOURCE and the SMS
  RECIPIENT — it is never the number ElevenLabs answers.
- Tooling debt to pay in this phase: parameterize
  `scripts/verify-agent-prompt.ts` (currently hardcodes the demo agent
  id + prompt path) so BOTH agents get drift-checked; her push script
  must include the `⟦`-token refusal.

## Phase 3+ (row, gate, dashboard, tests, go-live)

See the onboarding plan in the session (2026-09-07): businesses row →
`approve:business` HMAC sign-off → gate arming (her
approved_agent_version_id) → auth user for
client@example.com + business_members →
verify:dashboard-isolation → test calls on her line → APP_MODE
production flip → she sets GV forwarding.

## Known behavior consequences of her question set

- With neither preapproval nor timeline collected (unless she approves
  timeline), `isBuyerQualified` can never mark her buyers qualified —
  lead texts will say "Buyer", never "Qualified Buyer". Deliberate,
  pending her timeline answer; not a bug.
- No reason-for-calling question: her buyer lead texts will usually
  have no "Reason:" line unless the caller volunteers one (the
  extraction still captures a volunteered reason).
