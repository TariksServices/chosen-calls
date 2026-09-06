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

- **Which calls the AI answers:** Governed by `ANSWER_MODE`
  (`config.callHandling.answerMode`) — an explicit, required enum with no
  undefined/implicit state. Missing, unset, or any value other than `always`
  fails startup (including a bare boolean like `"true"`). Deliberately
  independent of `operatingHours` below — call answering is never derived
  from office hours.
  - **`always` (current pilot default, and the only currently accepted
    value):** answer every incoming call, 24/7, regardless of hours.
  - **`business_hours_only`** *(reserved for a future phase — NOT currently
    accepted)*: intended to answer only during `operatingHours` below,
    routing calls outside those hours to voicemail or a message-only flow
    instead. No call-handling logic implementing this exists anywhere in
    the codebase yet, so `ANSWER_MODE=business_hours_only` fails startup
    with a specific "reserved for a future phase" error (not a generic
    invalid-value error) until that logic is built and this value is
    re-added to the accepted set.
  - **`missed_calls_only`** *(reserved for a future phase — NOT currently
    accepted)*: intended to mean the AI never answers live; it would only
    engage with calls a human or other system has already missed (e.g. a
    callback/voicemail-drop flow). Same "reserved for a future phase"
    failure behavior as above — not implemented yet.

  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Business name:** "Checkmate Group" ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Greeting:** "Thank you for calling Checkmate Group, this is an
  automated assistant. How can I help you today?"
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Identifies as automated assistant:** Yes, always, at the start of the
  call. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Calls recorded:** No by default. Recording stays off until explicitly
  turned on via the `CALLS_RECORDED` environment variable — it does not
  default to on. ⚠️ PLACEHOLDER — CONFIRM WITH BO — **flag: needs
  consent/legal review before this is ever switched on for real calls (see
  Data section below and CLAUDE.md's MCP/decision rules).**
- **AI operating hours:** Mon–Fri, 08:00–22:00. **Reference/labeling hours
  only — these do not control whether the AI answers calls** (see
  `ANSWER_MODE` above); nothing in this codebase currently gates on them at
  all (see "Known limitations" below). Days are validated against the fixed set
  `Mon, Tue, Wed, Thu, Fri, Sat, Sun` (empty lists, unknown values, and
  duplicate days all fail startup); start/end times are validated as
  strict 24-hour `HH:MM` (e.g. `"9:00"`, `"24:00"`, or `"9am"` all fail
  startup). The interval direction must match the overnight flag exactly:
  a start equal to end always fails startup; with
  `OPERATING_HOURS_OVERNIGHT="false"` (default), `start` must be before
  `end`, and a reversed interval fails startup; with
  `OPERATING_HOURS_OVERNIGHT="true"`, `start` must be **after** `end` (an
  overnight window, e.g. `22:00`–`06:00`) — a non-reversed interval with
  the flag set to `true` also fails startup rather than being silently
  treated as same-day. **Overnight day ownership rule (exact, and the only
  one used anywhere in this system):** a listed day owns the interval
  beginning on that day and ending the following calendar day's morning —
  e.g. Mon `22:00`–`06:00` means Monday 22:00 through Tuesday 06:00. This
  rule is exposed in the runtime config itself
  (`operatingHours.dayOwnershipRule`) so every consumer reads the same
  interpretation instead of re-deriving it. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Time zone:** `America/New_York` (IANA time zone identifier), used by
  operating hours above. Validated at startup — an invalid IANA zone name
  fails startup rather than silently defaulting. ⚠️ PLACEHOLDER — CONFIRM WITH BO

## Transfers

**Policy reversal — no live in-call transfer for any caller type in the
pilot.** Earlier drafts of this document (and of `ARCHITECTURE.md`)
specified 5 caller types that would transfer immediately to Bo's phone
during the call. **That policy is reversed.** This is a deliberate,
explicit pilot-scope decision, not an oversight or a deferred detail —
recorded here with the reasoning behind it so it reads as a decision, not
a footnote.

- **Why:** the ElevenLabs Agents platform does not currently offer a
  documented, cryptographically verifiable way to authenticate a mid-call
  action — the mechanism a live transfer would have to be built on. Every
  mid-call webhook/server tool call is limited to a static, custom header
  we choose ourselves, with no replay protection and no confirmed
  signature scheme, after five separate research passes across multiple
  architecture revisions found the same result. Separately, ElevenLabs
  does not reliably hand back a stable identifier that lets a mid-call
  action be tied back to a specific, authenticated live call before the
  conversation itself has started. Building a live transfer on top of
  either gap would mean authorizing an irreversible action (redirecting a
  real phone call to Bo) based on a request our backend cannot actually
  verify came from the real call in progress. Full detail and research
  citations: `ARCHITECTURE.md`, §3 and §4.
- **What happens instead, for all five caller types** (qualified buyer
  ready to speak with an agent, seller requesting a listing consultation,
  existing client with an urgent transaction issue, caller returning a
  time-sensitive call from Bo, caller Bo has specifically asked to be
  transferred): the AI collects the caller's information, tells them a
  callback is coming, and ends the call normally — the same outcome for
  every category. What differs between categories is only the urgency
  level and wording of the notification Bo receives afterward, not the
  caller's experience on the call itself.
- **When this notification goes out:** immediately after the call ends,
  once ElevenLabs' post-call webhook delivers the finalized transcript and
  extracted data (see `ARCHITECTURE.md` §4/§5a) — not "immediate" in the
  sense of a live, mid-call handoff, but immediate relative to when the
  call actually concluded.
- **Caller-type vocabulary — no longer enforced in `config.ts` at all.**
  Earlier revisions kept the fixed set of 5 scenario labels
  (`qualified_buyer`, `qualified_seller`, `existing_client_urgent`,
  `callback_from_bo`, `bo_requested_transfer`) as an enforced 5-value set
  in code, repurposed as the label for **why a callback notification is
  being sent** rather than a live-transfer trigger. **That enforcement has
  since been removed entirely** — nothing in this design reads it, so it
  was deleted rather than left as an unused invariant, the same reasoning
  applied to `TRANSFER_CONFIDENCE_THRESHOLD` below. This vocabulary still
  needs to exist *somewhere* once the post-call classification/notification
  logic is actually built (Phase 8/9) — as an ElevenLabs Data Collection
  field description and/or a new `config.ts` allowlist at that point, not
  as something still enforced today. ⚠️ PLACEHOLDER — CONFIRM WITH BO (the
  reversal itself, and the wording the AI uses to tell a caller a callback
  is coming)
- **`TRANSFER_PHONE_NUMBER`, `BACKUP_TRANSFER_PHONE_NUMBER`,
  `TRANSFER_HOURS_*`/`TRANSFER_DAYS`, `TRANSFER_CATEGORIES`, and
  `TRANSFER_CONFIDENCE_THRESHOLD` have all been removed entirely** — from
  `config.ts`, `.env.example`, and the readiness fingerprint. None of them
  are read by anything under this policy, so each was deleted outright
  rather than kept as dead configuration. See "Known limitations" below
  for what this means for the readiness fingerprint's scope going forward.

## Notifications

- **Channels:** SMS and email, both. Restricted to a fixed set of exactly
  `sms` and `email` — an unsupported channel name, a duplicate, or an empty
  channel list all fail startup. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Which calls notify:** All qualified calls (buyer, seller, existing
  client, vendor-for-Bo), **plus `unclear`** — an ambiguous or uncertain
  classification still notifies Bo by default rather than being silently
  suppressed just because the AI couldn't confidently classify the caller.
  Only spam and wrong-number calls do **not** generate a notification by
  default. `NOTIFY_ON_CATEGORIES` is validated against a fixed 7-value
  allowlist matching CLAUDE.md's caller classification (`buyer`, `seller`,
  `existing_client`, `vendor`, `wrong_number`, `spam`, `unclear`) —
  unknown values, duplicates, blank entries, and an empty list all fail
  startup rather than being silently dropped. **Since the transfer-policy
  reversal above, this classification now comes from ElevenLabs' post-call
  Data Collection/Success Evaluation extraction (`ARCHITECTURE.md`
  §4/§5a), not a mid-call assertion** — every notification this pilot
  sends is triggered after the call ends, never during it.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Recipient:** Bo only. Phone is validated strictly as E.164
  (`NOTIFICATION_RECIPIENT_PHONE`); email is validated with a reasonable
  email-format check (`NOTIFICATION_RECIPIENT_EMAIL`) — leading/trailing
  whitespace or a malformed value in either fails startup. Until Bo's real
  contact info is supplied, both fall back to obviously-fake placeholders
  (`+15555550100`, `bo@example.com`) — never real contact info hardcoded.
  **Validation errors never print the full phone number or email address**
  — only the env var name, the failure reason, and (where useful) the last
  2 characters. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **What counts as urgent:** Existing client with an urgent transaction
  issue, or a caller returning a time-sensitive callback from Bo.
  `URGENT_CATEGORIES` is validated against a fixed 2-value allowlist
  (`existing_client_urgent`, `callback_from_bo`) — unknown values,
  duplicates, blank entries, and an empty list all fail startup.
  **`failed_transfer` has been removed from the allowlist**: it described
  a live transfer attempt failing, and this pilot has no live-transfer
  mechanism at all (see the reversal above) — nothing can ever produce
  that event, so it's no longer a valid value rather than merely unused.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO

## Buyer qualification

- **Required questions:** name, phone number, whether they're already
  working with an agent, preapproval status, general area, budget/price
  range, reason for calling — area and budget are asked as two separate
  questions (Section 4.1 of the spoken prompt), not one combined question.
  Validated against a fixed 10-value allowlist shared
  with the optional questions below (`name`, `phone_number`,
  `already_working_with_agent`, `preapproval_status`,
  `area`, `budget`, `reason_for_calling`, `timeline`,
  `financing_type`, `specific_property_interest`) — unknown values,
  duplicates, blank entries, and an empty list all fail startup, so an env
  override can't silently reduce this to nothing. **On top of that
  allowlist check, the resulting list is required to contain every field
  the qualification rule below structurally depends on** — `name`,
  `phone_number`, `already_working_with_agent`, `area`, `budget`,
  `reason_for_calling`, and at least one of `preapproval_status`/`timeline`
  — an override that drops any of these fails startup even if every
  remaining question is otherwise valid. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Optional questions:** timeline, financing type, specific property of
  interest. Validated against the same allowlist as required questions
  (unknown values/duplicates/blanks fail startup). Required and optional
  lists must also be disjoint; placing the same question in both fails
  startup. This list may legitimately be empty — and an empty value is now
  distinguishable from an unset one: leaving `BUYER_OPTIONAL_QUESTIONS`
  unset falls back to the default 3-question list below, while explicitly
  setting it to a blank value configures a genuine empty list (`[]`)
  instead of silently reverting to the default. The same distinction
  applies to `BUYER_REQUIRED_QUESTIONS`/`SELLER_REQUIRED_QUESTIONS` above,
  where an explicit blank value is correctly rejected ("list must not be
  empty") rather than silently falling back.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Ask whether buyer already has an agent:** Yes. This must be `true` —
  it's not just a placeholder default but an enforced cross-field
  invariant: the qualification rule below disqualifies a buyer already
  working with another agent, which requires actually asking the question.
  Setting `BUYER_ASK_HAS_AGENT="false"` fails startup unconditionally (in
  every `APP_MODE`, not just the readiness gate) because it would
  contradict the rule the AI is supposed to apply.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Qualified buyer lead definition:** Not already represented by another
  agent, contact info collected, plus at least one qualifying detail
  (preapproval status or timeline). This is **not** the same as "all
  required questions answered" — that would be a more permissive rule than
  the one above. `config.ts` represents it as a typed
  `BUYER_QUALIFICATION_RULE` structure:

  | Documented rule | Runtime field |
  |---|---|
  | Not already represented by another agent | `disqualifyIfAlreadyWorkingWithAgent: true` |
  | Contact info collected | `requiredForQualification: ["name", "phone_number"]` |
  | Plus at least one of preapproval status or timeline | `requiresAtLeastOneOf: ["preapproval_status", "timeline"]` |
  | Bo has confirmed this definition | `approved` (from `BUYER_QUALIFICATION_RULE_APPROVED`, default `false`) |

  The `approved: false` default means downstream code cannot treat this as
  a finalized business rule, and the readiness gate blocks staging/production
  until `BUYER_QUALIFICATION_RULE_APPROVED="true"` is set. ⚠️ PLACEHOLDER — CONFIRM WITH BO

## Seller qualification

- **Required questions:** name, phone number, property address, reason
  for selling / timeline, whether the property is currently listed with
  another agent. Validated against a fixed 5-value allowlist (`name`,
  `phone_number`, `property_address`, `reason_for_selling_or_timeline`,
  `already_listed_with_agent`) — unknown values, duplicates, blank entries,
  and an empty list all fail startup, so an env override can't silently
  reduce this to nothing. **On top of that allowlist check, the resulting
  list is required to contain every field the qualification rule below
  structurally depends on** — `name`, `phone_number`, `property_address`,
  `reason_for_selling_or_timeline`, and `already_listed_with_agent` — an
  override that drops any of these fails startup even if every remaining
  question is otherwise valid. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Qualified seller lead definition:** Not already listed with another
  agent, property address and contact info collected. This is **not** the
  same as "all required questions answered." `config.ts` represents it as
  a typed `SELLER_QUALIFICATION_RULE` structure:

  | Documented rule | Runtime field |
  |---|---|
  | Not already listed with another agent | `disqualifyIfAlreadyListedWithAgent: true` |
  | Property address and contact info collected | `requiredForQualification: ["name", "phone_number", "property_address"]` |
  | Bo has confirmed this definition | `approved` (from `SELLER_QUALIFICATION_RULE_APPROVED`, default `false`) |

  The `approved: false` default means downstream code cannot treat this as
  a finalized business rule, and the readiness gate blocks staging/production
  until `SELLER_QUALIFICATION_RULE_APPROVED="true"` is set.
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

This list is a fixed constant in `config.ts` (`APPROVED_FAQ_TOPICS`) —
it is **not** configurable via environment variables, so a misconfigured
deployment can't silently add topics the AI hasn't been approved to
answer. Adding or removing a topic means editing that constant (and
getting Bo's sign-off), not setting an env var.

- **Exact approved answer wording:** 3 of 9 topics now approved by Bo —
  `how_to_contact_checkmate_group`, `service_areas`, and `business_hours`
  (wording lives in `agent/checkmate-group/system-prompt.md`'s Section 6,
  the single source of truth per that file's own note; `.env`/`.env.example`'s
  `FAQ_ANSWER_<TOPIC>` values are required to stay byte-identical to it).
  The remaining 6 topics are still `text: null`/⏳ PENDING. `config.ts`'s
  `approvedAnswers` structure holds one explicit
  `{ approved: boolean, text: string | null }` entry per topic — text is
  never stored as "approved" just because an env var happens to be set.
  Approving a topic's wording requires **two** environment variables:
  `FAQ_ANSWER_APPROVED_<TOPIC>` set to exactly `"true"`, and a non-blank
  `FAQ_ANSWER_<TOPIC>` with the wording itself (e.g.
  `FAQ_ANSWER_APPROVED_SERVICE_AREAS` + `FAQ_ANSWER_SERVICE_AREAS`).
  Setting the text alone does **not** approve it. Claiming approval
  (`FAQ_ANSWER_APPROVED_<TOPIC>=true`) with blank or whitespace-only text
  fails startup. Any topic that isn't explicitly approved has `text: null`
  — genuinely unavailable, not a placeholder string standing in for a real
  answer — and every consumer must read it through `getApprovedFaqAnswer()`,
  which routes unapproved/missing topics to the fallback response below
  rather than exposing `null` or invented wording.
  **Decision: launching with some topics still pending is accepted, not a
  readiness gap.** `config.ts`'s staging/production readiness gate no
  longer blocks startup just because fewer than all 9 topics are
  approved — a pending topic's fallback behavior is safe by construction
  (see above), so there was nothing left for a separate "every topic
  approved" requirement to actually protect against, once each individual
  topic's own approval flags were already being enforced correctly. The
  `FAQ_FINGERPRINT_APPROVED_BY_BO`/`FAQ_APPROVED_FINGERPRINT` checks below
  still gate the exact mix of approved/pending topics Bo signed off on —
  approving or un-approving any topic still invalidates a stale
  fingerprint and re-blocks startup.
  ⚠️ PLACEHOLDER (6 remaining topics) — CONFIRM WITH BO
- **Must always be referred to a human:** anything outside the approved
  topic list; legal, tax, or financial/lending advice; contract
  interpretation; guarantees about mortgage approval, interest rates, or
  home value; anything touching protected characteristics or
  neighborhood steering. This fallback line must be used verbatim when a
  question falls outside the approved list: *"I don't want to give you
  inaccurate information. I can take your details and have a member of
  the team follow up."* This exact wording (`UNAPPROVED_FAQ_RESPONSE` in
  `config.ts`) is a **fixed constant, not read from any environment
  variable** — it cannot be blanked out or silently rewritten by
  deployment config. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Unknown or malformed topic input:** `getApprovedFaqAnswer()` is the
  only sanctioned way to read an FAQ answer, and it validates its input at
  runtime rather than trusting TypeScript's compile-time type — a topic
  string that doesn't match one of the 9 approved topics (including
  non-string input, if that type boundary is ever crossed, e.g. from a
  webhook payload) always returns the fallback response above. It never
  throws for unrecognized input.
- **FAQ wording-fingerprint integrity:** Rather than relying on a
  manually-bumped version string, `config.ts` computes a deterministic
  SHA-256 fingerprint (`config.faq.fingerprint`) from the exact, normalized
  topic+answer set — every approved topic's trimmed text, plus a fixed
  sentinel for any unapproved topic, encoded as JSON in the fixed declared
  order of `APPROVED_FAQ_TOPICS`. JSON encoding prevents answer text
  containing newlines or delimiter characters from creating an ambiguous
  fingerprint. **Any wording change, or a topic flipping
  approved/unapproved, automatically changes this fingerprint** — nobody
  has to remember to bump anything. FAQ content isn't secret (it's meant
  to be spoken to callers), so the full normalized text is safe as hash
  input. Staging/production readiness requires the deployment to declare
  `FAQ_APPROVED_FINGERPRINT` matching that exact computed value **and**
  `FAQ_FINGERPRINT_APPROVED_BY_BO="true"` — a blank, unknown, or mismatched
  deployed fingerprint fails the gate, as does a matching fingerprint
  without the explicit approval flag. This sits alongside (not instead of)
  the per-topic `FAQ_ANSWER_APPROVED_<TOPIC>` checks above: per-topic flags
  confirm individual answers have real text, while the fingerprint check
  confirms Bo signed off on the wording as a whole, exact snapshot.
- **`business_hours` answer must match the runtime schedule:** rather than
  parsing free text to extract "what hours does this say," `config.ts`
  requires the opposite and simpler guarantee — if the `business_hours`
  topic is approved, its answer text must contain the exact canonical
  hours string (`config.faq.businessHoursSummary`, e.g.
  `"Mon, Tue, Wed, Thu, Fri 08:00–22:00 America/New_York"`) verbatim.
  Wording and tone around that string stay fully editable; only the hours
  themselves can't silently drift out of sync with
  `callHandling.operatingHours`. Changing `OPERATING_DAYS`,
  `OPERATING_HOURS_START`, `OPERATING_HOURS_END`,
  `OPERATING_HOURS_OVERNIGHT`, or `BUSINESS_TIME_ZONE` without updating
  `FAQ_ANSWER_BUSINESS_HOURS` to match fails startup.

## Appointments and CRM

**Both appointment scheduling and CRM integration are disabled at the
config level until their implementations exist.** No calendar client and no
CRM client exist anywhere in this codebase yet — so rather than merely
validating that a provider name was supplied (which would let startup
succeed while the feature silently does nothing), `config.ts` rejects
`AI_SCHEDULES_APPOINTMENTS="true"` and `CRM_ENABLED="true"` outright, in
every `APP_MODE`, with an explicit "reserved for a future phase, no
implementation exists yet" error. This is not merely a documented
limitation — it is an enforced startup failure. It stays this way until
Phase 6+ actually builds the corresponding client and the code is updated
to allow it.

- **AI schedules appointments:** No — out of scope for pilot, and currently
  impossible to turn on. Setting `AI_SCHEDULES_APPOINTMENTS="true"` fails
  startup unconditionally (every `APP_MODE`) with a "reserved for a future
  phase" error, regardless of whether `CALENDAR_SYSTEM` is set — there is no
  calendar client anywhere in this codebase for the AI to schedule into.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Calendar system:** None configured for pilot. Informational only for
  now — a value can be pre-configured ahead of Phase 6, but nothing
  currently consumes it, since `AI_SCHEDULES_APPOINTMENTS` can never be
  `"true"` yet (see above). ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **CRM in use:** Unknown / none configured for pilot — leads are stored in
  Supabase only, and CRM integration is currently impossible to turn on.
  Setting `CRM_ENABLED="true"` fails startup unconditionally (every
  `APP_MODE`) with a "reserved for a future phase" error, regardless of
  whether `CRM_PROVIDER` is set — there is no CRM client anywhere in this
  codebase to send data to. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **CRM provider/destination:** None configured for pilot. Informational
  only for now — same reasoning as calendar system above; nothing currently
  consumes this value, since `CRM_ENABLED` can never be `"true"` yet.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Leads auto-enter CRM:** No CRM integration in pilot scope, and
  currently impossible to turn on. Setting `LEADS_AUTO_ENTER_CRM="true"`
  fails startup unconditionally — leads can't auto-enter a CRM that isn't
  enabled, and `CRM_ENABLED` is itself currently rejected as reserved for a
  future phase (see above). ⚠️ PLACEHOLDER — CONFIRM WITH BO

All five of these settings are folded into the readiness fingerprint below
— changing any one invalidates a previously-approved signoff. In practice,
`aiSchedulesAppointments`, `crmEnabled`, and `leadsAutoEnterCrm` are always
`false` today, since any `"true"` value fails startup before the fingerprint
is ever computed.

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

- **Retention period for transcripts/recordings:** 90 days. Validated at
  startup as a whole number of days between 1 and 3650 (10 years) —
  a non-numeric, non-integer, or out-of-range value fails startup instead
  of silently falling back. ⚠️ PLACEHOLDER — CONFIRM WITH BO — **flag:
  needs legal review before this is treated as final (consent, applicable
  state/federal call-recording law, fair housing record-keeping
  requirements).**
- **Who may view call information:** Bo only, for pilot (single-user
  access). ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **What Bo needs stored:** Transcripts and summaries are stored by
  default; **recordings and recording storage default to off**
  (`CALLS_RECORDED` / `STORE_RECORDINGS` both default `false`) and must be
  explicitly turned on once consent/legal review clears them — revisit
  full scope after that review. `config.ts` enforces the recording
  invariant **exactly**: `CALLS_RECORDED` and `STORE_RECORDINGS` must
  match — `false`/`false` and `true`/`true` are the only valid
  combinations, and any mixed state (recording without storage, or storage
  without recording) fails startup. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Legal review is bound to a specific policy, not a blanket checkbox:**
  `RECORDING_LEGAL_REVIEW_CONFIRMED="true"` alone is not enough.
  `config.ts` computes `computedRecordingPolicyFingerprint` — a
  deterministic SHA-256 digest of exactly `CALLS_RECORDED`,
  `STORE_RECORDINGS`, `STORE_TRANSCRIPTS`, `STORE_SUMMARIES`, and
  `DATA_RETENTION_DAYS` (the same pattern used for the FAQ and readiness
  fingerprints) — and staging/production also require
  `RECORDING_LEGAL_REVIEW_APPROVED_FINGERPRINT` to match it exactly.
  Changing any one of those five settings after legal review was confirmed
  changes the fingerprint and silently invalidates that confirmation until
  it's re-approved against the new value.

## Operating mode (`APP_MODE`)

There is exactly **one** mechanism that decides `config.ts`'s operating
mode: `APP_MODE`, which must be set explicitly to one of `development`,
`test`, `staging`, or `production`. There is no `NODE_ENV` or
`PRODUCTION_MODE` fallback logic anywhere in `config.ts` itself — that dual
mechanism from an earlier round has been fully removed there, not just
deprecated in place.

`src/index.ts` (the server entrypoint, separate from `config.ts`) does read
`NODE_ENV` — but only for a narrower, different decision: whether the
current environment can be confidently classified as local, before it will
load a `.env` file or expose detailed error text over `/health`. Its
`classifyEnvironment()` function treats `APP_MODE`/`NODE_ENV` as local
**only** when both are explicitly set to a recognized local value
(`development` or `test`). There is deliberately no "both unset" case that
counts as local — an environment with neither variable set is classified
as "ambiguous," which is then handled exactly like a confidently "deployed"
environment (no `.env` loading, no detailed `/health` error text). This
NODE_ENV check never influences what `config.ts` decides `APP_MODE`
means — it only gates whether `src/index.ts` trusts the environment enough
to read a local `.env` file at all.

**Practical consequence:** because of this, `APP_MODE` and `NODE_ENV` must
both be set directly in the real shell/platform environment for local
development to work — setting them only inside a `.env` file is not
enough, since classification runs before that file is ever read.

- **Missing or unknown `APP_MODE` fails startup unconditionally** — there
  is no "safe" default it falls back to. `APP_MODE=production` (or any
  other unrecognized value) is rejected exactly the same way an unset
  `APP_MODE` is.
- `staging` and `production` **both** run the full readiness gate below.
- `development` and `test` skip the gate and may keep every placeholder.

## Staging / production readiness gate

`config.ts` will not let the system start in `staging` or `production`
`APP_MODE` while any of the following remain true. This is a hard failure
(thrown error, startup aborted) — not a warning:

- `BO_READINESS_SIGNOFF` is not set to exactly `"true"` — this is the
  catch-all attestation that Bo has reviewed and approved this
  configuration (greeting wording, business hours, and anything else that
  can't be checked mechanically).
- `READINESS_APPROVED_FINGERPRINT` doesn't match `computedReadinessFingerprint`
  (see "Readiness fingerprint" below) — this is what
  actually binds the signoff above to a specific configuration, rather than
  being a permanent blanket "yes" that survives any later change.
- `READINESS_FINGERPRINT_HMAC_KEY` is missing, or isn't either exactly 64
  hexadecimal characters or valid base64 decoding to at least 32 bytes —
  a value that's merely "32+ characters long" but not actually one of
  those two formats (e.g. a memorable passphrase) is rejected. This secret
  key binds the fingerprint to complete contact destinations without
  exposing those values through a reversible low-entropy digest.
  **On top of the format check**, a well-formed value is still rejected if
  it's obviously not random: all one character (all zeros, all f's, ...),
  a short unit repeated across the whole key (e.g. `0123456789abcdef`
  repeated 4 times), or a monotonic ascending/descending hex run. This is
  defense-in-depth only — it catches a few extremely common placeholder
  shapes, not real entropy, which no code-level check can verify. Generate
  a genuine key with `openssl rand -hex 32`.
- `sms` is an active notification channel and `NOTIFICATION_RECIPIENT_PHONE`
  is still the fake placeholder (`+15555550100`).
- `email` is an active notification channel and
  `NOTIFICATION_RECIPIENT_EMAIL` is still the fake placeholder
  (`bo@example.com`).
- Any of the 9 approved FAQ topics doesn't have a Bo-approved answer yet
  (`FAQ_ANSWER_APPROVED_<TOPIC>` not `"true"`, or blank text).
- `FAQ_APPROVED_FINGERPRINT` doesn't exactly match `config.faq.fingerprint`,
  or `FAQ_FINGERPRINT_APPROVED_BY_BO` isn't `"true"` (see FAQ section above).
- `BUYER_QUALIFICATION_RULE_APPROVED` isn't `"true"` — Bo hasn't confirmed
  the buyer qualified-lead definition.
- `SELLER_QUALIFICATION_RULE_APPROVED` isn't `"true"` — Bo hasn't confirmed
  the seller qualified-lead definition.
- Call recording, recording storage, transcript storage, **or summary
  storage** is enabled but `RECORDING_LEGAL_REVIEW_CONFIRMED` is not set to
  `"true"`, **or** `RECORDING_LEGAL_REVIEW_APPROVED_FINGERPRINT` doesn't
  match `computedRecordingPolicyFingerprint` (see Data section above) —
  storing transcripts or summaries alone (even with no audio recording at
  all) still means processing and retaining call-derived content, which
  carries its own consent/retention obligations. Since `STORE_TRANSCRIPTS`
  and `STORE_SUMMARIES` both default to `true`, staging/production will not
  start without both of these confirmed unless transcript storage AND
  summary storage are both explicitly turned off.

All placeholder/fake-value comparisons above are done on trimmed
(whitespace-normalized) values, so accidental leading/trailing whitespace
can never be the reason a placeholder slips past the gate. None of these
error messages print a full phone number or email address — see
"Redacted validation errors" below.

`development` and `test` (the only other valid `APP_MODE` values) are
unaffected and may keep every placeholder — this gate only blocks
`staging` and `production` startup.

## Readiness fingerprint

`config.ts` computes a single deterministic HMAC-SHA-256 fingerprint
(`READINESS_APPROVED_FINGERPRINT` is compared against it) from every
safety-critical setting Bo is actually approving: greeting, business name,
whether the AI identifies as automated, `answerMode`, time zone, operating
hours (including overnight and day-ownership), notification
channels/categories/recipients, buyer and seller required questions and
qualification rules, appointment scheduling, calendar system, CRM
activation, and automatic lead insertion, the recording/retention policy
fingerprint (see Data section above), and the FAQ fingerprint itself. The
recording and FAQ fingerprints are nested inside this one rather than
re-listing their underlying fields — the same "fingerprint of a
fingerprint" pattern used throughout. **No transfer-related setting is
part of this fingerprint anymore** — `TRANSFER_PHONE_NUMBER`,
`BACKUP_TRANSFER_PHONE_NUMBER`, `TRANSFER_HOURS_*`/`TRANSFER_DAYS`,
`TRANSFER_CATEGORIES`, and `TRANSFER_CONFIDENCE_THRESHOLD` have all been
removed from `config.ts` entirely (see "Transfers" above).

**Changing any one of those changes the fingerprint**, which means a
previously-approved `READINESS_APPROVED_FINGERPRINT` value from before the
change no longer matches — the old signoff is automatically invalidated,
not silently carried forward. This is intentionally a single local hash
computation, not a database or external approval service. The canonical
input is JSON-encoded, so newlines and delimiter characters inside values
cannot create ambiguous fingerprints.

Phone numbers and email addresses feed into the HMAC in full, so every
destination change invalidates approval. The required secret
`READINESS_FINGERPRINT_HMAC_KEY` prevents someone from brute-forcing those
low-entropy values from the published fingerprint. Development/test use a
fixed local-only key; staging/production require an explicit key that is
either exactly 64 hexadecimal characters or valid base64 decoding to at
least 32 bytes — generate one with `openssl rand -hex 32` or
`openssl rand -base64 32`. A value that's simply "long enough" but not
actually one of those two formats is rejected, since length alone doesn't
guarantee real key material.

## Redacted validation errors

Validation error messages never
include a full phone number, email address, or other contact value. A
message names the environment variable and the specific validation failure
only — e.g. "leading/trailing whitespace is not allowed" or "must be
E.164 format" — and, only where genuinely useful for telling one
misconfigured value apart from another, a constant-length mask plus the
final 2 characters (e.g. `"**00"`). The mask does not reveal the original
value's length. The known fake placeholder constants (`+15555550100`,
`bo@example.com`) are the one exception: they're intentionally public
(documented here and in source), so gate messages that reference "still
the fake placeholder" print them in full — that's not real contact info.

## Webhook ingestion (Phase 7)

`POST /webhooks/elevenlabs/post-call` (`src/routes/webhooks.ts`) is the
first webhook handler in this codebase, implementing the contract
ARCHITECTURE.md §5a documents. Only the post-call webhook exists — mid-call
tool calls are explicitly eliminated from this design (ARCHITECTURE.md §3:
no documented mechanism for ElevenLabs to cryptographically sign a
mid-call tool-call request, an unresolved auth gap that no longer needs
solving once live transfer is gone and nothing mid-call needs a tool
call).

**`post_call_audio` — deliberate scope reduction, not a gap. Acknowledged
(signature verified, business resolved, logged, `200` returned) and
dropped — nothing is written to `webhook_events` for it.
`call_initiation_failure`, by contrast, IS recorded — see item 4 below;
it does not share `post_call_audio`'s problem.** An earlier round built a
real quarantine/correlation mechanism to authenticate `post_call_audio`
despite it lacking a `version_id`/`environment` field to check
(`supabase/migrations/20260805196000` through `20260805197500`) — status-
only quarantine, then genuine content isolation (a separate
`quarantined_audio_payload` column, merged in only once correlated,
deleted on rejection) and retry-on-redelivery, each round live-verified
and working exactly as designed. But every one of those rounds was
hardening a mechanism built on a GUESSED payload shape: whether
ElevenLabs' `full_audio` field lives at `data.full_audio` or at the
payload's top level has never been confirmed against a real delivery,
because no ElevenLabs agent has ever actually been connected to this
project (CLAUDE.md: the voice-platform choice is decided; the actual
connection is not). No further schema or route engineering fixes a design
built on an unconfirmed field path — only capturing one real payload can.
`supabase/migrations/20260805198000_remove_post_call_audio_quarantine_scope_reduction.sql`
removes the entire mechanism (functions, the quarantine column, the
`awaiting_correlation`/`rejected` statuses) rather than leaving it
half-built and silently guessing. The removed migrations are kept in the
repo, not deleted — they're genuine history of what was built, verified
against its own premise, and then reverted once the premise itself
couldn't be confirmed; 20260805198000 is the migration that undoes them,
the same append-only pattern this project already uses whenever an
earlier migration gets superseded (e.g. 20260805194000 replacing
20260805193000's function without deleting that file). That same
migration also had to defensively delete any leftover
`awaiting_correlation`/`rejected` rows before narrowing the status CHECK
constraint — this project's own live database briefly had such rows
during testing; a database upgrading through this migration chain with
any surviving would otherwise fail the constraint outright and abort the
whole migration.

**Body size, operationally**: this backend never configures Fastify's
`bodyLimit` (default 1MB). A real base64-encoded MP3 delivery could
plausibly exceed it, producing a `413` during body parsing — before
signature verification or the deliberate `200` acknowledgment ever runs.
Not fixed by raising the limit (that only lets a large, still-unhandled
body through so it can be parsed and discarded) — whoever configures the
real ElevenLabs agent should simply not subscribe to the `post_call_audio`
webhook event at all until this restriction is lifted. See the pre-launch
checklist in `agent/checkmate-group/system-prompt.md`'s Section 10.

**Why this route still returns `200` for `post_call_audio` instead of a
retry-triggering error, and why the checklist item above isn't
automatically enforced**: neither is an oversight. A non-2xx response
would only cost ElevenLabs wasted redelivery attempts against something
this route can never process no matter how many times it's retried — it's
not a transient failure, so retrying cannot help, and the actual fix
(disabling the subscription) is a human, dashboard-side action, not
something this response code could compel. Verifying at startup that the
subscription is actually disabled would require a live call to
ElevenLabs' API — a real integration this project doesn't have yet (no
agent is connected at all), and per CLAUDE.md's rule on build-vs-buy/
architecture decisions, not something to add silently once one exists
either.

**What it will take to lift this restriction**: connect a real ElevenLabs
agent, capture one real `post_call_audio` webhook delivery, and confirm
where `full_audio` actually lives in it. Only then does it make sense to
rebuild authentication for that event type — whether that's a revived
version of this quarantine approach, or something simpler once the real
shape (and real delivery timing relative to `post_call_transcription`) is
known.

**Stated plainly, because it must be resolved before any real client
turns recording on — not just noted as a general limitation**: since
`post_call_audio` is currently discarded entirely, `calls.recording_url`
is **always null regardless of a business's `store_recordings` setting**.
Enabling recording today (`CALLS_RECORDED`/`STORE_RECORDINGS` plus the
legal-review fingerprint) would produce recordings on ElevenLabs' side
but never a usable recording anywhere in this system — nothing writes
`recording_url`, so the recordings storage bucket, the deletion queue,
and every recording retention mechanism sit ready but permanently empty.
Lifting the `post_call_audio` restriction (previous paragraph) is a hard
prerequisite of the recording feature, and belongs on the pre-launch
checklist of any client that wants recording, ahead of the legal/consent
items — a legally-approved recording setup that silently stores nothing
is still a broken product promise.

Per request, in order — each step only runs if the previous one passed:

1. **HMAC signature verification** (`src/lib/elevenlabsWebhookAuth.ts`):
   `ElevenLabs-Signature` header (`t={timestamp},v0={hex_signature}`),
   HMAC-SHA256 over `{timestamp}.{rawBody}`, plus a 300-second replay
   tolerance on the timestamp. Requires `ELEVENLABS_WEBHOOK_SECRET` (see
   `.env.example`) — the webhook-specific signing secret from ElevenLabs'
   dashboard, not `ELEVENLABS_API_KEY`. Applies to every event type,
   including `post_call_audio` — an unsigned or forged request is
   rejected regardless of what it claims to be.
2. **business_id resolution**: `data.agent_id` looked up against
   `businesses.agent_id`. No match → rejected (404), never guessed or
   defaulted to any business. Also applies to every event type.
3. **`post_call_audio` stops here**: the resolved `business_id`, event
   type, and `conversation_id` are logged and the route returns `200`
   immediately. Nothing further happens — see the scope-reduction note
   above.
4. **Agent config version approval** (`businesses.approved_agent_version_id`,
   `supabase/migrations/20260805192000_businesses_approved_agent_version.sql`),
   `post_call_transcription` only:
   a valid signature proves ElevenLabs sent the request, not that it's
   from the agent config version this project has actually reviewed and
   approved. **Fails closed**: a business with `approved_agent_version_id`
   still `null` — true for every business until an operator explicitly
   sets one — rejects every `post_call_transcription` event (403), the
   same "nothing is approved by default" posture as
   `recording_legal_review_confirmed` elsewhere in this schema.
   **Operationally**, this means an operator must set this column
   (currently a direct `service_role` `UPDATE`, no admin UI) to the
   agent's actual current `version_id` before this webhook will ever
   accept a real transcript — there is no automated discovery of "the
   current version" from ElevenLabs' side built here. **`call_initiation_failure`
   skips this step** — it never carried either field (§5a), and is
   authenticated by signature + recognized `agent_id` alone, same as it
   always was before an earlier round briefly (and incorrectly) lumped it
   in with `post_call_audio`'s scope reduction too. It carries no
   audio/transcript/caller PII, only an operational diagnostic. Dropping
   it as well would mean failed call attempts — a missed buyer or seller
   — vanish from operational records entirely, a real business cost this
   project doesn't need to accept just because `post_call_audio` isn't
   ready.

   **Its field NAMES are trusted, but their location wasn't fully — same
   underlying issue `post_call_audio` had.** §5a's bullets for
   `post_call_audio`/`call_initiation_failure` are terser than
   `post_call_transcription`'s and never actually confirm their fields
   live under `data` the same way; an earlier round gave
   `call_initiation_failure` its own recording path without noticing this
   gap applied to it too. Fixed: `extractFallbackField` in
   `src/routes/webhooks.ts` checks `data.<field>` first (the likely,
   confirmed-for-transcription location), then falls back to the
   payload's top level, for `agent_id`/`conversation_id`/`failure_reason`
   — a real `call_initiation_failure` delivery is recognized whichever of
   the two candidate envelopes ElevenLabs actually uses, rather than
   rejected (or silently parsed with nulls) on an unconfirmed guess.

   **This fallback does NOT extend to `post_call_transcription`.** An
   earlier version of this fix applied the same fallback uniformly to
   every field the parser reads, which silently weakened validation for
   the one event type whose envelope IS confirmed by §5a: a malformed
   transcription payload with `version_id`/`environment` present only at
   the top level (never under `data`, where §5a actually places them)
   would have passed the deployment-approval check — the actual
   multi-tenant security gate — on fields that were never the
   contractually authoritative ones. `extractStrictDataField` now handles
   `post_call_transcription`'s `agent_id`/`conversation_id`/`version_id`/
   `environment` separately: `data.<field>` only, no fallback, no
   exceptions.

   **Nor does the fallback silently resolve a genuine conflict.** If both
   `data.<field>` and the top-level field are present for
   `call_initiation_failure` and disagree, the payload is rejected (400)
   rather than trusting one arbitrarily — `agent_id` feeds tenant
   resolution directly, so two different claims about which agent a
   payload belongs to must fail closed, the same as a genuinely-missing
   field does. Equal values in both locations are accepted normally
   (redundant, not conflicting).

   Live-verified against a real project: `agent_id`, `conversation_id`,
   and `failure_reason` conflicts (a different value at `data.<field>`
   than at the top level) are each independently rejected with `400` and
   zero rows written; identical values in both locations are accepted
   normally; a `post_call_transcription` payload with `version_id`/
   `environment` only at the top level now correctly fails deployment
   approval (`403`) instead of passing via the fallback; a properly
   `data`-nested transcription and `post_call_audio` are both confirmed
   unaffected in the same test run.
5. **Idempotent recording** (`post_call_transcription`/`call_initiation_failure`
   only, never `post_call_audio`): `record_webhook_event()` RPC —
   originally `supabase/migrations/20260805193000_record_webhook_event.sql`,
   through several revisions (`20260805194000` added the claim-lease
   signature; `20260805197000` briefly added a
   `p_quarantined_audio_payload` parameter for the now-removed
   `post_call_audio` mechanism; `20260805198000` reverted to the plain
   6-argument signature below, the currently-live definition) — atomic
   insert-or-reclaim on `webhook_events`' unique constraint, so a retried
   delivery whose existing row is `received` (with a lapsed claim) or
   `failed` gets reclaimed and reprocessed rather than silently treated
   as "already done" (a plain `ON CONFLICT DO NOTHING` would have gotten
   this wrong — see that migration's comment). For `call_initiation_failure`,
   the recorded `raw_payload` is NOT the request body verbatim — it's an
   explicit allowlist of exactly `agent_id`/`conversation_id`/
   `failure_reason` (`buildCallInitiationFailureAllowlist` in
   `src/routes/webhooks.ts`). §5a also mentions "Twilio/SIP metadata" on
   this event but names no actual fields or shape for it; after the
   `post_call_audio` saga, this project does not store a field it hasn't
   actually seen the shape of, so that metadata is intentionally dropped,
   not guessed at.

   **`failure_reason` is required, not merely recorded-if-present.** It's
   the entire operational point of this event type — a row recorded with
   it `null` would be marked `processed` permanently (nothing reclaims an
   already-`processed` row) while capturing nothing useful and looking
   exactly like a successfully diagnosed failure. Missing it (checked
   under both candidate envelope locations) is rejected with `400`, the
   same way a missing `agent_id`/`conversation_id` already is.
6. **Log, mark the event `processed`, and return 200**
   (`post_call_transcription`/`call_initiation_failure` only) — the log
   line records the resolved `business_id`, event type, `conversation_id`,
   and `webhook_event_id` (never the full raw payload, which carries the
   transcript and caller PII). Immediately after, the route updates the
   same row to `processing_status = 'processed'` and clears its
   processing claim, filtered on this request's own claimant so a request
   whose lease already lapsed and was reclaimed elsewhere can't overwrite
   a different claimant's outcome. Without this, a row would stay
   `received` indefinitely — nothing else in this codebase advances that
   status — and a genuine redelivery arriving after the 300-second lease
   window would be silently reclaimed and reprocessed as if it were still
   in flight. Live-verified (`post_call_transcription`): a signed test
   event transitions to `processed` with `processed_at` set and both
   claim columns `null`, and a redelivery of the same `conversation_id`
   afterward is correctly reported as a duplicate rather than
   reprocessed. Live-verified (`call_initiation_failure`): a signed test
   event resolves the business, is recorded with only the three
   allowlisted fields present in `raw_payload` (confirmed by direct query
   — no stray fields, no `data.` keys beyond the three), transitions to
   `processed`, and a redelivery is correctly reported as a duplicate; a
   `post_call_audio` event sent alongside both, in the same test run,
   produced zero `webhook_events` rows and the documented
   `{received:true, processed:false}` response, confirming the
   scope-reduction boundary between the two non-transcription event types
   actually holds. Live-verified (envelope fallback and required
   `failure_reason`, this round): a `call_initiation_failure` payload with
   `agent_id`/`conversation_id`/`failure_reason` at the TOP level (no
   `data` wrapper at all) was correctly recognized and recorded,
   normalized into the same allowlisted shape; the same payload with
   `failure_reason` omitted was rejected `400` with zero rows written; the
   original nested-under-`data` shape, `post_call_transcription`, and
   `post_call_audio` were all re-verified unaffected in the same test
   run.

**Deliberately stops at logging for now.** No `calls`/`leads`/
`notifications` writes yet — this phase's explicit scope was signature
verification, business resolution, version approval, and durable
idempotent recording; real downstream processing (transcript parsing,
classification, qualification extraction) is later work, picking up from
the durably recorded `webhook_events` row. Once that work exists, the
`processed`/`failed` transition must happen atomically with it (`processed`
only once those writes succeed), not unconditionally right after logging
as it does today — today's immediate transition is correct only because
logging is the entire unit of work and cannot itself fail.

**A discrepancy in ARCHITECTURE.md itself, surfaced rather than silently
worked around**: its "Requirements carried into implementation" (Phase 7,
item 1) requires validating `agent_id`/`version_id`/`environment` and
states "these fields are already present in the post-call payload." That
document's own §5a payload documentation for `post_call_transcription`
lists only `agent_id`, `agent_name`, `conversation_id`, `user_id`,
`version_id` — no `environment` field anywhere.

**Update: `environment` validation IS implemented, despite that gap in
§5a's documented payload shape.** `businesses.approved_agent_environment`
(`supabase/migrations/20260805194000_webhook_environment_and_claim_lease.sql`)
and the corresponding check in `src/routes/webhooks.ts` (scoped to
`post_call_transcription`, same as version approval — the other two event
types don't carry either field per §5a) were added after this section was
first written; this paragraph previously said the opposite and was stale
against the actual code. Live-verified: a business with
`approved_agent_environment` unset, or a payload whose `data.environment`
doesn't match it, gets rejected (403) the same as a version mismatch. The
underlying discrepancy in ARCHITECTURE.md's own payload documentation is
still real and still worth resolving — `environment` is validated against
a field §5a never actually documents as present — the same standing "no
real payload has ever been captured" limitation noted below for webhook
redaction applies here too: this has not been checked against a real
ElevenLabs payload, only against payloads this project constructs itself
in tests.

## Known limitations (deferred, not fixed)

These are known gaps in the current validation, documented honestly rather
than silently assumed to be handled:

- **Budget normalization garbles space-separated thousands ("150 000"
  -> "$150K 000").** `normalizeBudget`'s bare-hundreds rule
  (src/lib/answerNormalization.ts, rule 4) converts a lone 100–999
  number to $NK, and a 3-digit number followed by a space and more
  digits still matches. Guarding that shape would break the far more
  common spoken range "300 350" -> "$300K $350K", so the rare
  space-separated-thousands transcription stays garbled — the amount is
  still human-recoverable, and the transcript keeps the verbatim words.
  Pinned by a dedicated test (review pass 7, 2026-08-31).

- **All transfer-related `config.ts` settings have now been removed
  entirely, following the no-live-transfer policy reversal above — this
  gap is resolved, not still open.** Earlier rounds first stopped
  requiring `TRANSFER_PHONE_NUMBER`/`TRANSFER_CONFIDENCE_THRESHOLD` to be
  non-placeholder for staging/production and removed `failed_transfer`
  from `ALLOWED_URGENT_CATEGORIES` (since a live transfer that can no
  longer happen also can't fail); then removed
  `TRANSFER_CONFIDENCE_THRESHOLD` entirely, since nothing ever consumed
  it; and finally removed everything else that was left vestigial —
  `TRANSFER_PHONE_NUMBER`, `BACKUP_TRANSFER_PHONE_NUMBER`,
  `TRANSFER_HOURS_*`/`TRANSFER_DAYS`, and
  `TRANSFER_CATEGORIES`/`ALLOWED_TRANSFER_CATEGORIES` — from `config.ts`,
  `.env.example`, and the readiness fingerprint, along with the
  now-unused helper functions that only existed to validate them
  (`getExactCategorySet`, `getValidatedOptionalPhoneNumber`). Each was
  deleted outright rather than kept as dead configuration, the same
  reasoning applied throughout. The one thing this does **not** resolve:
  the 5-value caller-type/callback-reason vocabulary itself will need to
  exist again *somewhere* once post-call classification is actually built
  (Phase 8/9) — as an ElevenLabs Data Collection field description and/or
  a new `config.ts` allowlist at that point — this round removed its
  premature enforcement, not the underlying business concept.
- **Business-hours FAQ check verifies substring presence, not full
  consistency.** The `business_hours` FAQ answer is only required to
  contain the canonical hours string (`config.faq.businessHoursSummary`)
  verbatim somewhere in its text — the rest of the answer isn't parsed or
  checked. Stray or contradictory hour-like text elsewhere in the same
  answer (e.g. a leftover mention of old hours) would not be caught as long
  as the canonical string is also present somewhere.
- **The automated-disclosure and business-name checks verify substring
  presence, not semantic meaning — same root cause as the business-hours
  check above.** `CALL_GREETING` is required to contain
  `REQUIRED_AUTOMATED_DISCLOSURE_PHRASE` (when `IDENTIFIES_AS_AUTOMATED` is
  `"true"`) and `BUSINESS_NAME`, purely as case-insensitive substring
  matches — the surrounding text isn't parsed for meaning. Two distinct
  gaps, both worth stating explicitly rather than leaving implied:
  - **True-case negation:** a greeting like "This is not an automated
    assistant" contains the phrase "automated assistant" and would satisfy
    the check despite negating it; the same applies to `BUSINESS_NAME`
    appearing inside unrelated or contradictory text.
  - **False-case phrase-specificity:** the check for
    `IDENTIFIES_AS_AUTOMATED="false"` only searches for the one
    configured `REQUIRED_AUTOMATED_DISCLOSURE_PHRASE` string. A greeting
    that discloses automation using different wording entirely — "AI
    assistant," "virtual assistant," "a computer program" — would not
    contain the configured phrase and so would pass the false-case check
    even though it does disclose automation, contradicting the boolean
    just as much as the exact-phrase case would.

  Actually distinguishing an affirmed disclosure from a negated,
  incidental, or differently-worded one requires real language
  understanding, not string containment — that's not something a
  config-layer validator can do, and isn't attempted here. Accepted the
  same way the business-hours substring gap is: caught by a human
  reviewing the actual configured text, not by more validation code.
- **RESOLVED, partially — a FAQ approval fingerprint now binds the actual
  agent prompt file, and a mismatch with the backend's copy fails
  startup, but neither proves what's live in ElevenLabs.**
  `/agent/checkmate-group/system-prompt.md` §6 is where an ElevenLabs
  agent's approved FAQ wording actually lives (that file's own note
  explains why `config.ts`'s `FAQ_ANSWER_<TOPIC>` copy can't reach the
  live agent at all — no mid-call tool-call channel exists,
  `ARCHITECTURE.md` §3). `config.ts` now reads that file at startup,
  hashes its spoken portion (Sections 1–8 only, bracketed by explicit
  markers so editing the dashboard-reference/checklist sections doesn't
  spuriously invalidate a prior sign-off) into the readiness fingerprint,
  and separately parses its FAQ block to compare against its own
  `FAQ_ANSWER_<TOPIC>`/`FAQ_ANSWER_APPROVED_<TOPIC>` values — refusing to
  start if they disagree on any topic (`parseAgentPromptFaqAnswers`,
  `src/config/config.ts`). That closes two real gaps: the fingerprint no
  longer only covers a backend copy nobody was checking against the real
  prompt, and the two copies can no longer silently diverge. **What
  neither one can do — structurally, not as an oversight**: prove the
  text actually pasted into ElevenLabs' agent configuration matches this
  file. Deploying today still means a human copies Section 1–8 into
  ElevenLabs' dashboard by hand; nothing checks the pasted text is
  byte-for-byte identical to what was approved, and nothing catches a
  stray edit made directly in the ElevenLabs dashboard afterward either —
  a local hash cannot inspect a remote configuration. Tracked as an
  explicit pre-launch checklist item in that file (§10) requiring manual
  side-by-side verification until this is closed properly — which needs
  Phase 8's actual deployment step to become a deterministic script that
  reads the approved prompt file directly and pushes it via ElevenLabs'
  API, removing the manual copy-paste step (and the drift risk it
  creates) entirely, rather than trying to detect drift after the fact.
- **The Supabase connectivity check's proof-of-PostgREST is a response
  shape, not a cryptographic identity check.** `verifyTableReachable()`
  (`src/lib/supabase.ts`) treats `Array.isArray(data)` with no error as
  proof a real PostgREST endpoint answered. A hypothetical server that
  returns `[]` for arbitrary paths — not PostgREST, just something that
  happens to shape its response the same way — would still pass all six
  checks. Closing this properly would mean checking a PostgREST-specific
  response signal (e.g. a header like `Content-Range`), which requires
  first confirming whether `@supabase/supabase-js`'s query builder even
  exposes raw response headers at all — research not done, and not
  justified for this pilot's risk level given how contrived the scenario
  is (a misconfigured URL that coincidentally points at a real,
  array-returning JSON API across every expected table path).
  Accepted as-is, not a gap chased further right now.
- **Known limitation: `businesses` table validation is intentionally
  partial — one rule enforced in SQL, the rest deliberately deferred to
  Phase 16.** The `businesses_disclosure_phrase_in_greeting` CHECK
  constraint (`supabase/migrations/20260805120000_businesses_disclosure_check.sql`)
  requires `greeting` to contain `required_automated_disclosure_phrase`
  (case-insensitive substring) whenever `identifies_as_automated_assistant`
  is true — mirroring config.ts's `IDENTIFIES_AS_AUTOMATED`/
  `CALL_GREETING`/`REQUIRED_AUTOMATED_DISCLOSURE_PHRASE` consistency check
  above, and the one rule judged cheap and unambiguous enough to enforce
  exactly at the database layer. Everything else config.ts validates today
  is deliberately NOT replicated as `businesses` CHECK constraints:
  time-zone/operating-hours internal consistency, notification recipient
  phone/email format, the *reverse* disclosure-phrase direction (a greeting
  must NOT contain the phrase when `identifies_as_automated_assistant` is
  false — see the true-case/false-case gaps discussed above, which apply
  here too), FAQ content/fingerprint rules, qualification-rule approval,
  and the recording/retention fingerprint beyond what the multi-tenant
  foundation migration's own CHECK constraints already cover. Two
  independently-maintained copies of the same validation logic is real
  drift risk, not free redundancy — and `businesses` isn't the live
  runtime config source yet; config.ts's env vars still are, until Phase 16
  wires up a real per-business settings write path (see
  `AUTH_ARCHITECTURE.md` §4) that reuses config.ts's actual validation
  logic instead of re-deriving it as SQL. Accepted as a standing gap until
  that phase, not a config bug or an oversight in this migration.
- **Calendar and CRM identifiers are informational-only free text.**
  `CALENDAR_SYSTEM` and `CRM_PROVIDER` are read and exposed so a value can
  be pre-configured ahead of Phase 6, but — since
  `AI_SCHEDULES_APPOINTMENTS`/`CRM_ENABLED` are currently rejected outright
  (see Appointments and CRM above) — neither value is required, consumed,
  or validated against a real, known list of supported providers/systems. A
  typo'd or nonexistent provider name (e.g. `CALENDAR_SYSTEM=Gooogle
  Calendar`) passes startup validation without effect.
- **RESOLVED — `webhook_events.raw_payload` no longer bypasses storage
  preferences.** Previously flagged here: `raw_payload` (jsonb, full
  unprocessed webhook body) was written unconditionally regardless of a
  business's `store_transcripts`/`store_recordings`/`store_summaries`.
  `redact_disabled_webhook_content`
  (`supabase/migrations/20260805172000_webhook_payload_redaction.sql`), a
  `BEFORE INSERT OR UPDATE OF raw_payload` trigger, now strips the
  transcript/summary/audio paths out of the payload before it's ever
  persisted, for whichever of the three flags are disabled — independent
  of `calls_storage_preference_check`, not relying on it alone. **Caveat
  that remains real, not resolved by this**: the exact JSON paths targeted
  (`data.transcript`, `data.analysis.transcript_summary`, `full_audio`) are
  transcribed from `ARCHITECTURE.md` §5a's *documented* description of
  ElevenLabs' webhook shape — no real payload has ever been captured in
  this project (Phase 7's webhook handler doesn't exist yet), so this is a
  best-effort mapping, not a verified one; revisit against a real captured
  payload once Phase 7 exists. Also still open: there is no per-business
  "don't store caller PII" setting anywhere in this schema, so PII that
  might appear elsewhere in the payload (e.g. inside
  `conversation_initiation_client_data`) isn't addressed by this trigger —
  there's no business setting to condition redaction on for that content.
- **RESOLVED — disabling a storage setting can now purge already-stored
  data, deliberately and auditably, not automatically.**
  `purge_disabled_storage_for_business(business_id, dry_run)`
  (`supabase/migrations/20260805171000_storage_preference_purge_workflow.sql`)
  closes the gap previously flagged here: `calls_storage_preference_check`
  only ever guarded new writes, leaving already-stored
  `transcript`/`recording_url`/`summary` untouched when a flag flipped from
  `true` to `false`. This is intentionally **not** wired to the settings
  `UPDATE` itself — an ordinary settings change must never silently delete
  real call history — it's a separate function an operator calls
  deliberately (`dry_run = true` to preview row counts first), transactional
  by construction (one function call is one transaction), and every
  non-zero purge is logged to `data_purge_audit_log`. Execution is
  restricted to `service_role`. **What's still open**: this is a function
  to be called, not a UI or an automated trigger tied to anything — no
  admin surface calls it yet, so it requires a direct `service_role`
  invocation today. Two follow-up gaps in this same area, both now
  addressed at the schema layer:
  - **RESOLVED — recordings now live in real Supabase Storage, with a
    durable queue that actually deletes them, not just the DB pointer.**
    Previously flagged here: nulling `calls.recording_url` only ever
    removed this project's own reference to the content, with no storage
    provider wired in to delete the underlying file — an
    already-orphaned recording would become *harder* to find once its
    only pointer was gone. Closed properly, not just mitigated, once a
    storage provider was actually decided (Supabase Storage — see
    `supabase/migrations/20260805181000_recordings_storage_bucket.sql`'s
    comment for the tradeoffs against ElevenLabs-hosted and a
    third-party bucket): `calls.recording_url` now holds a **flat object
    key** within a private `recordings` bucket — not a path, and
    critically, not a business-id-prefixed path either. That
    reclassification (`supabase/migrations/20260805184000_recording_paths_tenant_scoped.sql`)
    closes a real cross-tenant risk an earlier version of this design
    had: if the stored value had been trusted to carry its own tenant
    prefix, a corrupted or malformed value could have pointed
    `scripts/drain-recording-deletions.ts` at another business's object.
    Now the tenant prefix is never read from stored data at all — it's
    always constructed as `{business_id}/{key}` from the row's own,
    already-trusted `business_id` column, both when enqueueing and when
    deleting; a bad key can at worst cause a wrong delete within its own
    business's prefix, never another's. CHECK constraints on both
    `calls.recording_url` and `pending_recording_deletions.
    storage_object_key` reject anything containing `/` or `..` outright,
    and the drain script repeats that check itself before acting,
    independent of the database. A second CHECK
    (`supabase/migrations/20260805190000_recording_key_derived_from_call_id.sql`)
    closes a narrower but still real gap flat-and-safe alone didn't:
    nothing stopped two different calls in the same business from
    accidentally sharing one key, in which case purging or expiring
    either call would delete the recording the OTHER call's still-live
    `recording_url` pointed at. Both columns must now equal exactly
    `{call_id}.{extension}` — derived from the row's own immutable
    primary key, not free-form — which makes key collision structurally
    impossible (`call_id` is already globally unique) rather than merely
    detected after the fact by a uniqueness constraint. Both `purge_disabled_storage_for_business`
    (`supabase/migrations/20260805182000_purge_enqueues_recording_deletion.sql`,
    key-renamed by `20260805185000`) and the retention purge
    (`supabase/migrations/20260805183000_retention_purge_enqueues_recording_deletion.sql`,
    key-renamed by `20260805186000`) enqueue that key into
    `pending_recording_deletions` in the same transaction, before they
    null the column or delete the row that carried it.
    `scripts/drain-recording-deletions.ts` (`npm run purge:recordings`)
    is what actually calls Storage to delete the object — plain
    SQL/plpgsql cannot make that HTTP call, see `20260805181000`'s
    comment — and only marks a row done once Storage confirms it; a
    failed attempt stays pending and is retried the next run, with
    `delete_attempts`/`last_attempt_error` making failures visible rather
    than silent. It claims its batch atomically via
    `claim_pending_recording_deletions()`
    (`supabase/migrations/20260805188000_claim_pending_recording_deletions.sql`,
    `FOR UPDATE SKIP LOCKED` with a lease timeout) rather than a plain
    SELECT, so two concurrent runs divide the queue instead of both
    processing the same rows. Two more safeguards close the gap between
    "claimed a batch" and "finished it": the script calls
    `renew_pending_recording_deletion_claims()`
    (`supabase/migrations/20260805191000_renew_pending_recording_deletion_claims.sql`)
    periodically while working through a batch, so a live worker making
    steady progress never actually loses its lease to expiry — only a
    genuinely stalled or crashed one (which stops renewing) does; and
    every state-changing UPDATE the script makes is scoped to `claimed_by
    = <this run's own token>`, not just the row's id, so if a lease DOES
    lapse anyway and a different run reclaims the row, the original
    worker's write matches zero rows instead of silently overwriting
    whatever the new claimant already recorded. On a failed attempt (bad
    key or a Storage error), the claim is released immediately
    (`claimed_at`/`claimed_by` cleared) rather than left to expire
    naturally, so an instantly-failing row doesn't sit unretryable for
    the rest of the lease window. `20260805177000`'s dry-run
    `preview_values` (still present, unchanged) remains useful as a
    before-the-fact preview independent of this queue.

    A business can no longer be deleted while it still has an unresolved
    (`deleted_at is null`) `pending_recording_deletions` row
    (`supabase/migrations/20260805187000_block_business_deletion_with_pending_recordings.sql`)
    — closing a real gap in the original design: that table's FK to
    `businesses` is `on delete cascade`, which is correct for *resolved*
    rows (pure historical record, same reasoning as `data_purge_audit_log`)
    but would have silently discarded *unresolved* ones — the only
    reference anywhere in this system to a Storage object that still
    needed deleting — permanently orphaning it. No currently-built path
    ever deletes a business, so this trigger has no effect today; it
    exists so the first real business-deletion path can't reintroduce
    this by construction.

    **Still open**: nothing schedules `npm run purge:recordings` yet —
    this project's hosting is still TBD (see "Decisions Already Made"
    above), so there's no decided place to run it on a recurring basis;
    it must be run manually until that's chosen, the same operational
    posture already accepted for `purge_disabled_storage_for_business`
    itself. `recording_deletion_queue_health()`
    (`supabase/migrations/20260805189000_recording_deletion_queue_health.sql`)
    exposes oldest-pending-age and failure counts for whatever monitoring
    eventually polls it, mirroring `list_unpurged_disabled_storage()`'s
    role for the other purge path — but nothing polls or alerts on it
    yet, since alerting also needs a notification channel this project
    doesn't have at the application layer (see "Notifications" above).
    Also still open: `webhook_events.raw_payload`'s `full_audio` path is
    deliberately NOT enqueued into this same queue — whether it's a
    storage pointer or embedded audio bytes is still unverified against a
    real ElevenLabs payload (see the webhook-redaction bullet above), so
    treating it as a `recordings`-bucket key would be a guess this
    migration isn't willing to make.
  - **RESOLVED — a forgotten or failed purge call was previously
    invisible.** Deliberately not auto-wiring purge to the settings
    `UPDATE` (above) means a business can end up with a flag disabled and
    matching content still present, with nothing surfacing that state.
    `20260805178000_list_unpurged_disabled_storage.sql` adds
    `list_unpurged_disabled_storage()`, which loops every business and
    reuses `purge_disabled_storage_for_business`'s own dry-run path (so
    "what counts as pending" is defined in exactly one place) to return a
    fleet-wide list of every business currently sitting on unpurged,
    now-disabled content. It changes nothing about the no-auto-delete
    decision — it only makes the "forgotten" state queryable. Still open:
    nothing polls or alerts on this function's output yet; that needs
    real notification-channel infrastructure this project doesn't have at
    the application layer yet (see "Notifications" above).
- **RESOLVED — `businesses.phone_number` now has real change history, and
  `calls_called_phone_check` validates against it.**
  `business_phone_number_history`
  (`supabase/migrations/20260805140000_calls_called_phone_check.sql`, one
  row per assignment period, kept in sync automatically by
  `sync_business_phone_number_history` whenever `businesses.phone_number`
  changes) replaces "does `called_phone` match the current number" with
  "did this business own `called_phone` at `calls.start_time`," closing
  both directions of the gap previously flagged here: a historical call
  under a former number no longer fails retroactively after a
  reassignment, and a delayed webhook/reconciliation for the former number
  arriving after the reassignment now validates correctly against the
  historical assignment instead of the current one. An `EXCLUDE USING
  GIST` constraint (`phone_number WITH =`, range overlap `WITH &&`, via
  `btree_gist`) prevents the same number from being assigned to two
  businesses — or the same business twice — over an overlapping period.
  The underlying product question this was originally deferred on (can a
  business's number ever legitimately change post-provisioning?) is now
  moot for the schema's sake — it's correctly supported either way — but
  is still genuinely unconfirmed as an operational fact; nothing here
  claims Bo's number will or won't ever change, only that the schema no
  longer breaks if it does.
- **RESOLVED — `data_retention_days` is now enforced by a real,
  tenant-scoped scheduled purge.** `purge_expired_data`
  (`supabase/migrations/20260805173000_retention_enforcement.sql`),
  scheduled via `pg_cron` daily at 03:00 UTC, loops every business using
  that business's own `data_retention_days`, and deletes `calls` rows
  older than it by `start_time` (chosen over `created_at` — retention
  counts from when the call happened, not when the row was written; see
  that migration's comment) and `webhook_events` rows older than it by
  `received_at`. `leads`/`notifications` are not purged separately — their
  existing `ON DELETE CASCADE` composite FKs to `calls` remove them
  automatically, preserving referential integrity by construction, not by
  remembering to purge three tables in the right order. Every non-zero
  purge is logged to `data_purge_audit_log`. `pg_cron` was chosen over an
  external worker specifically because it needs zero new infrastructure
  this project doesn't already have — noted as the resolution to the
  previously-open "pg_cron vs. external worker" build-vs-buy question.
  **`callers` — RESOLVED differently than first planned**: rather than
  needing a last-contact timestamp Phase 7 doesn't exist yet to maintain,
  `purge_expired_data` (`supabase/migrations/20260805176000_retention_purge_orphaned_callers.sql`)
  sweeps a caller's profile once they have **zero remaining `calls` rows**
  for that business, checked immediately after that same run's `calls`
  purge — `callers` isn't foreign-keyed from `calls` (see the initial
  schema migration's comment on why), but `calls.caller_phone` still
  identifies which caller a call came from, which is enough to ask "does
  this caller have anything left on file" without ever needing to know
  *when* their most recent call was. A repeat caller's profile survives as
  long as at least one of their calls is still within the business's
  retention window; once all of them have aged out, so does the profile —
  meaning a caller's name/email/contact-time preference is not retained
  independently of their call history in this schema, which is a real,
  deliberate consequence worth stating plainly, not an accident. Also
  still open: recordings that eventually live in external storage (not
  yet represented in this schema — `recording_url` is just a text column)
  aren't reachable by a Postgres-only purge job; that needs its own
  handling once external storage is actually wired up. **RESOLVED —
  age-floor guard on the "zero remaining calls" signal.** `callers`'s own
  comment in the initial schema migration says the row is upserted "each
  time a call from that number completes," implying the call row exists
  at or before the caller upsert — but the sweep predicate itself didn't
  depend on that being true to behave correctly, only to be *observed* as
  wrong: Phase 7's webhook handler doesn't exist yet, so nothing currently
  writes `callers` or `calls` outside test/seed scripts, and this couldn't
  be exercised today. Rather than trust not-yet-written Phase 7 code to
  always upsert the caller and insert the call atomically,
  `20260805179000_retention_purge_callers_age_floor.sql` added a
  `created_at < now() - interval '1 day'` floor to the sweep. A caller
  created moments ago with zero calls now survives regardless of how
  Phase 7 ends up sequencing its writes; only a profile that's both
  call-less *and* old enough is ever swept.
  **RESOLVED further — the floor now tracks each business's own
  retention setting, not a fixed 1 day.** A fixed 1-day floor protects
  against the mid-ingestion race, but is disconnected from what a
  business actually configured: a business with `data_retention_days =
  90` has said, in effect, "keep this data 90 days," and sweeping a
  call-less caller after just 1 day contradicts that even though it
  isn't the race the floor was built for.
  `20260805180000_retention_purge_callers_tenant_floor.sql` reuses the
  same `(data_retention_days || ' days')::interval` expression already
  applied to the `calls`/`webhook_events` retention window, for this
  exact check — one tenant-scoped cutoff doing both jobs (mid-ingestion
  guard and the business's own stated retention intent) instead of two
  different, occasionally-disagreeing ones.
- **Re-enabling a disabled notification channel does not restore the
  notifications it cancelled.** The
  `businesses_invalidate_stale_pending_notifications` trigger
  (`supabase/migrations/20260805160000_invalidate_stale_pending_notifications.sql`)
  permanently cancels (`delivery_status = 'failed'`) any pending
  notification whose channel gets disabled — deliberately, not as an
  oversight. An earlier version of that migration auto-resurrected those
  rows when the channel was later re-enabled, on the assumption that
  disabling is often temporary ("pause SMS for a while"). That assumption
  had no age awareness: a channel can stay disabled for months, and
  `notifications_recipient_check` (the sibling migration one before it)
  already blocks a notification from ever being *queued* while its
  channel is off — so every cancelled row was necessarily queued
  *before* the disable, not "during a pause." Resurrecting it on
  re-enable, with no cutoff, meant silently sending arbitrarily stale
  "you have a new buyer/seller lead" information as if it had just
  happened. Removed rather than shipped with an invented threshold, since
  no requirement anywhere in this project defines what "too stale to
  resurrect" means. If restoring cancelled notifications is ever wanted,
  it needs a real decision — a confirmed staleness cutoff, an explicit
  operator-approval step, or both — not a guess baked into a trigger.
- **The spam/wrong_number misclassification safety net and the
  callback_from_bo/bo_requested_transfer evidence check
  (`src/lib/postCallExtraction.ts`'s `detectPossibleMisclassification` and
  `isCallbackReasonConsistentWithCategory`) are keyword-based, not real
  semantic analysis — a structural limitation, and further keyword tuning
  of these two checks is explicitly stopped, not merely deprioritized.**
  Both check `transcript_summary`/`caller_summary` text against a fixed
  regex of real-estate/Bo-related words, and a keyword match structurally
  cannot make either distinction these checks actually need:
  - It cannot distinguish a summary that merely *mentions* Bo ("caller
    asked whether Bo handles rentals") from one that provides real
    evidence Bo specifically requested this call — both contain "Bo," and
    only the second supports a callback_from_bo/bo_requested_transfer
    claim.
  - It cannot distinguish a real lead's atypical phrasing ("I'm looking to
    relocate for work," no "buy"/"house"/"property" mentioned — a false
    negative, safety net silent) from a vendor or wrong-number call's
    incidental real-estate vocabulary ("wrong house number" — a false
    positive, unnecessary review flag).

  Two successive rounds of "improve the keyword check" each relocated the
  same underlying problem rather than closing it, which is the evidence
  that this is a limit of the mechanism, not of any particular keyword
  list. The asymmetric cost (a missed real lead is much worse than an
  extra reviewed call) is why the lists stay deliberately broad, and the
  current keyword logic is left as-is. A real fix requires a genuinely
  different mechanism — an actual second-pass semantic/LLM-based
  verification step over the transcript content, not a better keyword
  list — and that is out of scope for now. The existing-client urgency
  rule (`expressedUrgencyIndicatesUrgent`, which requires explicit
  urgency/deadline language in the caller's own captured words) is the
  same class of fixed-keyword heuristic and inherits the same limits,
  with the same accepted tradeoff.
- **A `call_initiation_failure`'s calls row carries the processing time as
  its `start_time`, not the actual failure time.** The event's allowlisted
  payload (`src/routes/webhooks.ts`'s `buildCallInitiationFailureAllowlist`)
  is agent_id/conversation_id/failure_reason only — ElevenLabs' documented
  shape for this event carries no timestamp, so
  `processCallInitiationFailure` records `now()` as the closest available
  approximation. In the normal case the drift is seconds (failures deliver
  immediately). The edge case worth naming: a **delayed retry** of a
  failure event that lands after the business's phone number has been
  reassigned would validate — and display — the failure against the number
  assignment in effect at *processing* time, not the number that was
  actually failing when the event originally fired
  (`calls_called_phone_check` validates `called_phone` against the
  assignment history at the row's `start_time`). Low severity: the same
  idempotency key (`elevenlabs_conversation_id`) means only a first-ever
  processing that is itself delayed across a reassignment can mislabel, and
  the full original event remains in `webhook_events.raw_payload` either
  way. No code fix — the payload simply doesn't carry the metadata needed
  to do better than this.

- **A recipient correction can race an in-flight send by milliseconds —
  irreducible, accepted (audit #1, 2026-08-14 ninth pass).** The
  notification sender freezes the destination in the same atomic UPDATE
  that re-verifies claim ownership (`renew_notification_claim`,
  20260814110000) — the last possible database moment before the
  external call. A correction committed in the remaining interval
  between that statement and the provider accepting the request still
  delivers to the former recipient; the fenced sent-transition then
  detects the lost claim and the corrected row re-sends to the right
  recipient, but the first message cannot be recalled. This is the
  irreducible minimum for an external side effect that cannot join a
  database transaction: closing it would require provider-side
  cancellation or enforced idempotency, and (verified against current
  docs at implementation time) neither Twilio Messages nor SendGrid
  mail/send offers either. Bounded blast radius: the "wrong" recipient
  is the business's OWN previously-approved notification recipient as
  of milliseconds earlier — queue-time and trigger-level recipient
  validation mean an arbitrary third party can never appear here.

- **`call_initiation_failure` events are authenticated but not
  version-gated — deliberate, because the field doesn't exist.** The
  webhook route's approval gate (version_id/environment must match the
  armed approved values) applies to `post_call_transcription` only:
  ElevenLabs' documented failure-event shape carries neither field, and a
  call that failed to START may have failed before any agent version was
  ever engaged — that's precisely why the metadata is absent. These
  events are accepted on HMAC signature + recognized agent_id alone
  (audit #5, 2026-08-13 fifth pass — reported as a bypass, kept as a
  documented design decision). Blast radius is bounded by what the path
  can do: it writes an `error` placeholder calls row with NO caller PII
  and queues an operational "your line failed" alert to the business's
  own verified recipient — it cannot create leads, store caller data, or
  notify anyone else. Forging one requires the webhook signing secret.
  If ElevenLabs ever adds deployment metadata to this event, the gate
  should be extended to cover it.
- **First-delivery-wins for call/lead analysis — a deliberate current
  behavior AND an explicitly deferred product decision, not a bug.**
  `record_post_call_result` writes `calls` with `ON CONFLICT DO NOTHING`
  and one unique lead per call, so the first successfully processed
  delivery for a conversation permanently establishes the stored
  classification, qualification, and every transcript-derived field — a
  later, corrected/reconciled delivery for the same call currently cannot
  update any of that. Since the 20260812210000 migration (audit #7,
  second batch) this is strict: an ordinary duplicate returns before ANY
  caller/lead/notification statement runs — no caller-profile mutation,
  no call→caller relinking. The only path that rewrites an existing call
  is the one-way error→real upgrade. The open question for a future round —
  should later deliveries ever overwrite earlier analysis, and under what
  conditions (only if the first write was `unclear`/`incomplete`? never
  once a qualified lead has been processed/notified? only via the
  reconciliation worker)? — is a real product decision about what a
  reviewed lead's data can be trusted to mean, deliberately not decided
  or half-fixed here. See ARCHITECTURE.md's "First-delivery-wins" section
  for the fuller discussion.

- **A phone number (or email) is treated as a durable person identity
  within a business — shared and recycled numbers conflate callers.**
  `record_post_call_result` upserts `callers` on `(business_id, phone)`
  (or `(business_id, email)` for email-only callers), merging newer
  non-null profile fields into the existing row. Two family members
  calling from the same home number, an office line used by several
  people, or a recycled mobile number therefore become ONE caller record:
  the second person's name can overwrite the first's, and both people's
  calls accumulate under one history that Bo's view presents as a single
  person (audit #8, 2026-08-12 second batch — reported as a privacy
  finding, kept as a design decision). This is the same identity model
  essentially every phone-first CRM uses, it never crosses businesses
  (the key is scoped by `business_id`), and the pilot alternative —
  treating every call as a brand-new anonymous caller — would destroy
  the "existing caller called again" continuity the callback workflow
  depends on. Closing it properly means per-person identity beyond the
  phone number (explicit "who am I speaking with" disambiguation and/or
  operator-side merge/split tooling in the dashboard phase), not a
  schema tweak here.

### Accepted limitations (not config bugs — future application code or operational practice, not more validation)

These are accepted rather than treated as open issues, because closing them
requires either application code that doesn't exist yet in this repo, or an
operational practice outside code entirely — not another config-layer check:

- **Appointment scheduling and CRM insertion have no real integration behind
  them yet — enforced, not just documented.** No actual calendar client or
  CRM client exists anywhere in this codebase. Rather than merely
  validating `AI_SCHEDULES_APPOINTMENTS`/`CRM_ENABLED` for a configured
  provider name (which would let startup succeed while the feature
  silently did nothing), `config.ts` rejects both flags outright whenever
  set to `"true"`, in every `APP_MODE` — see Appointments and CRM above.
  These become real, usable integrations only once a future phase
  (Phase 6+) actually builds that client code and this rejection is
  replaced with a real one.
- **Configured data retention periods are validated, not enforced.**
  `DATA_RETENTION_DAYS` is checked for a sane whole-number range, but
  nothing in this repo actually deletes call data once that period
  elapses — there is no deletion worker or scheduled job yet. This needs to
  be built alongside the database layer (Supabase), not as a config check.
- **Operating hours aren't consumed by any call-handling logic yet.**
  `operatingHours` is validated (format, direction, day-ownership), but
  nothing in this codebase currently reads it to gate a real
  call-answering decision, since that call-handling logic doesn't exist
  yet.
- **A confirmed Cal.com booking on a call misclassified as spam or
  wrong-number is silently dropped (review pass 12, finding 4 — accepted
  2026-09-06).** `booked_consultation_at` rides the lead insert, and
  `src/lib/postCallProcessing.ts` builds a lead only for non-spam/
  non-wrong-number categories — so if the classifier ever mislabels a
  call that genuinely completed a booking, the appointment exists in
  Cal.com but in no lead, no owner SMS, and no dashboard row. Accepted
  because the booking offer is gated deep inside a completed
  buyer/seller flow (a spam-classified call reaching a confirmed booking
  requires an extreme misclassification), and the flagged-for-review
  path already surfaces misclassified calls with recovered contact info
  for human review. Revisit if a real client's call volume ever shows a
  flagged call with a booking attached.
- **Format validation is not semantic validation.** Calendar/CRM provider
  names (`CALENDAR_SYSTEM`, `CRM_PROVIDER`) and the business-hours FAQ text
  are validated for presence and, where applicable, an exact required
  substring — not for whether the value is actually correct in the real
  world (a real, spelled-correctly provider name; wording that reads
  naturally around the required hours string). Config-layer validation can
  catch blanks, malformed shapes, and drift; it cannot verify real-world
  correctness.
- **Environment-variable-based approval detects configuration drift, not
  who approved it.** The approval flags and fingerprints
  (`BO_READINESS_SIGNOFF`, `READINESS_APPROVED_FINGERPRINT`,
  `FAQ_FINGERPRINT_APPROVED_BY_BO`, `RECORDING_LEGAL_REVIEW_CONFIRMED`, and
  the rest) prove a specific configuration snapshot hasn't silently changed
  since some fingerprint was recorded — they are not cryptographic proof
  that Bo or legal counsel personally reviewed and approved that exact
  value. Anyone with access to set environment variables can flip these
  flags and compute/paste a matching fingerprint themselves. Mitigate this
  operationally, by restricting who has deployment/environment access —
  not by adding more code, since no config-layer check can verify human
  intent.
- **Notification destinations are validated for format only.**
  `NOTIFICATION_RECIPIENT_PHONE` and `NOTIFICATION_RECIPIENT_EMAIL` are
  checked for correct E.164/email shape, not that the number or address is
  the *correct* one, or that it's actually reachable. Before going live,
  manually confirm the real notification recipients are correct and
  reachable — that's a one-time manual check, not something to encode in
  validation. **The same limitation applies to phone number columns in the
  Supabase schema** (`calls.caller_phone`/`called_phone`, `callers.phone`,
  `notifications.recipient` — see
  `supabase/migrations/20260805000000_initial_schema.sql`): stored as free
  text, not normalized or format-validated at the database level. Not a
  new gap, the same one, just extended to a second layer that stores
  phone numbers.
- **The Supabase connectivity check verifies table existence and
  reachability, not full schema/constraint correctness.**
  `verifySupabaseConnectivity()` (`src/lib/supabase.ts`) confirms each of
  the six expected tables can actually be queried, but doesn't verify
  every column, type, or CHECK constraint in
  `supabase/migrations/20260805000000_initial_schema.sql` and
  `supabase/migrations/20260805100000_multi_tenant_foundation.sql`
  actually matches what's deployed — a table that exists but is missing a
  column, or has a constraint that's drifted from the migration, would
  still pass this check. A reasonable bar for a pilot: closing this fully
  would mean building real schema-introspection logic, not extending a
  lightweight connectivity probe.
- **The Supabase connectivity check verifies read access, not write
  access.** The same reason it's cheap (`select(business_id).limit(1)`,
  not a write) is why it can't confirm the
  service_role key can actually `INSERT`/`UPDATE` — verifying write access
  cheaply, without performing a real write with real side effects, isn't
  possible. This will be exercised for real once Phase 7 builds the atomic
  webhook-processing function the migration's "Phase 7 note" already flags
  as required — that function needs write access to succeed at all, so a
  write-permission problem surfaces there, not silently at startup or
  every `/health` check.
- **The notification sender and reconciliation workers exist but are
  gated on decisions/credentials that do not exist yet — built, honest
  about it, and inert until unblocked.** Three distinct gates:
  (1) `scripts/send-notifications.ts` (the transactional-outbox sender,
  20260808180000): the provider decision is now MADE (Twilio for SMS,
  Twilio SendGrid for email — one account, two products) and real
  adapters exist in `src/lib/notificationProviders.ts`, but no
  credentials exist in the environment yet
  (TWILIO_ACCOUNT_SID/AUTH_TOKEN/PHONE_NUMBER,
  SENDGRID_API_KEY/FROM_EMAIL — see .env.example) and both provider
  selectors default to "none", so every queued notification stays
  `pending` — composed, frozen, and ready. Note, verified against
  current official docs at implementation time: NEITHER product offers a
  native idempotency key on sends, so delivery is deliberately
  at-least-once — a crash between provider-accept and the sent
  transition can produce a rare duplicate on retry (see the module
  header for why a duplicate beats a silently lost lead). **Separate,
  phase-scale deferral: provider ACCEPTANCE is not confirmed DELIVERY.**
  A "sent" row means Twilio/SendGrid accepted the request (2xx), not
  that the SMS/email reached the recipient — carrier filtering, bounces,
  and spam folders all happen after acceptance. Closing this needs a
  real Twilio/SendGrid delivery-status webhook receiver (same
  authenticated-inbound shape as the ElevenLabs webhook route) — a
  future phase, not a quick fix. The cheap half is done now: the
  provider's returned message id (Twilio Message SID / SendGrid
  X-Message-Id) is stored on the notification row
  (`provider_message_id`, 20260808190000), so the future receiver — and
  manual reconciliation against provider logs in the meantime — has a
  correlation hook. (2) `scripts/reconcile-conversations.ts` (the
  dropped-webhook backstop ARCHITECTURE.md requires) needs
  `ELEVENLABS_API_KEY`, which does not exist in this environment — only
  the webhook secret does. It enforces the same agent
  version/environment approval gate as the webhook route, fail closed:
  a conversation is recovered only when the fetched details carry
  `version_id`/`environment` matching the business's approved values —
  and since whether the conversations API actually returns those fields
  has never been confirmed against a real response, a response missing
  them is skipped (counted as `skippedUnapproved`, warned loudly), not
  recovered. If real responses omit the fields, the backstop is inert
  until that's resolved — visible, not silent. (3) Neither worker is
  scheduled anywhere — running
  them on an interval is part of the open hosting decision, same as
  `scripts/drain-recording-deletions.ts`.
- **Two phone-number-history edge cases fail loudly by design and are
  accepted as-is — closed decisions, not open issues.**
  `sync_business_phone_number_history` (`supabase/migrations/
  20260808170000_phone_history_same_transaction_fix.sql`) rejects, with a
  specific exception, (1) a renumber attempted by a long-running
  transaction after a newer transaction concurrently committed an
  assignment for the same business (no timestamp exists at which the
  older transaction could coherently close the newer assignment), and
  (2) a renumber of an assignment that was provisioned inside a
  subtransaction/savepoint of the same transaction (the subxact xid
  defeats the trigger's transaction-identity check, so it lands in the
  same conflict branch). Both are abort-with-a-clear-error, never silent
  history corruption; both require unusual transaction shapes no code
  path in this project produces (production webhook processing never
  writes to `businesses` at all); and both are named as sequentially
  untestable in `supabase/tests/README.md`. No further hardening rounds
  are planned on this mechanism — the design is settled for the problem
  it exists to solve (tenant safety across number reassignment plus
  delayed webhook delivery). **The single outstanding obligation is
  execution, not design**: `supabase/tests/phone_number_history.sql` has
  never run against a real database, and this feature carries more
  transactional subtlety (xid identity, GiST exclusion, trigger
  interactions) than anything else in this project — running that file
  is a required first task the next time live Supabase access exists
  (same category of session as the `verify:rls` run).

---

## How this maps to code

All of the above values that affect runtime behavior are read through
[config.ts](src/config/config.ts), which loads them from environment
variables with these placeholder defaults as fallbacks. [.env.example](.env.example)
lists every one of those environment variables — cross-checked directly
against every `process.env` access in `config.ts` — with a comment
explaining its purpose, valid values, and (for `READINESS_FINGERPRINT_HMAC_KEY`)
how to generate it. Application code must import from
that config object — never hardcode any of these values directly in
route handlers, prompts, or business logic.
