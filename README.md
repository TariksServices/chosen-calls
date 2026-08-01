# Checkmate AI Receptionist

AI phone-answering backend for **Checkmate Group**, a real estate team. The
system answers incoming calls, classifies callers, collects lead
information, answers a fixed set of pre-approved FAQs, attempts call
transfers under defined rules, and notifies Bo after qualified calls. This
is a single-tenant pilot for one business — see [CLAUDE.md](CLAUDE.md) for
the full project rules and constraints.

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
cp .env.example .env   # then fill in real values as needed
npm run dev            # starts the server with hot reload
```

`src/index.ts` loads `.env` (via `dotenv`) into `process.env` before
`config.ts` is imported, so a local `.env` file works out of the box for
development. **This only applies locally.** Staging and production must set
real environment variables through the hosting platform itself (e.g. its
dashboard, secrets manager, or deploy config) — never by committing or
shipping a real `.env` file. `dotenv` silently does nothing if no `.env`
file is present, which is exactly what happens in staging/production once
values come from the platform instead.

If `config.ts` fails to load or validate — missing/invalid `APP_MODE`, a
staging/production readiness check that hasn't been approved, etc. — the
server logs the error and exits immediately; it never starts accepting
requests with unvalidated configuration.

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
