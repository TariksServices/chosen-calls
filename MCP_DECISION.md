# MCP Server Decision

Per [CLAUDE.md](CLAUDE.md)'s hard rule: *"Before creating any custom MCP
server, STOP and explain first: what system access is needed, what tasks it
would perform, and why a normal API/SDK call isn't sufficient. Do not build
one without explicit approval."*

This document is that analysis. **No MCP server has been built.** This is
written analysis only, produced before any further integration work, as
requested.

## Systems this app needs to talk to

| System | Status | Purpose |
|---|---|---|
| ElevenLabs Agents | Decided (CLAUDE.md: "Decisions Already Made") | Voice platform — answers/handles calls |
| Supabase | Decided (CLAUDE.md: "Decisions Already Made") | Database — stores call data, leads |
| SMS provider (Twilio assumed) | **Not decided** | Notifications to Bo, possibly caller-facing SMS |
| Email provider | **Not decided, not even named** | Notifications to Bo |

Two things worth flagging before the MCP question itself:

- **Twilio is not a confirmed decision.** It only appears in
  `.env.example`'s "Future integrations" checklist, explicitly marked *"NOT
  a confirmed decision yet"* — per CLAUDE.md rule 6, that's a separate
  build-vs-buy conversation to have before it's finalized, independent of
  this document.
- **No email-sending provider has been chosen or even named yet.**
  `.env.example` has no SendGrid/Postmark/Resend/SES-style variables at
  all. `NOTIFICATION_CHANNELS` already defaults to `sms,email` in
  `config.ts`, but nothing backs the `email` half yet. This is a gap
  independent of MCP — noted here because it affects the table above, not
  something this document resolves.

## Does each system have a direct REST API / official SDK?

- **ElevenLabs** — yes. ElevenLabs publishes an official REST API and Node
  SDK for managing agents and retrieving conversation/call data. Separately,
  ElevenLabs Agents call *into* our backend to invoke actions during a live
  call (looking up an FAQ answer, checking business hours, **requesting a
  transfer** — per `ARCHITECTURE.md`'s latest revision, no live per-call
  tool-gating mechanism was found on ElevenLabs' platform, so transfer
  execution itself was redesigned to happen in our backend directly
  (calling Twilio's API), not via ElevenLabs' native "Transfer to number"
  tool as an earlier draft assumed). ElevenLabs'
  own documentation describes three ways an agent
  can be given that kind of tool access: built-in platform tools, **webhook
  tools** (a JSON schema plus a webhook URL — exactly what a Fastify route
  already is), and **MCP servers**. I checked ElevenLabs' current
  documentation directly rather than assume: their own guidance frames MCP
  as being for connecting an agent to *existing, pre-built third-party MCP
  servers* (their flagship example is Zapier's MCP server) so you don't
  have to hand-write a webhook integration for each one — not as the
  recommended path for exposing a single, bespoke backend's own actions.
  For a small, fixed set of actions specific to this one business (FAQ
  lookup, hours check, transfer, lead logging), a webhook tool is the
  simpler, more direct mechanism, and it's also the one this backend is
  already built around (per its own README: "webhook-heavy service").
- **Supabase** — yes. The official `@supabase/supabase-js` SDK gives full
  Postgres/REST/auth/storage access directly from Node — it's built for
  exactly this kind of backend usage.
- **SMS provider (if Twilio)** — yes. The official `twilio` Node SDK and
  REST API cover sending/receiving SMS, and — per `ARCHITECTURE.md`'s
  redesign — this same SDK/API is now also how our backend directly
  executes call transfers (redirecting the live call), rather than relying
  on an ElevenLabs-side tool. Any other SMS provider considered instead
  would have an equivalent SDK — this
  is standard across the entire market.
- **Email provider (whichever gets chosen)** — yes, by market convention.
  SendGrid, Postmark, Resend, and AWS SES all publish official Node SDKs or
  a plain REST API for sending mail.

Every system either already has, or will have (once chosen), a direct,
official integration path callable from this Node backend with no
intermediary needed.

## Would an MCP server add any real capability we don't get from direct calls?

No, for both places MCP could plausibly apply here:

**1. This backend calling out to ElevenLabs/Supabase/SMS/email.** MCP is a
protocol for connecting an LLM-driven client to tools at inference time, so
the *decision of which tool to call* can be made dynamically by a model
during a conversation. That's not what this backend does on the way out —
`config.ts`'s entire design is the opposite of dynamic tool selection: a
fixed FAQ allowlist, a fixed set of transfer categories, deterministic
qualification rules. Every outbound call this backend makes (insert a row,
send an SMS, look up an approved answer) happens at a specific, hardcoded
point in the code, decided by our own logic — not by an LLM choosing among
tools. A direct SDK call is simpler, faster, easier to test, and has one
fewer moving part (no separate MCP server process, transport, or session
model) than routing the same fixed call through MCP, for zero behavioral
difference.

**2. ElevenLabs' agent calling into this backend during a live call.** This
*is* a genuine tool-calling scenario — the agent does dynamically decide,
mid-conversation, whether to check business hours or request a transfer
(which our own backend now executes directly via Twilio, per
`ARCHITECTURE.md`'s redesign — not an ElevenLabs-side tool).
But per ElevenLabs' own documentation (checked directly, not assumed),
webhook tools already serve this exact purpose natively, and MCP on their
platform is positioned for wiring up *existing* third-party MCP servers,
not for exposing one bespoke backend's own small action set. Building a
custom MCP server here would duplicate what a webhook route already does,
add a second protocol/runtime to maintain, and gain nothing — the agent
already has a native, simpler way to call this backend directly.

**Dev-time tooling, separately:** it's plausible that having live Supabase
introspection available during development (e.g., for me to query schema
or run test queries mid-session) could be a convenience once a Supabase
project actually exists. If that becomes useful, the correct move would be
adopting Supabase's own *existing, official* MCP server — not building a
custom one. That's a different, much smaller decision than what this
document is about, and it isn't needed yet since no Supabase project exists
in this repo today. Flagging it here only so it isn't confused with the
question actually being asked.

## Recommendation

**Do not build a custom MCP server, for development or for the shipped
product.** Every external system this app needs has a direct, official
REST API or SDK usable straight from the Node backend, and the one live
tool-calling need (ElevenLabs' agent invoking backend actions mid-call) is
already served by ElevenLabs' native webhook tools mechanism — which is
also what this backend is already architected around.

Revisit this only if a concrete requirement surfaces that a direct SDK
call genuinely can't satisfy. None has surfaced in this analysis.

Per your instruction, this is analysis only — waiting for explicit
approval before touching the MCP idea again, in either direction.

## Sources

- [Tools | ElevenLabs Documentation](https://elevenlabs.io/docs/agents-platform/customization/tools)
- [Webhook tools | ElevenLabs Documentation](https://elevenlabs.io/docs/eleven-agents/customization/tools/webhook-tools)
- [Server tools | ElevenLabs Documentation](https://elevenlabs.io/docs/agents-platform/customization/tools/server-tools)
- [Client tools | ElevenLabs Documentation](https://elevenlabs.io/docs/agents-platform/customization/tools/client-tools)
- [How to use tools with ElevenLabs Agents](https://help.elevenlabs.io/hc/en-us/articles/34669011018257-How-to-use-tools-with-ElevenLabs-Agents-formerly-Conversational-AI)
