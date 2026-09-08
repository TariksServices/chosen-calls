/**
 * Twilio webhook signature verification (X-Twilio-Signature) — the
 * authenticity check for src/routes/twilioFrontdoor.ts, mirroring what
 * elevenlabsWebhookAuth.ts does for the ElevenLabs webhook: without it,
 * anyone who learns the URL could POST a forged "incoming call" and use
 * the endpoint as a free call-bridging relay on our Twilio bill.
 *
 * The scheme (Twilio's documented one, not invented here): Twilio takes
 * the exact URL it requested, appends every POST parameter name+value
 * pair concatenated in alphabetical order of name, HMAC-SHA1s that
 * string with the account's AUTH TOKEN, and sends the base64 digest as
 * the X-Twilio-Signature header. Verification recomputes and compares.
 *
 * Deliberate choices, matching elevenlabsWebhookAuth.ts:
 *   - timingSafeEqual, never ===, for the digest comparison.
 *   - Every rejection returns a fixed, non-sensitive reason string —
 *     callers may log `reason` freely but never the header or token.
 *   - A missing/blank auth token REJECTS (fail closed) rather than
 *     skipping verification — an unconfigured secret must never mean
 *     "accept everything."
 *
 * SHA1 note: HMAC-SHA1 is what Twilio signs with — not this project's
 * choice to make. HMAC-SHA1 (unlike bare SHA1) has no practical forgery
 * attack, and the alternative (skipping verification) is strictly worse.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export type TwilioSignatureInput = {
  /** The X-Twilio-Signature header as received, if any. */
  signatureHeader: string | undefined;
  /** The exact public URL Twilio was configured to call (scheme + host + path). */
  url: string;
  /** The decoded POST form parameters. */
  params: Record<string, string>;
  /** The Twilio account auth token (TWILIO_AUTH_TOKEN). */
  authToken: string;
};

export type TwilioSignatureResult =
  | { valid: true }
  | {
      valid: false;
      reason:
        | "missing signature header"
        | "auth token not configured"
        | "signature mismatch";
    };

export function verifyTwilioSignature(input: TwilioSignatureInput): TwilioSignatureResult {
  const { signatureHeader, url, params, authToken } = input;

  if (authToken.trim() === "") {
    return { valid: false, reason: "auth token not configured" };
  }
  if (signatureHeader === undefined || signatureHeader.trim() === "") {
    return { valid: false, reason: "missing signature header" };
  }

  const signedPayload =
    url +
    Object.keys(params)
      .sort()
      .map((key) => key + params[key])
      .join("");

  const expected = createHmac("sha1", authToken).update(signedPayload, "utf8").digest();
  // Buffer.from(_, "base64") never throws — it silently skips characters
  // it can't decode — so garbage input surfaces as a length/content
  // mismatch below, not an exception.
  const provided = Buffer.from(signatureHeader.trim(), "base64");
  if (provided.length !== expected.length) {
    return { valid: false, reason: "signature mismatch" };
  }
  if (!timingSafeEqual(provided, expected)) {
    return { valid: false, reason: "signature mismatch" };
  }
  return { valid: true };
}
