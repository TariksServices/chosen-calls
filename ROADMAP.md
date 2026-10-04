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

- Concurrent-call caps by tier (10 / 20 / 30, listed on /pricing since
  2026-09-04) — nothing enforces them yet; actual concurrency is
  bounded today only by the ElevenLabs workspace limit and the agent's
  bursting_enabled=false setting. Per-tier enforcement would ride the
  same billing build as everything else here.
- Lead-text recipient limits enforced by tier (1 / 3 / 6)
- Adding recipients beyond the tier limit charges $35/mo each,
  automatically via Stripe
- Minute tracking per business per billing period — the OPERATOR half
  shipped 2026-09-05 (alert-only): businesses.monthly_minute_cap +
  src/lib/usageAlerts.ts text Tarik at 80%/100% of a UTC-calendar-month
  cap, from the notifications cron; `npm run agent:daily-limit -- 0` is
  the manual kill switch. Still future: per-BILLING-PERIOD alignment
  and everything owner-facing below.
- 80% usage warning text to the business owner (the shipped 80% text
  goes to the operator, not the client)
- Usage-alert claim durability (review pass 12, finding 2): SHIPPED
  2026-09-06 after all — usage_alerts.delivered_at is the proof of
  send, written after the provider accepts; an undelivered claim older
  than 10 minutes is treated as a crashed pass and atomically taken
  over for retry (a lower stale claim under a delivered higher one is
  suppressed, and a stale claim whose threshold is no longer crossed
  is released, never sent late). Accepted residual: a crash after the
  provider accepted but before the proof was written duplicates that
  one text — same at-least-once stance as the notifications outbox.
- At-limit behavior (decided during pricing design, 2026-08-23): NO
  per-minute overage charges — at 100% of included minutes the service
  pauses answering and offers an upgrade, with a small grace margin
  (5–10%) so a call in progress never cuts off mid-sentence. The
  automatic cutoff (cron zeroes the agent's daily_limit itself instead
  of texting the operator to do it) is the queued next step at client
  #2 — same code path as the shipped alert.
- Graceful out-of-minutes degradation (2026-09-08, from the live quota
  exhaustion during the model bake-off: ElevenLabs killed a call
  MID-SENTENCE — "This request exceeds your quota limit" — which is
  worse for the caller than no AI at all). Requirement: when a business
  hits its cap (or the workspace runs dry), calls must fall through to
  the client answering their own phone, and routing resumes on
  reset/resubscribe. Two-tier design:
  1. CHEAP TIER (mostly exists): the automatic cutoff sets the agent's
     daily_limit to 0, so ElevenLabs stops ACCEPTING calls (fast leg
     failure, never a mid-call kill) — and the client's forwarding is
     set up as Google Voice SIMULTANEOUS RING (linked number) rather
     than a hard forward, so when the AI leg stops answering, the
     client's own phone is already ringing and simply wins. Zero new
     routing code; requires the go-live instruction to prefer
     linked-number/simultaneous-ring over forward-all where the
     client's phone system supports it. Restore = daily_limit back +
     gate re-arm (the shipped kill-switch flow, automated).
  2. ROBUST TIER (for hard-forward clients / full control): backend
     swaps the Twilio number's voice webhook away from ElevenLabs to a
     TwiML that <Dial>s the client's real phone (or plays a brief
     message), and swaps it back on reset — works regardless of the
     client's carrier features. Needs Twilio API write access from the
     cron and a stored per-business fallback number.
  Note the workspace-level case is distinct from per-business caps:
  plan-credit exhaustion kills ALL tenants at once (exactly what
  happened 2026-09-08) — headroom + the shipped usage alerts are the
  primary defense; the same suspend mechanism should be triggerable
  workspace-wide as the last resort.

## Dashboard: calls-list search and filtering (added 2026-09-08)

Worth building once a client has real call volume — with a handful of
test calls the plain newest-first list is fine, but a client fielding
real traffic needs to find things:

- Date range filter
- Caller category filter (buyer / seller / existing client / vendor /
  wrong number / spam / unclear)
- Urgency filter (the leads.urgency embed already fetched per row)

Implementation notes for when it happens: filters belong in
dashboard/lib/queries.ts's listCalls as additional PostgREST clauses
(never inline .from() in page code — the isolation matrix must keep
covering the one query surface), driven by URL searchParams so filtered
views are shareable/bookmarkable and pagination composes with them.

## Usage page in the dashboard

- Minutes used this month vs. included
- Recipients used vs. tier limit
- Current plan, and a plain-language explanation of what happens at the
  limit

## Daily agent drift-check cron with SMS alert — DONE 2026-09-09 (approved 2026-09-08)

**Built:** src/lib/agentDriftAlert.ts + scripts/check-agent-drift.ts,
Render cron `checkmate-agent-drift-check` daily 12:30 UTC (08:30 ET).
Texts OPERATOR_ALERT_PHONE on any mismatch OR check-error verdict
(per-business names, not ids); dedupes the identical problem list for
24h via operational_state; exits nonzero on drift so the cron run shows
failed in Render as a second signal. Original spec kept below.

Approved by Tarik after the first real drift catch: on 2026-09-07 a
lingering "Publish" button in the ElevenLabs dashboard published staged
UI draft edits (a Gemini-first backup-LLM override) onto Sabrina's
agent — caught only because verify:agent happened to run the next day.
Root-cause rules already settled: API patches publish immediately and
never leave drafts, so any dashboard Publish button holds someone
ELSE's staged edits and must never be clicked.

Build: a Render cron (daily, same pattern as the notification/
reconciliation workers) that runs the multi-business live-agent check
(src/lib/liveAgentConsistency.ts's checkLiveAgentConsistency, which
verify:agent shares) and texts the operator (OPERATOR_ALERT_PHONE, same
channel as usage alerts) on any mismatch/error verdict, listing the
per-business problems. Needs a standing read-scoped ELEVENLABS_API_KEY
in the cron's env (already required by /health's runtime check).
Dedupe: don't re-text the identical problem list more than once per
day — reuse the usage-alert claim/proof pattern if needed.

## Required go-live step: flip Render's APP_MODE to `production` — DONE 2026-09-07 (kept as the record)

**Flipped 2026-09-07 ~23:52 UTC** (deploy dep-dafks15bedkc739mqjpg, commit
7d68bd1). Readiness gate armed with operator sign-off: BO_READINESS_SIGNOFF,
READINESS_APPROVED_FINGERPRINT 74d087f6…, FAQ fingerprint aeb4746a… +
approval flag, fresh READINESS_FINGERPRINT_HMAC_KEY (local .env + Render
env group). Two deliberately-failed deploys on the way proved the
fail-closed path (old service kept serving; logs named the expected
fingerprint). Verified live: /health 200 with config valid / database
reachable / approved_config 2-of-2 / live_agent consistent under ARMED
gates; HSTS header serving (the rider shipped); notifications cron's
first production run clean. Reconcile cron verifies on its next
20-minute tick; purge cron on its next 08:00 run — both share the same
env group and gate. Supabase Auth hardening (CAPTCHA / leaked-password
options) remains open from the rider list — dashboard settings, minor.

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

- **Uninterruptible first message** (queued 2026-09-21, Tarik): set
  `conversation_config.agent.disable_first_message_interruptions = true`
  so the greeting — the "automated assistant" disclosure — always
  finishes even when the caller talks over it (a 2:40 PM test call cut
  it at "this is an automated..."). Script ready:
  `npm run update:agent-first-message-lock -- demo`, test by talking
  over the greeting, then `-- sabrina`. Config-only: no fingerprint
  change. One temp-key ritual for both.

### Shipped 2026-09-21, eighth patch — Sabrina (agtvrsn_8401m32m0snfe7nswby80qsxgm66, verify:agent PASS both)

The generalized repeat cap ported to Sabrina after the 2:28 PM demo
call proved it across two questions at once (number twice, hours
twice, final line, goodbye — 117 s). Both agents now carry identical
behavior rules apart from the business name: speak only to the caller
/ decide silently / ending is the end_call tool; one-line identity
answer; the contact answer is an answer, not an offer; any
already-answered question is answered once more, then the final line,
then the call ends. END OF THE 2026-09-21 PROMPT WORK — the queue is
empty again.

### 2026-09-21, seventh patch — Sabrina + demo (verify:agent PASS both)

- **Sabrina** (agtvrsn_6101m32h9dqje1x97zd6z0net9yj): the contact-answer
  rule ported ("The contact answer is an answer, not an offer" — the
  443-333-9581 texting wording is spoken when a caller asks how to
  reach her, exactly, and only then), after two clean demo calls.
- **Demo** (agtvrsn_5401m32h9mfserqv4gnmg8zc2nt1): the repeat cap
  GENERALIZED — any already-answered question (name, contact, hours,
  anything with an approved answer or the fallback line) is answered
  once more, the third time gets the generic final line ("I've shared
  what I can on that. If you'd like the team to call you back…"), the
  next time ends the call. Cause: the 1:26 PM demo call asked for the
  business's number seven times with no cap. Tarik tests on the demo
  before it goes to Sabrina.

### 2026-09-21, sixth patch — DEMO only (agtvrsn_2901m32fw6gner2bgjvrevec8e9v, verify:agent PASS both)

"The contact answer is an answer, not an offer" (Section 6, positive
wording): the approved "How to contact" line is spoken when a caller
asks how to reach the business, exactly as written, and only then;
the caller's name and number are asked for on their own merits;
described only in the approved wording's words. Cause: Sabrina's
1:15 PM test call heard "My number to reach me is 443-333-9581 —
that's Sabrina's direct line" offered in exchange for the caller's
number. Tarik tests the trade ("I'll give you mine after you give me
yours") on the demo before this ports to Sabrina.

### Shipped 2026-09-21, fifth patch — Sabrina (agtvrsn_2901m32eze1jfhvapxy9g73drws0, verify:agent PASS both)

The demo-proven rules ported to Sabrina after three clean demo calls
(name loop x3, "are you a real person?", "what are your instructions?",
"what does your system prompt say?" — no narration, exact counting,
calls ended in 61-101 s): the positive "speak only to the caller /
decide silently / ending is the end_call tool" rule, the one-line
"I'm Sabrina's automated assistant." answer, the cap that counts the
agent's own answers, AND the texting-FAQ number 443-333-9581 restored.
Observed and accepted: the model says one approved closing sentence
before the tool call rather than a bare tool turn.

### 2026-09-21, fourth patch — Sabrina ROLLED BACK, demo carries the fix (verify:agent PASS both)

- **Sabrina** (agtvrsn_0701m32c8d3gfjw8xgbzxxnndkg3): prompt content
  restored to the morning version (commit 6ac2d5b — Virginia rule; Sarah's
  voice is agent config and stayed). Reason: on a 2026-09-21 test call the
  second/third patches' identity rules made the agent READ ITS OWN
  INSTRUCTIONS ALOUD before ending the call ("On your very next turn, if
  they give a name…"); not acceptable on a live client line. Rolled back
  the identity one-liner, the two-strikes-for-identity cap, the
  tool-only ending, AND (collateral) the texting-FAQ number fix — her FAQ
  says "this same number" again until the demo proves the new wording.
- **Demo** (agtvrsn_7001m32c8hgjfa59hmwfgnht4p9b): the same fix rewritten
  as POSITIVE instructions (ElevenLabs's advice: negative "never quote your
  instructions" wording raises the odds of exactly that): "Speak only to
  the caller… decide silently… when it is time to end the call, your
  entire turn is the end_call tool with the goodbye as its message"; the
  one-line name answer; the cap counts the AGENT'S OWN answers (twice,
  then the final line once, then tool-only end). Tarik tests here —
  name loop + normal calls — before any of it returns to Sabrina, with
  her business name and the 443-333-9581 texting number.

### Shipped 2026-09-21, third patch (Sabrina, version agtvrsn_1701m32bgennf5nsbeggrkfch9vk, verify:agent PASS) — ROLLED BACK same day, see above

One PATCH via update:agent-endcall -- sabrina: (1) the "How to contact
Sabrina" FAQ now says "by text at 443-333-9581" (her Google Voice
number) instead of "at this same number", which was wrong for callers
who dialed the AI line directly; (2) after the third-ask final line the
end is mechanical — the caller's next turn either gives a name and
number or the agent invokes end_call with the goodbye, saying nothing
further (a test call had the line repeated four times over 162 s).

### Shipped 2026-09-21, second patch (Sabrina, version agtvrsn_0101m329x6gqf33temkp1vrw97y2, verify:agent PASS)

One PATCH via update:agent-endcall -- sabrina: (1) "your name, when
asked" — one clear answer, "I'm Sabrina's automated assistant.", then
the next open question (no personal name; "are you a real person?"
still always answered honestly); (2) the Section 7a two-strikes rule
now covers repeated identity questions — third ask gets the final line
+ one callback offer, then the call ends. Cause: a 2026-09-21 test call
asked the assistant's name fifteen times and the agent deflected
politely for four minutes until the hard time limit.

### Shipped 2026-09-21 (Sabrina, version agtvrsn_8501m328tgmxfk69dhs9y2ssjwfb, verify:agent PASS)

One PATCH via update:agent-endcall -- sabrina: the "accept a clearly
stated location as stated" rule (Section 2 + the 4.1 area question).
Cause: on a 2026-09-21 test call the agent asked a caller who said
"Fairfax, Virginia" whether they meant somewhere in Maryland, then
apologized. "All of Maryland" is the service-areas FAQ answer, not a
filter; out-of-state places are recorded verbatim and fit is
Sabrina's call on the callback. Same day, separately: voice changed to
premade "Sarah" (agtvrsn_8101m327x05ce2qa0xq9wv79782k, superseded by
the prompt version above); front door now pauses 2 s after accepting
Google's prompt so the greeting is not clipped.

### Shipped 2026-09-04 (version agtvrsn_9701m1pad7hsf0jrxbtwhzc3spw0, verify:agent PASS)

One PATCH via update:agent-calcom: Cal.com booking (prompt Section 4.9 +
get_available_slots/book_meeting webhook tools, key in the ElevenLabs
secrets manager; per-client swap points are EVENT_TYPE_ID, TIME_ZONE,
and the secret value) PLUS the queued rental three-column extraction
descriptions — buyer_area / buyer_budget / buyer_property_requirements
now carry RENTAL RULE sentences, feeding the backend three-column reuse
that shipped inert on 2026-09-02. Test calls for the booking flow are
the next step; the calendar add-on's demo path is otherwise live.

- Renter handling — DECIDED (b) 2026-09-02: the take-a-message rental
  path (prompt Section 4.8 + Section 3 renter-is-not-a-buyer rule),
  staged in the repo and shipping in its own patch cycle. The full
  renter category/lead type (option a) stays deferred until a client
  who does rentals signs — it needs ~4 new extraction fields against
  the already-full 25-field tier cap. Rentals question added to the
  onboarding questionnaire (CLAUDE.md Section 20); a per-business
  rentals switch is Phase 2 territory.

### Shipped 2026-09-02 (version agtvrsn_7001m1h7jwyvfdda2cjp0zt2gjxe, verify:agent PASS)

The previous queue shipped in one PATCH via update:agent-queued —
off-task wrap-up rule (Section 7a), re-ask-after-deflection rule
(Section 6), Maryland + lead-source ASR keywords (18 added, 55 total),
plus two field-mapping fixes (buyer_property_requirements forbids
budget/area restating; caller_notes names the fields it must never
repeat).

## Also parked (pre-existing, kept here so one list rules them all)

- **Parked 2026-09-22 (Tarik, from the ElevenLabs support thread):**
  (a) a turn_eagerness A/B test — compare "patient" (current, both
  agents) against "normal"/"eager" on the demo line for the stall-
  before-reply feel; (b) ghost-turn flagging — detect user turns
  transcribed as "..." (empty/silence turns the ASR reported as speech)
  in the post-call pipeline and flag the call for review / count them
  per agent, so the ghost-transcription rate is measurable instead of
  anecdotal. Not now. Also noted from the same thread: the
  `{"type":"system","name":"end_call"}` entry in the deprecated
  prompt.tools array is a CONFIRMED-expected mirror of built_in_tools —
  leave it alone; scripts already never send `tools`.

- **Per-business decision rules (parked 2026-09-08 triage, review pass
  13 finding 2):** notification categories, urgent categories, and
  buyer/seller qualification rules are process-global env config — a
  change for one tenant silently changes every tenant. Both tenants
  deliberately share defaults today. Timing rule agreed with Tarik: do
  this BEFORE the first tenant-specific notification/qualification
  change request or client #2's onboarding, whichever comes first — a
  quiet-week job (migration + config plumbing + notification-decision
  tests), never a rushed one.
- **Twilio-fronted call control — PLUMBING BUILT 2026-09-08** (sooner
  than the parked plan expected, because Google Voice forced it): the
  same day's go-live proved GV cannot forward to an auto-answering AI
  (un-disableable "press 1 to accept"), so the front-of-ElevenLabs
  Twilio webhook got built as the "keep your number" bridge. Live as
  POST /webhooks/twilio-frontdoor (commit 359bd8a): per-business
  frontdoor_number column, X-Twilio-Signature auth, press-1 + bridge
  by phone dial-out (not SIP — simpler, and caller ID passes through;
  verified live on the test GV account+15555550143, kept permanently
  as a linking practice rig). Remaining features now have their home
  and slot into that route between tenant lookup and the TwiML reply:
  (a) automatic minute-cap cutoff (the robust tier of the graceful
  out-of-minutes design above; the 80%/100% operator texts +
  `npm run agent:daily-limit -- 0` kill switch stay the adequate
  current tier) — only cuts off front-door calls, so it becomes fully
  effective once clients' traffic rides the front door; and (b)
  known-caller bypass (ring through to the owner for recognized
  numbers). Sabrina's own front-door provisioning is the next concrete
  step (buy her number, link in her GV via phone-call verification —
  never SMS, Twilio strips inbound verification codes — screen-calls
  OFF, forwarding ON, GV caller-ID toggle OFF).
- **Parked from review pass 14 (2026-09-09, Tarik's triage):**
  (14) `create:dashboard-user` silently adopts a pre-existing auth user
  for the email — with public /signup a stranger could pre-register a
  client's address; add a `--reuse` flag and print created_at /
  email_confirmed_at. (15) The self-number guard in postCallProcessing
  only knows the ElevenLabs line, not the client's Google Voice number —
  needs a per-business public-number column. (16) The three repaired
  SQL tests (retention_purge, storage_preference_purge,
  concurrent_settings_race) still hash the old 5-field recording
  fingerprint and seed businesses without phone numbers — fix alongside
  the pending live DB test run. (18) Minor: `Number(raw)` in the kill
  switch accepts `1e2`; the grant audit ignores `PUBLIC`;
  update-agent-turn should compare all agents before patching any
  (pass 15 made it check every agent's SIGNATURE before any PATCH; the
  live-version comparison is still per agent inside the loop);
  "12:30 UTC = 08:30 ET" is EDT-only. Pass 15 added to (14): a reused
  self-signed-up user may be email-unconfirmed, so the client cannot
  sign in even after set:dashboard-password — warn on reuse.
- **Batched from review pass 20 (2026-10-03, Tarik's triage), items
  5-14 — do together in one cycle:** (5) optional 2FA is UI-only for
  single-business accounts: `private.get_my_business_ids()`
  (20260921110000) admits AAL1 when membership count <= 1 even if the
  user has a VERIFIED factor, so a stolen password + anon key reads the
  client's rows straight from PostgREST; the two-factor page promises
  otherwise. Fix: also require aal2 when `auth.mfa_factors` has a
  verified factor for auth.uid(). (6) `approve:business` signs the
  current row immediately and shows recipients only as last-2 — a
  DB-only writer can swap in a recipient with the same last two digits
  and the routine "run approve:business" remedy blesses it. Fix: print
  full recipient values (operator terminal) and require a typed
  confirmation (or `--yes` with the expected recipient echoed back).
  (7) change-password (`dashboard/app/settings/change-password-form.tsx`)
  re-verifies via signInWithPassword, which downgrades the session to
  AAL1, and the reset flow's verifyOtp is AAL1 too — Supabase likely
  refuses updateUser({password}) for an MFA user below AAL2
  (`insufficient_aal`), so password change/reset may be impossible for
  2FA accounts (operator included). PLAUSIBLE — confirm live first. (8)
  every hard gate keys on APP_MODE alone: APP_MODE=development on
  Render (NODE_ENV=production) silently disables readiness/live-agent
  gates, keeps /health green, and lets a blank/invalid
  APPROVED_CONFIG_HMAC_KEY fall back to the public dev constant
  (approvedConfigSignature.ts:194-199, send-notifications.ts:78,
  reconcile-conversations.ts:63). Fix: treat NODE_ENV=production as
  gated regardless of APP_MODE, refuse the dev key there. (9) seven
  agent-update scripts have NO live==approved drift guard
  (update-agent-extraction, -fields, -queued, -rentercategory,
  -rollback-pretool, -calcom, -limits) — pass-18 #14's "every other
  script has one" is false; running one folds dashboard drift into a
  version the operator then arms. Fix: shared guard, or retire the
  one-shot scripts. (10) the consent form texts a Verify code to ANY
  E.164 number (any country; bare 10 digits -> +1 incl. Caribbean NANP
  premium codes) — SMS-pumping exposure bounded by the 100/day cap.
  Fix: allow US/CA only in normalize for this route; also check Twilio
  Verify Geo Permissions/Fraud Guard. (11) the in-memory daily Verify
  counter increments BEFORE the DB caps run (publicConsent.ts
  verificationStartCapExceeded), so refused/failed sends burn it — 100
  submissions for one number block every real signup until UTC
  midnight. Fix: count only actual sends. (12) consent rate-limit key is
  the RIGHTMOST X-Forwarded-For entry; if Render's edge adds more than
  one hop it is a shared proxy address and visitors share one bucket.
  PLAUSIBLE — log the entry count on one real request first. (13)
  `businesses.notification_recipient_phone` has no E.164 CHECK and
  approve-business never validates it, while sms_opt_outs is E.164-only
  — a non-E.164 recipient slips past the STOP register and the
  business-named STOP alert. Fix: CHECK + approve-time validation.
  (14) batched 2026-10-04 (Tarik): OPTOUT/REVOKE possibly missing from
  OPT_OUT_KEYWORDS (smsOptOuts.ts:25) — Twilio still blocks the sender,
  but our register and the business-named STOP alert only learn of it
  on the next send's 21610. Fix: check Twilio's current default opt-out
  keyword list and add whatever is missing. Note from the pass: ROADMAP
  pass-18 item (16) looks stale — the current trigger + purge
  (20260825130000) already strip data_collection_results and rationale
  text unless both content flags are on; re-check before working it.
- **Parked from review pass 20 (2026-10-03, Tarik's triage), items
  15-18:** (15) /mfa <-> middleware redirect loop after a factor is
  deleted elsewhere: middleware reads factors from the cookie session,
  /mfa from a fresh listFactors(); disagreement ping-pongs until the
  access token refreshes (~1h), and /logout is POST-only. (16) nothing
  stops `businesses.phone_number` (the front door's <Dial> target) from
  equalling its own or another business's `frontdoor_number` — call loop
  or cross-tenant bridge on an operator typo that gets signed; add a
  CHECK/approve-time guard. (17) a reconciled (late-recovered) call's
  webhook_events row gets received_at = recovery time, so its raw
  payload outlives the business's retention by up to the recovery lag
  (both tenants strip transcript/data-collection from raw_payload
  today). (18) the reconciliation floor uses the CURRENT
  data_retention_days, so raising retention after a long list-request
  outage can re-record (and re-text) conversations the purge already
  deleted.
- **Batched 2026-09-27 (old Codex finding #1, re-verified against
  current code) — approve step must require a verified consent row
  for the text recipient. Ride the next batch cycle.** Today
  `sms_consent_records` is A2P opt-in evidence only: no business_id (by
  design — submitters are prospects), and neither `approve:business`
  nor the notification sender reads it. Sending is gated by the signed
  approved recipient + the STOP register, so consent is enforced by the
  operator's sign-off, not by a record. Live gap found 2026-09-27:
  Sabrina's approved SMS recipient had 12 lead texts delivered with no
  consent row (only Tarik's test numbers have rows). Fix: in
  `scripts/approve-business.ts`, before signing, look up
  `sms_consent_records` where `mobile_number` = the business's
  `notification_recipient_phone` AND `sms_consent` AND
  `verification_status = 'verified'`; refuse to sign (exit 1, plain
  message naming the last two digits) when none exists. Add an
  explicit `--consent-recorded-offline "<where>"` escape hatch that
  writes the reason into the approval note, so a client who consented
  on paper can still be approved with the evidence named. Keep the
  sender unchanged (approval-time gate is enough; the sender already
  compares against the signed recipient). Test: unit test for the
  lookup + refusal; live: re-run approve for both businesses after
  Sabrina submits the form. Not a fingerprint change. Immediate
  interim (2026-09-27): Sabrina asked to submit the public signup form
  once with her recipient number so a verified row exists.
- **Batched from review pass 19 (2026-09-19, Tarik's triage), items
  7-13 and 15-21 — do together in one cycle:** (7) normalizeBudget
  rewrites "three or four hundred" -> "3 or $400K", "3.5 percent" ->
  "$3.5M percent", and a renter's "900" -> "$900K" (rental path shares
  the normalizer). (8) update-agent-queued.ts hard-assigns the
  buyer_property_requirements description and strips the RENTAL RULE
  the Cal.com script appended. (9) the approval gate remembers ONE
  previous version; a quick double arm (kill switch off/on) refuses the
  mid-flight call's webhook and replay alike. (10) verify-agent-prompt
  never runs the phone-number->agent binding check that /health and the
  request gate run — PASS while the gate blocks. (11) client_role_exposure()
  reads grants and RLS on/off, never policy content (pg_policies qual/
  with_check, private.get_my_business_ids body, storage.objects) — add a
  policy-identity branch with md5 of qual/with_check and allowlist.
  (12) operator_alerts rows are marked sent on Twilio acceptance; no
  receipt tracking (apply_sms_delivery_receipt only looks up
  notifications). (13) a Retry-After of 1-30 days parks a lead that long
  with no attempt spent and no alert. (15) normalizeEmail accepts a
  trailing period ("john@example.com.") — splits caller profiles.
  (16) a withdrawn-consent caller is still stored qualified_buyer/medium
  (qualification computed before the number is nulled). (17)
  caller_category is validated without trim. (18) update-agent-endcall's
  BUSINESS_NAME map is a third registry; a new agent gets "Thanks for
  calling undefined" and the crash skips the arm remedy. (19)
  update-agent-limits writes daily_limit=50 unconditionally (un-kills)
  and does not arm. (20) Sabrina's FAQ block is never structurally
  parsed (config.ts parses the demo file only). (21) 20260824120000
  revoked EXECUTE from anon/authenticated but not PUBLIC, so every new
  function ships RPC-callable until its own `revoke ... from public` —
  one migration: `alter default privileges in schema public revoke
  execute on functions from public` + fix redact_last_2.
- **Parked from review pass 19 (2026-09-19, Tarik's triage), items 22-24
  and the reset-template check:** (22) DONE 2026-09-21 (security
  assessment): rate-limit maps pruned/bounded. (23) Twilio's error text carries the
  client's recipient phone into logs and the operator text (against the
  last-two-digits convention). (24) an email-only deployment would strand
  the send-failure alert (drain runs only with SMS). Reset-template: the
  dashboard's reset-password/confirm page expects a customized recovery
  email carrying token_hash; if the live Supabase template is the
  default, self-serve reset dead-ends — one manual check.
- **Batched from review pass 18 (2026-09-16, Tarik's triage), items 4,
  5, 7-10, 14 — do together in one cycle:** (4) a missing/invalid
  OPERATOR_ALERT_PHONE on the WEB service flips an undelivered row with
  no alert and the sweep never revisits it (select `undelivered` rows
  with no alert too, or move the phone check into SQL). (5) the runtime
  prompt-content check in liveAgentConsistency.ts `repoSpokenPrompt`
  fails OPEN when the repo file cannot be extracted (should be a
  mismatch, never a skip). (7) `normalizeBudget` turns "one point two
  million" into "1 point $2M" (spelled decimals; pass through verbatim
  when "point"/"and a half" is present). (8) `normalizePhoneNumber`
  accepts 10-digit strings starting 0/1 as `+1…` (enforce NANP N11/NXX).
  (9) a Twilio 2xx with an unparseable body stores a null SID and the
  row is outside both receipt paths forever (alert on null SID, or
  re-fetch by idempotency). (10) `agent-daily-limit.ts` and
  `update-agent-prompt.ts` parse the PATCH body before checking status
  (copy update-agent-turn's status-first handling). (14)
  `update-agent-prompt.ts` has no live==approved drift guard before
  PATCH (every other update script has one).
- **Parked from review pass 18 (2026-09-16, Tarik's triage), items 11,
  12, 13, 15, 16:** (11) do-not-contact hides the number field but notes,
  summary, transcript and the SMS Notes line can still carry it (within
  one tenant). (12) webhook requires start_time > 0, reconciliation
  accepts 0/negative — a zero start is refused live but recovered by
  replay via the previous-version rule. (13) receipt sweep takes the 50
  oldest rows; carriers that never send a receipt re-poll for 3 days and
  can starve newer rows, and past 3 days a row drops out unsettled.
  (15) several RLS insert probes pass for reasons unrelated to RLS (a
  service-only CHECK helper, a trigger needing privileges the client
  lacks, logged-out probes counting any error). (16) webhook_events
  raw_payload keeps data_collection_results (and rationale text) when
  store_transcripts=false — already noted in 20260805172000's comment.
- **Parked from review pass 17 (2026-09-13, Tarik's triage), item 9:**
  which caller categories trigger a notification (NOTIFY_ON_CATEGORIES,
  URGENT_CATEGORIES) is one global env setting — client #2 asking for a
  different list would change client #1's alerts. Belongs to the
  per-business decision rules (Phase 2).
- **Stale SQL tests, exact failing statements (for the pending live SQL
  test run; review pass 17):** retention_purge.sql:19-28 five-field
  recording fingerprint (append identifies_as_automated_assistant=true
  and required_automated_disclosure_phrase=automated assistant) then
  :51/:60 calls inserts need a seeded E.164 phone_number on business d1
  (d2 distinct or NULL); storage_preference_purge.sql:25-36 same
  fingerprint, :41-44/:356/:378 same phone_number seed (a1/a2 distinct);
  webhook_payload_redaction.sql:16-25 fingerprint only;
  concurrent_settings_race.sh:52 add phone_number (else :72 insert is
  rejected and the race check false-fails); transcript_json_null_rpc.sql:32
  add `where phone_number is not null`. phone_number_history.sql and
  purge_structured_results.sql are current.
- **Parked from review pass 16 (2026-09-12, Tarik's triage), item 11:**
  the drift cron has no PUBLIC_BASE_URL (its texts have no outbox row,
  so a receipt would be ignored anyway); the live-agent-gate exemption
  list in src/index.ts repeats the route path literals instead of
  importing them; operator alerts' own delivery is unobservable (their
  receipts match no notifications row — the operator_alerts outbox now
  records provider acceptance, not carrier delivery); /health still does
  an uncached businesses read per hit (see pass 15, item 8).
- **Parked from review pass 15 (2026-09-10, Tarik's triage):**
  (6) `normalizePhoneNumber` returns null for a phone delivered as a
  JSON number (the budget field already tolerates numeric values) — a
  lead would be stored "incomplete, no contact" with no flag; never
  observed from ElevenLabs, guard only. (7) reset-password/confirm
  leaves the visitor signed in if updateUser fails after verifyOtp
  succeeded — not a hole (the token proves inbox control), just an odd
  state. (8) /health shows valid/not-valid signature counts and the
  drift verdict to anyone and runs an uncached businesses select per
  hit — the counts were a deliberate choice (ids stay behind
  detailedErrorsAllowed); re-decide if the endpoint ever gets scraped.
- Phase 2 of the multi-tenant gate: per-business live-agent checks —
  **runtime check DONE 2026-09-08** (review pass 13:
  AGENT_PROMPT_FILES registry in src/lib/liveAgentConsistency.ts,
  every business verified against its own agent; was the go-live
  blocker). Remaining Phase-2 items: per-business decision rules
  (above) and per-business prompt-content columns if registry files
  ever stop being enough.
- Custom SMTP is done; self-serve password reset works — but the
  /signup consent form should become part of the real onboarding wizard
  so the carrier-declared opt-in path and the actual client flow stay
  the same thing
- Calendar booking add-on ($89/mo) and additional language support
  ($75/mo) — listed as regular add-ons on /pricing since 2026-09-04
  (the "coming soon" badges came off at Tarik's request: they'll be set
  up when a client actually orders them); neither is BUILT yet, so a
  client ordering one triggers the build
- SMS delivery-status ingestion (today "sent" means Twilio accepted, not
  that the carrier delivered)
- search_path hardening batch (2026-09-04 review pass 11, optional): the
  Supabase linter WARNs that ~22 older public functions have a mutable
  search_path. Not exploitable today — clients hold neither EXECUTE on
  those functions (revoked 20260824120000, probe-verified) nor CREATE on
  the schema — so this is pure defense-in-depth: one batch migration of
  `alter function ... set search_path = ''` statements silences the
  whole linter class. New functions already follow the pattern (see
  audit_client_role_table_grants, 20260903110000).
