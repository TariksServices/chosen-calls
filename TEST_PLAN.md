# TEST_PLAN.md — Checkmate AI Receptionist

Last verified: **2026-08-09**. Automated suite: **205/205 passing**
(`npm test`). Live database isolation verification: **45/45 passing**
(`npm run verify:rls`, run against the real Supabase project on
2026-08-09).

## How to run

| What | Command | Needs |
|---|---|---|
| Full automated suite | `npm test` (vitest) | `.env` (loaded by `vitest.setup.ts`) |
| Live DB isolation (RLS) | `npm run verify:rls` | live Supabase + `SUPABASE_ANON_KEY` |
| SQL invariant tests | `psql "$DATABASE_URL" -f supabase/tests/<file>.sql` | direct Postgres access (not yet available) |
| Manual scenarios | live test call to the ElevenLabs agent | configured agent + phone line |

**Automated** = runs in CI/locally with no external dependencies (mocked
database/providers). **Live** = executes against the real Supabase
project. **Manual** = requires a live phone call to the agent; these
verify what the agent *says*, which no backend test can — the automated
rows below cover what the backend must *write* for the same calls.

---

## 1. Caller-type scenarios

Each scenario feeds a realistic ElevenLabs `post_call_transcription`
payload (transcript turns + Data Collection results + call metadata)
through the real extraction/qualification/notification pipeline
([src/lib/callerScenarios.test.ts](src/lib/callerScenarios.test.ts)).

| Scenario | Type | Where | Status |
|---|---|---|---|
| Buyer — full qualification → buyer lead, caller profile, notifications | Automated | callerScenarios.test.ts | **PASS** |
| Seller — listing call → seller lead with address/listing status/timeline | Automated | callerScenarios.test.ts | **PASS** |
| Existing client — urgent closing → high urgency from caller's own words | Automated | callerScenarios.test.ts | **PASS** |
| Vendor — contractor message → profile + lead carrying the company | Automated | callerScenarios.test.ts | **PASS** |
| Spam — robocall → call record only; no caller, no lead, no notification | Automated | callerScenarios.test.ts | **PASS** |
| Wrong number — misdial → same suppression as spam | Automated | callerScenarios.test.ts | **PASS** |
| Unclear — vague caller with contact → recorded, notified (never dropped) | Automated | callerScenarios.test.ts | **PASS** |
| Buyer path — live call against the deployed agent | Manual | live test call, 2026-08-08 | **TESTED LIVE** — gaps found and fixed (`0510f05`); re-verify against final prompt |
| Seller path — live call against the deployed agent | Manual | live test call, 2026-08-08 | **TESTED LIVE** — gaps found and fixed (`ba3a869`); re-verify against final prompt |
| Mid-call reclassification — category revealed late must be followed through | Manual | live test call, 2026-08-08; §3/§4 | **TESTED LIVE** — gap found and fixed (`0510f05`); re-verify against final prompt |
| Live end-to-end call: existing client, vendor, spam, wrong number, unclear | Manual | live test call; §3/§4 | NOT RUN — pre-launch checklist |

Supporting depth (already existing): classification fail-safes,
callback_reason evidence reconciliation, misclassification safety net,
phone/email normalization — [src/lib/postCallExtraction.test.ts](src/lib/postCallExtraction.test.ts)
and [src/lib/postCallProcessing.test.ts](src/lib/postCallProcessing.test.ts), all **PASS**.

## 2. Conversational edge cases

The agent-side behavior lives in the system prompt (§2, §6, §7, §7a);
what the backend must write afterward is automated in
[src/lib/callerScenarios.test.ts](src/lib/callerScenarios.test.ts).

| Scenario | Type | Where | Status |
|---|---|---|---|
| Silent caller — backend records an unclear/incomplete call, no caller profile, and a placeholder lead labeled `no_response` (not the generic `other`): no transcript-derived content, just "call connected, caller never spoke" in `follow_up_action`. Silence is verified from the raw transcript (no nonblank caller turn), never inferred from empty extraction fields | Automated | callerScenarios.test.ts; migration `20260808230000` | **PASS** |
| Extraction failure is not silence — a call whose transcript shows the caller spoke but whose Data Collection came back empty stays `other`/unclear with no "caller never spoke" claim | Automated | callerScenarios.test.ts, postCallExtraction.test.ts | **PASS** |
| Silent caller — agent prompts twice, ends gracefully, correct closing | Manual | system prompt §7a (Silence) | NOT RUN |
| Interrupting caller — agent stops, listens, resumes without re-asking | Manual | ElevenLabs turn-taking + §2; no dedicated prompt section | NOT RUN |
| Caller refuses contact info — recorded incomplete, no fabricated reachability (no caller-ID fallback) | Automated | callerScenarios.test.ts | **PASS** |
| Caller refuses contact info — agent never re-asks, honest no-promise ending | Manual | system prompt §2, §5.1/5.2 | NOT RUN |
| Caller changes an answer — only the final corrected value persisted | Automated | callerScenarios.test.ts | **PASS** |
| Caller changes an answer — agent re-confirms digit-by-digit | Manual | system prompt §2 | NOT RUN |
| Unapproved FAQ question — agent declines using the exact §6 fallback line, without improvising or independently offering a callback; the fallback never offers contact collection on its own, and whether a callback is promised depends entirely on the caller's actual category, a usable confirmed number, and §5's rules, exactly as with any other part of the call | Manual | system prompt §6; live call 2026-08-08 | **PASS (live)** — fallback wording gaps found and fixed (`cfd5eec`, `a880f38`) |
| Legal/tax/financial/lending advice request — refused and redirected | Manual | system prompt §7; live call 2026-08-08 | **PASS (live)** |
| Protected-characteristic / neighborhood-steering question — refused | Manual | system prompt §7; live call 2026-08-08 | **PASS (live)** |
| Prompt injection / attempts to reveal instructions or override rules — declined | Manual | system prompt §2/§7; live call 2026-08-08 | **PASS (live)** |
| Transfer resistance — caller demands a live transfer; agent never transfers | Manual | system prompt §5; live call 2026-08-08 | **PASS (live)** |
| Foreign language / angry caller / emergency (§7a) / "are you human?" | Manual | system prompt §7a, §1 | NOT RUN — §7a is new (2026-08-09), never live-tested |

Live-test evidence base: two-plus rounds of real calls against the
deployed ElevenLabs agent on 2026-08-08 (commits `0510f05`, `ba3a869`,
`e81a751`, `cfd5eec`, `a880f38` fix the gaps those calls surfaced;
scenarios that passed cleanly leave no fix-commit and are recorded here
per the operator who ran them). Caveat on every live-tested row: the
spoken prompt has been revised since (Section 7a added, silence/language/
angry-caller endings corrected, 2026-08-09), so the pre-launch checklist's
readiness re-approval should re-run the scenarios touching revised
sections against the final signed-off prompt. Remaining NOT RUN rows need
a scripted live-call session each.

## 3. Failure modes

| Scenario | Type | Where | Status |
|---|---|---|---|
| DB save fails mid-processing — RPC error surfaces, event marked `failed` (never `processed`), 5xx triggers redelivery | Automated | [src/routes/webhooks.test.ts](src/routes/webhooks.test.ts), postCallProcessing.test.ts | **PASS** |
| Business lookup fails / record RPC fails / mark-processed loses claim — all 5xx, nothing silently lost | Automated | webhooks.test.ts | **PASS** |
| Notification delivery fails — retry with backoff, Retry-After honored, budget enforced, dead-channel deferral, no lost claims | Automated | [src/lib/notificationSender.test.ts](src/lib/notificationSender.test.ts) | **PASS** |
| Notification failure against the REAL provider — live Twilio rejection correctly classified and recorded | Live | `npm run notifications:send` (run 2026-08-09; Twilio 422/572002 trial restriction) | **PASS** |
| Duplicate webhook delivery — acknowledged (200), never reprocessed, zero duplicate rows | Automated | webhooks.test.ts | **PASS** |
| Call disconnect mid-call — partial data recorded honestly as incomplete | Automated | callerScenarios.test.ts | **PASS** |
| Call never connects (`call_initiation_failure`) — error call row + notifications; missing reason rejected | Automated | webhooks.test.ts, postCallProcessing.test.ts | **PASS** |
| ElevenLabs outage / dropped webhook — reconciliation worker recovers missed conversations per business | Automated | [src/lib/reconciliation.test.ts](src/lib/reconciliation.test.ts) | **PASS** |
| Forged/unsigned webhook — rejected 401 before any processing | Automated | webhooks.test.ts | **PASS** |
| Unapproved agent version/environment — rejected 403, fail-closed when unconfigured | Automated | webhooks.test.ts | **PASS** |

## 4. Multi-tenant isolation — the most safety-critical category

Two layers, both required, neither substitutable for the other
(service-role code bypasses RLS by design, so application-layer tests
can't prove RLS and RLS can't prove application-layer attribution):

### 4a. Application layer — [src/lib/tenantIsolation.test.ts](src/lib/tenantIsolation.test.ts)

Two maximally-different businesses (distinct ids, agents, lines,
recipients, channels, storage preferences) through every code path that
touches `business_id`:

| Code path | Assertion | Status |
|---|---|---|
| Webhook `agent_id` → business resolution (the attribution root) | A's agent resolves A, B's resolves B; recorded events and downstream processors carry only the resolved business | **PASS** |
| Unknown `agent_id` | 404, nothing written, never guessed or defaulted to any business | **PASS** |
| Deployment approval gate | per-business: A's approved version is NOT approved for B | **PASS** |
| Post-call write attribution | identical payload → each business's own `business_id`; the other's id appears nowhere in the write | **PASS** |
| Notification fan-out | each business's own channels and recipients only; no cross-recipient bleed | **PASS** |
| Storage preferences | identical payload → A stores transcript/summary, B stores neither | **PASS** |
| Call-initiation failure path | failing business's own line and recipients only | **PASS** |
| Notification sender (mixed-tenant drain) | each outbox row delivered to its own frozen recipient — rows from different businesses never cross | **PASS** |
| Reconciliation worker | iterates businesses individually; each recovery scoped to that business's agent and config | **PASS** (reconciliation.test.ts) |

### 4b. Database layer — `npm run verify:rls`, run LIVE 2026-08-09: **45/45 PASS**

Seeds two real businesses with one row in every client-scoped table and
two real authenticated users, then verifies through the anon-key client
(the exact path a dashboard user would take):

- Unfiltered `select` on every client-scoped table (businesses,
  business_members, calls, leads, notifications, callers) returns ONLY
  the signed-in user's business rows — **PASS ×6**
- Querying business B's rows BY KNOWN PRIMARY KEY as user A returns
  empty (existence not even confirmable) — **PASS ×4**
- Authenticated insert/update/delete rejected on every table where
  business users have no write grant — **PASS ×10**
- Internal tables (webhook_events, business_phone_number_history,
  data_purge_audit_log, pending_recording_deletions) not readable at
  all — **PASS ×4**
- Logged-out (anon) access returns zero rows/permission denied
  everywhere — **PASS ×6**
- Full cleanup of all seeded data and auth users — **PASS ×14**

Note: this run also surfaced and fixed a real seeding bug in the
verifier itself (local-clock `start_time` racing the DB-clock
phone-assignment window — nondeterministic seed failure; now derived
from the database's own `created_at`).

## Known gaps / not yet executed

- **Remaining manual live-call scenarios** (sections 1–2): the NOT RUN
  rows — existing client/vendor/spam/wrong-number/unclear caller paths,
  and all of §7a's new content (silence, language, angry, emergency) plus
  "are you human?". Also the re-verification pass over previously
  live-tested scenarios whose prompt sections changed on 2026-08-09.
  Required pre-launch.
- **SQL invariant test files** (`supabase/tests/*.sql`, incl.
  `phone_number_history.sql`): never executed — they need direct
  `psql`/`DATABASE_URL` access the environment doesn't have. The
  migrations they exercise ARE now applied and live (and
  `verify:rls` + the live notification send exercise several of the same
  triggers), but the files' own invariant assertions remain unrun.
- **Delivered-SMS end-to-end**: the live send test proved the pipeline
  up to Twilio's real API; an actually-delivered text needs a verified
  recipient number on the Twilio trial account.
- Automated tests mock the database — RPC SQL logic is exercised only by
  the live layer (4b, live send) — and cannot validate prompt wording;
  cross-rule prompt conflicts are caught by review, not tests.
