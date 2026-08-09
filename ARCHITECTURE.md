# ElevenLabs Integration Architecture

Research-only document, written before any ElevenLabs integration code
exists. Findings below come from ElevenLabs' current documentation
(fetched directly across every revision — see sources under each section
and the full list at the bottom), not training data, since API details on
this platform change frequently. Where the documentation was genuinely
silent or ambiguous, that is stated explicitly rather than filled in with a
guess.

**No integration code has been written.** This is analysis plus a proposed
architecture, ending with a request for confirmation before implementation
starts — as asked.

**This revision is a full rewrite, not another patch.** Prior revisions
built an increasingly elaborate backend-controlled live-transfer design,
then an audit surfaced a foundational flaw in it (below). Rather than patch
around that flaw again, the decision was made to drop live in-call
transfers from the pilot entirely. That decision changes enough of this
document's substance — no `request_transfer`, no mid-call tool calls at
all, a different phone-integration recommendation — that patching the old
structure risked leaving stale fragments behind (exactly the kind of
self-contradiction an earlier audit caught). This version is written clean
against the new decision.

---

## Bottom line

**Two direct questions, answered plainly:**

- **Does this design eliminate the `request_transfer` tool entirely? Yes.**
  There is no live transfer of any kind in this design. The agent never
  invokes a tool that redirects a call, and our backend never calls
  Twilio's API to redirect one. Every caller, regardless of classification,
  gets the same call-ending action: take their information, tell them a
  callback is coming, end the call normally.
- **Does this close the mid-call-authentication finding completely, not
  just reduce its severity? Yes, for what that finding actually covers.**
  The finding was that ElevenLabs does not document any signed-request
  scheme for mid-call webhook/server tool calls — only a static header. This
  design has **zero mid-call webhook/server tool calls** — no
  `record_answer`, no `lookup_caller`, no `request_transfer`, nothing. The
  agent just has a natural conversation; all structured data comes from the
  post-call transcript afterward. An authentication gap in a channel that no
  longer exists isn't a smaller risk — it's not a risk at all. **One
  related but distinct thing is NOT closed by this**, worth being precise
  about: the Twilio **personalization** webhook (used for per-call recording
  verification, §5) is a different mechanism with its own separate,
  still-unconfirmed authentication story. It was never part of the
  mid-call-tool-call finding, and dropping mid-call tools doesn't resolve
  it — it's just a much lower-stakes gap now, since it can only shape
  conversation config, not authorize a side effect.

**What this design actually is:** every call gets answered, the agent has
a normal conversation guided by its prompt (collecting name, callback
number, reason for calling, and the same qualification questions
`config.ts` already defines), then ends the call. ElevenLabs' own
**Data Collection** and **Success Evaluation** features — an LLM-driven
extraction step ElevenLabs runs against the finalized transcript, delivered
inside the same HMAC-signed post-call webhook already documented in this
file — produce the structured fields our backend needs: which of the 7
caller categories this was, which (if any) of the 5 callback-reason labels
applies, and the answers to each qualification question. Our backend
validates all of that against `config.ts`'s existing fixed allowlists
(never trusting free text blindly — same posture as everywhere else in this
codebase), decides urgency, and queues a notification to Bo through the
transactional outbox already designed. Phone provisioning is Twilio's
**native integration** — the simpler, ElevenLabs-automatic path — not the
Register Call alternative evaluated and rejected below.

**What's newly discovered this revision, not previously known:** ElevenLabs'
Data Collection and Success Evaluation features — now central to this whole
design — are **dashboard-configured only**; nothing in their documentation
describes them as covered by the CLI's JSON export (§1). That's a real gap
against this document's "everything version-controlled in our repo" goal,
flagged honestly below, not glossed over.

**What this revision originally left for a future decision, since fully
resolved in later rounds:** several `config.ts` settings that existed to
support live transfer no longer had a runtime purpose under this design.
All of them — `failed_transfer` (removed from `ALLOWED_URGENT_CATEGORIES`),
`TRANSFER_CONFIDENCE_THRESHOLD`, `TRANSFER_PHONE_NUMBER`,
`BACKUP_TRANSFER_PHONE_NUMBER`, `TRANSFER_HOURS_*`/`TRANSFER_DAYS`, and
`TRANSFER_CATEGORIES`/`ALLOWED_TRANSFER_CATEGORIES` — have since been
removed entirely from `config.ts`, `.env.example`, and the readiness
fingerprint, along with the helper functions that only existed to
validate them. See "Consequences for `config.ts`" below for the full
history.

---

## 1. Agent creation/configuration — dashboard vs. API vs. version control

Unchanged from prior research, with one new gap found this revision.

Agents can be created/managed through four surfaces: the dashboard, the
plain REST API, the **ElevenLabs CLI**, or a hosted MCP server (for
conversational management — not relevant here, see `MCP_DECISION.md`).

**The CLI is the tool for keeping agent config in version control.** It
stores a full agent configuration as JSON files in the repo —
`agents.json`, `tools.json`, and individual files under `agent_configs/`,
`tool_configs/`, `test_configs/` — covering system prompt, LLM settings,
voice configuration, ASR settings, conversation parameters, tool
definitions, and widget/platform settings. `elevenlabs agents push`/`pull`
give a genuine two-way sync with the dashboard.

**New gap found this revision, directly relevant now that Data Collection
and Success Evaluation are central to the design (§4, §5a):** every source
consulted describes configuring these two features through the dashboard's
**Analysis tab** (Data collection section: "Add item," each with an
identifier, a data type, and a free-text extraction description; Success
Evaluation: up to 30 criteria, each a custom prompt). **Nothing in the
documentation states these are included in the CLI's JSON export.** If
that holds up under a live check, the fields this architecture now depends
on most heavily — `caller_category`, the callback-reason label, and every
qualification answer — would live in the one place this document otherwise
argues against: configured by hand in a dashboard, not versioned in this
repo. Worth confirming directly against a real account before
implementation; flagged here as a real, not hypothetical, gap.

**Also unchanged:** ElevenLabs' own built-in agent versioning (dashboard
Settings → enable versioning) is a separate mechanism from our git history
— useful for draft/live staging inside ElevenLabs itself, not a substitute
for the CLI-in-our-repo pattern above.

**Researched this round: can Data Collection / Success Evaluation config be
exported and hashed into the readiness fingerprint, so a dashboard-side
change to classifier logic or FAQ content invalidates Bo's approval, the
same way every other safety-critical setting already works?** The proposal
was to answer this cleanly yes/no and act on it. The actual research
result is genuinely mixed, not a clean answer either way — worth stating
precisely rather than rounding to whichever side is more convenient:

- The plain `GET /v1/convai/agents/:agent_id` schema, read directly, shows
  no dedicated fields for data-collection items or evaluation criteria —
  only the system prompt and the conversation/ASR/TTS/tool configuration
  already documented above.
- **But** ElevenLabs' own changelog describes a specific, real mechanism:
  agent `platform_settings` gaining an optional `analysis_items` field
  ("attach evaluation and data-collection items by reference"), plus a
  `data_collection_scopes` setting — with an explicit distinction between
  a "null" value (agent still uses legacy inline fields) and an "empty"
  value (migrated agent, no items attached). This directly implies these
  definitions **do** live somewhere reachable via the API — either inline
  in `platform_settings` on the same agent object, or behind a reference
  that would need a further lookup — but no dedicated endpoint for
  resolving that reference (e.g. "get data collection item by ID") was
  found in the time available to research this.
- This is the same shape of problem this document hit before with
  `platform_settings.privacy` (initially missed, later confirmed present,
  in a different revision) — an OpenAPI schema too large to fetch in full,
  where "not found in what I could read" is not the same as "confirmed
  absent."

**Decision: do not build the fingerprint mechanism on an unconfirmed field
path.** Per this document's standing rule — don't design as if an
unconfirmed answer is a confirmed one — the honest position is to treat
this as **not yet resolved**, not as a green light. **Documented here as an
accepted operational gap, per instruction, rather than an unverified
"yes":** until `platform_settings.analysis_items` (or wherever these
definitions actually live) is confirmed against a real account, changes to
Data Collection rules, Success Evaluation criteria, or the system prompt
made directly in the ElevenLabs dashboard **will not be caught by the
readiness fingerprint**, and must be caught by manual review instead —
the same posture §5b already takes for recording settings, extended here
to classifier/extraction configuration. The one concrete, specific next
research step (not a vague "investigate further"): confirm whether
`GET /v1/convai/agents/:agent_id`'s `platform_settings.analysis_items`
resolves to full definitions or only IDs, against a real agent, before
deciding whether this closes cleanly or needs a second endpoint.

Sources: [ElevenLabs CLI](https://elevenlabs.io/docs/eleven-agents/operate/cli), [Agent versioning](https://elevenlabs.io/docs/eleven-agents/operate/versioning), [Quickstart](https://elevenlabs.io/docs/eleven-agents/quickstart), [Get agent (API reference)](https://elevenlabs.io/docs/api-reference/agents/get)

---

## 2. Phone number provisioning — Twilio native integration

**No ElevenLabs-native phone number exists — reconfirmed directly, not
assumed.** ElevenLabs does not sell or provision telephony numbers itself,
under any name. Every path requires an external telephony provider —
Twilio, SIP trunking, or one of 200+ other carriers — and ElevenLabs'
role is to attach to a number you already own there. This was re-checked
fresh this revision (not just carried over from earlier research) because
it was directly asked about, and the answer is unchanged.

**Two Twilio integration modes exist; this revision recommends native
integration, reversing the prior revision's Register Call proposal.**

**Native integration**: you buy the number in Twilio, add it to ElevenLabs
via the dashboard (Account SID + Auth Token), and ElevenLabs automatically
configures Twilio's voice webhook to point *at ElevenLabs directly* — "no
manual TwiML setup required... in contrast to alternative approaches where
you would manually configure your Twilio number to point to a webhook URL
of your own server" (that contrast is Register Call, by name, in
ElevenLabs' own materials). Confirmed this revision: because Twilio never
sends a webhook to our backend under this mode, **there is no
`X-Twilio-Signature` verification burden on us at all** — that entire
concern (an earlier audit finding) doesn't apply here.

**Register Call** (evaluated last revision, rejected this revision): our
own backend fronts Twilio's inbound webhook directly, in exchange for true
pre-connection call rejection on a recording-policy mismatch. That
trade-off was worth it when this architecture had a real live-transfer
mechanism riding on it. **It no longer is.** With live transfers dropped,
Register Call's only unique benefit (true connection refusal instead of a
conversation-content abort, §5) has to be weighed against real added cost
— our own inbound Twilio webhook, our own TwiML generation, mandatory
`X-Twilio-Signature` verification, and losing the ElevenLabs phone-numbers
dashboard's visibility into this number — for a pilot whose overall risk
surface just shrank substantially. **Recommendation: native integration.**
This is a real trade-off, not a limitation, and reverses last revision's
recommendation now that the calculus changed — stated for your awareness,
not re-litigated, since native integration is what you've already decided.

**One thing surfaced by this research, worth knowing, not a blocker:**
native integration means handing ElevenLabs your actual Twilio Account SID
+ Auth Token, stored on their side. Register Call would have kept those
credentials solely in our own backend. Not a problem, just a real
credential-sharing trade-off implied by the choice already made.

Sources: [Twilio native integration](https://elevenlabs.io/docs/eleven-agents/phone-numbers/twilio-integration/native-integration), [Connect Twilio to ElevenLabs](https://elevenlabs.io/agents/integrations/twilio), [SIP trunking](https://elevenlabs.io/docs/eleven-agents/phone-numbers/sip-trunking), [Register Twilio calls](https://elevenlabs.io/docs/eleven-agents/phone-numbers/twilio-integration/register-call)

---

## 3. No mid-call tool calls — eliminated from this design, and why

**Prior revisions designed three mid-call webhook tools:** `record_answer`
(incrementally persisting qualification answers), `lookup_caller`
(existing-client match), and `request_transfer` (the live-transfer
request). **All three are removed from this design.** Not narrowed, not
reworked — removed.

**Why:** every mid-call webhook/server tool call shares one channel, and
that channel has a confirmed, unresolved authentication gap. Across five
research passes over two revisions, no documented mechanism was found for
ElevenLabs to cryptographically sign a mid-call tool-call request — only a
static custom header we choose ourselves, with no replay protection.
Combining that header with IP allowlisting (ElevenLabs' static egress IPs
do cover this path) narrows the risk but doesn't meet "strong,
non-replayable authentication." That was tolerable back when the
categories relying on it were narrowed to two out of five (a prior
revision's mitigation); it's a better resolution to **not depend on the
channel at all**, now that dropping live transfers removes the reason any
mid-call tool call needed to exist in the first place.

**What replaces it:** nothing needs to happen mid-call except the
conversation itself. The agent's job during the call is unchanged from any
normal voice agent — ask the qualification questions in `config.ts`
(buyer/seller required and optional questions), get a callback number,
explain a callback is coming, end the call. None of that requires a tool
call; it's ordinary conversation, guided by the system prompt, exactly the
same way FAQ answers were already designed to be referenced by the prompt
rather than fetched via a live tool call. Structured extraction happens
**after** the call ends, from the finalized transcript (§4, §5a) — a
channel that already has confirmed, solid HMAC signing (§5a), unlike this
one.

**What this means for the earlier §3 webhook-tools research:** it's kept
below in outline for the historical record and because it's still
technically accurate documentation of how ElevenLabs' webhook tools work
in general — just no longer something this architecture uses or depends
on. If a future phase reintroduces any mid-call tool (e.g. a live FAQ
lookup against content too large to embed in the prompt), this section's
findings would need to be re-consulted, and the same authentication gap
would need to be resolved before that tool could touch anything with a
real side effect.

*(Historical: mid-call webhook tools accept GET/POST/PUT/PATCH, JSON or
URL-encoded bodies, and the request to our webhook would include at
minimum `tool_call_id`, `tool_name`, `parameters`, `conversation_id` — no
Twilio Call SID, confirmed in an earlier revision. None of this is wired
up in the current design.)*

Sources: [Webhook tools](https://elevenlabs.io/docs/eleven-agents/customization/tools/webhook-tools), [Server tools](https://elevenlabs.io/docs/agents-platform/customization/tools/server-tools), [IP allowlisting](https://elevenlabs.io/docs/eleven-api/resources/ip-allowlisting), [Webhook Verification reference (hookdeck)](https://github.com/hookdeck/webhook-skills/blob/main/skills/elevenlabs-webhooks/references/verification.md)

---

## 4. Caller outcome and Bo notification — the same fallback for all five categories

**Every call ends the same way, regardless of classification.** No caller
type gets a live transfer. The agent collects the caller's information,
tells them a callback is coming, and ends the call normally. What differs
between categories is only **which urgency level and wording** the
resulting notification to Bo gets — decided entirely from the post-call
webhook, never mid-call.

**Where classification comes from.** ElevenLabs' **Data Collection**
feature lets an agent define structured fields (identifier, data type —
String / Boolean / Integer / Number, and a free-text description of how to
extract it from the transcript); ElevenLabs runs an LLM over the finalized
transcript at call-end and returns the results (`data_collection_results`)
inside the same post-call webhook already documented in §5a, alongside
`evaluation_criteria_results` from Success Evaluation (up to 30
success/failure/unknown criteria with a rationale). Proposed configuration:

- A `caller_category` field (String), described to the model as: output
  exactly one of `buyer`, `seller`, `existing_client`, `vendor`,
  `wrong_number`, `spam`, `unclear` — nothing else. This is the same
  7-value set `config.ts` already validates `NOTIFY_ON_CATEGORIES` against
  (`ALLOWED_CALLER_CATEGORIES`).
- A `callback_reason` field (String), constrained to the 5 values
  `qualified_buyer`, `qualified_seller`, `existing_client_urgent`,
  `callback_from_bo`, `bo_requested_transfer` — the same 5 scenarios
  `config.ts` used to enforce as `ALLOWED_TRANSFER_CATEGORIES` for a
  live-transfer trigger that no longer exists. **That enforcement has
  since been removed from `config.ts` entirely** (see "Consequences for
  `config.ts`" below) rather than kept as an unused invariant — this
  vocabulary is a proposal for where it needs to be reintroduced once this
  phase is actually built, as a Data Collection field description and/or
  a new `config.ts` allowlist, not a description of code that exists
  today.
- One Data Collection field per buyer/seller qualification question
  already defined in `config.ts` (`BUYER_REQUIRED_QUESTIONS`,
  `BUYER_OPTIONAL_QUESTIONS`, `SELLER_REQUIRED_QUESTIONS`, plus the
  `already_working_with_agent`/`already_listed_with_agent` and
  condition-or-value questions) — roughly 9 buyer-side and 6 seller-side
  fields, plus the two classification fields above. That's comfortably
  inside ElevenLabs' documented 25-40-items-per-agent budget for Data
  Collection, but worth confirming the exact count once these are actually
  configured, not assumed precise here.

**Our backend never trusts the extracted string blindly** — same posture
as every other allowlist in this codebase. `caller_category` has exactly
this today: `config.ts`'s `ALLOWED_CALLER_CATEGORIES`, already enforced.
**`callback_reason` does not yet** — its 5-value allowlist was removed
from `config.ts` entirely (see "Consequences for `config.ts`" below) and
is, as stated above, a proposal for where Phase 8/9 needs to reintroduce
it, not a description of a check that exists in code today. Once built,
the intended posture is the same for both: anything outside the expected
value (including a missing or malformed extraction) treated as
`unclear`/lowest-trust, the same fail-closed default this file uses
everywhere else, never a silent best-guess.

**Urgency and notification.** Once classification and answers are
extracted and validated, our backend applies `config.ts`'s existing
`NOTIFY_ON_CATEGORIES` / `URGENT_CATEGORIES` logic (unchanged mechanism,
different input source — post-call extraction instead of a mid-call
assertion) and inserts a row into the `notification_outbox` (transactional
outbox pattern, unchanged from prior revisions — see Recommended
architecture) in the same transaction as the call-record/lead insert. A
separate worker sends the actual SMS/email.

**What this design does not attempt to solve, stated plainly:** the
extraction is still an LLM reading a transcript. A caller category, a
qualification answer, or an urgency signal can still be wrong because the
model misjudged the conversation — this is an inherent limit of any
voice-AI qualification system, not something this redesign (or any
architecture) closes. What this redesign *does* remove is the specific
risk this whole rewrite was triggered by: an authenticated, real-time,
irreversible action (a live call redirect) being gated by an unverifiable
mid-call assertion. There is no longer an irreversible real-time action to
gate at all — the worst outcome of a misclassification now is a wrongly
worded or wrongly prioritized notification to Bo, not a hijacked phone
call.

**Confidence, revisited:** the pilot no longer needs a hard gate that
blocks a live action (the previous `TRANSFER_CONFIDENCE_THRESHOLD`
purpose). If a confidence-style signal is still wanted — e.g. to flag
low-confidence extractions for Bo's attention in the notification text, or
to route genuinely ambiguous calls differently — Success Evaluation's
per-criterion `unknown` result already gives a natural, ElevenLabs-native
signal for that, without needing a separate numeric threshold setting.
Not designed further here since it's optional, not load-bearing, for this
revision.

Sources: [Data collection](https://elevenlabs.io/docs/agents-platform/customization/agent-analysis/data-collection), [Success Evaluation](https://elevenlabs.io/docs/eleven-agents/customization/agent-analysis/success-evaluation)

---

## 5. Recording control — native integration's accepted trade-off

**Unchanged mechanism, explicitly accepted posture given the native
integration decision (§2).** ElevenLabs exposes agent-level Privacy
settings, nested at **`platform_settings.privacy`** on the agent object
(`record_voice`, `retention_days`, `delete_audio`, `zero_retention_mode`,
plus `delete_transcript_and_pii`, `apply_to_existing_conversations` —
field path confirmed via ElevenLabs' changelog and the `PrivacyConfig`
model in an earlier revision).

**Per-call verification, not just startup, remains the right target** —
no config-lock/immutability mechanism exists on ElevenLabs' platform (only
API-key-scope and IP-based access controls), so the drift gap between
deploys is real and per-call checking is the only way to close it.

**Under native integration, the Twilio personalization webhook is the
per-call hook — with the same limitation as before: a checkpoint, not a
veto.** It fires synchronously during Twilio's dialing/ringing period,
before the conversation starts, carrying `caller_id`, `agent_id`,
`called_number`, `call_sid`. Our response can set `dynamic_variables`
(required) and `conversation_config_override` (optional) — but there is no
documented field or mechanism to reject the call outright. The caller is
already connected by the time this webhook runs. So:
- **Match** → proceed normally.
- **Mismatch or unverifiable** → override the conversation config to end
  the call immediately and safely (e.g. an apologetic `first_message`,
  prompt-instructed immediate "End call"). The call is technically
  answered but never becomes a substantive conversation.

This is a real, confirmed, and now **accepted** limitation for the pilot —
weaker than `src/index.ts`'s clean connection-refusal pattern, but the
alternative (Register Call, §2) was judged not worth its added complexity
once live transfer was dropped. Stated plainly, not glossed over: this
remains the one place in this architecture where "fail closed" means
"immediately abort via conversation content," not "never connect at all."

**What the personalization webhook no longer needs to do:** persist any
`call_sid`/`conversation_id` mapping. That mapping existed solely to let a
live transfer redirect the right call — with no live transfer, there is
nothing to correlate a mid-call action against, and this webhook's role
narrows to exactly one job: the recording-policy check above (optionally
also seeding a `dynamic_variables` value like the caller's phone number,
if that's useful to the prompt — not required).

**Still unconfirmed, unchanged from before:** this webhook's own
authentication (headers only documented, no HMAC/timestamp scheme found) —
a real gap, but now a much lower-stakes one, since the only thing it can
affect is conversation configuration on a call that was going to happen
regardless, not an irreversible external action.

Sources: [Privacy](https://elevenlabs.io/docs/eleven-agents/customization/privacy), [Get agent](https://elevenlabs.io/docs/api-reference/agents/get), [Twilio personalization](https://elevenlabs.io/docs/eleven-agents/customization/personalization/twilio-personalization), [API Keys](https://elevenlabs.io/docs/overview/administration/workspaces/api-keys)

---

## 5a. Post-call webhook payload and authentication — now the backbone of the design

ElevenLabs sends up to three distinct webhook types after a call. This
section's role changed substantially this revision: it used to be a
secondary confirmation behind mid-call tool calls; it is now **the sole
source of every structured fact this architecture uses.**

**`post_call_transcription`** (the one this design depends on) — top-level
`type`, `data`, `event_timestamp`. `data` includes:
- Identifiers: `agent_id`, `agent_name`, `conversation_id`, `user_id`, `version_id`
- Full transcript: every turn, speaker role, message text, timing, performance metrics
- Metadata: call duration, cost, deletion settings, feedback scores, termination reason
- **Analysis** (the part this design reads): `data_collection_results`
  (§4's `caller_category`, `callback_reason`, and every qualification
  answer), `evaluation_criteria_results`, call success status, a
  transcript summary
- `conversation_initiation_client_data`: prompt overrides, voice settings, dynamic variables, branch info
- Audio-availability flags

**`post_call_audio`** — `agent_id`, `conversation_id`, `full_audio` (base64 MP3).

**`call_initiation_failure`** — `agent_id`, `conversation_id`,
`failure_reason`, Twilio/SIP metadata.

**Implementation status, as a deliberate scope reduction for
`post_call_audio` specifically, not a gap to silently work around:**
`post_call_audio` is acknowledged (signature verified, business
resolved, logged, `200` returned) and otherwise dropped — nothing is
written to `webhook_events` for it. Its field list above has never been
confirmed against a real ElevenLabs delivery — in particular, this
document doesn't show `post_call_audio`'s bullet nested under a `data.`
wrapper the way `post_call_transcription`'s is, which is genuinely
ambiguous: does `full_audio` live at `data.full_audio` (consistent with
every other field ElevenLabs sends) or at the payload's top level? An
earlier attempt (`supabase/migrations/20260805196000` through
`20260805197500`, removed by `20260805198000`) built a real
authentication/quarantine mechanism for `post_call_audio` on top of a
guess at this answer, and every round of hardening on it was legitimate
progress on its own premise — but the premise itself was never
verifiable without ElevenLabs actually connected, which hasn't happened
yet (see CLAUDE.md: the voice-platform choice is decided, the actual
agent/webhook connection is not). Removed rather than left half-built on
an unconfirmed shape. Lifting this restriction needs one real captured
`post_call_audio` payload to settle the field path, not further
speculative engineering.

Also worth setting expectations on: this backend never configures
Fastify's `bodyLimit` (default 1MB), so a real base64-encoded MP3
delivery could plausibly exceed it, producing a `413` during body
parsing — before signature verification or the deliberate `200`
acknowledgment above ever runs. The fix isn't raising the limit (that
would only let a large, still-unhandled body through so it can be parsed
and discarded); it's not subscribing to `post_call_audio` at all in
ElevenLabs' agent configuration until this restriction is actually
lifted.

**Direct consequence, stated plainly rather than left to be inferred:
because `post_call_audio` is discarded entirely, `calls.recording_url`
is always null — regardless of a business's `store_recordings` setting.**
A business that flips `store_recordings` (and `CALLS_RECORDED`, and
clears the legal-review gate) on today would get calls recorded on
ElevenLabs' side but never a usable recording in this system: nothing
ever writes `recording_url`, so the storage bucket, the recording
deletion queue, and every recording-related retention mechanism sit
ready but permanently empty. **This must be resolved — the
`post_call_audio` restriction actually lifted, per the steps above —
before any real client turns recording on**; it is a launch blocker for
the recording feature specifically, not just a general known limitation.

`call_initiation_failure`, by contrast, IS recorded — it carries no
audio/transcript/caller PII, only an operational diagnostic. Dropping it
too would mean failed call attempts — a missed buyer or seller — vanish
from operational records entirely, a real business cost this project
doesn't need to accept just because `post_call_audio` isn't ready. Only
an explicit allowlist of `agent_id`/`conversation_id`/`failure_reason` is
stored, never a guess at this event's undocumented "Twilio/SIP metadata."

Its field NAMES are trusted, but — same underlying issue as
`post_call_audio` — its bullet above never actually confirms these three
fields live under `data` the way `post_call_transcription`'s explicitly
do; that gap was initially missed when this event was first given its own
recording path. Rather than repeat the mistake that got `post_call_audio`
removed, `src/routes/webhooks.ts`'s payload parser checks `data.<field>`
first (the likely, and post_call_transcription-confirmed, location) and
falls back to the payload's top level, for `call_initiation_failure`'s
fields ONLY — so a real delivery is recognized whichever of the two
candidate envelopes ElevenLabs actually uses, not rejected (or silently
parsed with nulls) on an unconfirmed guess.

That fallback deliberately does NOT extend to `post_call_transcription` —
an earlier version of this fix applied it uniformly to every field the
parser reads, which silently weakened the one event type whose envelope
IS confirmed: a malformed transcription payload with `version_id`/
`environment` only at the top level (not under `data`, where §5a actually
places them) would have passed the deployment-approval check on fields
that were never the contractually authoritative ones. `post_call_transcription`
now uses a separate, strict `data.<field>`-only extractor with no
fallback at all.

Nor does the fallback silently resolve a genuine conflict: if BOTH
`data.<field>` and the top-level field are present for
`call_initiation_failure` and DISAGREE, the payload is rejected (400)
rather than trusting one arbitrarily — `agent_id` feeds tenant resolution
directly, so two different claims about which agent a payload belongs to
must fail closed. Equal values in both locations are accepted normally
(redundant, not conflicting).

Separately, `failure_reason` is required, not merely recorded when
present: it's the entire operational point of this event, and a row
recorded with it `null` would be marked `processed` permanently, capturing
nothing useful while looking like a successfully diagnosed failure. See
`PILOT_CONFIG.md`'s "Webhook ingestion" section for the current,
per-event-type behavior.

**Authentication — solid, unchanged, and now load-bearing for everything,
not just a secondary check.** HMAC-SHA256 via an `ElevenLabs-Signature`
header (`t={unix_timestamp},v0={hex_signature}`, signing
`{timestamp}.{rawBody}`). Both JS and Python SDKs expose a
`constructEvent`/`construct_event` helper verifying the signature and
timestamp (replay protection) together. Static egress IPs are available
for optional IP allowlisting as defense-in-depth. Our endpoint should
return HTTP 200 on success.

**Idempotency**: unchanged from prior revisions — event-key insert
(`(webhook_type, conversation_id)`, unique constraint) in the same
transaction as the call-record/lead writes, since webhook delivery should
be treated as at-least-once even though ElevenLabs' exact retry guarantee
isn't documented.

**What's new to design here, not previously needed:** validating
`data_collection_results` defensively. Every field it returns is
LLM-produced text/number/boolean, not a schema-enforced enum (Data
Collection has no enum type — confirmed in §4). Our backend must treat
`caller_category` and `callback_reason` exactly like any other untrusted
external input: validate against the fixed `config.ts` allowlist, reject
or downgrade-to-`unclear` anything else, and never assume the extraction
step itself is infallible just because ElevenLabs ran it.

Source: [Post-call webhooks](https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks)

---

## 5b. Manual pre-launch verification — recording enforcement is an operational control, not a code one

**Explicitly not attempted in code, per instruction, and stated here
plainly rather than left implicit.** §5 already established, across
multiple research passes, that ElevenLabs gives us no way to reject a call
outright before it's answered — only a per-call *checkpoint* (the
personalization webhook), never a *veto*. That is a confirmed, real
platform limitation, not a gap this codebase failed to close. No further
code-level attempt to force pre-audio-capture enforcement is planned; doing
so would mean designing against a capability the platform doesn't have.

**What this means concretely: our code's role is limited to detecting
drift after the fact, not preventing a mismatch before the first call.**
The per-call check (§5) tells us, on every call after the first, whether
`platform_settings.privacy` still matches `config.callHandling.callsRecorded`/
`config.data.retentionDays` — and aborts the conversation if it doesn't.
It **cannot** guarantee the very first call, or any call before our backend
has ever run, was covered by a correct setting. That gap can only be closed
operationally, by a human, before launch — not by more code.

**Required before any real call is accepted, as a manual step, not an
automated one:**

1. **Bo or an operator must directly open the ElevenLabs dashboard** (agent
   → Advanced → Data Retention / Privacy) and confirm `Audio Saving`,
   retention period, and Zero Retention Mode match what `config.ts`
   declares (`CALLS_RECORDED`, `STORE_RECORDINGS`, `DATA_RETENTION_DAYS`)
   — **before** the pilot phone number is live and able to receive real
   calls.
2. **This confirmation should be recorded as a deliberate, dated
   sign-off** — e.g. as part of the same `RECORDING_LEGAL_REVIEW_CONFIRMED`
   /`RECORDING_LEGAL_REVIEW_APPROVED_FINGERPRINT` approval `config.ts`
   already requires for staging/production, so it's a documented,
   attributable action rather than an assumed-done step.
3. **After launch, any further change to these settings must go through
   the same manual re-verification** — the per-call drift check (§5) will
   *notice* a change and abort affected calls, but noticing after the fact
   is a detection control, not a prevention control. Whoever has ElevenLabs
   dashboard access needs to understand that changing these settings
   independently of this process is exactly the drift scenario §5 defends
   against, not a harmless dashboard tweak.

**Why this is the right place to stop, not a gap left unaddressed:** the
actual platform limitation — no true call rejection exists — was
researched directly, multiple times, across this document's revisions,
and confirmed absent. There is no clever code-side workaround for a
capability the platform doesn't expose. The honest position is to name the
operational control that has to exist instead, not to keep re-attempting a
code fix against a closed door.

---

## 6. Interruption handling and "sound less robotic" controls

Unchanged. Configured under the agent's Conversation flow / Advanced
settings: **Interruptions** (on/off — docs recommend disabling for
must-complete disclosures), **Turn timeout** (1-30s), **Turn eagerness**
(eager/normal/patient), and a **soft timeout** filler-phrase mechanism
(0.5-8.0s, default 3.0s) for dead air. Underlying all of it: a real-time
turn-taking model reading conversational cues rather than a hard silence
threshold.

Source: [Conversation flow](https://elevenlabs.io/docs/eleven-agents/customization/conversation-flow)

---

## 7. SMS/email provider — don't assume equivalence

**Decided (2026-08-08, user-confirmed): Twilio for SMS, Twilio SendGrid
for email** — one account, two products. Adapters live in
src/lib/notificationProviders.ts. Verified against current docs at
implementation time: neither product offers a native send-side
idempotency key, so delivery is deliberately at-least-once (see that
module's header).

**Open, phase-scale gap — provider acceptance ≠ confirmed delivery.** A
2xx from Twilio/SendGrid means "accepted," not "delivered": carrier
filtering, bounces, and spam placement all happen afterward, and today
nothing observes them — `notifications.delivery_status = 'sent'` records
acceptance only. Closing this requires a delivery-status webhook
receiver for both products (authenticated inbound webhooks, the same
shape of work as the ElevenLabs webhook route — signature verification,
idempotent recording, tenant resolution), which is a future phase. The
correlation prerequisite already exists: `provider_message_id`
(20260808190000) stores each accepted send's Twilio Message SID /
SendGrid X-Message-Id.

---

## Recommended architecture

### What lives where

| Concern | Lives in ElevenLabs config | Lives in our backend |
|---|---|---|
| System prompt, voice, LLM settings | ✅ (via CLI, version-controlled) | — |
| FAQ answer text/approval | Referenced by prompt | ✅ `config.ts` remains the source of truth |
| Recording/retention configuration | `platform_settings.privacy` | ✅ verified per-call via the Twilio personalization webhook; abort-via-conversation-config on mismatch, not a true connection refusal (§5, accepted trade-off) |
| Caller classification / callback reason / qualification answers | ✅ **Data Collection + Success Evaluation**, run by ElevenLabs against the finalized transcript (§4) — ⚠️ dashboard-configured only, not confirmed CLI-versioned (§1) | ⚠️ `caller_category` validated today against `config.ts`'s `ALLOWED_CALLER_CATEGORIES`; `callback_reason`'s allowlist was removed with the transfer cleanup and does **not** exist in code yet — proposed for Phase 8/9 (§4), same fail-closed posture intended once built |
| Live call transfer | **Removed from this design entirely** | **Removed from this design entirely** — every category ends in the same take-a-message fallback (§4) |
| Notifications (SMS/email to Bo) | — | ✅ transactional outbox: intent persisted transactionally (post-call webhook processing), a separate worker sends and records delivery status, retried with a stable provider idempotency key |
| Recording/transcript/summary storage | ElevenLabs generates it | ✅ received via post-call webhook, stored per `config.data` retention settings |
| Retention enforcement | — | ✅ still unbuilt — a deletion worker, separate from this integration |
| Idempotency (post-call processing) | — | ✅ event key + DB write in one transaction — the only idempotency surface this design needs now, since no mid-call side effects exist |
| Dropped/failed webhook recovery | `GET /v1/convai/conversations` (list) + `GET /v1/convai/conversations/:id` (details) | ✅ **required, not optional**: reconciliation worker polls for `done` conversations with no local record and recovers them through the same processing path as the webhook handler |
| Recording enforcement before the first real call | Dashboard Privacy settings, manually checked | ⚠️ **operational control, not a code one** (§5b) — no code-level pre-connection rejection exists; a human must verify and sign off before launch |
| Data Collection/Success Evaluation/prompt drift detection | Possibly `platform_settings.analysis_items` — unconfirmed | ⚠️ **not yet in the readiness fingerprint** — field path unconfirmed against a real account (§1); dashboard changes to classifier logic currently require manual review, not automated detection |

### Idempotency — simplified

Prior revisions needed two idempotency patterns: one for pure DB writes,
one (a transactional outbox) for mid-call and post-call notification sends
together. **With no mid-call tool calls at all, only the post-call webhook
triggers any side effect now.** The outbox pattern is unchanged in shape,
just simpler in scope:

1. In the **same transaction** as the call-record/lead insert (itself
   guarded by the `(webhook_type, conversation_id)` idempotency key), insert
   a `notification_outbox` row: `pending`, a stable idempotency key
   (`(conversation_id, notification_type)`), recipient, payload.
2. A **separate worker** polls the outbox, calls the SMS/email provider's
   API with that stable key (if the provider supports one — confirm once
   §7 is decided), and updates the row's status afterward in its own
   transaction — the external call can't be part of the DB transaction, so
   this stays a two-step pattern exactly as before.
3. Failures retry with backoff, reusing the same idempotency key.

### First-delivery-wins for call/lead analysis — deliberate, and a deferred product decision

As implemented (`record_post_call_result`,
`supabase/migrations/20260808140000_record_post_call_result_caller_linkage.sql`),
the idempotency above has a directional consequence worth stating
explicitly rather than leaving implied: **the first successfully processed
delivery for a conversation permanently wins for call and lead data.**
`calls` inserts are `ON CONFLICT DO NOTHING` and `leads` are unique per
call — so a later, corrected/reconciled webhook delivery for the same
conversation (an ElevenLabs redelivery whose analysis populated further
between attempts, or a reconciliation-worker fetch that disagrees with
what the webhook wrote) currently **cannot** update the stored
classification, qualification, transcript-derived fields, or lead once
the first delivery has written them. The one exception, added
deliberately: the call→caller **linkage** does refresh on retry (the
call is relinked to the caller profile the newer delivery resolves), and
the caller profile itself accumulates newer non-null values — profile
identity was judged safe to correct; analysis was not.

This is not a bug to patch quietly — it is an open product decision for a
future round: **should later deliveries ever be allowed to overwrite
earlier analysis, and under what conditions?** (E.g.: only when the first
write was `unclear`/`incomplete`; never overwrite a lead that has already
been acted on/notified; only from the reconciliation worker, never from a
bare redelivery.) Each option changes what a human reviewing a lead can
trust about when its data was established, so it needs an actual decision
— deliberately not decided or half-fixed in the current implementation.
See PILOT_CONFIG.md's known-limitations entry for the same item.

### Reconciliation worker — the backstop for dropped webhooks, a required component

**This design now depends entirely on one webhook delivery per call** —
there is no mid-call fallback data source anymore (§3), so a lost or
failed `post_call_transcription` delivery means a real call silently
produces no lead record and no notification to Bo. Under the prior,
mid-call-tool-heavy design this was a smaller risk (partial data would
already exist from `record_answer` calls); under this design, it is a
single point of failure. **This makes a reconciliation worker a required
component, not an optional hardening step.**

**Confirmed directly this round: ElevenLabs' API supports exactly the
lookup this needs.** `GET /v1/convai/conversations` (list conversations)
accepts `agent_id`, a `status` filter (`initiated`, `in-progress`,
`processing`, `done`, `failed`), and a time window
(`call_start_after_unix`/`call_start_before_unix`), with cursor-based
pagination (`cursor`, `page_size` up to 100, `next_cursor`, `has_more`).
`GET /v1/convai/conversations/:conversation_id` (get conversation details)
returns the **same** `analysis.data_collection_results`,
`analysis.evaluation_criteria_results`, and full transcript that the
post-call webhook itself delivers — confirmed as equivalent data, not a
lesser summary.

**Design:**
1. On a fixed interval (e.g. every 5-15 minutes — not researched further,
   a operational tuning choice), call `GET /v1/convai/conversations` for
   our `agent_id`, filtered to `status=done`, with `call_start_after_unix`
   set to some safe lookback window (e.g. the last successful reconciliation
   run, minus a margin) rather than "since the beginning of time."
2. For each returned `conversation_id`, check whether our own DB already
   has a call-record row for it (the same `(webhook_type, conversation_id)`
   idempotency key used for the webhook path, §5a).
3. For any `done` conversation with **no** corresponding row, call
   `GET /v1/convai/conversations/:conversation_id` directly, and run it
   through the **exact same processing path** the webhook handler uses —
   validate `data_collection_results`/`evaluation_criteria_results` against
   `config.ts`'s allowlists, insert the call record/lead, queue a
   notification if warranted. This is recovery, not a parallel pipeline —
   reusing the webhook path's logic (not duplicating it) is what keeps this
   from becoming a second place the same bug can diverge from the first.
4. **One documented uncertainty, not glossed over:** the "get conversation
   details" documentation doesn't guarantee *when* `analysis` populates
   after a call reaches `done` — the field is nullable, and no latency
   number is documented. The worker should tolerate a `done` conversation
   with a still-null `analysis` by deferring it to the next run rather than
   treating a null result as "nothing to recover."

**What this closes:** any single dropped/failed webhook delivery, and any
window where our backend itself was down when a call completed. **What it
doesn't need to solve:** authenticating this data — unlike the inbound
webhook, the reconciliation worker is *us* calling *ElevenLabs*, using our
own API key, so this is a normal outbound authenticated API call, not a
new instance of the inbound-verification problem this document spent so
much effort on elsewhere.

Sources: [List conversations](https://elevenlabs.io/docs/api-reference/conversations/list), [Get conversation details](https://elevenlabs.io/docs/api-reference/conversations/get)

### Call flow

```
Caller ──dials──▶ Twilio number ──(native integration, automatic)──▶ ElevenLabs Agent
                                          │
                    [Twilio personalization webhook fires first,
                     synchronous, during dialing/ringing:
                     caller_id, agent_id, called_number, call_sid.
                     Our backend checks platform_settings.privacy.
                     Match → proceed. Mismatch/unverifiable →
                     conversation_config_override ends the call
                     immediately (§5) — NOT a true connection refusal.
                     No call_sid persisted — nothing to correlate
                     against anymore.]
                                          │
                                          ▼
                              Conversation begins — ordinary dialogue,
                              NO mid-call tool calls of any kind.
                              Agent asks qualification questions per
                              its prompt, collects callback number,
                              tells caller a callback is coming,
                              ends the call.
                                          │
                                          ▼
                                     Call ends
                                          │
                                          ▼
        ElevenLabs ──(post_call_transcription webhook, HMAC-signed)──▶ Our backend
                                          │
                     Idempotency key (webhook_type, conversation_id)
                     + DB writes, in 1 transaction
                                          │
                     data_collection_results / evaluation_criteria_results:
                     caller_category, callback_reason, qualification
                     answers — each validated against config.ts's fixed
                     allowlists; anything unexpected → unclear
                                          │
                     Apply NOTIFY_ON_CATEGORIES / URGENT_CATEGORIES logic
                     (unchanged mechanism, new input source)
                                          │
                     Qualified/urgent? → Insert notification_outbox row
                     (pending), SAME transaction. No external call here.
                                          │
                                          ▼
                              Separate worker, polls outbox,
                              calls provider with stable idempotency
                              key, updates row status after (own txn)
                                          │
                                          ▼
                              SMS/email provider (TBD — §7) → Bo
```

```mermaid
sequenceDiagram
    participant Caller
    participant Twilio
    participant EL as ElevenLabs Agent
    participant BE as Our Backend (Fastify)
    participant DB as Supabase
    participant Worker as Outbox Worker
    participant Notif as SMS/Email (TBD)

    Note over Twilio,BE: Native integration (§2) — Twilio talks to ElevenLabs<br/>directly; our backend never receives a raw Twilio webhook.
    Caller->>Twilio: Dials pilot number
    Twilio->>EL: Dialing/ringing begins
    EL->>BE: Personalization webhook: caller_id, agent_id, called_number, call_sid
    BE->>EL: GET /v1/convai/agents/:agent_id — check platform_settings.privacy
    alt Recording config mismatch or unverifiable
        BE-->>EL: conversation_config_override ends call immediately (§5, not a true refusal)
    else Match
        BE-->>EL: dynamic_variables (required)
    end
    EL->>Caller: Conversation begins
    Note over Caller,EL: Ordinary conversation — NO mid-call tool calls.<br/>Agent collects info per its prompt, ends the call normally.
    Caller->>EL: Call ends
    EL->>BE: post_call_transcription webhook (HMAC-signed)
    BE->>DB: Idempotency key + call record + lead, 1 transaction
    Note over BE: Validate data_collection_results/evaluation_criteria_results<br/>against config.ts's fixed allowlists — unexpected values → unclear
    opt Qualified or urgent per NOTIFY_ON_CATEGORIES/URGENT_CATEGORIES
        BE->>DB: Insert notification_outbox row (pending), same transaction
    end
    Worker->>DB: Poll for pending outbox rows
    Worker->>Notif: Send, with stable idempotency key
    Notif-->>Worker: Delivery result
    Worker->>DB: Update outbox row status (separate transaction)
```

---

## Consequences for `config.ts`

Dropping live transfer had direct implications for settings that existed
in `config.ts`. **All of them are now resolved** — nothing is left open
here:

- **`TRANSFER_CONFIDENCE_THRESHOLD` — removed entirely** (`config.ts`,
  `.env.example`, and the readiness fingerprint). Nothing in this design
  ever consumed it — it existed solely to gate a live-transfer decision
  that no longer happens — so it was deleted outright rather than left as
  dead configuration. §4's suggestion that Success Evaluation's
  per-criterion `unknown` result could serve as a natural replacement
  signal, if a confidence-style concept is still wanted, stands as a
  design note, not something this setting was repurposed into.
- **`ALLOWED_URGENT_CATEGORIES`'s `failed_transfer` value — removed.**
  There is no transfer attempt left that can fail, so it's no longer a
  valid value rather than merely unused.
- **`TRANSFER_PHONE_NUMBER` / `BACKUP_TRANSFER_PHONE_NUMBER` — removed
  entirely**, along with the now-unused `getValidatedOptionalPhoneNumber`
  helper that only existed to validate the latter. No live-transfer target
  ever existed to redirect a call to.
- **`TRANSFER_HOURS_*` / `TRANSFER_DAYS` — removed entirely.**
  "Transfer-eligible hours" meant nothing once no transfer could happen.
  `OPERATING_HOURS_*` (answering calls at all) is unaffected and still
  meaningful.
- **`ALLOWED_TRANSFER_CATEGORIES` / `TRANSFER_CATEGORIES` — removed
  entirely**, along with the now-unused `getExactCategorySet` helper.
  Rather than rename/repurpose the enforcement as `callback_reason` (this
  section's prior suggestion), the decision was to delete the premature
  enforcement outright — nothing in the current design reads it. **The
  5-value vocabulary itself is not gone as a concept** — it will need to
  exist again once post-call classification is actually built (Phase
  8/9), as an ElevenLabs Data Collection field description and/or a new
  `config.ts` allowlist at that point, not as something enforced today
  ahead of having anything to enforce it against.

This closes out what was flagged as stale configuration in earlier
revisions, per this project's own established practice of not letting
docs and code drift apart quietly.

---

## Open items this architecture depends on, not yet verified

**Closed by this revision's design change, not by more research:**
- Mid-call tool-call authentication (previously the single biggest
  blocker) — moot, because no mid-call tool calls exist in this design.
- Twilio Call SID / `conversation_id` correlation — moot, because nothing
  needs to correlate a mid-call action back to a live call anymore.
- Register Call's documented lack of transfer support — moot, both because
  native integration was chosen and because there's no transfer mechanism
  of any kind left to be affected by it.
- The 5-category transfer-evidence gap (`callback_from_bo`/
  `bo_requested_transfer` having no independent evidence source) — moot,
  because no category gets a live transfer that would need that evidence.
- **ElevenLabs' native transfer tooling** — restoring the original finding
  for the record, since an earlier revision's rewrite dropped it entirely
  rather than carrying it forward as moot like the items above. ElevenLabs
  ships 7 native system tools (End call, Language detection, Agent
  transfer, Transfer to number, Skip turn, Play keypad touch tone,
  Voicemail detection). The `transfer_to_number` tool's "condition" field
  is a natural-language description that guides the LLM's own judgment on
  when to invoke it — not a server-side or backend-enforced check — and no
  mechanism was found for conditionally gating any tool's availability
  per-call or per-turn based on live backend state. Superseded by the
  no-live-transfer decision — moot, since no tool of any kind, native or
  custom, executes a transfer anywhere in this design.

**Resolved by the two most recent rounds, not open anymore:**
- The `config.ts` consequences of dropping live transfer — previously
  tracked here as a pending decision. All of it is done: every
  transfer-related setting (`TRANSFER_PHONE_NUMBER`,
  `BACKUP_TRANSFER_PHONE_NUMBER`, `TRANSFER_HOURS_*`/`TRANSFER_DAYS`,
  `TRANSFER_CATEGORIES`/`ALLOWED_TRANSFER_CATEGORIES`,
  `TRANSFER_CONFIDENCE_THRESHOLD`, and `failed_transfer` in
  `ALLOWED_URGENT_CATEGORIES`) has been removed from `config.ts`,
  `.env.example`, and the readiness fingerprint. See "Consequences for
  `config.ts`" below — that section itself is now a closed record, not an
  open one.

**Designed this round, now required components, not open questions:**
- The reconciliation worker (Recommended architecture) — confirmed
  feasible via `GET /v1/convai/conversations` (list) and
  `GET /v1/convai/conversations/:id` (details), both returning equivalent
  data to the post-call webhook.
- Manual pre-launch verification for recording settings (§5b) — not a
  research question, an operational requirement now explicitly documented.

**Still open:**

1. **Whether Data Collection / Success Evaluation configuration is
   readable via the API at all, and if so, whether fully or only by
   reference** (§1) — narrower than previously stated, not a blank
   unknown: the changelog confirms a `platform_settings.analysis_items`
   field exists for this purpose, but whether it resolves to full
   definitions or only IDs needing a further lookup wasn't confirmed.
   **Decided this round: treat as unresolved, not as available** — the
   readiness fingerprint does not currently cover this configuration, and
   dashboard changes to it require manual review until this is confirmed
   (§1, §5b's "what lives where" table).
2. **The Twilio personalization webhook's own authentication** (§5) —
   unconfirmed, unchanged from prior revisions, now lower-stakes since it
   can only affect conversation config, not an irreversible action.
3. **Exact item count for Data Collection fields against the
   25-40-per-agent budget** (§4) — a rough estimate was given (~15-17
   fields); worth confirming precisely once these are actually configured.
4. **Extraction latency and reliability of Data Collection/Success
   Evaluation** — not documented in what was available to research; worth
   confirming empirically how quickly (and how consistently) these results
   land in the post-call webhook once implementation starts, since Bo's
   "immediate" notification now depends entirely on this step.
5. Whichever SMS/email provider gets chosen still needs its own dedicated
   check (§7), including provider-side idempotency key support.

---

## Requirements carried into implementation

Five concrete requirements identified during this document's revisions,
recorded here for their respective upcoming phases so they aren't lost —
**not designed or solved now**, just captured plainly for whoever
implements each phase to pick up.

**Phase 7 (webhook handler):**

1. **The webhook handler must validate `agent_id`/`version_id`/
   `environment` against the approved deployment before trusting a
   payload, even given a valid HMAC signature.** A correct signature
   proves the request came from ElevenLabs — it does not prove it came
   from *our* agent, *our* approved config version, or a
   staging/production environment we intended to trust. These fields are
   already present in the post-call payload (§5a); the requirement is that
   the handler checks them against a known-good value before processing,
   not just that the signature verifies.
2. **Recording-policy comparison needs an exact field-by-field mapping**
   between ElevenLabs' privacy controls (`platform_settings.privacy`:
   `record_voice`, `retention_days`, `delete_audio`,
   `zero_retention_mode`, `delete_transcript_and_pii`) and our own
   `STORE_TRANSCRIPTS`/`STORE_SUMMARIES`/`CALLS_RECORDED`/
   `DATA_RETENTION_DAYS` settings — not an approximate or partial
   comparison. Which ElevenLabs field corresponds to which of our fields,
   and what counts as a "match" when one side has no direct equivalent
   (e.g. `delete_transcript_and_pii` has no obvious counterpart in
   `config.ts` today), needs to be worked out explicitly when this check
   is actually built (§5).

**Phase 8/9 (classification and qualification logic):**

3. **Classification logic needs a defined secondary safety net for
   confident-but-wrong spam/wrong_number suppression.** `caller_category`
   (§4) is validated against the fixed allowlist, but a confident, cleanly
   formatted *wrong* classification (a real buyer misclassified as spam)
   passes that validation and is silently, unrecoverably suppressed today
   — `NOTIFY_ON_CATEGORIES` doesn't fire for `spam`/`wrong_number` by
   default. Some secondary mechanism (a low-priority notification instead
   of full suppression, or periodic sampling review of suppressed calls)
   needs to exist before this ships — not designed here, just flagged as a
   requirement.
4. **The qualification evaluator needs a fully specified algorithm
   covering null, contradictory, and partial answers — not just the happy
   path.** `BUYER_QUALIFICATION_RULE`/`SELLER_QUALIFICATION_RULE` are
   currently defined in terms of complete, consistent answers. What the
   evaluator does when a required question's Data Collection field comes
   back null (not asked, not answered), contradictory (the caller said two
   different things at different points in the call), or only partially
   answered needs to be an explicit, specified behavior when this is
   built, not an implicit fallback discovered in testing.

**Phase 9 (callback contact info):**

5. **Callback contact info extracted by the LLM needs validation,
   normalization, and ideally caller confirmation before being treated as
   reliable** — the same rigor `config.ts` already applies to Bo's own
   notification destinations (strict E.164/email format checks, redacted
   error messages), but currently applied only to Bo's side, not the
   caller's. A phone number or callback preference the model transcribed
   from speech is not yet held to that standard anywhere in this design.

---

## Confirmation needed before implementation

This is analysis and a proposed architecture only — no code, no agent, no
ElevenLabs account access has been touched. Before starting implementation,
please confirm:

- **The core design**: no live in-call transfer for any of the 5
  categories; every call ends in the same take-a-message-and-notify
  fallback, differentiated only by urgency/wording (already decided —
  restated here as the thing this document now assumes throughout).
- **Native Twilio integration**, not Register Call (already decided —
  restated for the record, given §2's reversal from the prior revision).
- **Deferring all data collection to the post-call webhook** via Data
  Collection + Success Evaluation, with zero mid-call tool calls (already
  decided — restated as the load-bearing assumption of §3-§5a).
- **That item 1 in Open Items (whether Data Collection/Success Evaluation
  config is API-readable, fully or by reference) is worth resolving before
  or very early in implementation**, since it determines whether this
  design's most important fields are version-controlled, fingerprint-able,
  or dashboard-only with manual review as the only safeguard.
- **The reconciliation worker is a required component**, not something to
  defer to a later phase — confirm this is being built alongside the
  webhook handler, not after it.
- **The manual pre-launch verification process (§5b)** — confirm who
  performs it, and that it happens before the pilot number can receive
  real calls, not as a retroactive check.
- **The transactional outbox for notifications** (unchanged in shape from
  prior revisions, now simpler in scope).

## Sources

- [ElevenLabs CLI](https://elevenlabs.io/docs/eleven-agents/operate/cli)
- [Agent versioning](https://elevenlabs.io/docs/eleven-agents/operate/versioning)
- [Quickstart](https://elevenlabs.io/docs/eleven-agents/quickstart)
- [Twilio native integration](https://elevenlabs.io/docs/eleven-agents/phone-numbers/twilio-integration/native-integration)
- [Connect Twilio to ElevenLabs Conversational AI Voice Agents](https://elevenlabs.io/agents/integrations/twilio)
- [SIP trunking](https://elevenlabs.io/docs/eleven-agents/phone-numbers/sip-trunking)
- [Register Twilio calls](https://elevenlabs.io/docs/eleven-agents/phone-numbers/twilio-integration/register-call)
- [Webhook tools](https://elevenlabs.io/docs/eleven-agents/customization/tools/webhook-tools)
- [Server tools](https://elevenlabs.io/docs/agents-platform/customization/tools/server-tools)
- [IP allowlisting](https://elevenlabs.io/docs/eleven-api/resources/ip-allowlisting)
- [Webhook Verification reference (hookdeck)](https://github.com/hookdeck/webhook-skills/blob/main/skills/elevenlabs-webhooks/references/verification.md)
- [Data collection](https://elevenlabs.io/docs/agents-platform/customization/agent-analysis/data-collection)
- [Success Evaluation](https://elevenlabs.io/docs/eleven-agents/customization/agent-analysis/success-evaluation)
- [Post-call webhooks](https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks)
- [List conversations](https://elevenlabs.io/docs/api-reference/conversations/list)
- [Get conversation details](https://elevenlabs.io/docs/api-reference/conversations/get)
- [Conversation flow](https://elevenlabs.io/docs/eleven-agents/customization/conversation-flow)
- [Privacy](https://elevenlabs.io/docs/eleven-agents/customization/privacy)
- [Retention](https://elevenlabs.io/docs/eleven-agents/customization/privacy/retention)
- [Zero Retention Mode (per-agent)](https://elevenlabs.io/docs/eleven-agents/customization/privacy/zrm)
- [Get agent (API reference)](https://elevenlabs.io/docs/api-reference/agents/get)
- [Twilio personalization](https://elevenlabs.io/docs/eleven-agents/customization/personalization/twilio-personalization)
- [API Keys](https://elevenlabs.io/docs/overview/administration/workspaces/api-keys)
- [Agent authentication](https://elevenlabs.io/docs/eleven-agents/customization/authentication)
