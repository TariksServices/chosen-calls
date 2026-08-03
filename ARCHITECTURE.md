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

## Bottom line: is this workable with the current ElevenLabs API?

**Yes — with one open question that genuinely could change that answer,
and it's not a design choice, it's a fact about the platform this document
cannot determine without a real account.**

Everything else researched has a real, workable answer:
- Agent config can live in our repo, version-controlled (§1).
- The phone number path is Twilio + native integration, unchanged (§2).
- The mechanical blocker on transfer execution (getting a trustworthy Call
  SID) is resolved — the Twilio personalization webhook provides it
  synchronously at call setup (§4).
- Recording verification can happen per-call, not just periodically — with
  one real, confirmed limitation: it can shape the conversation, not
  reject the call outright (§5). Workable, just weaker than "refuse the
  connection."
- Notification idempotency has a correct, standard design (transactional
  outbox) once the flawed "same transaction as the external call" idea was
  dropped (§4/Recommended architecture).

**The one unresolved question that could actually make this unworkable as
designed:** whether ElevenLabs cryptographically signs mid-call
webhook/server tool requests at all (§3). Researched four times now
(across this session and the last), always landing on the same
documented answer — HMAC signing exists for post-call webhooks, not
confirmed for mid-call tool calls — but "not documented" isn't the same as
"confirmed absent." If it turns out there is no way to verify these
requests genuinely came from ElevenLabs, that doesn't just weaken one
endpoint — it undermines trusting *any* mid-call tool call, including
`record_answer`, `lookup_caller`, and `request_transfer` itself, which
this whole revision's redesign (§4) depends on. That would need a real
follow-up decision — not a design problem to solve with more architecture,
but a platform-capability question with a yes/no answer we don't have yet.

Separately, and not a platform limitation at all: **two of the five fixed
transfer categories (`callback_from_bo`, `bo_requested_transfer`) have no
independent evidence source until a new Bo-populated registry exists**
(§4). That's a gap in our own system's design, fully within our control to
close, and shouldn't be confused with the ElevenLabs-side question above.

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

**Qualifier from the previous revision, now resolved.** §4 previously
speculated we might need to front Twilio's own inbound webhook ourselves to
capture the Call SID, which would have meaningfully complicated this
"simplest path" conclusion. Direct research (see §4) found ElevenLabs'
**Twilio personalization webhook** — a synchronous, call-setup-time webhook
*we* configure, that hands us the Call SID before the conversation starts —
so the fully-automatic native integration described above still holds. We
add one webhook endpoint of our own (the personalization callback), not a
parallel Twilio-webhook-handling system. That endpoint's own authentication
is unconfirmed, same gap as §3 — see §4 for detail.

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

The agent still only ever *requests* a transfer via a webhook tool call —
now redesigned in full below (inputs, evidence model, and confidence
handling all revised this round; the prior draft's `caller_category`/
`confidence`/`qualification_evidence` inputs sent alongside the request
and trusted at face value are superseded). What our backend does with that
request: performs live re-validation (against **stored evidence it already
has**, not anything the agent asserts in the moment — see below),
transfer-hours eligibility from real server time, and, **if and only if
authorized, executes the transfer itself** by calling Twilio's REST API
directly to redirect the in-progress call to the transfer number. The
response back to the agent is purely informational (e.g. "transfer in
progress" / "not eligible right now, continue the conversation") — the
agent has no tool it can invoke that performs a transfer on its own, so
there is nothing for it to skip or misorder. This closes the
"prompt-enforced, not code-enforced" gap the prior design honestly flagged
and left open, rather than mitigating it.

### Transfer category vocabulary — covering all five documented scenarios, not two

**The prior design only actually worked for two of the five fixed
immediate-transfer categories.** `caller_category` (from the broader
7-value classification taxonomy) plus `qualification_evidence` naturally
maps onto `qualified_buyer`/`qualified_seller` — but `existing_client_urgent`,
`callback_from_bo`, and `bo_requested_transfer` aren't about buyer/seller
qualification at all, and had no real representation in that design.
Redesigned:

`request_transfer`'s primary input is now **`transfer_category`** — the
agent must assert exactly one of the five values from
`ALLOWED_TRANSFER_CATEGORIES` directly (not the broader caller-category
taxonomy), and our backend validates *differently* depending on which:

- **`qualified_buyer`** / **`qualified_seller`** — validated against
  `BUYER_QUALIFICATION_RULE`/`SELLER_QUALIFICATION_RULE`, from stored
  answer events (see next section) — same substance as the prior design,
  now fed from a trustworthy source instead of an agent-authored summary.
- **`existing_client_urgent`** — needs two independent pieces of evidence:
  (a) that the caller is an existing client, (b) that the matter is
  urgent. Proposed: a new `lookup_caller` tool, called by the agent early
  in the conversation, that our backend executes against **our own stored
  client data** (looked up by caller phone number, itself known from the
  Twilio personalization webhook in §4 above — not something the agent has
  to ask for or assert) and returns a match/no-match. The match result is
  itself a stored, backend-generated event, not an agent claim. Urgency
  can be represented the same way required-question answers are (see next
  section). **Honest gap: this depends on a client-matching store existing
  at all.** CLAUDE.md's open questions (Section 20) don't yet say whether
  Bo uses a CRM or how existing clients would be identified — this is a
  business decision this document cannot make, only note as a prerequisite.
- **`callback_from_bo`** / **`bo_requested_transfer`** — these are
  fundamentally different from the other three: they describe a **prior
  arrangement Bo made outside this call**, not something the caller can
  produce in-call evidence for. There is nothing in this conversation for
  our backend to independently verify against, no matter how rigorously we
  validate stored answer events, unless a record of that prior arrangement
  already exists somewhere our backend can check. **This is not an
  ElevenLabs platform gap — it's a missing piece of our own system**: a
  registry Bo populates in advance (e.g. "expect a callback from +1
  555-0100 within 24 hours, category `callback_from_bo`") that
  `request_transfer` can look up by caller phone number, the same way
  `lookup_caller` would. **Until that registry exists, these two
  categories cannot be verified against independent evidence at all** —
  they would have to either be excluded from *immediate* transfer (routed
  to a human review path instead) or accepted on the agent's assertion
  alone, which is precisely the kind of trust-the-model-summary problem
  this whole revision was asked to eliminate for the other categories.
  Flagging this plainly rather than quietly deciding it: **this needs
  Bo's input and a small new piece of infrastructure, not a backend
  redesign.**

### Verifying stored, schema-validated answer events — not an agent-authored summary

**The prior design's `qualification_evidence` was an object the agent
constructed and sent along with the transfer request — effectively asking
the backend to trust the model's own summary of what it thinks it heard.**
Redesigned: our backend never trusts anything the agent asserts about past
conversation content at the moment of a transfer request. Instead:

1. **A new `record_answer` webhook tool**, called by the agent
   incrementally *as* each qualification question is actually answered
   during the call — not batched at the end. Its schema requires
   `question` (validated against `ALLOWED_BUYER_QUESTIONS`/
   `ALLOWED_SELLER_QUESTIONS` — malformed/unknown question names rejected
   at the API boundary, not silently accepted) and `answer` (the caller's
   response, as text). Each call is persisted immediately as an
   append-only, timestamped row keyed by `conversation_id` — a durable,
   independently-inspectable record of what was actually collected, built
   up *before* any transfer is ever requested.
2. When `request_transfer` fires, our backend does **not** read anything
   from the request payload as evidence. It queries **its own stored
   `record_answer` rows for that `conversation_id`** and re-derives
   qualification status directly against `BUYER_QUALIFICATION_RULE`/
   `SELLER_QUALIFICATION_RULE` — the same re-derivation the prior design
   already specified, now pointed at a trustworthy source instead of an
   LLM-authored object.
3. This also gives the post-call record (§5a) something concrete to
   reconcile against: the full post-call transcript should be consistent
   with the incrementally-recorded `record_answer` rows for the same
   `conversation_id` — a mismatch between "what was recorded during the
   call" and "what the full transcript actually shows" is itself worth
   detecting and alerting on, not just trusting either source blindly.

**What this doesn't solve on its own:** a `record_answer` call is still
something the *agent* chooses to make, driven by its system prompt — the
model could still fail to record an answer it heard, or record one that
doesn't quite match what the caller said. What this redesign removes is
the specific failure mode of *trusting a post-hoc summary asserted at the
moment of highest stakes (the transfer decision)* — errors now have to
happen at the point of recording, immediately checkable against the
transcript afterward, rather than being invisibly bundled into a
transfer-time claim.

### Confidence scale and threshold — defined, and readiness-fingerprint-governed

**The prior design referenced "confidence" without ever defining its
scale or what counts as too low.** Defined here, as a config-level
decision (not implemented in `config.ts` this round — this is a design
proposal for the next implementation phase, matching the pattern already
established for every other safety-critical setting):

- **Scale: `0.0`–`1.0`**, continuous. Chosen because it's the conventional
  range for this kind of score, trivially validated (`Number.isFinite(x)
  && x >= 0 && x <= 1`), and matches whatever confidence signal the
  `lookup_caller`/classification mechanism actually produces without
  needing a translation layer.
- **Threshold**: a new setting — proposed name `TRANSFER_CONFIDENCE_THRESHOLD`
  — below which a `transfer_category` assertion (whichever of the five it
  is) is treated as `unclear` and the transfer is denied regardless of
  what else checks out. Exact default value is a business decision for Bo,
  not something to invent here — but the *mechanism* is fully specified:
  validated in `config.ts` as a float in `[0, 1]`, no fallback default that
  lets it silently apply if unset (matching this file's existing "no
  implicit safe default" convention).
- **Governed exactly like other safety-critical settings**: folded into
  the readiness-fingerprint computation the same way `TRANSFER_HOURS_*`,
  qualification rules, and recording settings already are, so changing
  this threshold after Bo's sign-off invalidates the prior approval and
  requires re-approval — a lowered threshold (more transfers go through on
  shakier confidence) is exactly the kind of change that should never be
  able to drift in silently.

**This closes one gap while depending on another that isn't closed yet:**
`request_transfer` is itself a webhook tool call, and per §3, mid-call
webhook tool authentication is documented here as **blocked** pending
confirmation of real signed-request verification — a static shared header
is explicitly not acceptable for an endpoint that now directly triggers a
live call redirect. This entire redesign is contingent on §3's blocker
being resolved; it isn't a separate, independent risk.

**What this requires, mechanically — researched directly this revision,
not assumed.** The question was whether ElevenLabs provides any way to
resolve a live `conversation_id`/tool call back to an authenticated,
trustworthy call reference (the Twilio Call SID) our backend can act on.
**Answer: yes — via the Twilio personalization webhook, a mechanism
distinct from the mid-call tool-call webhook in §3.**

When a Twilio call comes in for an agent using the native integration,
ElevenLabs calls a webhook URL we configure — **synchronously, during call
setup, before the conversation starts** ("the system uses Twilio's
connection/dialing period to fetch webhook data in parallel," so the
caller hears a normal ringing/connecting sound while this happens). The
request includes `caller_id`, `agent_id`, `called_number`, and **`call_sid`**
— the exact Twilio Call SID for this specific in-progress call. Our
response must include `dynamic_variables` and may include a
`conversation_config_override` (prompt, first message, language, voice,
etc.).

This resolves the mechanical blocker: **our backend does not need to front
Twilio's own inbound webhook.** We register this personalization webhook
URL with ElevenLabs' Twilio integration, and when it fires, we persist a
`conversation_id` ↔ `call_sid` mapping in our own database before the
conversation ever starts. Later, when `request_transfer` fires mid-call
(carrying `conversation_id`, confirmed in §3), we look up the stored
`call_sid` and call Twilio's REST API (`POST /Calls/{CallSid}`) to redirect
the live call ourselves — no dependency on the mid-call tool payload
carrying telephony metadata directly.

**What is NOT confirmed:** this webhook's own authentication. The
documentation says only to "use HTTPS endpoints" and "implement
authentication using request headers, with secrets managed through
ElevenLabs' settings" — no HMAC or timestamp-based signature scheme is
documented for it, same gap as the mid-call tool-call webhook in §3, and
a **separate, third authentication surface** from the two already
discussed (post-call webhooks: HMAC-signed, solid; mid-call tool calls:
static header only, blocked). This webhook's authentication needs the same
scrutiny §3 already applies before depending on it for something as
consequential as establishing the `conversation_id` ↔ `call_sid` mapping
the whole transfer redesign now depends on.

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

**What "verify on every call" actually requires — researched directly this
revision.** The question was whether ElevenLabs offers any way to verify
recording/privacy state synchronously at call admission, not just via
periodic polling. Per §4's finding, our backend now has a real,
synchronous hook at call-setup time: the **Twilio personalization
webhook**, fired before the conversation starts, which we could use to
call `GET /v1/convai/agents/:agent_id` and check recording config right
then — genuinely per-call, not periodic.

**But this only gets us a checkpoint, not a veto — and that distinction
matters.** The personalization webhook's documented response fields are
`dynamic_variables` (required), `conversation_config_override` (prompt,
first message, language, voice), `branch_id`, `environment`. **There is no
documented field or mechanism for rejecting the call outright.** The
caller has already been connected (they hear ringing/connecting sound
while this webhook runs) — this webhook can shape what happens next, but
does not appear able to prevent the call from being answered.

So per-call verification is achievable, but "refuse to accept calls" needs
a fallback short of true call rejection:
- **If recording config matches**: proceed with the normal
  `conversation_config_override` (or none).
- **If it doesn't match, or can't be verified**: the best available lever,
  absent a real reject mechanism, is overriding the conversation config to
  something that ends the call immediately and safely (e.g. `first_message`
  set to a brief apology, prompt instructing an immediate use of the "End
  call" system tool) — the call is technically answered, but never
  proceeds into a substantive conversation. This is a real degradation from
  the "refuse to accept calls" framing used elsewhere in this document
  (`src/index.ts`'s fail-closed pattern can refuse a TCP connection
  outright; this cannot) — **stated plainly, not glossed over: this is the
  one place in this architecture where "fail closed" means "immediately
  abort via conversation content," not "never connect at all."**

This is a real, confirmed platform limitation, not an assumption filled in
to make the design work — flagged here as exactly that.

Three outcomes, revised to reflect the above:
- **Match** → proceed normally.
- **Mismatch** → immediately abort the call via `conversation_config_override`
  (not a true admission refusal — see above). This extends the same
  fail-closed *intent* already established in `src/index.ts`
  (`classifyEnvironment()`: when the safety-relevant state can't be
  confirmed safe, treat it as unsafe, never the reverse) to a new
  safety-relevant state: recording configuration — but the *mechanism*
  available here is weaker than that pattern's clean connection refusal.
- **Can't verify** (API error, unrecognized field, agent not found) → same
  abort-via-config-override response. An unverifiable state is not a safe
  default any more than a mismatched one is.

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
| Transfer category assertion | Agent asserts one of the 5 `ALLOWED_TRANSFER_CATEGORIES` via `request_transfer` (§4) | ✅ re-validated against the fixed 5-value allowlist; anything else rejected outright, never passed through |
| Qualification/urgency/identity evidence | Collected incrementally via `record_answer`/`lookup_caller` during the call (§4) | ✅ **stored, schema-validated events**, not an agent-authored summary — re-derived from our own DB rows at transfer-request time against `BUYER_QUALIFICATION_RULE`/`SELLER_QUALIFICATION_RULE`, and finalized again from the full post-call transcript |
| `callback_from_bo` / `bo_requested_transfer` evidence | — | ⚠️ **unbuilt**: needs a Bo-populated prior-arrangement registry (§4) — until it exists, these two categories have no independent evidence source at all |
| Confidence scale/threshold | — | ✅ **defined this revision**: `0.0`–`1.0`, new `TRANSFER_CONFIDENCE_THRESHOLD` setting, folded into the readiness fingerprint like other safety-critical settings (§4) — proposed, not yet added to `config.ts` |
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
CALL SETUP (Twilio personalization webhook — synchronous, confirmed this revision):
  Twilio ──(dialing/ringing in progress)──▶ ElevenLabs ──▶ Our backend
  Request: caller_id, agent_id, called_number, call_sid
  Our backend persists conversation_id ↔ call_sid mapping.
  [Recording check can happen HERE too — but response can only shape
   conversation_config_override, NOT reject the call outright (confirmed
   this revision — see §5). Mismatch → override config to abort via
   agent behavior, not a true connection refusal.]
  Response: dynamic_variables (required), conversation_config_override (optional)
  [This webhook's OWN auth is unconfirmed — same open question as §3]
        │
        ▼
Caller ──dials──▶ Twilio number ──(native integration)──▶ ElevenLabs Agent
                                                                       │
                                          mid-call: agent invokes     │
                                          record_answer as each       │
                                          qualification question is   │
                                          answered (schema-validated,  │
                                          persisted immediately —      │
                                          NOT batched at the end)      │
                                          lookup_caller (existing-     │
                                          client match, backend-       │
                                          generated, not agent claim)  │
                                          + other webhook tools ◀──────┤
                                                    │                 │
                                                    ▼                 │
                                          Our backend (Fastify)       │
                                          — validates, applies rules, │
                                            persists idempotency key  │
                                            + DB write in 1 txn,      │
                                            responds to tool call     │
                                            [AUTH BLOCKED — §3: no    │
                                             signed-request scheme    │
                                             confirmed for mid-call   │
                                             tool calls; a static     │
                                             shared header is NOT     │
                                             acceptable here]         │
                                                    │                 │
                                          agent requests transfer? ──┤
                                          calls request_transfer(     │
                                            transfer_category,        │
                                            confidence)               │
                                          — ONE of the 5 fixed        │
                                          categories, not a free-form │
                                          claim                        │
                                                    │                 │
                                          Our backend, LIVE:           │
                                          - confidence >= threshold?   │
                                            (else: unclear, deny)      │
                                          - re-derive from STORED      │
                                            record_answer/lookup_caller│
                                            rows for this conversation_id
                                            — never from anything in  │
                                            the request itself         │
                                          - callback_from_bo /         │
                                            bo_requested_transfer:      │
                                            check Bo's prior-arrangement│
                                            registry (UNBUILT — no      │
                                            evidence source exists yet) │
                                          - recompute transfer-hours    │
                                            from real server time       │
                                                    │                 │
                                          allowed? ────────────────── ┤
                                          OUR BACKEND calls Twilio's  │
                                          API directly (using the      │
                                          call_sid captured at setup)  │
                                          to redirect the live call —  │
                                          no ElevenLabs-side transfer  │
                                          tool involved                │
                                                                      ▼
                                                              Bo's phone (transfer)

  call ends
        │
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

    Note over Twilio,BE: Call setup — Twilio personalization webhook,<br/>synchronous, confirmed this revision. Auth unconfirmed.
    Caller->>Twilio: Dials pilot number
    Twilio->>EL: Dialing/ringing begins
    EL->>BE: caller_id, agent_id, called_number, call_sid
    BE->>DB: Persist conversation_id ↔ call_sid mapping
    Note over BE: Recording check possible here, but response can only<br/>shape conversation_config_override, NOT reject the call (§5)
    BE-->>EL: dynamic_variables (required), config_override (optional)
    EL->>Caller: Conversation begins
    loop Live conversation
        Note over EL,BE: AUTH BLOCKED (§3) until signed-request<br/>verification confirmed — not a static header
        EL->>BE: record_answer(question, answer) — as each question is answered
        BE->>DB: Idempotency key + append-only row, 1 transaction
        EL->>BE: lookup_caller(phone) — existing-client match
        BE->>DB: Query client records; store match result as backend-generated event
        BE-->>EL: Tool responses
    end
    EL->>BE: request_transfer(transfer_category, confidence)
    Note over BE: transfer_category is ONE of the 5 fixed values — not free-form
    BE->>BE: confidence >= TRANSFER_CONFIDENCE_THRESHOLD? else unclear, deny
    BE->>DB: Query stored record_answer/lookup_caller rows for this conversation_id
    Note over BE: qualified_buyer/seller: re-derive from stored rows.<br/>existing_client_urgent: stored client match + urgency.<br/>callback_from_bo/bo_requested_transfer: check prior-arrangement<br/>registry — UNBUILT, no evidence source exists yet.
    BE->>BE: Recompute transfer-hours eligibility from real server time
    alt allowed
        BE->>Twilio: Redirect call using stored call_sid
        Twilio->>Bo: Rings transfer number
    else not allowed
        BE-->>EL: reason (agent relays to caller)
    end
    Caller->>EL: Call ends
    EL->>BE: post_call_transcription webhook (HMAC-signed)
    BE->>DB: Idempotency key + call record + lead, 1 transaction
    Note over BE: Reconcile against record_answer rows for same<br/>conversation_id — mismatch is itself worth alerting on
    opt Qualified or urgent
        BE->>DB: Insert notification_outbox row (pending), same transaction
    end
    Worker->>DB: Poll for pending outbox rows
    Worker->>Notif: Send, with stable idempotency key
    Notif-->>Worker: Delivery result
    Worker->>DB: Update outbox row status (separate transaction)
```

### Open items this architecture depends on, not yet verified

Two of the three previous blockers are now **resolved**. One remains, and
this revision's design work surfaced new ones — not ElevenLabs-platform
gaps, but gaps in our own side of the system.

**Resolved this revision:**
- ~~Whether ElevenLabs' tool-call payload includes the Twilio Call SID~~ —
  resolved: it's delivered via the Twilio personalization webhook at call
  setup, not the mid-call tool-call payload. See §4.
- ~~Whether true per-call recording verification is achievable~~ —
  resolved, partially: yes, a synchronous per-call hook exists (the same
  personalization webhook), but it cannot reject a call outright, only
  shape conversation config. See §5.

**Still open:**

1. **[Blocker] Whether ElevenLabs signs mid-call webhook/server tool
   requests with a real timestamp+signature scheme**, or only supports a
   static shared header (§3). Re-researched three times this session with
   the same result: only the general "Webhooks" resource (post-call,
   batch STT) is documented as HMAC-signed; nothing found scoped to
   mid-call tool calls. Per instruction, a static header is not acceptable
   for `request_transfer` given it now directly triggers a live call
   redirect — **this endpoint is documented as blocked on implementation**
   until this is confirmed one way or the other. This is the single
   biggest remaining unknown in this entire architecture.
2. **[New] The Twilio personalization webhook's own authentication** is
   equally unconfirmed (§4) — a third distinct auth surface, alongside
   post-call webhooks (solid) and mid-call tool calls (blocked, item 1).
   Needs the same scrutiny before depending on it to establish the
   `conversation_id` ↔ `call_sid` mapping the transfer redesign now
   depends on.
3. Exact field names/schema for the privacy/recording block in the
   `GET /v1/convai/agents/:agent_id` response — needed to implement the
   recording-verification check itself (§5).
4. Whether a transfer's Twilio-side outcome (answered/busy/no-answer) needs
   reconciling against ElevenLabs' post-call payload, or is fully known
   from our own Twilio API call's result alone (§4).
5. Exact response-timeout duration and expected response shape for webhook
   tools generally, still unconfirmed (§3).
6. Whichever SMS/email provider gets chosen still needs its own dedicated
   check, including provider-side idempotency key support (§7).

**New — gaps in our own system, not ElevenLabs':**

7. **[Needs Bo's input, not more research] No evidence source exists for
   `callback_from_bo` or `bo_requested_transfer`** (§4). These describe a
   prior arrangement Bo made outside the call — there is nothing in the
   conversation to verify against. Needs a registry Bo populates in
   advance (phone number → expected category → expiry), which doesn't
   exist yet. Until it does, these two categories can't be authorized
   against independent evidence at all.
8. **[Needs Bo's input, not more research] `TRANSFER_CONFIDENCE_THRESHOLD`'s
   actual value** (§4) — the scale (`0.0`–`1.0`) and governance (readiness-
   fingerprint-approved) are specified; the number itself is a business
   judgment call, not a technical question.
9. Whether a client-matching data source exists for `existing_client_urgent`
   evidence at all (§4) — depends on CLAUDE.md's still-open CRM question
   (Section 20), not something this document can resolve.

Item 1 remains the most consequential: it blocks `request_transfer`
outright, and by extension blocks the entire backend-controlled transfer
design (§4). Items 7–9 are not blockers in the same sense — they don't
prevent building the mechanism, they define which of the five transfer
categories that mechanism can actually authorize until Bo/business
decisions fill the gaps.

---

## Confirmation needed before implementation

This is analysis and a proposed architecture only — no code, no agent, no
ElevenLabs account access has been touched. Before starting implementation,
please confirm:

- **The "what lives where" split above**, especially the reversal:
  transfer execution now happens in our backend via Twilio's API directly,
  not via ElevenLabs' native "Transfer to number" tool — because no
  live per-call tool-gating mechanism was found (§4).
- Twilio (not another telephony/SIP provider) for the phone number — still
  the simplest supported path; the Twilio personalization webhook resolves
  the Call-SID mechanics without needing to front Twilio's own webhook (§2).
- **The transfer-category redesign** (§4): `request_transfer` now asserts
  one of the 5 fixed categories directly, validated against **stored**
  `record_answer`/`lookup_caller` events rather than an agent-authored
  summary — and the explicit acknowledgment that `callback_from_bo`/
  `bo_requested_transfer` have no evidence source until a new
  Bo-populated registry exists.
- **The confidence scale and threshold design** (§4): `0.0`–`1.0`,
  readiness-fingerprint-governed — with the actual threshold value left
  to Bo, not decided here.
- **The recording-verification redesign** (§5): a real per-call hook
  exists, but it can only abort via conversation config, not a true
  connection refusal — accept this weaker guarantee, or treat it as
  insufficient and reconsider.
- **The transactional outbox for notifications** (unchanged from last
  revision).
- **That `request_transfer` (and the Twilio personalization webhook) are
  both blocked on implementation** pending confirmation of real
  signed-request verification for each — not shipped with a static shared
  header or unverified header-based auth as an interim measure.
- That items 3–6 above are acceptable to resolve empirically during
  implementation, while item 1 (and ideally item 2) are resolved **before**
  implementation starts, and items 7–9 are acknowledged as needing your
  input rather than engineering work.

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
- [Twilio personalization](https://elevenlabs.io/docs/eleven-agents/customization/personalization/twilio-personalization)
