/**
 * Twilio front-door webhook — the "keep your number" bridge for Google
 * Voice, proven live 2026-09-08 (spike: TwiML bin + hardcoded number;
 * this route is the real, per-tenant version).
 *
 * Why it exists: Google Voice cannot forward calls to an auto-answering
 * AI. Google plays an un-disableable "press 1 to accept" prompt on every
 * call it forwards to a linked number, and an AI phone line cannot press
 * anything. A Twilio number under our control can: it answers, sends
 * DTMF "1", and bridges the caller onward. So each client business that
 * wants their existing Google Voice number AI-answered gets a dedicated
 * Twilio "front-door" number (businesses.frontdoor_number); their Google
 * Voice forwards to it; Twilio POSTs here; and the TwiML we return
 * presses 1 and dials the business's ElevenLabs line
 * (businesses.phone_number). <Dial> without a callerId attribute
 * passes the ORIGINAL caller's number through — verified live: the
 * agent's conversation metadata recorded the real caller, not the
 * front-door number — so lead capture and callback numbers keep working.
 *
 * The "ww1" in <Play digits>: two half-second waits, then DTMF 1. On a
 * Google-forwarded call that answers Google's prompt; on a direct call
 * to the front-door number it is a harmless beep before the bridge.
 * The <Pause> after it (2026-09-21) lets Google finish connecting the
 * caller before the agent is rung — see bridgeTwiml.
 *
 * Security model (mirrors src/routes/webhooks.ts):
 *   - Every request must carry a valid X-Twilio-Signature (HMAC over
 *     URL+params with TWILIO_AUTH_TOKEN — see src/lib/twilioSignature.ts).
 *     Without this, anyone who learns the URL could relay calls through
 *     our Twilio account by forging "incoming call" POSTs.
 *   - Tenant resolution is an exact match on the called number (`To`)
 *     against businesses.frontdoor_number (UNIQUE where not null). A
 *     number no business claims is REJECTED, never guessed onto a
 *     tenant, and nothing is bridged.
 *   - Missing TWILIO_AUTH_TOKEN, a failed lookup, or a business row
 *     with no usable ElevenLabs line all fail closed: the caller gets a
 *     rejection, not a bridge to somewhere half-configured.
 *   - The config and Supabase gates in src/index.ts run before this
 *     route like every other. The LIVE-AGENT DRIFT gate does NOT
 *     (review pass 14, 2026-09-09): this route is in the path of a
 *     ringing call and Twilio abandons it at 15 s, while the drift check
 *     can spend 15 s per agent on a slow ElevenLabs API — a lost live
 *     lead with no redelivery. Blocking here protected nothing: a
 *     direct call to the same agent line is answered under drift
 *     regardless, and this route touches no caller data — the webhook
 *     pipeline behind it is where drift fail-closes.
 *
 * Approved-config signature: VERIFIED here since review pass 17
 * (2026-09-13, finding 6). frontdoor_number and phone_number are now
 * signed fields: the first resolves the tenant, the second is the line
 * the caller is bridged to, and a database-only writer re-pointing
 * either would route one tenant's callers into another tenant's agent
 * and data — the same hole agent_id signing closed one hop later. A
 * row whose signature does not verify is REJECTED (busy signal), never
 * bridged: an unapproved tenant's calls would be refused by the webhook
 * pipeline anyway, and a caller promised a callback that can never be
 * recorded is worse than a busy tone.
 *
 * Future (parked by design, this is their home): the monthly minute-cap
 * auto-cutoff (over cap -> play an unavailable message instead of
 * bridging) and the known-caller bypass (recognized caller -> ring the
 * owner directly). Both slot in between tenant resolution and the TwiML
 * response below.
 */

import type { FastifyInstance, FastifyRequest } from "fastify";
import type { supabase as SupabaseClientInstance } from "../lib/supabase";
import type { verifyTwilioSignature as VerifyTwilioSignatureFn } from "../lib/twilioSignature";
import { SIGNED_BUSINESS_SELECT, verifyBusinessSignature, type SignedBusinessRow } from "../lib/approvedConfigSignature";

// Strict E.164 — the only shape ever embedded in the TwiML response, so
// XML escaping is unnecessary by construction ("+" and digits only).
const E164 = /^\+[1-9]\d{6,14}$/;

const TWIML_CONTENT_TYPE = "text/xml; charset=utf-8";

// Answers, then rejects nothing further — Twilio plays a busy/decline to
// the caller. Used for every "this call must not bridge" outcome.
const REJECT_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response><Reject/></Response>';

// The <Pause> between the keypress and the bridge (2026-09-21): after
// we press 1, Google still has to connect the ORIGINAL caller's audio to
// our leg, which routinely takes 1-2 s. Without a pause we dialed the
// agent at once, ElevenLabs answered within ~1 s (Twilio's child call
// and the conversation had the same duration on Sabrina's 2026-09-20
// call, i.e. zero ring time) and began the greeting before the caller
// was connected — she heard "...Keller Williams" and not the front of
// it. Two seconds gives Google's bridge time to land before the agent
// is even rung. Direct calls to the agent line never pass through here,
// so they are unaffected.
export const FRONTDOOR_POST_ACCEPT_PAUSE_SECONDS = 2;

function bridgeTwiml(agentNumber: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Play digits="ww1"/><Pause length="${FRONTDOOR_POST_ACCEPT_PAUSE_SECONDS}"/><Dial>${agentNumber}</Dial></Response>`;
}

// Test-injection seam, same reasoning as WebhookRouteDeps in
// src/routes/webhooks.ts: production registers with no opts and takes
// the dynamic-require()/process.env path.
export type TwilioFrontdoorDeps = {
  verifyTwilioSignature: typeof VerifyTwilioSignatureFn;
  twilioAuthToken: string;
  supabase: typeof SupabaseClientInstance;
  // APPROVED_CONFIG_HMAC_KEY — the business row's signature is verified
  // before bridging (review pass 17, #6).
  approvedConfigHmacKey: string;
};

export async function twilioFrontdoorRoutes(
  app: FastifyInstance,
  opts: { deps?: TwilioFrontdoorDeps } = {}
): Promise<void> {
  // Twilio sends application/x-www-form-urlencoded. Parser is scoped to
  // this plugin instance (Fastify's default plugin isolation), so it
  // cannot affect the JSON parsing of any other route.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request: FastifyRequest, body: string, done) => {
      const params: Record<string, string> = {};
      for (const [key, value] of new URLSearchParams(body)) {
        params[key] = value;
      }
      done(null, params);
    }
  );

  app.post("/webhooks/twilio-frontdoor", async (request, reply) => {
    const log = request.log;

    let verifyTwilioSignature: typeof VerifyTwilioSignatureFn;
    let twilioAuthToken: string;
    let supabase: typeof SupabaseClientInstance;
    let approvedConfigHmacKey: string;
    try {
      if (opts.deps) {
        ({ verifyTwilioSignature, twilioAuthToken, supabase, approvedConfigHmacKey } = opts.deps);
      } else {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        ({ verifyTwilioSignature } = require("../lib/twilioSignature"));
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        ({ supabase } = require("../lib/supabase"));
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { getApprovedConfigHmacKey } = require("../lib/approvedConfigSignature");
        approvedConfigHmacKey = getApprovedConfigHmacKey();
        // Trimmed (review pass 14): a trailing space/newline pasted into
        // the env would otherwise fail EVERY real call closed as a
        // "signature mismatch" that reads like an attack, not a typo.
        twilioAuthToken = (process.env.TWILIO_AUTH_TOKEN ?? "").trim();
      }
    } catch (err) {
      log.error(
        { err: err instanceof Error ? err.message : String(err) },
        "twilio-frontdoor route misconfigured — missing required credential"
      );
      return reply.code(500).send({ error: "internal error" });
    }

    if (twilioAuthToken.trim() === "") {
      // Fail closed and loudly: without the auth token no request can be
      // authenticated, so none may bridge. 503 (not TwiML) so the
      // failure is visible as an error in Twilio's own debugger, not a
      // silent busy signal that looks like a caller-side problem.
      log.error("twilio-frontdoor refused: TWILIO_AUTH_TOKEN is not configured");
      return reply.code(503).send({ error: "not configured" });
    }

    const params =
      typeof request.body === "object" && request.body !== null
        ? (request.body as Record<string, string>)
        : {};

    // The exact URL Twilio signed: scheme + host + path as it called us.
    // trustProxy in src/index.ts makes request.protocol reflect Render's
    // TLS termination (https), and request.url carries the path (no query
    // is ever configured on the VoiceUrl).
    const url = `${request.protocol}://${request.headers.host ?? ""}${request.url}`;
    const signatureResult = verifyTwilioSignature({
      signatureHeader: request.headers["x-twilio-signature"] as string | undefined,
      url,
      params,
      authToken: twilioAuthToken,
    });
    if (!signatureResult.valid) {
      // reason is a fixed classification string — never log the header
      // or token themselves (see twilioSignature.ts).
      log.warn({ reason: signatureResult.reason }, "rejected twilio-frontdoor: signature verification failed");
      return reply.code(403).send({ error: "signature verification failed" });
    }

    const to = typeof params.To === "string" ? params.To.trim() : "";
    if (!E164.test(to)) {
      log.warn("rejected twilio-frontdoor: missing or non-E.164 To parameter");
      return reply.code(400).send({ error: "malformed request" });
    }

    const { data: business, error: lookupError } = await supabase
      .from("businesses")
      .select(SIGNED_BUSINESS_SELECT)
      .eq("frontdoor_number", to)
      .maybeSingle();

    if (lookupError) {
      // Infra failure — reject the call rather than bridge on a guess.
      log.error({ err: lookupError.message }, "twilio-frontdoor business lookup failed — rejecting call");
      return reply.code(200).header("content-type", TWIML_CONTENT_TYPE).send(REJECT_TWIML);
    }
    if (!business) {
      // A front-door number we pay for but no business row claims —
      // configuration drift worth a loud log, but the caller outcome is
      // the same fail-closed rejection.
      log.warn({ to }, "rejected twilio-frontdoor: no business claims this front-door number");
      return reply.code(200).header("content-type", TWIML_CONTENT_TYPE).send(REJECT_TWIML);
    }

    // The row's approved-config signature covers frontdoor_number and
    // phone_number (the two values this route acts on). Invalid or
    // missing => reject, never bridge (review pass 17, #6).
    const verdict = verifyBusinessSignature(business as unknown as SignedBusinessRow & { approved_config_signature: string | null }, approvedConfigHmacKey);
    if (!verdict.ok) {
      log.error(
        { businessId: business.business_id, reason: verdict.reason },
        "rejected twilio-frontdoor: business approved-config signature did not verify — routing fields are not approved; run approve:business"
      );
      return reply.code(200).header("content-type", TWIML_CONTENT_TYPE).send(REJECT_TWIML);
    }

    const agentNumber = typeof business.phone_number === "string" ? business.phone_number.trim() : "";
    if (!E164.test(agentNumber)) {
      log.error(
        { businessId: business.business_id },
        "rejected twilio-frontdoor: business has no usable E.164 ElevenLabs line (phone_number)"
      );
      return reply.code(200).header("content-type", TWIML_CONTENT_TYPE).send(REJECT_TWIML);
    }

    // businessId is an internal identifier and `to` is our own Twilio
    // number — no caller PII in this line (the caller's number is
    // deliberately NOT logged here; the post-call pipeline owns that
    // data under per-tenant policy).
    log.info({ businessId: business.business_id, to }, "twilio-frontdoor bridging call to the business's agent line");
    return reply.code(200).header("content-type", TWIML_CONTENT_TYPE).send(bridgeTwiml(agentNumber));
  });
}
