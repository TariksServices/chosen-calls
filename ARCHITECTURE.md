# ElevenLabs Integration Architecture

Research-only document, written before any ElevenLabs integration code
exists. Findings below come from ElevenLabs' current documentation
(fetched directly this session — see sources under each section and the
full list at the bottom), not training data, since the user specifically
asked not to rely on training data for a platform whose API changes
frequently. Where the documentation was genuinely silent or ambiguous, that
is stated explicitly rather than filled in with a guess.

**No integration code has been written.** This is analysis plus a proposed
architecture, ending with a request for confirmation before implementation
starts — as asked.

---

## 1. Agent creation/configuration — dashboard vs. API vs. version control

Agents can be created/managed through four surfaces: the dashboard, the
plain REST API, the **ElevenLabs CLI**, or a hosted MCP server (for
conversational management — not relevant here, see `MCP_DECISION.md`).

The part that matters for us: **the CLI is explicitly the tool for keeping
agent config in version control.** It stores a full agent configuration as
JSON files in the repo — `agents.json`, `tools.json`, and individual files
under `agent_configs/`, `tool_configs/`, `test_configs/` — covering:

- System prompt, LLM settings (model, temperature)
- Voice configuration (TTS model, voice ID, audio format)
- ASR/speech-recognition settings
- Conversation parameters (turn-taking, duration, text/voice mode)
- Tool definitions (both webhook and client tools)
- Widget/platform settings

`elevenlabs agents push` uploads local config to the platform (with a
`--dry-run` preview); `elevenlabs agents pull` imports the live config back
into the repo. This is a genuine two-way sync, not one-way export.

Separately, ElevenLabs has its own **built-in agent versioning** (enabled
per-agent in the dashboard: Settings → enable versioning), which creates a
"Main" branch and lets you manage draft/live versions and traffic
splitting *inside* ElevenLabs itself. This is a different mechanism from
our own git history — it's ElevenLabs' own rollback/staging system, not a
replacement for keeping the canonical config in our repo.

**Conclusion:** yes, system prompt, tools, and voice settings can all live
in our repo as JSON via the CLI, and be pushed/pulled deliberately rather
than hand-edited only in the dashboard. Recommended: treat the CLI's JSON
files as the source of truth, committed to this repo, with `push` as part
of a deploy step — mirroring how `config.ts` is already the source of truth
for our own business rules.

**Not fully confirmed:** whether every dashboard-only nicety (e.g. some
newer beta features) is reachable via the CLI, or lags behind. Worth a
quick live check once we have an actual account, not blocking.

Sources: [ElevenLabs CLI](https://elevenlabs.io/docs/eleven-agents/operate/cli), [Agent versioning](https://elevenlabs.io/docs/eleven-agents/operate/versioning), [Quickstart](https://elevenlabs.io/docs/eleven-agents/quickstart)

---

## 2. Phone number provisioning

**There is no "native ElevenLabs-owned number" option.** ElevenLabs does
not sell or provision telephony numbers itself. Every path requires an
underlying telephony provider — Twilio, SIP trunking, or other supported
providers (200+, per their integrations page) — and ElevenLabs' role is to
*attach* to a number you already own there.

For Twilio specifically, ElevenLabs offers a **native integration**: you
buy the number in Twilio, then add it in the ElevenLabs dashboard (Phone
Numbers → add number, with the Twilio Account SID + Auth Token), and
ElevenLabs automatically configures the Twilio voice webhooks — no manual
TwiML. This supports both inbound and outbound calls for standard
purchased numbers (verified caller IDs support outbound only). A June 2026
update added an optional `agent_id` field to the Twilio/Exotel/SIP number
**import** request, so a number can be assigned to an agent at setup time
via the API too, not only the dashboard.

**For a single-business pilot, Twilio + ElevenLabs' native Twilio
integration is simplest** — not because it's one of several equally-valid
options, but because it's effectively the only well-supported, low-effort
path: no manual SIP trunk configuration, no separate telephony vendor
relationship beyond Twilio itself (which CLAUDE.md already lists as an
undecided-but-likely SMS provider — using it for the phone number too means
one telephony vendor relationship instead of two).

**This "simplest" conclusion now has an open qualifier, added in this
revision:** §4's backend-controlled transfer redesign may require our
backend to receive Twilio's initial inbound-call webhook directly (rather
than letting ElevenLabs' native integration handle call setup fully
opaquely), specifically to obtain and track the Twilio Call SID needed to
redirect a live call ourselves. If that turns out to be necessary, the
phone-number path is no longer the fully-automatic "no manual TwiML"
setup described above — see §4 for the specifics and what's still
unconfirmed.

Sources: [Twilio native integration](https://elevenlabs.io/docs/eleven-agents/phone-numbers/twilio-integration/native-integration), [Connect Twilio to ElevenLabs](https://elevenlabs.io/agents/integrations/twilio), [SIP trunking](https://elevenlabs.io/docs/eleven-agents/phone-numbers/sip-trunking)

---

## 3. Tools / function-calling mid-call — webhook contract

ElevenLabs agents call **webhook tools** (a JSON-schema-described action
backed by our own HTTP endpoint) to take actions mid-conversation. Per
their docs and confirmed via search:

- The agent dynamically generates the tool's query/body/path parameters
  from the live conversation and the parameter descriptions we provide in
  the tool's schema.
- The request to our webhook includes at minimum `tool_call_id`,
  `tool_name`, `parameters`, and `conversation_id`.
- Supported HTTP methods: GET, POST, PUT, PATCH. Content-Type: JSON
  (default) or URL-encoded.
- Authenticating **our own** outbound calls (if a tool needs to call a
  *third-party* API) is well documented: OAuth2 (client credentials or
  JWT), Basic Auth, Bearer tokens, or a custom header.

**Real gap in the documentation — re-researched this revision, conclusion
unchanged but now firmer.** Three separate searches (this revision and the
prior one) for HMAC/signature verification on ElevenLabs' side all surface
the *same* mechanism — `ElevenLabs-Signature: t=timestamp,v0=signature`,
documented under their general "Webhooks" API resource and specifically for
post-call webhooks (§5a) — and never anything scoped to mid-call
webhook/server tool calls. What the tool docs actually support for
incoming tool-call authentication is a **custom header with a name and
value we choose ourselves** — a static shared secret, not a
signed/timestamped proof of origin, with no replay protection.

**This is not being treated as good enough to build on.** Per instruction:
a static shared bearer header is not acceptable authentication for
anything that triggers a real side effect — and after this redesign (§4),
the mid-call transfer-request endpoint does exactly that: on a successful
call, it directly executes a live call redirect via Twilio. **The
transfer-request endpoint (and any other webhook tool endpoint with a real
side effect) is documented here as blocked on implementation** until one
of the following is actually confirmed, not assumed:
- ElevenLabs does sign mid-call tool-call requests the same way it signs
  post-call webhooks (undocumented as of this research — would need
  direct confirmation via a real test call and header inspection), or
- some other mechanism providing genuine timestamp + signature
  verification (not a bare static secret) is available for this specific
  call path.

If neither turns out to be true, the endpoint cannot ship as designed —
that would need its own follow-up decision (e.g. accepting a narrower risk
with compensating controls, revisiting whether the transfer flow can be
restructured to avoid trusting an unauthenticatable inbound call
entirely), not a quiet fallback to the shared-secret header this revision
was asked to rule out.

Exact timeout duration and the precise expected response shape back to the
agent were not available in what the documentation exposed to fetching —
another item to confirm empirically (e.g. by standing up a trivial test
webhook and inspecting real requests) before finalizing our route
contracts, rather than guess at numbers.

Sources: [Webhook tools](https://elevenlabs.io/docs/eleven-agents/customization/tools/webhook-tools), [Server tools](https://elevenlabs.io/docs/agents-platform/customization/tools/server-tools), [Tools overview](https://elevenlabs.io/docs/agents-platform/customization/tools)

---

## 4. Transfer execution — reversed from the previous revision: backend-controlled, not the native tool

ElevenLabs ships **seven native system tools**: End call, Language
detection, Agent transfer (agent-to-agent), **Transfer to number**, Skip
turn, Play keypad touch tone (DTMF), and Voicemail detection.

**This section previously recommended using the native "Transfer to
number" tool, with our backend only gating eligibility via a mid-call
`authorize_transfer` call the agent was *instructed* (by prompt) to make
first. That open item has now been researched directly, and the answer
requires reversing the recommendation.**

### What was investigated

Whether ElevenLabs supports conditionally enabling/disabling a specific
tool per-call or per-turn, in response to live backend state (not just at
conversation start). Findings, from the system-tools page, the
`transfer_to_number` tool page specifically, personalization/overrides
docs, and a direct search for approval/confirmation mechanisms:

- **Per-conversation tool overrides** (`prompt.tool_ids` via
  `ConversationConfigOverride`) apply once, when the conversation starts —
  confirmed in the prior revision, reconfirmed here. Nothing changes this
  mid-call.
- **`transfer_to_number`'s own "condition" field** is a natural-language
  description (e.g. "User explicitly requests to speak to a human") that
  guides the LLM's *judgment* — it is not a server-side check. The
  documentation is explicit that the LLM "will use these conditions... to
  decide when and to which destination to transfer" — decide, not "have it
  verified."
- **Tool approval workflows do exist on the platform** ("Always Ask" /
  "Fine-Grained Tool Approval" / "No Approval" modes) — but they are
  documented specifically for **MCP server tools**, not for system tools or
  regular webhook/server tools. Using this would mean standing up a custom
  MCP server specifically to get an approval gate — directly against the
  already-approved decision in `MCP_DECISION.md` to build no custom MCP
  server absent a concrete need. Noted here for completeness, not
  recommended.

**Conclusion: no mechanism was found for conditionally gating a specific
tool's availability per-call or per-turn based on live backend state.**
Per the instruction that set up this investigation: since no such
capability exists, **transfer execution is redesigned to happen through
our own backend-controlled endpoint, not the native "Transfer to number"
tool.**

### Redesigned flow

The agent still only ever *requests* a transfer via a webhook tool call
(e.g. `request_transfer`, carrying the same `caller_category`/`confidence`/
`qualification_evidence` inputs the prior design specified for
`authorize_transfer`). What happens differently is **what our backend does
with that request**: instead of replying "yes, now you (the agent) go call
the native tool," our backend performs the live re-validation (classifier
category/confidence, qualification evidence against `config.ts`'s actual
rule, transfer-hours eligibility from real server time — all identical to
the prior design's checks) and, **if and only if authorized, executes the
transfer itself** by calling Twilio's REST API directly to redirect the
in-progress call to the transfer number. The response back to the agent is
purely informational (e.g. "transfer in progress" / "not eligible right
now, continue the conversation") — the agent has no tool it can invoke
that performs a transfer on its own, so there is nothing for it to
skip or misorder. This closes the "prompt-enforced, not code-enforced" gap
the prior design honestly flagged and left open, rather than mitigating it.

**This closes one gap while depending on another that isn't closed yet:**
`request_transfer` is itself a webhook tool call, and per §3, mid-call
webhook tool authentication is documented here as **blocked** pending
confirmation of real signed-request verification — a static shared header
is explicitly not acceptable for an endpoint that now directly triggers a
live call redirect. This entire redesign is contingent on §3's blocker
being resolved; it isn't a separate, independent risk.

**What this requires, mechanically — the real, unresolved part:** to
redirect a live call, our backend needs Twilio's Call SID for that specific
in-progress call, and a channel to actually issue the redirect. This is the
part not yet resolved:

- If ElevenLabs' tool-call payload includes the Twilio Call SID (or enough
  metadata to look it up), our backend could call Twilio's REST API
  (`POST /Calls/{CallSid}` with new TwiML) to bridge the call to the
  transfer number without needing to touch the initial call setup at all.
  **Not confirmed** — needs a real test call with tool-call payload
  inspection.
- If that metadata isn't available through the tool-call mechanism, our
  backend may need to sit earlier in the call path — e.g. receive Twilio's
  initial inbound-call webhook ourselves (instead of ElevenLabs' "native
  integration" handling it opaquely end-to-end, per §2), establish our own
  `conversation_id` ↔ Call SID mapping at call setup, and bridge into
  ElevenLabs from there. This is meaningfully more infrastructure than §2
  originally described as "simplest," and **this finding now qualifies
  that conclusion** — flagged there too.

**Recording the outcome**: no distinctly-named "transfer completed" webhook
was found in the documentation available. If we execute the transfer
ourselves via Twilio, we are in a *better* position here than the native-tool
design was — we know definitively, from our own Twilio API call's result,
whether the transfer was initiated, rather than inferring it from
`termination_reason`/transcript analysis after the fact (see §5a). That
said, whether the *outcome* of the Twilio-side transfer (answered vs.
busy vs. no-answer) is best observed via Twilio's own call-status
webhooks or still needs correlation with ElevenLabs' post-call payload is
not yet resolved.

Sources: [System tools](https://elevenlabs.io/docs/eleven-agents/customization/tools/system-tools), [Transfer to number](https://elevenlabs.io/docs/eleven-agents/customization/tools/system-tools/transfer-to-number), [Personalization / Overrides](https://elevenlabs.io/docs/eleven-agents/customization/personalization/overrides)

---

## 5. Recording control — pre-call gate first, post-call webhook second

**Revised.** The original draft of this document treated the post-call
webhook (below) as the way we'd confirm recording state — i.e., accept the
call, then find out afterward whether recording matched our policy. That
is backwards for something CLAUDE.md already flags as needing legal/consent
review before ever being switched on: by the time a mismatch is detected
post-call, the call has already happened, possibly recorded when it
shouldn't have been. **Recording control must be a precondition for
accepting calls, not a fact we learn afterward.**

ElevenLabs exposes agent-level **Privacy** settings (dashboard: agent →
Advanced tab → Data Retention section) covering:
- **Audio Saving** — whether call audio recordings are stored at all.
- **Retention period** — how long transcripts/recordings are kept (default
  2 years).
- **Zero Retention Mode** — no PII logged or stored, at all, post-call
  (per-agent, or workspace-wide on Enterprise).

There is a `GET /v1/convai/agents/:agent_id` endpoint that returns the
agent's `conversation_config` — the same object the CLI versions as JSON
(§1) — which should include these privacy fields, since they're part of
the agent's configuration. **I could not confirm the exact field
names/schema for the privacy block in the GET response** from what was
available to fetch; this needs a real API call against a real agent to
verify before implementation, not an assumed field path.

**Revised again this round: startup-only verification has a drift gap.**
Checking once at startup (or once per deploy) leaves a window — someone
with dashboard access changes the agent's Audio Saving/retention setting
five minutes after our backend last checked, and every call in between
runs on unverified assumptions until the next restart. The instruction
behind this revision was explicit: either verify on every inbound call
admission, or determine whether ElevenLabs config can be locked/protected
from being changed independently of our deploy process. Both were
investigated directly rather than picking one by default.

**Locking/protecting agent config independently of deploys: not found.**
ElevenLabs' access-control surface is about *who can call the API*
(API key scope restriction, IP allowlisting, credit quotas, service-account
keys that don't expire when an individual's access changes) — not about
making a specific agent's configuration immutable or requiring it to only
change through our own deploy pipeline. Nothing resembling a "config lock"
or change-protection feature was found. This means the burden falls on the
other option: **verify on every call**, not just at startup.

**What "verify on every call" actually requires:** our own backend has to
be in a position to check before a call is treated as accepted — which
only works if we're actually in the call-admission path. As it happens,
§4's transfer-execution redesign may already put us there: if our backend
ends up receiving Twilio's initial inbound-call webhook directly (to
capture the Call SID for later transfer control), that is also the natural
place to synchronously check the agent's privacy/recording config via
`GET /v1/convai/agents/:agent_id` before bridging the call to ElevenLabs at
all — one piece of infrastructure serving both needs, not two separate
systems. If §4 resolves *without* needing that (i.e. tool-call payloads
already carry enough to control transfers without us fronting the initial
webhook), then true per-call verification has no natural hook to attach to,
and the fallback is **short-interval periodic re-verification** (e.g. every
few minutes, still far tighter than once-per-deploy) — strictly weaker
than genuine per-call checking, and that gap should be stated plainly to
whoever signs off on this, not glossed over.

This is a second, independent reason (beyond §4's own reasoning) to resolve
whether our backend needs to front the initial Twilio webhook before
implementation starts, rather than deciding §4 and §5 as if they were
unrelated questions.

Three outcomes either way, unchanged from the prior revision:
- **Match** → proceed normally.
- **Mismatch** → refuse to accept calls. This extends the same fail-closed
  pattern already established in `src/index.ts` (`classifyEnvironment()`:
  when the safety-relevant state can't be confirmed safe, treat it as
  unsafe, never the reverse) to a new safety-relevant state: recording
  configuration.
- **Can't verify** (API error, unrecognized field, agent not found) → also
  refuse to accept calls. An unverifiable state is not a safe default any
  more than a mismatched one is.

The post-call webhook (below) **remains in the design, but demoted to a
secondary confirmation** — a way to catch drift the periodic/per-call check
somehow missed, not the primary control. If the two ever disagree, that
disagreement is itself worth alerting on.

Sources: [Privacy](https://elevenlabs.io/docs/eleven-agents/customization/privacy), [Get agent](https://elevenlabs.io/docs/api-reference/agents/get), [API Keys](https://elevenlabs.io/docs/overview/administration/workspaces/api-keys), [Agent authentication](https://elevenlabs.io/docs/eleven-agents/customization/authentication)

---

## 5a. Post-call webhook payload and authentication

ElevenLabs sends up to three distinct webhook types after a call:

**`post_call_transcription`** (the main one) — top-level `type`, `data`,
`event_timestamp`. `data` includes:
- Identifiers: `agent_id`, `agent_name`, `conversation_id`, `user_id`, `version_id`
- Full transcript: every turn, speaker role, message text, timing, performance metrics
- Metadata: call duration, cost (in cents), deletion settings, feedback scores, **termination reason**
- Analysis: evaluation results, data-collection outcomes, call success status, a transcript summary
- `conversation_initiation_client_data`: prompt overrides, voice settings, dynamic variables, branch info
- Audio-availability flags (`has_audio`, `has_user_audio`, `has_response_audio`)

**`post_call_audio`** — minimal: `agent_id`, `conversation_id`,
`full_audio` (base64-encoded MP3 of the whole call).

**`call_initiation_failure`** — `agent_id`, `conversation_id`,
`failure_reason` (busy/no-answer/unknown), plus Twilio/SIP-specific
metadata.

**Authentication — this one is properly documented and solid**: HMAC-SHA256
via an `ElevenLabs-Signature` header, formatted as
`t={unix_timestamp},v0={hex_signature}`, signing `{timestamp}.{rawBody}`.
Both the JS and Python SDKs expose a `constructEvent`/`construct_event`
helper that verifies the signature *and* validates the timestamp (replay
protection) in one call, given the raw body, the signature header, and our
stored webhook secret. ElevenLabs also publishes static egress IPs for
optional IP allowlisting as defense-in-depth alongside the signature check.
Our endpoint should return HTTP 200 on success.

This is meaningfully stronger than what's documented for mid-call webhook
tools (§3) — worth remembering when writing the two receiving routes, since
they should not be treated as equally trustworthy by default.

Source: [Post-call webhooks](https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks)

---

## 6. Interruption handling and "sound less robotic" controls

Configured under the agent's **Conversation flow** / **Advanced** settings:

- **Interruptions** (on/off) — whether the caller can interrupt the agent
  mid-speech. Docs explicitly recommend disabling this for anything where
  "message completion is critical (e.g., terms and conditions, safety
  information)" — worth remembering for any required disclosure language
  once that's written.
- **Turn timeout** (`turn_timeout`, 1–30s) — how long the agent waits
  during caller silence before responding. Shorter (5–10s) for casual
  exchanges, longer (10–30s) when the caller might need time to think
  (e.g. mid-qualification questions).
- **Turn eagerness** (`turn_eagerness`: eager / normal / patient) — how
  quickly the agent jumps in generally.
- **Soft timeout** — if the LLM is slow to respond, the agent speaks a
  filler ("Hmm...", "Let me think...") after a configurable delay
  (0.5–8.0s, default 3.0s), either a fixed phrase or an LLM-generated
  contextual one. This is explicitly the "avoid dead air / sound less
  robotic" lever.
- Underlying all of this: a real-time turn-taking model (built on their
  Scribe v2 Realtime ASR) that reads conversational cues (fillers like "um",
  emotional tone, speech pattern) rather than relying on a hard silence
  threshold — this is what actually produces natural-feeling turn-taking,
  and the settings above tune it rather than replace it.

Source: [Conversation flow](https://elevenlabs.io/docs/eleven-agents/customization/conversation-flow)

---

## 7. SMS/email provider — don't assume equivalence

No SMS or email provider is chosen yet (Twilio is only a placeholder in
`.env.example`, explicitly flagged there as *not* a confirmed decision;
no email provider is even named). Per your instruction: once we're closer
to actually picking one, this document (or a follow-up) needs a dedicated
check of that specific provider's:
- **Webhook authentication** — signature scheme, replay protection, and
  whether it matches the rigor we're assuming for ElevenLabs' post-call
  webhooks (§5a), since our `RECORDING_LEGAL_REVIEW_*`/approval-fingerprint
  patterns already assume genuine, verifiable webhook sources.
- **Delivery-status reporting** — whether failed sends are reported via
  webhook, polling, or not at all, since `URGENT_CATEGORIES` already
  includes `failed_transfer` and notification failures are the kind of
  thing this pilot needs to know about, not silently swallow.
- **Telephony capabilities**, if the same provider is also being considered
  for the phone number (§2) — SMS-only providers and full-telephony
  providers are not interchangeable.

Not researched further here since no provider is chosen yet — flagging so
this isn't accidentally skipped later.

---

## Recommended architecture

### What lives where

| Concern | Lives in ElevenLabs config | Lives in our backend |
|---|---|---|
| System prompt, voice, LLM settings | ✅ (via CLI, version-controlled) | — |
| FAQ answer text/approval | Referenced by prompt | ✅ `config.ts` remains the source of truth; prompt should quote/reference approved answers, not duplicate-and-drift them |
| Recording/retention configuration | Agent Privacy settings (Audio Saving, retention) | ✅ verified against `config.callHandling.callsRecorded`/`config.data.retentionDays` — ideally on every call admission, or at minimum short-interval periodic re-checks, not just at startup (§5, no config-lock mechanism was found) |
| Caller classification | Live signal generated during the call | ✅ **live, mid-call**, via `request_transfer`'s `caller_category`/`confidence` inputs (§4) — re-validated against `ALLOWED_CALLER_CATEGORIES`, malformed/low-confidence → `unclear`; the post-call webhook's transcript/analysis is the durable record afterward, not the first time classification happens |
| Qualification logic | Evidence generated during the call | ✅ **live, mid-call**, re-derived from `qualification_evidence` against `BUYER_QUALIFICATION_RULE`/`SELLER_QUALIFICATION_RULE` at the moment a transfer is requested (§4), and finalized again from the full post-call transcript |
| Transfer execution | — (no live per-call tool-gating capability found — see §4) | ✅ **reversed this revision**: our backend executes the transfer directly via Twilio's API after live authorization, rather than the agent invoking an ElevenLabs-side tool — contingent on §3's authentication blocker being resolved first |
| Transfer/notification hours enforcement | — | ✅ `config.ts` already validates these; recomputed from real server time at the moment of each transfer request, not fed in once at conversation start |
| Notifications (SMS/email to Bo) | — | ✅ transactional outbox: intent persisted transactionally, a separate worker sends and records delivery status, retried with a stable provider idempotency key (see below) — not "same DB transaction as the send," which isn't achievable |
| Recording/transcript/summary storage | ElevenLabs generates it | ✅ our backend receives it via post-call webhook, stores per `config.data` retention settings; the pre-call/periodic gate above is the primary recording control, this is the secondary confirmation |
| Retention enforcement | — | ✅ still unbuilt — a deletion worker against `DATA_RETENTION_DAYS`, separate from this integration |
| Idempotency for pure DB side effects | — | ✅ event key + DB write in one transaction (lead/call-record inserts) — correct here, since no external call is involved |
| Idempotency for notification sends | — | ✅ transactional outbox pattern (see below) — an external API call cannot be atomic with a DB transaction, so this is a different mechanism from the row above, not the same one |

### Idempotency for webhook-driven side effects

Both the post-call webhook and any side-effecting mid-call tool call are
deliveries over a network, subject to retry — ElevenLabs' own
retry/redelivery guarantee isn't explicitly confirmed in what was available
to research here, but treating webhook delivery as at-least-once (the
standard assumption for this class of system — Stripe, GitHub, Twilio all
work this way) is cheap to build for regardless of the exact guarantee, and
expensive to have skipped if a duplicate ever arrives.

**The previous revision's design was wrong for one specific class of side
effect.** It proposed putting the idempotency-key insert and "the side
effect" in the same database transaction, as a single pattern covering
both DB writes (lead insert) and notification sends (SMS/email). That's
fine for the former and incorrect for the latter: **an external API call
to an SMS/email provider cannot participate in a database transaction.**
There is no way to roll back a Twilio API call if the surrounding
transaction later fails, and holding a DB transaction open while waiting on
a network call to a third party is its own reliability problem. These need
two different patterns, not one.

**Pure database side effects** (e.g. inserting the call record and lead):
the original design is fine here — event-key insert
(`(webhook_type, conversation_id)`, unique constraint) and the DB write in
the same transaction, so a retried delivery either hits the constraint
violation (already processed, skip) or the whole transaction hasn't
happened yet (proceeds normally). No external call is involved, so
transactional atomicity is achievable and correct.

**Notification sends (external API calls): transactional outbox pattern
instead.**
1. In the **same transaction** as the other call-processing side effects
   (lead insert, etc.), insert a row into a `notification_outbox` table:
   status `pending`, a **stable idempotency key** (derived from something
   like `(conversation_id, notification_type)`, not randomly generated per
   attempt), recipient, payload, `attempts: 0`. This is persisting *intent
   to notify* — not sending anything yet. Since this is a pure DB write, it
   participates in the transaction correctly, unlike the send itself.
2. A **separate worker** (polling the outbox for `pending` rows, or
   triggered by a DB notification/queue) picks up each row and calls the
   actual SMS/email provider's API, passing the stable idempotency key to
   the provider **if the provider supports idempotency keys** (needs
   confirming for whichever provider is chosen — see §7; this is exactly
   the kind of provider-specific capability that section already says not
   to assume).
3. The worker updates the outbox row's status (`sent`/`failed`),
   provider message ID, and timestamp **after** the external call returns —
   in its own transaction, separate from step 1, since the external call
   already happened by this point and there's nothing left to roll back.
4. On failure (timeout, 5xx, ambiguous result), the worker retries later
   with backoff, **reusing the same stable idempotency key each time** —
   so if the first attempt actually succeeded but we couldn't confirm it
   (e.g. we timed out waiting for the provider's response), a
   idempotency-key-aware provider won't double-send on retry.

This decouples "did we decide to notify" (transactional, reliable, decided
once) from "did we actually send it" (best-effort, retryable, monitorable)
— the standard shape for this exact problem, not something novel. It also
means a notification failure is visible and retriable state in our own
database (`notification_outbox` rows stuck in `pending`/`failed`), not a
silently-dropped side effect of a webhook handler that happened to throw.

### Call flow

```
RECORDING VERIFICATION (ideally per-call-admission; periodic fallback if not):
  Our backend ──GET /v1/convai/agents/:id──▶ ElevenLabs
              ◀── conversation_config (privacy/recording) ──
  Compare to config.callHandling.callsRecorded / config.data.retentionDays.
  Mismatch or unverifiable → REFUSE TO ACCEPT CALLS (fail closed).
  Match → proceed.  [No config-lock mechanism exists — see §5 — so this
                      check's frequency is what actually bounds the drift
                      window, not a one-time startup check.]
        │
        ▼
Caller
  │  dials pilot number
  ▼
Twilio number  ──(native integration OR our own webhook, if §4/§5 require
  │              fronting call setup for Call-SID capture) ──▶  ElevenLabs Agent
  │                                                                       │
  │                                          mid-call: agent invokes     │
  │                                          our webhook tools (e.g.     │
  │                                          save_caller_info, check     │
  │                                          FAQ) ◀───────────────────────┤
  │                                                    │                 │
  │                                                    ▼                 │
  │                                          Our backend (Fastify)       │
  │                                          — validates, applies rules, │
  │                                            persists idempotency key  │
  │                                            + DB write in 1 txn,      │
  │                                            responds to tool call     │
  │                                            [AUTH BLOCKED — §3: no    │
  │                                             signed-request scheme    │
  │                                             confirmed for mid-call   │
  │                                             tool calls; a static     │
  │                                             shared header is NOT     │
  │                                             acceptable here]         │
  │                                                    │                 │
  │                                          agent requests transfer? ──┤
  │                                          calls request_transfer      │
  │                                          (LIVE: re-validates         │
  │                                           category/confidence/       │
  │                                           qualification evidence,    │
  │                                           recomputes transfer-hours  │
  │                                           from real server time —    │
  │                                           nothing cached from call   │
  │                                           start)                     │
  │                                                    │                 │
  │                                          allowed? ────────────────── ┤
  │                                          OUR BACKEND calls Twilio's  │
  │                                          API directly to redirect    │
  │                                          the live call — no          │
  │                                          ElevenLabs-side transfer    │
  │                                          tool involved (reversed     │
  │                                          from the prior revision;    │
  │                                          needs the live Twilio Call  │
  │                                          SID — see §4, unresolved)   │
  │                                                                      ▼
  │                                                              Bo's phone (transfer)
  │
  │  call ends
  ▼
ElevenLabs ──(post_call_transcription webhook, HMAC-signed)──▶ Our backend
                                                                      │
                                                    persist idempotency key
                                                    (webhook_type, conversation_id)
                                                    + DB writes, in 1 transaction ▼
                                                          ┌───────────┼───────────┐
                                                          ▼           ▼           ▼
                                                     Classify    Qualify      Store in
                                                     caller      lead         Supabase
                                                     (final     (final       (secondary
                                                      record)    record)      recording
                                                          │           │       confirmation)
                                                          └─────┬─────┘           │
                                                                ▼                 │
                                                    Qualified/urgent?              │
                                                    Insert notification_outbox     │
                                                    row (status: pending) —        │
                                                    SAME transaction as above.     │
                                                    No external call here.         │
                                                                │                 │
                                                                ▼                 ▼
                                                    ┌─────────────────────┐  Retention
                                                    │ Separate worker,    │  worker (unbuilt)
                                                    │ polls outbox,       │
                                                    │ THEN calls provider │
                                                    │ with stable         │
                                                    │ idempotency key,    │
                                                    │ updates row status  │
                                                    │ after (own txn)     │
                                                    └─────────────────────┘
                                                                │
                                                                ▼
                                                    SMS/email provider (TBD — §7)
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

    Note over BE,EL: Recording verification — per-call-admission ideally,<br/>periodic fallback otherwise (no config-lock exists)
    BE->>EL: GET agent (conversation_config)
    EL-->>BE: privacy/recording settings
    alt Mismatch or unverifiable
        BE->>BE: Refuse to accept calls
    else Match
        Caller->>Twilio: Dials pilot number
        Twilio->>EL: Call handoff (native integration, or via our backend if Call-SID capture requires it — §4)
        loop Live conversation
            Note over EL,BE: AUTH BLOCKED (§3) until signed-request<br/>verification confirmed — not a static header
            EL->>BE: Webhook tool call (e.g. save_caller_info)
            BE->>BE: Idempotency key + DB write, 1 transaction
            BE-->>EL: Tool response
        end
        EL->>BE: request_transfer(category, confidence, qualification_evidence)
        BE->>BE: Re-validate live; recompute hours from real server time
        alt allowed
            BE->>Twilio: Backend calls Twilio API directly to redirect call
            Twilio->>Bo: Rings transfer number
        else not allowed
            BE-->>EL: reason (agent relays to caller)
        end
        Caller->>EL: Call ends
        EL->>BE: post_call_transcription webhook (HMAC-signed)
        BE->>DB: Idempotency key + call record + lead, 1 transaction
        opt Qualified or urgent
            BE->>DB: Insert notification_outbox row (pending), same transaction
        end
        Worker->>DB: Poll for pending outbox rows
        Worker->>Notif: Send, with stable idempotency key
        Notif-->>Worker: Delivery result
        Worker->>DB: Update outbox row status (separate transaction)
    end
```

### Open items this architecture depends on, not yet verified

Reordered this revision — the first three are now genuine **blockers**,
not "confirm during implementation" items, because the redesigns in §4/§5
actively depend on their answers rather than merely benefiting from them:

1. **[Blocker] Whether ElevenLabs signs mid-call webhook/server tool
   requests with a real timestamp+signature scheme**, or only supports a
   static shared header (§3). Re-researched three times this session with
   the same result: only the general "Webhooks" resource (post-call,
   batch STT) is documented as HMAC-signed; nothing found scoped to
   mid-call tool calls. Per instruction, a static header is not acceptable
   for `request_transfer` given it now directly triggers a live call
   redirect — **this endpoint is documented as blocked on implementation**
   until this is confirmed one way or the other.
2. **[Blocker] Whether ElevenLabs' tool-call payload includes the Twilio
   Call SID** (or enough metadata to obtain it) for an in-progress call
   (§4). If not, our backend likely needs to front Twilio's initial
   inbound-call webhook itself rather than rely on ElevenLabs' fully
   automatic native integration — which also changes §2's "simplest path"
   conclusion and feeds directly into item 3.
3. **[Blocker-adjacent] Whether true per-call recording verification is
   achievable**, which depends on item 2's answer (§5): if our backend
   ends up fronting the initial Twilio webhook for Call-SID capture, the
   same request is the natural place to verify recording config
   synchronously; if not, recording verification falls back to periodic
   re-checks, a strictly weaker guarantee that should be named as such
   rather than presented as equivalent.
4. Exact field names/schema for the privacy/recording block in the
   `GET /v1/convai/agents/:agent_id` response — needed either way to
   implement the recording-verification gate (§5).
5. Whether a transfer produces a distinguishable signal in the post-call
   payload, or (now) is instead directly known from our own Twilio API
   call's result — likely resolved by the §4 redesign itself, but the
   *combination* (Twilio-side outcome vs. ElevenLabs-side post-call
   metadata) hasn't been reconciled (§4).
6. Exact response-timeout duration and expected response shape for webhook
   tools generally, still unconfirmed (§3).
7. Whichever SMS/email provider gets chosen still needs its own dedicated
   check, including whether it supports provider-side idempotency keys
   (needed for the transactional outbox's retry logic) (§7).

Items 1–3 are genuinely blocking in a way the rest aren't: the transfer
redesign (§4) and the recording-verification redesign (§5) are both
**contingent on their answers**, not just improved by knowing them sooner.
Recommend resolving 1–3 before implementation starts, not during.

---

## Confirmation needed before implementation

This is analysis and a proposed architecture only — no code, no agent, no
ElevenLabs account access has been touched. Before starting implementation,
please confirm:

- **The "what lives where" split above**, especially the reversal:
  transfer execution now happens in our backend via Twilio's API directly,
  not via ElevenLabs' native "Transfer to number" tool — because no
  live per-call tool-gating mechanism was found (§4). This is a bigger
  build than the previous revision proposed; flagging that plainly rather
  than downplaying it.
- Twilio (not another telephony/SIP provider) for the phone number — still
  the simplest supported path, though §4's redesign may require more
  direct involvement in Twilio call setup than originally described (§2).
- **The recording-verification redesign** (§5): no config-lock mechanism
  exists, so the choice is genuine per-call verification (if we end up
  fronting Twilio's webhook per §4) or periodic re-checks (weaker,
  acknowledged as such) — not startup-only, either way.
- **The transactional outbox for notifications** (replacing the prior,
  incorrect "same DB transaction as the external call" design) — persist
  intent transactionally, send via a separate worker, retry with a stable
  provider idempotency key.
- **That `request_transfer` (and any other side-effecting webhook tool
  endpoint) is currently blocked on implementation** pending confirmation
  of real signed-request verification — not shipped with a static shared
  header as an interim measure.
- That items 4–7 above are acceptable to resolve empirically during
  implementation, while items 1–3 are resolved **before** implementation
  starts, given the architecture now depends on their answers rather than
  merely benefiting from them.

## Sources

- [ElevenLabs CLI](https://elevenlabs.io/docs/eleven-agents/operate/cli)
- [Agent versioning](https://elevenlabs.io/docs/eleven-agents/operate/versioning)
- [Quickstart](https://elevenlabs.io/docs/eleven-agents/quickstart)
- [Twilio native integration](https://elevenlabs.io/docs/eleven-agents/phone-numbers/twilio-integration/native-integration)
- [Connect Twilio to ElevenLabs Conversational AI Voice Agents](https://elevenlabs.io/agents/integrations/twilio)
- [SIP trunking](https://elevenlabs.io/docs/eleven-agents/phone-numbers/sip-trunking)
- [Webhook tools](https://elevenlabs.io/docs/eleven-agents/customization/tools/webhook-tools)
- [Server tools](https://elevenlabs.io/docs/agents-platform/customization/tools/server-tools)
- [Tools overview](https://elevenlabs.io/docs/agents-platform/customization/tools)
- [Post-call webhooks](https://elevenlabs.io/docs/eleven-agents/workflows/post-call-webhooks)
- [Conversation flow](https://elevenlabs.io/docs/eleven-agents/customization/conversation-flow)
- [Webhook Verification | elevenlabs-js (DeepWiki)](https://deepwiki.com/elevenlabs/elevenlabs-js/10.2-webhook-verification)
- [Privacy](https://elevenlabs.io/docs/eleven-agents/customization/privacy)
- [Retention](https://elevenlabs.io/docs/eleven-agents/customization/privacy/retention)
- [Zero Retention Mode (per-agent)](https://elevenlabs.io/docs/eleven-agents/customization/privacy/zrm)
- [Get agent (API reference)](https://elevenlabs.io/docs/api-reference/agents/get)
- [System tools](https://elevenlabs.io/docs/eleven-agents/customization/tools/system-tools)
- [Transfer to number](https://elevenlabs.io/docs/eleven-agents/customization/tools/system-tools/transfer-to-number)
- [Personalization / Overrides](https://elevenlabs.io/docs/eleven-agents/customization/personalization/overrides)
- [Agent Customization | elevenlabs-docs (DeepWiki)](https://deepwiki.com/elevenlabs/elevenlabs-docs/3.2-agent-customization)
- [API Keys](https://elevenlabs.io/docs/overview/administration/workspaces/api-keys)
- [Agent authentication](https://elevenlabs.io/docs/eleven-agents/customization/authentication)
