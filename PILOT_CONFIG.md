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

- **Caller types that transfer immediately:** qualified buyer ready to
  speak with an agent, seller requesting a listing consultation, existing
  client with an urgent transaction issue, caller returning a
  time-sensitive call from Bo, caller Bo has specifically asked to be
  transferred. This is a fixed set of **exactly** these 5 scenarios,
  enforced in `config.ts` as a required exact-match set (`qualified_buyer`,
  `qualified_seller`, `existing_client_urgent`, `callback_from_bo`,
  `bo_requested_transfer`) — an environment override must contain all 5,
  no more and no fewer: missing categories, extra categories, duplicates,
  and blank entries all fail startup. An env var can no longer silently
  narrow the set (e.g. dropping `existing_client_urgent`) — that now
  throws instead of quietly taking effect.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Transfer number:** Not yet supplied. Intended to be Bo's own test cell
  number during the pilot. **No real number is hardcoded anywhere** — set
  via the `TRANSFER_PHONE_NUMBER` environment variable. The fallback in
  `config.ts` is an obviously-fake placeholder (`+15555550100`, a reserved
  fictional number), never a real one. Validated strictly as E.164
  (`+` followed by 2–15 digits, e.g. `+15555550100`) — leading/trailing
  whitespace or any other format fails startup. **Validation errors never
  print the full number** — only the env var name, the failure reason, and
  (where useful) the last 2 characters. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **When Bo is unavailable:** Return to the caller when technically
  possible, apologize briefly, confirm the caller's info, ask for the best
  callback time, save the failed transfer attempt, and send Bo a
  high-priority notification. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Backup transfer recipient:** None configured for pilot — Bo is the
  only transfer target. Left blank by default (blank = "not configured"
  and skips format validation); if a `BACKUP_TRANSFER_PHONE_NUMBER` is
  ever set, it must also be valid E.164 or startup fails.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO

## Notifications

- **Channels:** SMS and email, both. Restricted to a fixed set of exactly
  `sms` and `email` — an unsupported channel name, a duplicate, or an empty
  channel list all fail startup. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Which calls notify:** All qualified calls (buyer, seller, existing
  client, vendor-for-Bo). Spam and wrong-number calls do **not** generate a
  notification by default. `NOTIFY_ON_CATEGORIES` is validated against a
  fixed 7-value allowlist matching CLAUDE.md's caller classification
  (`buyer`, `seller`, `existing_client`, `vendor`, `wrong_number`, `spam`,
  `unclear`) — unknown values, duplicates, blank entries, and an empty list
  all fail startup rather than being silently dropped. ⚠️ PLACEHOLDER — CONFIRM WITH BO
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
  issue, a failed transfer attempt, or a caller returning a time-sensitive
  callback from Bo. `URGENT_CATEGORIES` is validated against a fixed
  allowlist matching exactly these 3 values — unknown values, duplicates,
  blank entries, and an empty list all fail startup.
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

- **AI schedules appointments:** No — out of scope for pilot. AI offers to
  take a message / request a consultation instead. Enforced: setting
  `AI_SCHEDULES_APPOINTMENTS="true"` while `CALENDAR_SYSTEM` is blank fails
  startup unconditionally (every `APP_MODE`) — there's no calendar for the
  AI to schedule into. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Calendar system:** None configured for pilot. Required (non-blank) if
  `AI_SCHEDULES_APPOINTMENTS="true"` — see above.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **CRM in use:** Unknown / none configured for pilot — leads are stored in
  Supabase only. Enforced: setting `CRM_ENABLED="true"` while `CRM_PROVIDER`
  is blank fails startup unconditionally (every `APP_MODE`) — there's no
  destination configured to send CRM data to. ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **CRM provider/destination:** None configured for pilot. Required
  (non-blank) if `CRM_ENABLED="true"` — see above. Validated as non-blank
  text only, not checked against a real, known provider list (see "Known
  limitations" below). ⚠️ PLACEHOLDER — CONFIRM WITH BO
- **Leads auto-enter CRM:** No CRM integration in pilot scope. Enforced:
  setting `LEADS_AUTO_ENTER_CRM="true"` while `CRM_ENABLED="false"` fails
  startup unconditionally — leads can't auto-enter a CRM that isn't enabled,
  which (per above) itself requires a configured `CRM_PROVIDER`.
  ⚠️ PLACEHOLDER — CONFIRM WITH BO

All five of these settings are folded into the readiness fingerprint below
— changing any one invalidates a previously-approved signoff.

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

There is exactly **one** mechanism that decides the operating mode:
`APP_MODE`, which must be set explicitly to one of `development`, `test`,
`staging`, or `production`. There is no `NODE_ENV` or `PRODUCTION_MODE`
fallback logic anywhere in `config.ts` — that dual mechanism from an
earlier round has been fully removed, not just deprecated in place.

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

- **Business-hours FAQ check verifies substring presence, not full
  consistency.** The `business_hours` FAQ answer is only required to
  contain the canonical hours string (`config.faq.businessHoursSummary`)
  verbatim somewhere in its text — the rest of the answer isn't parsed or
  checked. Stray or contradictory hour-like text elsewhere in the same
  answer (e.g. a leftover mention of old hours) would not be caught as long
  as the canonical string is also present somewhere.
- **Calendar and CRM identifiers are validated as non-blank text only.**
  `CALENDAR_SYSTEM` and `CRM_PROVIDER` are only checked for being non-blank
  when required (see Appointments and CRM above) — neither is validated
  against a real, known list of supported providers/systems. A typo'd or
  nonexistent provider name (e.g. `CALENDAR_SYSTEM=Gooogle Calendar`) passes
  startup validation.
- **No containment check between transfer hours and operating/answerable
  hours.** Nothing currently enforces that `TRANSFER_HOURS_*` falls within
  `OPERATING_HOURS_*` (or vice versa) — the two are validated independently
  of each other. This is moot today, since `ANSWER_MODE` only accepts
  `"always"` (the AI answers regardless of hours either way), but will need
  real enforcement once `business_hours_only` is actually implemented and
  calls stop being answered outside `operatingHours`.

---

## How this maps to code

All of the above values that affect runtime behavior are read through
[config.ts](config.ts), which loads them from environment variables with
these placeholder defaults as fallbacks. [.env.example](.env.example)
lists every one of those environment variables — cross-checked directly
against every `process.env` access in `config.ts` — with a comment
explaining its purpose, valid values, and (for `READINESS_FINGERPRINT_HMAC_KEY`)
how to generate it. Application code must import from
that config object — never hardcode any of these values directly in
route handlers, prompts, or business logic.
