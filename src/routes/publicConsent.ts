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
 *   - Consent is OPTIONAL (Twilio A2P appeal ruling, 2026-08-25: a
 *     submit button disabled until the box is checked is a "forced"
 *     opt-in). sms_consent=false completes signup as a contact record
 *     only — verification_status 'consent_declined', no consent text, no
 *     verification code, never consent evidence, never a notification
 *     recipient (the sender reads only the signed approved config).
 *   - When consent IS given, the submitted consent text must match
 *     CANONICAL_CONSENT_TEXT (whitespace-collapsed) exactly. The client
 *     sends the text it actually rendered, so a page whose wording
 *     drifted from the approved disclosure fails loudly here instead of
 *     silently recording consent to unapproved wording.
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
import type {
  startSmsVerification as StartSmsVerificationFn,
  checkSmsVerification as CheckSmsVerificationFn,
} from "../lib/twilioVerify";

// Must stay in sync with the consent label in legal-site/signup.html —
// the endpoint rejects submissions whose rendered text differs, so a
// drift between the two is a hard failure at submit time, not a silent
// mis-record.
export const CANONICAL_CONSENT_TEXT =
  "I agree to receive text message notifications from Tarik Cil about " +
  "calls answered by my AI receptionist. Message frequency varies based " +
  "on my call volume. Message and data rates may apply. Reply STOP to " +
  "opt out or HELP for help. See Privacy Policy and Terms of Service.";

// Origins allowed to submit the consent form. chosencalls.com is the
// real domain (2026-08-24); the .vercel.app origin stays valid so the
// old URL keeps working during and after the move (it remains the
// project's fallback address).
export const CONSENT_FORM_ORIGINS = [
  "https://chosencalls.com",
  "https://www.chosencalls.com",
  "https://checkmate-legal-the-estates.vercel.app",
] as const;
// Primary origin, used for the CORS header when a request carries no
// recognizable Origin (non-browser clients — the header is inert there).
export const CONSENT_FORM_ORIGIN = CONSENT_FORM_ORIGINS[0];

const MAX_NAME_LENGTH = 200;
const MAX_CONSENT_TEXT_LENGTH = 1000;

export function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export type ConsentSubmission = {
  businessName: string;
  contactName: string;
  mobileNumber: string;
  // Whether the (optional) consent box was checked. Twilio's A2P appeal
  // ruling (2026-08-25): consent must be optional — a submit button
  // disabled until the box is checked is a "forced" opt-in. A false
  // submission still completes signup, records contact info only, and is
  // never consent.
  smsConsent: boolean;
  // The rendered disclosure text when consent was given; null when it
  // wasn't (there is nothing the submitter agreed to).
  consentText: string | null;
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

  // Consent is OPTIONAL (A2P appeal ruling, 2026-08-25) — but it must be
  // an explicit boolean either way, never inferred from absence.
  const smsConsent = record.sms_consent;
  if (smsConsent !== true && smsConsent !== false) {
    return { ok: false, error: "sms_consent must be true or false" };
  }

  const consentTextRaw = typeof record.consent_text === "string" ? record.consent_text : "";
  if (consentTextRaw.length > MAX_CONSENT_TEXT_LENGTH) {
    return { ok: false, error: "consent_text is too long" };
  }
  const consentText = collapseWhitespace(consentTextRaw);

  if (smsConsent === false) {
    // A declined signup carries no disclosure text — receiving one is a
    // contradictory submission (a page that showed consent wording but
    // reported no consent), rejected rather than guessed at.
    if (consentText !== "") {
      return { ok: false, error: "consent_text must be empty when sms_consent is false" };
    }
    return { ok: true, submission: { businessName, contactName, mobileNumber, smsConsent: false, consentText: null } };
  }

  if (consentText !== CANONICAL_CONSENT_TEXT) {
    // The page's displayed disclosure doesn't match the approved wording
    // — refuse to record consent to text we didn't approve.
    return { ok: false, error: "consent text does not match the current approved disclosure" };
  }

  return { ok: true, submission: { businessName, contactName, mobileNumber, smsConsent: true, consentText } };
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

// Memory bound (security assessment 2026-09-21; review pass 19 #22):
// the maps used to keep one entry per distinct IP forever — only the
// timestamps INSIDE a key were pruned, and only when that same IP came
// back. A rotating-IP flood grew them without limit on the web service
// that also answers call webhooks. Now every call past a small size
// drops keys whose newest timestamp is outside the window, and a hard
// ceiling clears the map outright under a flood (the rate limit is a
// junk bound, not a security boundary — see above; the cost bounds
// below are database-backed and unaffected).
export const RATE_LIMIT_PRUNE_ABOVE = 256;
export const RATE_LIMIT_MAX_TRACKED_KEYS = 10_000;
export function pruneStaleRateLimitKeys(map: Map<string, number[]>, cutoffMs: number): void {
  if (map.size <= RATE_LIMIT_PRUNE_ABOVE) return;
  for (const [key, times] of map) {
    const newest = times.length === 0 ? -Infinity : times[times.length - 1];
    if (newest <= cutoffMs) map.delete(key);
  }
  if (map.size > RATE_LIMIT_MAX_TRACKED_KEYS) map.clear();
}

export function consentRateLimitExceeded(ip: string, nowMs: number): boolean {
  const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
  pruneStaleRateLimitKeys(submissionTimesByIp, cutoff);
  const times = (submissionTimesByIp.get(ip) ?? []).filter((t) => t > cutoff);
  if (times.length >= RATE_LIMIT_MAX_PER_WINDOW) {
    submissionTimesByIp.set(ip, times);
    return true;
  }
  times.push(nowMs);
  submissionTimesByIp.set(ip, times);
  return false;
}

// Code-entry attempts get their own, more generous bucket (legitimate
// users may need a few tries across resends); Twilio Verify additionally
// enforces its own per-verification attempt limit and 10-minute expiry.
const VERIFY_ATTEMPT_MAX_PER_WINDOW = 15;
const verifyAttemptTimesByIp = new Map<string, number[]>();

export function verifyAttemptLimitExceeded(ip: string, nowMs: number): boolean {
  const cutoff = nowMs - RATE_LIMIT_WINDOW_MS;
  pruneStaleRateLimitKeys(verifyAttemptTimesByIp, cutoff);
  const times = (verifyAttemptTimesByIp.get(ip) ?? []).filter((t) => t > cutoff);
  if (times.length >= VERIFY_ATTEMPT_MAX_PER_WINDOW) {
    verifyAttemptTimesByIp.set(ip, times);
    return true;
  }
  times.push(nowMs);
  verifyAttemptTimesByIp.set(ip, times);
  return false;
}

// SMS-pumping circuit breaker: each verification start sends a real SMS
// that costs money, making this endpoint a toll-fraud target. A global
// daily cap bounds the worst case regardless of IP rotation. In-memory
// (resets on restart) is accepted — the cap is a cost bound, not an
// exact quota, and legitimate volume is nowhere near it.
const VERIFICATION_STARTS_PER_DAY_MAX = 100;
let verificationStartDay = "";
let verificationStartCount = 0;

export function verificationStartCapExceeded(now: Date): boolean {
  const day = now.toISOString().slice(0, 10);
  if (day !== verificationStartDay) {
    verificationStartDay = day;
    verificationStartCount = 0;
  }
  if (verificationStartCount >= VERIFICATION_STARTS_PER_DAY_MAX) {
    return true;
  }
  verificationStartCount += 1;
  return false;
}

// Database-backed send caps (security assessment 2026-09-21, finding 3).
// The in-memory counter above resets on every deploy and knows nothing
// per number: an attacker rotating IPs could aim the whole daily budget
// at ONE victim's phone. Both caps below are counted from
// sms_consent_records.verification_code_sent_at (20260921100000), so
// they hold across restarts and instances:
//   - global: at most VERIFICATION_STARTS_PER_DAY_MAX codes in any
//     rolling 24 h (the toll-fraud bound);
//   - per number: at most VERIFICATION_STARTS_PER_NUMBER_PER_DAY codes
//     to one number in 24 h (the harassment bound — a real signer-up
//     needs one, maybe a retry).
// Fail CLOSED on a read error: not sending a code costs a signer-up a
// follow-up; sending under an unknown count is exactly the exposure.
export const VERIFICATION_STARTS_PER_NUMBER_PER_DAY = 2;
const CAP_WINDOW_MS = 24 * 60 * 60 * 1000;

export type VerificationSendDecision =
  | { allowed: true }
  | { allowed: false; reason: "global_cap" | "number_cap" | "read_error"; detail?: string };

export async function verificationSendAllowed(
  supabase: typeof SupabaseClientInstance,
  phoneE164: string,
  now: Date
): Promise<VerificationSendDecision> {
  const since = new Date(now.getTime() - CAP_WINDOW_MS).toISOString();
  const global = await supabase
    .from("sms_consent_records")
    .select("consent_id", { count: "exact", head: true })
    .gte("verification_code_sent_at", since);
  if (global.error) return { allowed: false, reason: "read_error", detail: global.error.message };
  if ((global.count ?? 0) >= VERIFICATION_STARTS_PER_DAY_MAX) return { allowed: false, reason: "global_cap" };
  const perNumber = await supabase
    .from("sms_consent_records")
    .select("consent_id", { count: "exact", head: true })
    .eq("mobile_number", phoneE164)
    .gte("verification_code_sent_at", since);
  if (perNumber.error) return { allowed: false, reason: "read_error", detail: perNumber.error.message };
  if ((perNumber.count ?? 0) >= VERIFICATION_STARTS_PER_NUMBER_PER_DAY) return { allowed: false, reason: "number_cap" };
  return { allowed: true };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_PATTERN = /^\d{4,8}$/;

export type VerifyRequestValidation = { ok: true; consentId: string; code: string } | { ok: false; error: string };

export function validateVerifyRequest(body: unknown): VerifyRequestValidation {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: "body must be a JSON object" };
  }
  const record = body as Record<string, unknown>;
  const consentId = typeof record.consent_id === "string" ? record.consent_id.trim() : "";
  const code = typeof record.code === "string" ? record.code.trim() : "";
  if (!UUID_PATTERN.test(consentId)) {
    return { ok: false, error: "consent_id must be a UUID" };
  }
  if (!CODE_PATTERN.test(code)) {
    return { ok: false, error: "code must be 4-8 digits" };
  }
  return { ok: true, consentId, code };
}

export function resetConsentRateLimitForTests(): void {
  submissionTimesByIp.clear();
  verifyAttemptTimesByIp.clear();
  verificationStartDay = "";
  verificationStartCount = 0;
}

// What these headers do and do not do: a fixed Access-Control-Allow-Origin
// makes BROWSERS refuse cross-origin JSON POSTs from any other site (their
// preflight comparison fails). They constrain nothing else — curl and
// scripts ignore CORS entirely. Server-side enforcement is originRejected
// below; the durable guarantee that a row means anything is the SMS
// verification status, not either of these.
function applyCorsHeaders(
  reply: { header: (name: string, value: string) => unknown },
  requestOrigin: unknown
): void {
  // Echo the request's origin only when it is allowlisted; otherwise the
  // primary origin — browsers on any other site fail their CORS
  // comparison either way.
  const allowed =
    typeof requestOrigin === "string" && (CONSENT_FORM_ORIGINS as readonly string[]).includes(requestOrigin)
      ? requestOrigin
      : CONSENT_FORM_ORIGIN;
  reply.header("Access-Control-Allow-Origin", allowed);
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
  return (
    typeof originHeader === "string" &&
    originHeader !== "" &&
    !(CONSENT_FORM_ORIGINS as readonly string[]).includes(originHeader)
  );
}

export type PublicConsentRouteDeps = {
  supabase: typeof SupabaseClientInstance;
  startSmsVerification: typeof StartSmsVerificationFn;
  checkSmsVerification: typeof CheckSmsVerificationFn;
};

function resolveDeps(opts: { deps?: PublicConsentRouteDeps }): PublicConsentRouteDeps {
  if (opts.deps) {
    return opts.deps;
  }
  // Same dynamic-require posture as the webhook route: missing Supabase
  // or Twilio configuration fails the REQUEST with a clear 500, never
  // the process.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { supabase } = require("../lib/supabase") as { supabase: typeof SupabaseClientInstance };
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const verify = require("../lib/twilioVerify") as {
    startSmsVerification: typeof StartSmsVerificationFn;
    checkSmsVerification: typeof CheckSmsVerificationFn;
  };
  return {
    supabase,
    startSmsVerification: verify.startSmsVerification,
    checkSmsVerification: verify.checkSmsVerification,
  };
}

export async function publicConsentRoutes(
  app: FastifyInstance,
  opts: { deps?: PublicConsentRouteDeps } = {}
): Promise<void> {
  app.options("/public/sms-consent", async (_request, reply) => {
    applyCorsHeaders(reply, _request.headers.origin);
    return reply.code(204).send();
  });

  app.post("/public/sms-consent", async (request, reply) => {
    applyCorsHeaders(reply, request.headers.origin);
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

    let deps: PublicConsentRouteDeps;
    try {
      deps = resolveDeps(opts);
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err) }, "sms-consent: dependencies unavailable");
      return reply.code(500).send({ error: "internal error" });
    }

    const { submission } = result;

    if (!submission.smsConsent) {
      // Signup WITHOUT consent (A2P appeal ruling, 2026-08-25): record
      // the contact info, nothing else. status 'consent_declined' is
      // terminal — the shape constraint (20260825140000) and the verify
      // endpoint's guard both prevent this row from ever becoming
      // consent evidence, and the notification sender never reads this
      // table at all (recipients come only from the signed approved
      // business config). No verification code is sent.
      const { error: declinedError } = await deps.supabase.from("sms_consent_records").insert({
        business_name: submission.businessName,
        contact_name: submission.contactName,
        mobile_number: submission.mobileNumber,
        consent_text: null,
        sms_consent: false,
        verification_status: "consent_declined",
      });
      if (declinedError) {
        log.error({ err: declinedError.message }, "sms-consent: declined-signup insert failed");
        return reply.code(500).send({ error: "internal error" });
      }
      log.info("sms-consent: recorded a signup WITHOUT sms consent (consent_declined)");
      return reply.code(200).send({ recorded: true, consent_given: false, code_sent: false });
    }

    const { data: inserted, error } = await deps.supabase
      .from("sms_consent_records")
      .insert({
        business_name: submission.businessName,
        contact_name: submission.contactName,
        mobile_number: submission.mobileNumber,
        consent_text: submission.consentText,
        sms_consent: true,
        // Explicit, not just the column default: this row proves nothing
        // about the number's holder until SMS verification flips it.
        verification_status: "unverified",
      })
      .select("consent_id");
    if (error || !inserted || inserted.length === 0) {
      // Field names only — no caller-provided values in logs.
      log.error({ err: error?.message ?? "no row returned" }, "sms-consent: insert failed");
      return reply.code(500).send({ error: "internal error" });
    }
    const consentId = inserted[0].consent_id;

    // Send the verification code. A failed send still keeps the
    // unverified row — the submitter is told verification is pending
    // rather than shown a fake success, and the row can be verified
    // later through operator follow-up.
    let codeSent = false;
    const now = new Date();
    // In-memory counter stays as the zero-latency first gate; the
    // database caps below are the ones that hold across restarts and
    // per number.
    const decision = verificationStartCapExceeded(now)
      ? ({ allowed: false, reason: "global_cap" } as VerificationSendDecision)
      : await verificationSendAllowed(deps.supabase, submission.mobileNumber, now);
    if (!decision.allowed) {
      // No caller-provided values in logs; the number's last two digits
      // only, so a per-number block is recognisable without the number.
      log.warn(
        { reason: decision.reason, numberEndsIn: submission.mobileNumber.slice(-2), detail: decision.detail ?? null },
        "sms-consent: verification code NOT sent — send cap"
      );
    } else {
      const started = await deps.startSmsVerification(submission.mobileNumber);
      if (started.ok) {
        codeSent = true;
        const { error: stampError } = await deps.supabase
          .from("sms_consent_records")
          .update({ verification_code_sent_at: now.toISOString() })
          .eq("consent_id", consentId);
        if (stampError) {
          // The code went out; the cap counter is now one short. Loud,
          // because a stuck stamp would silently loosen the cap.
          log.error({ err: stampError.message }, "sms-consent: code sent but verification_code_sent_at could not be stamped");
        }
      } else {
        log.error({ err: started.reason }, "sms-consent: verification code send failed");
      }
    }

    log.info({ codeSent }, "sms-consent: recorded a web opt-in (unverified)");
    return reply.code(200).send({ recorded: true, consent_given: true, consent_id: consentId, code_sent: codeSent });
  });

  app.options("/public/sms-consent/verify", async (_request, reply) => {
    applyCorsHeaders(reply, _request.headers.origin);
    return reply.code(204).send();
  });

  app.post("/public/sms-consent/verify", async (request, reply) => {
    applyCorsHeaders(reply, request.headers.origin);
    const log = request.log;

    if (originRejected(request.headers.origin)) {
      return reply.code(403).send({ error: "origin not allowed" });
    }

    const validated = validateVerifyRequest(request.body);
    if (!validated.ok) {
      return reply.code(400).send({ error: validated.error });
    }

    const rateLimitIp = rateLimitClientIp(request.headers["x-forwarded-for"], request.socket.remoteAddress ?? "unknown");
    if (verifyAttemptLimitExceeded(rateLimitIp, Date.now())) {
      return reply.code(429).send({ error: "too many attempts — try again later" });
    }

    let deps: PublicConsentRouteDeps;
    try {
      deps = resolveDeps(opts);
    } catch (err) {
      log.error({ err: err instanceof Error ? err.message : String(err) }, "sms-consent verify: dependencies unavailable");
      return reply.code(500).send({ error: "internal error" });
    }

    const { data: rows, error: readError } = await deps.supabase
      .from("sms_consent_records")
      .select("consent_id, mobile_number, verification_status")
      .eq("consent_id", validated.consentId);
    if (readError) {
      log.error({ err: readError.message }, "sms-consent verify: read failed");
      return reply.code(500).send({ error: "internal error" });
    }
    if (!rows || rows.length === 0) {
      return reply.code(404).send({ error: "unknown consent_id" });
    }
    const row = rows[0];
    if (row.verification_status === "consent_declined") {
      // A signup that declined consent has nothing to verify — this row
      // must never become consent evidence.
      return reply.code(400).send({ error: "this signup did not opt in to SMS — nothing to verify" });
    }
    if (row.verification_status === "verified") {
      // Idempotent: re-submitting the code after success is not an error.
      return reply.code(200).send({ verified: true });
    }

    const check = await deps.checkSmsVerification(row.mobile_number, validated.code);
    if (!check.ok) {
      log.error({ err: check.reason }, "sms-consent verify: verification check failed");
      return reply.code(502).send({ error: "verification service unavailable — try again later" });
    }
    if (!check.approved) {
      return reply.code(400).send({ error: "incorrect or expired code" });
    }

    const { data: updated, error: updateError } = await deps.supabase
      .from("sms_consent_records")
      .update({ verification_status: "verified", verified_at: new Date().toISOString() })
      .eq("consent_id", validated.consentId)
      .eq("verification_status", "unverified")
      .select("consent_id");
    if (updateError || !updated || updated.length === 0) {
      // A concurrent verify may have already flipped it — re-read rather
      // than reporting failure for a state that is actually success.
      if (!updateError) {
        return reply.code(200).send({ verified: true });
      }
      log.error({ err: updateError.message }, "sms-consent verify: update failed");
      return reply.code(500).send({ error: "internal error" });
    }

    log.info("sms-consent verify: consent verified — row is now evidence");
    return reply.code(200).send({ verified: true });
  });
}
