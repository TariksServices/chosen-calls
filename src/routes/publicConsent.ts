/**
 * POST /public/sms-consent — records an SMS opt-in from the public
 * /signup form (legal-site/signup.html), the opt-in path declared to
 * carriers for A2P 10DLC campaign verification.
 *
 * This is the codebase's FIRST public, unauthenticated write path into
 * the database, and it is deliberately narrow:
 *   - A row written here is NOT consent evidence by itself: nothing at
 *     this endpoint proves the number's holder made the submission
 *     (audit, 2026-08-24). Rows are stored verification_status
 *     'unverified' and only flip to 'verified' when the submitter
 *     proves control of the number via SMS code (Twilio Verify). Only
 *     'verified' rows may ever be cited as consent evidence.
 *   - Origin is enforced server-side (originRejected): a present-but-
 *     wrong Origin header is a 403. The CORS headers additionally make
 *     browsers refuse cross-origin POSTs; they constrain nothing but
 *     browsers.
 *   - Every field is validated and length-capped server-side; the
 *     phone number must normalize to E.164 (normalizePhoneNumber's
 *     strict rules) or the submission is rejected.
 *   - The submitted consent text must match CANONICAL_CONSENT_TEXT
 *     (whitespace-collapsed) exactly. The client sends the text it
 *     actually rendered, so a page whose wording drifted from the
 *     approved disclosure fails loudly here instead of silently
 *     recording consent to unapproved wording.
 *   - A hidden honeypot field ("website") rejects trivial form bots
 *     with a 200 that records nothing — no signal back to the bot.
 *   - Per-IP rate limiting (in-memory sliding window, applied AFTER
 *     validation, keyed on the spoof-resistant rightmost X-Forwarded-For
 *     entry) bounds junk writes from a single source. In-memory is
 *     accepted: a restart resetting the window is harmless for this
 *     table (worst case a few extra rows), unlike the live-agent blind
 *     streak which needed durable state.
 *
 * The global onRequest gates in src/index.ts (config validity, Supabase
 * reachability, config↔DB drift, live-agent consistency) apply to this
 * route like every other; a gate trip surfaces to the form as a
 * temporary "try again later" — accepted for the pilot rather than
 * carving a gate bypass for an unauthenticated route.
 */

import type { FastifyInstance } from "fastify";
import { normalizePhoneNumber } from "../lib/postCallExtraction";
import type { supabase as SupabaseClientInstance } from "../lib/supabase";

// Must stay in sync with the consent label in legal-site/signup.html —
// the endpoint rejects submissions whose rendered text differs, so a
// drift between the two is a hard failure at submit time, not a silent
// mis-record.
export const CANONICAL_CONSENT_TEXT =
  "I agree to receive text message notifications from Tarik Cil about " +
  "calls answered by my AI receptionist. Message frequency varies based " +
  "on my call volume. Message and data rates may apply. Reply STOP to " +
  "opt out or HELP for help. See Privacy Policy and Terms of Service.";

export const CONSENT_FORM_ORIGIN = "https://checkmate-legal-the-estates.vercel.app";

const MAX_NAME_LENGTH = 200;
const MAX_CONSENT_TEXT_LENGTH = 1000;

export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export type ConsentSubmission = {
  businessName: string;
  contactName: string;
  mobileNumber: string;
  consentText: string;
};

export type ConsentValidationResult =
  | { ok: true; submission: ConsentSubmission }
  | { ok: false; error: string }
  // Honeypot tripped: pretend success, record nothing.
  | { ok: false; silentDrop: true };

export function validateConsentSubmission(body: unknown): ConsentValidationResult {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: "body must be a JSON object" };
  }
  const record = body as Record<string, unknown>;

  // Honeypot: real users never see or fill this field.
  if (typeof record.website === "string" && record.website.trim() !== "") {
    return { ok: false, silentDrop: true };
  }

  const businessName = typeof record.business_name === "string" ? collapseWhitespace(record.business_name) : "";
  const contactName = typeof record.contact_name === "string" ? collapseWhitespace(record.contact_name) : "";
  if (businessName.length === 0 || businessName.length > MAX_NAME_LENGTH) {
    return { ok: false, error: "business_name is required (at most 200 characters)" };
  }
  if (contactName.length === 0 || contactName.length > MAX_NAME_LENGTH) {
    return { ok: false, error: "contact_name is required (at most 200 characters)" };
  }

  const mobileNumber = normalizePhoneNumber(record.mobile_number);
  if (mobileNumber === null) {
    return { ok: false, error: "mobile_number is not a valid phone number" };
  }

  const consentTextRaw = typeof record.consent_text === "string" ? record.consent_text : "";
  if (consentTextRaw.length > MAX_CONSENT_TEXT_LENGTH) {
    return { ok: false, error: "consent_text is too long" };
  }
  const consentText = collapseWhitespace(consentTextRaw);
  if (consentText !== CANONICAL_CONSENT_TEXT) {
    // The page's displayed disclosure doesn't match the approved wording
    // — refuse to record consent to text we didn't approve.
    return { ok: false, error: "consent text does not match the current approved disclosure" };
  }
  if (record.sms_consent !== true) {
    return { ok: false, error: "sms_consent must be true" };
  }

  return { ok: true, submission: { businessName, contactName, mobileNumber, consentText } };
}

// Rate-limit key: the RIGHTMOST X-Forwarded-For entry — the one Render's
// own proxy appended, i.e. the TCP peer that actually connected to
// Render. Client-supplied X-Forwarded-For values sit to the LEFT of it
// (and are what Fastify's trustProxy:true request.ip returns), so keying
// on the rightmost entry means an attacker can neither rotate fake IPs
// to dodge the limit nor pre-fill a victim IP's bucket by spoofing the
// header (audit, 2026-08-24). Falls back to the socket address when the
// header is absent (local dev, direct connections).
export function rateLimitClientIp(xffHeader: unknown, socketAddress: string): string {
  const raw = Array.isArray(xffHeader) ? xffHeader[xffHeader.length - 1] : xffHeader;
  if (typeof raw !== "string" || raw.trim() === "") {
    return socketAddress;
  }
  const entries = raw.split(",");
  const rightmost = entries[entries.length - 1]?.trim() ?? "";
  return rightmost !== "" ? rightmost : socketAddress;
}

// Sliding-window per-IP rate limit — a junk-volume bound, not a security
// boundary (validation + the canonical consent-text match + the honeypot
// are the real guards). Exported with a reset for tests.
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;
const RATE_LIMIT_MAX_PER_WINDOW = 5;
const submissionTimesByIp = new Map<string, number[]>();

export function consentRateLimitExceeded(ip: string, nowMs: number): boolean {
  const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
  const times = (submissionTimesByIp.get(ip) ?? []).filter((t) => t > cutoff);
  if (times.length >= RATE_LIMIT_MAX_PER_WINDOW) {
    submissionTimesByIp.set(ip, times);
    return true;
  }
  times.push(nowMs);
  submissionTimesByIp.set(ip, times);
  return false;
}

export function resetConsentRateLimitForTests(): void {
  submissionTimesByIp.clear();
}

// What these headers do and do not do: a fixed Access-Control-Allow-Origin
// makes BROWSERS refuse cross-origin JSON POSTs from any other site (their
// preflight comparison fails). They constrain nothing else — curl and
// scripts ignore CORS entirely. Server-side enforcement is originRejected
// below; the durable guarantee that a row means anything is the SMS
// verification status, not either of these.
function applyCorsHeaders(reply: { header: (name: string, value: string) => unknown }): void {
  reply.header("Access-Control-Allow-Origin", CONSENT_FORM_ORIGIN);
  reply.header("Access-Control-Allow-Methods", "POST, OPTIONS");
  reply.header("Access-Control-Allow-Headers", "Content-Type");
  reply.header("Vary", "Origin");
}

// Server-side Origin enforcement: a present-but-wrong Origin header is
// rejected outright. An ABSENT Origin is allowed — browsers always send
// one on cross-site POSTs, so absent means a non-browser client, which
// could trivially forge any Origin anyway; rejecting absence would add
// no security while breaking curl-based operational checks.
export function originRejected(originHeader: unknown): boolean {
  return typeof originHeader === "string" && originHeader !== "" && originHeader !== CONSENT_FORM_ORIGIN;
}

export type PublicConsentRouteDeps = {
  supabase: typeof SupabaseClientInstance;
};

export async function publicConsentRoutes(
  app: FastifyInstance,
  opts: { deps?: PublicConsentRouteDeps } = {}
): Promise<void> {
  app.options("/public/sms-consent", async (_request, reply) => {
    applyCorsHeaders(reply);
    return reply.code(204).send();
  });

  app.post("/public/sms-consent", async (request, reply) => {
    applyCorsHeaders(reply);
    const log = request.log;

    if (originRejected(request.headers.origin)) {
      return reply.code(403).send({ error: "origin not allowed" });
    }

    const result = validateConsentSubmission(request.body);
    if (!result.ok) {
      if ("silentDrop" in result) {
        // Bot-shaped submission: 200 with nothing recorded, no signal.
        return reply.code(200).send({ recorded: true });
      }
      return reply.code(400).send({ error: result.error });
    }

    // After validation (audit, 2026-08-24): malformed junk never consumes
    // quota, so a garbage flood can't starve a real visitor's bucket —
    // and the key derivation above makes the bucket itself unspoofable.
    const rateLimitIp = rateLimitClientIp(request.headers["x-forwarded-for"], request.socket.remoteAddress ?? "unknown");
    if (consentRateLimitExceeded(rateLimitIp, Date.now())) {
      return reply.code(429).send({ error: "too many submissions — try again later" });
    }

    // Same dynamic-require posture as the webhook route: missing Supabase
    // credentials fail THIS request with a clear 500, not the process.
    let supabase: typeof SupabaseClientInstance;
    try {
      if (opts.deps) {
        ({ supabase } = opts.deps);
      } else {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        ({ supabase } = require("../lib/supabase") as { supabase: typeof SupabaseClientInstance });
      }
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err) }, "sms-consent: supabase client unavailable");
      return reply.code(500).send({ error: "internal error" });
    }

    const { submission } = result;
    const { error } = await supabase.from("sms_consent_records").insert({
      business_name: submission.businessName,
      contact_name: submission.contactName,
      mobile_number: submission.mobileNumber,
      consent_text: submission.consentText,
      // Explicit, not just the column default: this row proves nothing
      // about the number's holder until SMS verification flips it.
      verification_status: "unverified",
    });
    if (error) {
      // Field names only — no caller-provided values in logs.
      log.error({ err: error.message }, "sms-consent: insert failed");
      return reply.code(500).send({ error: "internal error" });
    }

    log.info("sms-consent: recorded a web opt-in");
    return reply.code(200).send({ recorded: true });
  });
}
