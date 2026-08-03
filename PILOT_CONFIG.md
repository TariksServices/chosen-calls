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
  independent of `operatingHours`/`transferHours` below — call answering is
  never derived from office hours or transfer hours.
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
- **AI operating hours:** Mon–Fri, 09:00–18:00. **Reference/labeling hours
  only — these do not control whether the AI answers calls** (see
  `ANSWER_MODE` above); today the only thing hours actually gate is
  transfer eligibility, below. Days are validated against the fixed set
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
- **Transfer-eligible hours:** Mon–Fri, 09:00–18:00 (same as operating
  hours for pilot), validated the same way (including the same strict
  overnight-direction rule and day-ownership rule, via
  `transferHours.dayOwnershipRule`), with its own
  `TRANSFER_HOURS_OVERNIGHT` flag. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Time zone:** `America/New_York` (IANA time zone identifier), shared by
  both operating hours and transfer-eligible hours above. Validated at
  startup — an invalid IANA zone name fails startup rather than silently
  defaulting. ⚠️ PLACEHOLDER — CONFIRM WITH BO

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
- **Caller-type vocabulary is retained, repurposed:** the fixed set of 5
  scenario labels (`qualified_buyer`, `qualified_seller`,
  `existing_client_urgent`, `callback_from_bo`, `bo_requested_transfer`)
  still exists in `config.ts` and is still enforced as an exact 5-value
  set — but it now labels **why a callback notification is being sent**,
  not a live-transfer trigger. See "Known limitations" below for the
  `config.ts` settings this reversal makes obsolete, not yet cleaned up.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO (the reversal itself, and the wording
  the AI uses to tell a caller a callback is coming)
- **`TRANSFER_PHONE_NUMBER` / `BACKUP_TRANSFER_PHONE_NUMBER` /
  `TRANSFER_HOURS_*` / `TRANSFER_CONFIDENCE_THRESHOLD`:** still present
  and validated in `config.ts`, but **no longer used by anything** under
  this policy — there is no live-transfer target left to redirect a call
  to. Not removed this round; see "Known limitations" below.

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
  working with an agent, preapproval status, general area/price range,
  reason for calling. Validated against a fixed 9-value allowlist shared
  with the optional questions below (`name`, `phone_number`,
  `already_working_with_agent`, `preapproval_status`,
  `area_or_price_range`, `reason_for_calling`, `timeline`,
  `financing_type`, `specific_property_interest`) — unknown values,
  duplicates, blank entries, and an empty list all fail startup, so an env
  override can't silently reduce this to nothing. **On top of that
  allowlist check, the resulting list is required to contain every field
  the qualification rule below structurally depends on** — `name`,
  `phone_number`, `already_working_with_agent`, `area_or_price_range`,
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

- **Exact approved answer wording:** Not yet written/approved by Bo.
  `config.ts`'s `approvedAnswers` structure holds one explicit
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
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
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
  `"Mon, Tue, Wed, Thu, Fri 09:00–18:00 America/New_York"`) verbatim.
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
- `TRANSFER_PHONE_NUMBER` is missing or still the fake placeholder
  (`+15555550100`).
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
whether the AI identifies as automated, `answerMode`, time zone,
operating/transfer hours (including overnight and day-ownership), transfer
categories and transfer/backup numbers, notification
channels/categories/recipients, buyer and seller required questions and
qualification rules, appointment scheduling, calendar system, CRM
activation, and automatic lead insertion, the recording/retention policy
fingerprint (see Data section above), and the FAQ fingerprint itself. The
recording and FAQ fingerprints are nested inside this one rather than
re-listing their underlying fields — the same "fingerprint of a
fingerprint" pattern used throughout.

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

## Known limitations (deferred, not fixed)

These are known gaps in the current validation, documented honestly rather
than silently assumed to be handled:

- **Several transfer-related `config.ts` settings are now vestigial,
  following the no-live-transfer policy reversal above.** `TRANSFER_PHONE_NUMBER`,
  `BACKUP_TRANSFER_PHONE_NUMBER`, `TRANSFER_HOURS_*`/`TRANSFER_DAYS`, and
  `TRANSFER_CONFIDENCE_THRESHOLD` are all still validated and folded into
  the readiness fingerprint, but none of them are read by anything at
  runtime under the current design — there is no live-transfer target or
  decision left for them to govern. **`TRANSFER_PHONE_NUMBER` and
  `TRANSFER_CONFIDENCE_THRESHOLD` are no longer required to be a real,
  non-placeholder value for staging/production** — that requirement has
  been removed from the readiness gate, since there is no transfer
  decision left to gate. `TRANSFER_HOURS_*`/`TRANSFER_DAYS` are unchanged
  and still validated the same way as before, even though "transfer-eligible
  hours" no longer governs anything.
  `ALLOWED_TRANSFER_CATEGORIES`/`TRANSFER_CATEGORIES` is still enforced and
  still useful, but now labels callback-notification wording, not a
  transfer trigger — its name and surrounding comments in `config.ts` don't
  reflect that yet. **`failed_transfer` has been removed from
  `ALLOWED_URGENT_CATEGORIES`** (see "What counts as urgent" above) — that
  part of this gap is resolved, not still open. See `ARCHITECTURE.md`'s
  "Consequences for `config.ts`" section for the remaining items; these
  still need a deliberate cleanup/renaming decision in a future round.
- **Business-hours FAQ check verifies substring presence, not full
  consistency.** The `business_hours` FAQ answer is only required to
  contain the canonical hours string (`config.faq.businessHoursSummary`)
  verbatim somewhere in its text — the rest of the answer isn't parsed or
  checked. Stray or contradictory hour-like text elsewhere in the same
  answer (e.g. a leftover mention of old hours) would not be caught as long
  as the canonical string is also present somewhere.
- **Calendar and CRM identifiers are informational-only free text.**
  `CALENDAR_SYSTEM` and `CRM_PROVIDER` are read and exposed so a value can
  be pre-configured ahead of Phase 6, but — since
  `AI_SCHEDULES_APPOINTMENTS`/`CRM_ENABLED` are currently rejected outright
  (see Appointments and CRM above) — neither value is required, consumed,
  or validated against a real, known list of supported providers/systems. A
  typo'd or nonexistent provider name (e.g. `CALENDAR_SYSTEM=Gooogle
  Calendar`) passes startup validation without effect.
- **No containment check between transfer hours and operating/answerable
  hours.** Nothing currently enforces that `TRANSFER_HOURS_*` falls within
  `OPERATING_HOURS_*` (or vice versa) — the two are validated independently
  of each other. This is moot today, since `ANSWER_MODE` only accepts
  `"always"` (the AI answers regardless of hours either way), but will need
  real enforcement once `business_hours_only` is actually implemented and
  calls stop being answered outside `operatingHours`.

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
- **Operating/transfer hours aren't consumed by any call-handling logic
  yet.** `operatingHours` and `transferHours` are validated (format,
  direction, day-ownership, and — see above — independently of each
  other), but nothing in this codebase currently reads them to gate a real
  call-answering or transfer-eligibility decision, since that call-handling
  logic doesn't exist yet. (The containment gap noted above only starts to
  matter once that logic is built.)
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
- **Transfer and notification destinations are validated for format only.**
  `TRANSFER_PHONE_NUMBER`, `NOTIFICATION_RECIPIENT_PHONE`, and
  `NOTIFICATION_RECIPIENT_EMAIL` are checked for correct E.164/email shape,
  not that the number or address is the *correct* one, or that it's
  actually reachable. Before going live, manually confirm the real transfer
  number and notification recipients are correct and reachable — that's a
  one-time manual check, not something to encode in validation.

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
