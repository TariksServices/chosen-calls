# Checkmate AI Receptionist

## Project Summary

Checkmate AI Receptionist is an AI phone-answering platform for real
estate businesses, built and operated by Tarik Cil (sole proprietor).
The system:

- Answers incoming calls to a business line.
- Classifies each caller into one of: buyer, seller, existing client, vendor,
  wrong number, likely spam, or unclear.
- Collects lead information from callers.
- Answers only pre-approved FAQs (never improvises answers outside that list).
- Collects caller info and promises a callback — **the pilot has no live
  in-call transfer** (see "Decisions Already Made" below).
- Saves all call data to a database.
- Sends the business owner a notification after each qualified call.

**Client status (2026-08-24): there is currently NO live client.** The
original pilot client, Checkmate Group (contact: Bo), is no longer a
client. The live ElevenLabs agent now runs a **neutral demo identity —
"Harborview Realty" with fictional team lead "Alex"** (both invented,
for prospect demos only; never present them as a real business). The
`callback_from_bo` / `bo_requested_transfer` classification labels are
code-facing identifiers and deliberately keep their original names.
"Checkmate AI Receptionist" remains the PRODUCT brand (legal pages, A2P
registration, dashboard) — it is unrelated to the departed client
despite the similar name.

The platform is **multi-tenant**: client businesses each sign in through
the web dashboard with their own account, their own ElevenLabs
agent/phone number, and a fully isolated view of their calls and caller
information — completely separated from every other client's data. See
hard rules below. The former single-business consistency-gate blocker
is RESOLVED (2026-08-25): each businesses row now carries an HMAC-signed
approved config (APPROVED_CONFIG_HMAC_KEY, per-tenant fail-closed;
operator sign-off via `npm run approve:business`). Remaining before a
real client #2: the live-agent gate is still single-agent (per-business
prompt/agent registry is the planned Phase 2).

Future work that is recorded but deliberately NOT being built yet
(self-serve onboarding, per-tier enforcement, usage page — all gated on
Stripe and A2P approval) lives in [ROADMAP.md](ROADMAP.md).

## Hard Engineering Rules

1. **TypeScript everywhere on the backend.**
2. **Never write API keys or secrets directly in source code.** Always use
   environment variables. Keep `.env.example` up to date with every required
   variable name, with no real values.
3. **Never commit `.env`** or any file containing real secrets.
4. **This is a multi-tenant platform in progress.** Every client-scoped
   table must carry a `business_id` and be fully isolated per business —
   no data from one client business may ever be visible to another. Do
   not build billing or a mobile app unless explicitly asked. Auth/login
   (letting a real user authenticate as a specific business) is being
   built incrementally — check current state before assuming it exists,
   and don't skip straight to production-grade multi-business access
   control without it.
5. **Before creating any custom MCP server, STOP and explain first:**
   - What system access is needed.
   - What tasks it would perform.
   - Why a normal API/SDK call isn't sufficient.
   Do not build one without explicit approval.
6. **Before making a build-vs-buy or architecture decision** (e.g. hosting
   provider, SMS provider), briefly lay out the tradeoffs and ask, unless the
   decision has already been made in this file (see below).
7. **The AI must never fabricate an answer** to a question outside its
   approved FAQ list. It must never give legal, tax, financial, or lending
   advice. It must never claim to be human if asked directly.

## Decisions Already Made

- **Voice platform:** ElevenLabs Agents (not Retell).
- **Hosting:** Render (decided 2026-08-09) — the main web service on the
  free plan during pre-launch, upgraded to the always-on Starter plan at
  go-live. The three cron workers (notification sender, conversation
  reconciliation, recording purge) run on Render's paid cron tier from
  the start of pre-launch (~$1/mo each, ~$3/mo total) — a deliberate,
  small, accepted cost (decided 2026-08-10): running the real workers
  during pre-launch testing lets the full system, including actual
  notification delivery, be exercised end-to-end before any client goes
  live, instead of the workers' first real runs happening in production.
  Service shape in `render.yaml`; secrets entered only in the Render
  dashboard. Vercel was considered and rejected: its free tier prohibits
  commercial use and Pro costs more than Render while requiring a
  serverless restructure.
- **Database:** Supabase.
- **No live in-call transfer for the pilot.** All caller types (buyer,
  seller, existing client, callback-from-owner, owner-requested) get the
  same outcome: the AI collects their info, tells them a callback is
  coming, and ends the call — never a live handoff. This isn't a product preference;
  it's because ElevenLabs does not currently offer a documented way to
  authenticate a mid-call action, which any live transfer would have to be
  built on (confirmed across multiple research rounds). See
  [ARCHITECTURE.md](ARCHITECTURE.md) and [PILOT_CONFIG.md](PILOT_CONFIG.md)
  for the full reasoning.

## Decisions Still Open (Section 20 — the next real client's onboarding questionnaire)

These were originally Bo's open questions. With no current client, they
now define the **onboarding questionnaire for the next real client**:
every one of these must be answered by that client (and reflected in
config, the agent prompt, and their sign-off fingerprints) before their
go-live. Until then, the demo identity runs with placeholder answers.

### Call handling
- Should the AI answer every call, missed calls, after-hours calls, or a separate number?
- Does the business handle rentals? Should the AI treat rental inquiries
  as real leads with their own questions, or politely take a message for
  the team? (Until answered, the demo runs the take-a-message rental
  path — prompt Section 4.8.)
- What business name and greeting should it use?
- Should the AI identify itself as an automated assistant?
- Should calls be recorded?
- What hours should the AI operate?

### Transfers

**Resolved — no live in-call transfer for the pilot.** See "Decisions
Already Made" above. This section previously listed open questions about
which caller types transfer immediately, what number receives transfers,
and backup transfer handling — all moot now that no call is ever
transferred live. The one still-relevant question from this list has
moved under Notifications below (backup notification recipient).

### Notifications
- SMS, email, or both?
- Which calls should generate notifications?
- Who should receive them?
- Should another team member receive backup notifications, in case the
  primary recipient doesn't see or respond?
- What counts as urgent?

### Buyer qualification
- Which questions are required?
- Which questions are optional?
- Does the client want to ask whether the buyer already has an agent?
- What makes a buyer a qualified lead?

### Seller qualification
- Which questions are required?
- What makes a seller a qualified lead?
- Should the AI ask about property condition or estimated value?

### FAQs
- What exact questions may the AI answer?
- What exact approved answers should it use?
- What must always be referred to a human?

### Appointments and CRM
- Should the AI schedule appointments?
- What calendar system is used?
- Does the client use a CRM?
- Should leads automatically enter the CRM?

### Volume and cost
- Approximately how many calls arrive per day or week?
- Average call length?
- How many are believed to be spam?
- How many are real buyer or seller calls?

### Data
- How long should transcripts and recordings be retained?
- Who may view call information?
- Does the client need recordings, transcripts, or only summaries?
