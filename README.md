# Checkmate AI Receptionist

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
