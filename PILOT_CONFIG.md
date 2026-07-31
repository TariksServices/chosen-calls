# Pilot Configuration — Placeholder Defaults

This file exists so development and testing can proceed before Bo has
finalized his real-world decisions (see "Decisions Still Open" in
[CLAUDE.md](CLAUDE.md), Section 20).

**Every value below is a placeholder.** None of these have been approved by
Bo. Every single one is marked:

> ⚠️ **PLACEHOLDER — CONFIRM WITH BO**

Do not let any of these ship to production, or be treated as final, without
Bo explicitly signing off. When Bo confirms a real value, update it here,
remove the placeholder tag for that item, and update the corresponding
environment variable / fallback in `config.ts`.

---

## Call handling

- **Which calls the AI answers:** All incoming calls to the main line,
  24/7 intake. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Business name:** "Checkmate Group" ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Greeting:** "Thank you for calling Checkmate Group, this is an
  automated assistant. How can I help you today?"
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Identifies as automated assistant:** Yes, always, at the start of the
  call. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Calls recorded:** Yes, calls are recorded and transcribed.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO — **flag: needs consent/legal review
  before any real calls are recorded (see Data section below and
  CLAUDE.md's MCP/decision rules).**
- **AI operating hours:** Mon–Fri, 9am–6pm. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Transfer-eligible hours:** Mon–Fri, 9am–6pm (same as operating hours
  for pilot). ⚠️ PLACEHOLDER — CONFIRM WITH BO

## Transfers

- **Caller types that transfer immediately:** qualified buyer ready to
  speak with an agent, seller requesting a listing consultation, existing
  client with an urgent transaction issue, caller returning a
  time-sensitive call from Bo, caller Bo has specifically asked to be
  transferred. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Transfer number:** Not yet supplied. Intended to be Bo's own test cell
  number during the pilot. **No real number is hardcoded anywhere** — set
  via the `TRANSFER_PHONE_NUMBER` environment variable. The fallback in
  `config.ts` is an obviously-fake placeholder (`+15555550100`, a reserved
  fictional number), never a real one. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **When Bo is unavailable:** Return to the caller when technically
  possible, apologize briefly, confirm the caller's info, ask for the best
  callback time, save the failed transfer attempt, and send Bo a
  high-priority notification. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Backup transfer recipient:** None configured for pilot — Bo is the
  only transfer target. ⚠️ PLACEHOLDER — CONFIRM WITH BO

## Notifications

- **Channels:** SMS and email, both. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Which calls notify:** All qualified calls (buyer, seller, existing
  client, vendor-for-Bo). Spam and wrong-number calls do **not** generate a
  notification by default. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Recipient:** Bo only, via placeholder phone/email set through
  environment variables (no real contact info hardcoded).
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **What counts as urgent:** Existing client with an urgent transaction
  issue, a failed transfer attempt, or a caller returning a time-sensitive
  callback from Bo. ⚠️ PLACEHOLDER — CONFIRM WITH BO

## Buyer qualification

- **Required questions:** name, phone number, whether they're already
  working with an agent, preapproval status, general area/price range,
  reason for calling. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Optional questions:** timeline, financing type, specific property of
  interest. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Ask whether buyer already has an agent:** Yes.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Qualified buyer lead definition:** Not already represented by another
  agent, contact info collected, plus at least one qualifying detail
  (preapproval status or timeline). ⚠️ PLACEHOLDER — CONFIRM WITH BO

## Seller qualification

- **Required questions:** name, phone number, property address, reason
  for selling / timeline, whether the property is currently listed with
  another agent. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Qualified seller lead definition:** Not already listed with another
  agent, property address and contact info collected.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Ask about property condition or estimated value:** No — deferred to a
  human agent, to avoid the "must not make promises about home value"
  guardrail. ⚠️ PLACEHOLDER — CONFIRM WITH BO

## FAQs

Approved topics list — used **exactly as-is, no more and no less**, until
Bo approves additions:

- General steps in buying a home
- Meaning of mortgage preapproval
- General purpose of an inspection
- General purpose of an appraisal
- Basic explanation of earnest money
- How to contact the Checkmate Group
- Service areas
- Business hours
- How to request a consultation

⚠️ PLACEHOLDER — CONFIRM WITH BO (topic list itself; Bo may want to add or
remove topics)

- **Exact approved answer wording:** Not yet written/approved by Bo. Only
  generic placeholder wording should exist anywhere in the codebase until
  Bo signs off on exact phrasing. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Must always be referred to a human:** anything outside the approved
  topic list; legal, tax, or financial/lending advice; contract
  interpretation; guarantees about mortgage approval, interest rates, or
  home value; anything touching protected characteristics or
  neighborhood steering. This fallback line must be used verbatim when a
  question falls outside the approved list: *"I don't want to give you
  inaccurate information. I can take your details and have a member of
  the team follow up."* ⚠️ PLACEHOLDER — CONFIRM WITH BO

## Appointments and CRM

- **AI schedules appointments:** No — out of scope for pilot. AI offers to
  take a message / request a consultation instead.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Calendar system:** None configured for pilot.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **CRM in use:** Unknown / none configured for pilot — leads are stored in
  Supabase only. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Leads auto-enter CRM:** No CRM integration in pilot scope.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO

## Volume and cost

These are planning/estimation questions, not something `config.ts` can
default — no fabricated numbers are provided here. All still open:

- Approximately how many calls arrive per day or week?
  ⚠️ PLACEHOLDER — CONFIRM WITH BO (no code default — informational only)
- Average call length? ⚠️ PLACEHOLDER — CONFIRM WITH BO (no code default —
  informational only)
- How many are believed to be spam? ⚠️ PLACEHOLDER — CONFIRM WITH BO (no
  code default — informational only)
- How many are real buyer or seller calls? ⚠️ PLACEHOLDER — CONFIRM WITH BO
  (no code default — informational only)

## Data

- **Retention period for transcripts/recordings:** 90 days.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO — **flag: needs legal review before this
  is treated as final (consent, applicable state/federal call-recording
  law, fair housing record-keeping requirements).**
- **Who may view call information:** Bo only, for pilot (single-user
  access). ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **What Bo needs stored:** Recordings, transcripts, and summaries — all
  three, for pilot review purposes; revisit scope after legal review.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO

---

## How this maps to code

All of the above values that affect runtime behavior are read through
[config.ts](config.ts), which loads them from environment variables with
these placeholder defaults as fallbacks. Application code must import from
that config object — never hardcode any of these values directly in
route handlers, prompts, or business logic.
