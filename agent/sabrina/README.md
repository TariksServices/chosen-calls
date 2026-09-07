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

1. ~~Business name~~ CONFIRMED 2026-09-07: "Sabrina McKinney with
   Keller Williams" — full name spoken in greeting/goodbyes/wrong-
   number confirmation; mid-call team references say "Sabrina's team"
   (flagged to Tarik; change only if Sabrina objects). The push
   tooling's `⟦`-token refusal stays as a permanent guard.
2. ~~Timeline question~~ YES 2026-09-07 — inserted with her phrasing
   ("how soon would you be looking"). Qualified-buyer labeling now
   works via name + phone + timeline.
3. ~~Service-areas FAQ~~ ANSWERED 2026-09-07: "All of Maryland" —
   approved wording in Section 6: "Sabrina McKinney with Keller
   Williams serves all of Maryland." NO content items remain open;
   the prompt is push-ready.

## Phase 2 — DONE 2026-09-07

- **agent_id: `agent_8101m1y03f22fnwb4q5z5vjpa7vm`**
- **initial version_id: `agtvrsn_2701m1y03hnxftgssrm1nwhbmt18`** (arm
  the gate on this in Phase 3)
- **Her AI line: +1 443-225-1416** (Twilio, imported to ElevenLabs as
  phnum_1401m1xzweqsfjzt5prz3yy08d4p, attached to her agent)
- Created by scripts/create-agent-sabrina.ts as a copy of the demo's
  tuned config; 8/8 read-back checks passed (greeting, byte-identical
  prompt, tools exactly [end_call], 25 extraction fields, bursting off,
  daily limit 50, same LLM).
- verify-agent-prompt.ts now loops every business with an agent_id via
  a per-agent PROMPT_FILES registry — an agent with no registry entry
  fails loudly.

## Original Phase 2 setup notes (agent creation)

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

- Qualified-buyer labeling works via name + phone + timeline (her
  approved question) — `isBuyerQualified` requires name + phone plus
  at least one of preapproval/timeline. A buyer who declines the
  timeline question won't be labeled qualified; that's the rule
  working, not a bug. (Note the rule also disqualifies a caller who
  says they're already working with an agent — her path never asks
  that, so it only triggers when a caller volunteers it.)
- No reason-for-calling question: her buyer lead texts will usually
  have no "Reason:" line unless the caller volunteers one (the
  extraction still captures a volunteered reason).

## Post-launch notes (running)

- 2026-09-07 turn patch: BOTH agents turn_eagerness normal -> patient
  (three-prompts-in-seven-seconds hesitation bug on her first test
  call). Her armed version: agtvrsn_1801m1y2941tfnrsn511yx1tr55a.
- Google Voice text-to-email: GV forwards received SMS to the
  account's Gmail by default — Sabrina got her first lead text AS AN
  EMAIL too (sender @txt.voice.google.com). Not our system; her
  choice to keep or disable (GV Settings -> Messages -> Forward
  messages to email). Tell every future GV-based client up front.
