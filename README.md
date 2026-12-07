# Chosen Calls

A multi-tenant AI phone receptionist for real estate agents. It answered an agent's
business line around the clock, worked out what the caller needed, and texted the
agent a structured lead summary seconds after the call ended.

Built solo between July and October 2026. Ran in production for a working real
estate agent for two months. Shut down in December 2026 — see
[Why it ended](#why-it-ended).

> Originally built under the working title **Checkmate**. Some internal identifiers
> still carry that name.

---

## What it did

Agents miss calls they can't afford to miss — mid-showing, mid-closing, driving.
Industry mystery-shopping studies put it near half of buyer inquiries receiving no
reply at all.

Chosen Calls answered the line and:

- Disclosed up front that the caller was speaking with an automated assistant
- Classified the caller as **buyer, seller, existing client, vendor, or spam**
- Ran the qualification path for that category, collecting name, contact, timeline,
  and intent
- Answered questions only from a per-business approved FAQ, and gave no legal,
  financial, or lending advice
- Flagged urgency and took a message when it couldn't help
- Delivered a structured lead to the agent by SMS within seconds of hangup

Each client business saw only its own calls, callers, and leads.

![Call detail — extracted lead fields from a single call](docs/chosen-calls-call-detail.png)
*A completed call: category, urgency, and lead fields extracted automatically.
Caller identity redacted.*

![Operator view — call list across two client businesses](docs/chosen-calls-operator-view.png)
*Operator view across two tenants. Client names anonymized and the caller
column removed.*

---

## The interesting problem: the Google Voice front door

Nearly every agent interviewed ran their business line through Google Voice.

Google Voice does not forward a call silently. It answers the forwarded leg and
requires the receiving end to **press 1 to accept**. A human does this reflexively.
An AI agent does not — it sits on the line, the prompt times out, and the call dies.

The workaround most vendors push is "port your number to us," which agents refuse,
because that number is printed on signs, business cards, and every listing they have.

So the system put a bridge in front of the assistant:

```
Caller
  │
  ▼
Agent's Google Voice number        (unchanged, still theirs)
  │  forwards to
  ▼
Twilio "middle" number             ──►  webhook to the bridge
                                          │ verify request signature
                                          │ resolve business by dialed number
                                          │ send DTMF "1" to accept
                                          ▼
                                   bridge to that business's AI line
                                          │
                                          ▼
                                   ElevenLabs conversational agent
```

Caller ID passes through to the assistant, so the agent still sees who actually
called. Nothing about the agent's own Google Voice setup changes, and the number
stays theirs. From the caller's side, the phone simply gets answered.

---

## Architecture

| Layer | Choice |
|---|---|
| Voice agents | ElevenLabs Conversational AI, one agent per business |
| Telephony | Twilio Voice and SMS |
| API / webhooks | TypeScript, Node, deployed on Render |
| Database | Supabase (Postgres) with row-level security |
| Client dashboard | Next.js on Vercel |
| Scheduled work | Render cron workers |

### Tenant isolation

Every table is scoped by `business_id`, and isolation is enforced in the database
with row-level security rather than filtered in the application. A logged-in client
cannot read another client's rows even if the frontend asks for them. The dashboard
queries with the anon key and relies on RLS for enforcement; the service role key
never reaches the browser.

Cross-tenant isolation has its own dedicated test category rather than being a line
item in a broader suite — a leak here exposes one client's private leads to another,
which is the single worst failure the system could have.

### Fail-closed, per tenant

Approved per-business configuration is HMAC-signed. If a business's configuration
fails verification, **that business freezes and every other business keeps running.**
A broken tenant degrades alone.

### Webhook handling

Inbound webhooks are signature-verified, resolved to a `business_id` via the
ElevenLabs agent ID in the payload, and rejected rather than guessed at when the
agent is unrecognized. Delivery is idempotent, so duplicate webhooks don't create
duplicate leads.

### Drift detection

A daily cron job compares each live ElevenLabs agent and phone-number binding
against its approved configuration, and sends an SMS alert when anything diverges.
If the check can't reach a verdict, processing is gated after a grace window rather
than assumed healthy.

### SMS compliance

A2P 10DLC brand and campaign registration, consent capture with code verification,
STOP opt-out handling, and configurable recording and retention settings per business.
Unglamorous, and the part that separates a demo from something you can point at a
real phone number.

---

## By the numbers

| | |
|---|---|
| Automated tests | 570 |
| Database migrations | 97 |
| Code review passes | 20, plus a security assessment |
| Build period | July 31 – October 11, 2026 |
| Calls handled on the live client's line | 21 (includes several test calls from the client's colleagues) |
| Leads captured and delivered | 19 |
| Lead text delivery rate | 100% |

From the live client, a Keller Williams agent:

> "I feel like I have my own secretary! 😃"
> — Sabrina McKinney, Keller Williams

---

## Why it ended

The product worked. The business didn't.

Over two months I pitched agents in person at around 100 open houses, weekend
after weekend, plus follow-ups by phone and email. That produced nine serious conversations
and no paying customers.

The problem was real — every agent described the same missed-call pain in the same
words. What I never validated was whether *this buyer* would pay to solve it. Real
estate agents are commission-only, already carry subscriptions they don't use, and
the ones with enough call volume to need this have usually already hired a person.

Validating a problem and validating a customer are different things. That's the
expensive lesson in this repository.

Other things worth writing down:

- **Monitor what you don't control.** Internal health checks were all green the
  morning a lapsed balance at the telephony provider took a client's line down.
- **Voice agents need positive instructions.** Telling the model what *not* to say
  measurably increased the chance it said it. Describing the desired behavior worked;
  prohibitions did not.
- **Nothing touches a client before it runs on a throwaway demo line first.**

---

## Status

Archived. The hosted services, phone numbers, and AI agents have been decommissioned,
so this code will not run as-is without new credentials and provisioning. It's kept
public as a record of the work.

## License

Copyright © 2026 Tarik Cil. All rights reserved. This code is public for viewing
only; it may not be copied, reused, or deployed without written permission.
See [LICENSE](LICENSE).

The live client's agent configuration and onboarding notes are kept private.
