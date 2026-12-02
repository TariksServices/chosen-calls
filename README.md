# Chosen Calls

> **Chosen Calls** was the product name; "Checkmate AI Receptionist" was the
> working title in this codebase (it shows up in file names and older notes).
> The service ran from 2026 until it was shut down in December 2026.

AI phone-answering backend for **Checkmate Group**, a real estate team. The
system answers incoming calls, classifies callers, collects lead
information, answers a fixed set of pre-approved FAQs, and notifies Bo
after qualified calls. **The pilot has no live in-call transfer** — every
caller gets the same take-a-message-and-callback outcome, differentiated
only by notification urgency/wording (see [PILOT_CONFIG.md](PILOT_CONFIG.md)
and [ARCHITECTURE.md](ARCHITECTURE.md) for why). This is a single-tenant
pilot for one business — see [CLAUDE.md](CLAUDE.md) for the full project
rules and constraints.

- **[CLAUDE.md](CLAUDE.md)** — project summary, hard engineering rules, and
  the decisions Bo still needs to make.
- **[PILOT_CONFIG.md](PILOT_CONFIG.md)** — every placeholder configuration
  value currently in use, what it means, and what's still pending Bo's
  sign-off.

This repository currently contains a running server skeleton with a health
check and the pilot's configuration/validation layer. No real integrations
(ElevenLabs, Twilio, Supabase, etc.) are wired up yet.

## Stack

- Node.js + TypeScript
- [Fastify](https://fastify.dev/) — chosen over Express for this service
  because it's webhook-heavy (Twilio/ElevenLabs will call back into this
  server constantly): native async/await route handlers with no wrapper
  boilerplate, built-in JSON-schema request validation, and lower
  per-request overhead than Express.
- ESLint (flat config) + Prettier

## Project structure

```
src/
  index.ts       # Server entry point
  routes/        # Fastify route plugins (one file per resource/concern)
  services/      # Business logic, orchestration
  lib/           # Generic utilities, external client wrappers
  types/         # Shared TypeScript types
  config/        # config.ts — validated, environment-driven pilot config
```

`config.ts` fails startup loudly on any malformed, contradictory, or (in
`staging`/`production`) unapproved configuration — see its own comments and
[PILOT_CONFIG.md](PILOT_CONFIG.md) before changing anything it reads.

## Running locally

```bash
npm install
cp .env.example .env                        # then fill in real values as needed
export APP_MODE=development NODE_ENV=development
npm run dev                                  # starts the server with hot reload
```

`APP_MODE` and `NODE_ENV` must be exported directly in your shell (or set
some other way in the real process environment) *before* `npm run dev`
runs — setting them only inside `.env` is not enough. `src/index.ts`
decides whether it's safe to read a local `.env` file by checking
`APP_MODE`/`NODE_ENV` in the real environment first; it only treats the
environment as local when both are already explicitly set to a recognized
local value (`development` or `test`). If neither is set yet, that's
treated the same as a deployed environment — and once `.env` exists on
disk (from the `cp` above), startup will refuse to continue rather than
guess. Once both are exported, `.env` loads normally for everything else.

**This local-loading behavior only applies with `APP_MODE`/`NODE_ENV` set
to a local value.** Staging and production must set real environment
variables through the hosting platform itself (e.g. its dashboard, secrets
manager, or deploy config) — never by shipping a real `.env` file. If a
`.env` file is ever found alongside `APP_MODE`/`NODE_ENV` indicating a
deployed (or unrecognized) environment, startup fails loudly rather than
silently ignoring or applying it.

If `config.ts` fails to load or validate — missing/invalid `APP_MODE`, a
staging/production readiness check that hasn't been approved, etc. — what
happens next depends on the environment:

- **Confidently local** (`APP_MODE`/`NODE_ENV` both explicitly set to a
  recognized local value): the server does **not** exit. It logs the full
  error server-side and stays up in a degraded, health-check-only mode —
  every route except `/health` is blocked, and `/health` reports the
  failure (full error message included, since local/dev is allowed
  detailed errors) instead of refusing the connection. This is deliberate:
  it gives a developer a reachable, inspectable endpoint to debug against
  without needing to restart the process after every fix attempt.
- **Deployed or unrecognized** (staging/production, or anything that isn't
  confidently local — an unset/unfamiliar `APP_MODE`/`NODE_ENV` combination
  is treated the same as deployed, never guessed as local): the process
  logs the error to stderr and calls `process.exit(1)` — it never starts
  listening at all. Typical PaaS platforms (Render, Railway, etc.) default
  to process/port-level monitoring ("is something listening on `$PORT`"),
  not a content-aware HTTP health check that reads `/health`'s response
  body — without an operator explicitly configuring the latter, a process
  that stayed up serving `503`s would look perfectly healthy to basic
  uptime monitoring. Exiting is the one failure signal every platform
  observes by default, at the cost of the diagnosable-`/health` benefit
  the local case above still gets — the full error is still logged to
  stderr before exit, just not reachable over HTTP.

Verify it's up:

```bash
curl http://localhost:3000/health
# {"status":"ok","config":"valid","timestamp":"..."}
```

## Scripts

| Command         | Description                                   |
| --------------- | ---------------------------------------------- |
| `npm run dev`   | Start the server with hot reload (tsx watch)   |
| `npm run build` | Type-check and compile `src/` to `dist/`       |
| `npm start`     | Run the compiled server from `dist/`           |
| `npm run lint`  | Run ESLint                                     |
| `npm run format`| Run Prettier and write formatting fixes        |

## Environment variables

See [.env.example](.env.example) for the full list, including which
variables are actively validated by `config.ts` today versus which are
placeholders reserved for integrations not yet built.

### SMS delivery receipts (2026-09-11)

"sent" on a notifications row only ever meant "Twilio accepted it". On
2026-09-11 a lead text was accepted and then refused by the recipient's
carrier as spam (Twilio error 30007) and nothing noticed. Now:

- With `PUBLIC_BASE_URL` set (render.yaml sets it on the web service and
  the notifications cron), every SMS carries a Twilio `StatusCallback`
  of `PUBLIC_BASE_URL/webhooks/twilio-sms-status`.
- The web service verifies each receipt's Twilio signature and applies
  it through `apply_sms_delivery_receipt()`: `delivered` fills
  `delivered_at`; `undelivered`/`failed` moves the row to the new
  `undelivered` status with Twilio's error in `failure_reason` and texts
  `OPERATOR_ALERT_PHONE`. Undelivered rows are deliberately NOT
  re-queued (the same text into the same carrier filter bounces again);
  the operator reaches the client another way.
- The SMS body is now a short, GSM-7-safe alert (who called, where, the
  one next step, "details in your dashboard"); the full message rides
  the email copy and the dashboard. Long texts stacking dollar amounts,
  "preapproved" and urgency wording are what carrier filters score.

### Review pass 17 additions (2026-09-13)

- **Previous-version grace:** arming a new agent version records the one
  it replaced and the arm time (both signed). A conversation stamped
  with the previous version is accepted only if it started before the
  arm — the mid-call re-arm no longer loses that call.
- **Signed routing:** `frontdoor_number` and `phone_number` are signed;
  the Google Voice front door verifies the business signature before
  bridging. Provisioning a front door or changing the ElevenLabs line
  therefore ends with `npm run approve:business -- <id>`.
- **Do-not-contact marker:** `calls.callback_permission_withdrawn` hides
  the caller's number in the dashboard and shows a marker.
- **Receipt sweep + atomic operator alert:** texts unconfirmed 15+
  minutes after acceptance are polled at Twilio from the notifications
  cron; an undelivered answer queues the operator alert inside the same
  database function that flips the row.
- **Daily exposure census:** the drift cron compares what dashboard
  roles can touch (`client_role_exposure()`) against an allowlist and
  texts on any difference. This is the guard, not a nicety: on this
  project the platform's default privileges hand `anon`/`authenticated`
  access to every NEW table and function (changing those defaults was
  refused by the platform), so every migration must revoke explicitly
  and the census catches the one that forgets.

### Security assessment fixes (2026-09-21)

- **In-app two-factor authentication (TOTP):** `Settings → Two-factor`
  enrolls an authenticator app (Supabase Auth MFA); `/mfa` asks for the
  6-digit code after a password sign-in whenever the account has a
  verified factor. **Required for any account that belongs to more than
  one business** (the operator), optional for single-business clients.
  Enforced in three places: `dashboard/middleware.ts` routes to the
  prompt/enrollment; `private.get_my_business_ids()` (migration
  20260921110000) returns NO rows to a multi-business session below
  AAL2, so bypassing the middleware yields an empty dashboard, not a
  full one; and `public.my_mfa_requirement()` (authenticated-only,
  allowlisted in the exposure census, probed by
  `verify:dashboard-isolation`) tells the session what it needs. A
  lost authenticator is an operator task: remove the factor from the
  user in the Supabase dashboard (Authentication → Users → the user →
  MFA factors) and the account re-enrolls at next sign-in.

- **Dashboard security headers:** `dashboard/next.config.mjs` now sends
  a Content-Security-Policy (`frame-ancestors 'none'`, no third-party
  script hosts, `connect-src` = the Supabase origin only), X-Frame-Options
  DENY, X-Content-Type-Options nosniff, Referrer-Policy and a
  Permissions-Policy. Framing the dashboard (click-jacking a signed-in
  client) is refused by the browser.
- **Consent-form Verify sends are capped in the database:** migration
  20260921100000 adds `sms_consent_records.verification_code_sent_at`;
  the route allows at most 100 codes per rolling 24 h globally and 2 per
  phone number, counted from that column (survives deploys, no IP
  rotation bypass), and fails closed on a read error.
- **Rate-limit maps are bounded:** stale IP keys are pruned past 256
  entries and the map is cleared above 10,000 (pass 19 #22).

### Review pass 19 additions (2026-09-19)

- **STOP / START handling:** `POST /webhooks/twilio-sms-inbound`
  (Twilio-signed) records a recipient's STOP in `sms_opt_outs`
  (migration 20260919100000) and texts the operator once, naming the
  business; START lifts it. The sender checks the register before every
  SMS and fails an opted-out row at once with a plain reason (plus the
  usual operator alert) instead of burning a Twilio call that returns
  21610; a 21610 seen on a send records the opt-out too. The sending
  number's Twilio "A message comes in" webhook must point at
  `PUBLIC_BASE_URL/webhooks/twilio-sms-inbound` (set 2026-09-19 on
  +15717081709, the number lead texts go out from).
- **Stuck queue is a failed run:** the notifications cron exits 1 when
  rows were deferred by a channel problem (credentials, sender, wrong
  account) or an unapproved business, and when any pending-and-due
  notification is older than 30 minutes (`src/lib/notificationBacklog.ts`).
  `/health` reports `notification_backlog` and goes `degraded` on it; the
  daily drift text includes it.
- **Twilio 4xx classification:** every 4xx except 400/408/429 (404 wrong
  Account SID, 405/410/415/422 wrong endpoint) now defers the channel
  without spending an attempt; only 400 fails the row.
- **Urgency and team-lead evidence:** negated wording ("no rush", "not
  urgent", "not in the next 30 days"), day words in past context ("saw
  your sign today"), and far-horizon "by the end of next year" no longer
  read as urgent; a request verb after a negated or unrelated mention of
  the team lead no longer verifies a callback-from-lead claim.
- **Scripts:** `create-agent-sabrina.ts` refuses to run when her number
  is already assigned or her agent exists; `update-agent-spamvendor.ts`
  is retired (it re-enabled the rolled-back `force_pre_tool_speech`).

### Review pass 18 additions (2026-09-16)

- **Send failures alert the operator too:** a notification row that ends
  `failed` in the sender (Twilio refused it outright — recipient replied
  STOP, landline, invalid number — or the retry budget ran out) queues an
  operator alert and texts it in the same cron run. Before, only a
  carrier bounce AFTER acceptance (the delivery receipt) alerted anyone;
  an up-front rejection was one log line and a lost lead.
- **Every registered agent prompt is in the readiness fingerprint:** the
  set of files comes from `AGENT_PROMPT_FILES` in
  `src/lib/liveAgentConsistency.ts` (the same registry `/health` and
  `verify:agent` use). Until this pass only the demo file was hashed, so
  Sabrina's prompt could change with no sign-off step.
- **Undelivered alert keyed per send:** `apply_sms_delivery_receipt`
  dedupes on notification id + Twilio SID (migration 20260916100000), so
  a row re-sent after an error→real upgrade alerts again when it bounces.
- **Isolation harness:** the service-table probe expects
  "permission denied for table" again (pass 17 pasted the RPC probe's
  "for function" regex, which made all six rows fail on a locked-down
  database).

### Changing a prompt (read before you push) — 2026-09-15

The agent prompt files (every file registered in `AGENT_PROMPT_FILES`)
are part of the production readiness fingerprint.
Every service refuses to start in production until
`READINESS_APPROVED_FINGERPRINT` matches, and while the old instance is
still running with the previous prompt it reports agent drift. Order:

1. Patch the live agent(s) and arm (`npm run update:agent-endcall`,
   `npm run update:agent-prompt`, …), `npm run verify:agent` must PASS.
2. `npm run readiness:fingerprint` → set `READINESS_APPROVED_FINGERPRINT`
   to the printed value in Render (env group `checkmate-backend-env`,
   plus any per-service override).
3. Commit and push. Expect `/health` to show `live_agent: mismatch`
   (status `degraded`, still 200) for the minute until the new build is
   live; it no longer 503s, so callers are not affected.

Skipping step 2 fails every deploy and, on 2026-09-15, produced a
three-hour 502 for every route including the front door.

## Deploying (Render)

Hosting decision (2026-08-09): **Render** — free plan pre-launch,
upgraded to the always-on **Starter** plan at go-live. The service shape
lives in [render.yaml](render.yaml); secrets never do.

### One-time setup

1. In the Render dashboard: **Env Groups → New Environment Group**, name
   it exactly `checkmate-backend-env`, and bulk-paste the contents of
   your local `.env` file into it — pasted directly into Render, never
   committed anywhere. Then adjust the group:
   - **Delete the `PORT` line** — Render injects its own `PORT` and the
     app reads it.
   - **Keep `APP_MODE=development`** — the group is the ONLY place
     APP_MODE is set (no service-level override exists, by design), so
     the deployment phase changes once, in one place, for all four
     services. The `NODE_ENV` line may stay or go — every service pins
     its own `NODE_ENV=production` in the blueprint.
2. **New → Blueprint**, connect the
   `TariksServices/checkmate-ai-receptionist` GitHub repo, and accept the
   blueprint (`render.yaml`). This creates the web service
   (`checkmate-ai-receptionist`, Starter plan — always-on, required
   because the Google Voice front-door route sits in the path of a live
   call) plus four cron-job workers —
   `checkmate-notifications-send` (every 2 min),
   `checkmate-reconcile-conversations` (every 20 min),
   `checkmate-purge-recordings` (daily 08:00 UTC), and
   `checkmate-agent-drift-check` (daily 12:30 UTC) — all linked to the
   same `checkmate-backend-env` group, so one paste configures all five.
   Cron jobs have no free tier (~$1/month minimum each).
3. First deploy runs automatically. It is healthy when the **Health
   Check** shows passing — `/health` returns 200 only when config is
   valid and Supabase is actually reachable, so a green check is a real
   end-to-end signal, not just "process started".
4. Note the service URL (`https://checkmate-ai-receptionist.onrender.com`
   or similar) — it is the base for the ElevenLabs webhook URL:
   `<service-url>/webhooks/elevenlabs/post-call`.

### Redeploying after changes

- **Code changes:** merge/push to `main` — Render auto-deploys every
  commit, builds (`npm ci --include=dev && npm run build`), and only
  switches traffic once `/health` passes on the new instance. Nothing
  else to do.
- **Environment variable changes:** edit the `checkmate-backend-env`
  environment group and save — all five services (web + four cron
  workers) pick up the change, and the web service redeploys
  automatically. Never put a real value in `render.yaml`,
  `.env.example`, or any committed file.
- **Manual redeploy** (same commit, e.g. after a Supabase-side fix):
  service page → **Manual Deploy → Deploy latest commit**.
- **Logs:** service page → Logs tab. Webhook rejections (bad signature,
  unrecognized agent, unapproved version) are logged with reasons there.

### Free-plan caveat (pre-launch only)

The free plan spins the service down after ~15 idle minutes; the next
request cold-starts it (~1 min). Before any test-call session, warm it:

```bash
curl https://<service-url>/health
```

ElevenLabs retries webhook deliveries, and the whole pipeline is
idempotent, so a cold start during testing delays but does not lose
data. **At go-live this caveat must not exist:** upgrade the service to
the Starter plan (always-on) in the dashboard.

### Go-live checklist (when the pilot launches)

1. Upgrade the service to the **Starter** plan.
2. Set `APP_MODE=production` in the `checkmate-backend-env` group — one
   edit that applies to the web service and all four cron workers
   simultaneously, so no worker can keep running in a mode the web
   service has left. Startup will now
   correctly REFUSE until the readiness gate passes — that's the launch
   checklist enforcing itself: `BO_READINESS_SIGNOFF=true`, a matching
   `READINESS_APPROVED_FINGERPRINT` (re-approved by Bo against the final
   prompt/config), and real (non-placeholder) notification recipients.
