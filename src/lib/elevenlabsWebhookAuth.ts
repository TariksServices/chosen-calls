/**
 * ElevenLabs post-call webhook signature verification —
 * ARCHITECTURE.md §5a: HMAC-SHA256 via an `ElevenLabs-Signature` header
 * (`t={unix_timestamp},v0={hex_signature}`, signing
 * `{timestamp}.{rawBody}`).
 *
 * A correct signature proves the request came from ElevenLabs — nothing
 * more. It does not prove the event belongs to an agent/version this
 * project recognizes or approves (see src/routes/webhooks.ts for that
 * separate check, done only after this one passes).
 */

import { createHmac, timingSafeEqual } from "node:crypto";

// Stripe's webhook library defaults to this same window and is the most
// widely-referenced precedent for "how much clock skew/delivery delay is
// tolerable before a signed timestamp should be treated as a replay
// attempt rather than a slow-but-legitimate delivery" — no ElevenLabs-
// specific guidance exists to prefer a different value.
const DEFAULT_TOLERANCE_SECONDS = 300;

export type SignatureVerificationResult =
  | { valid: true }
  | { valid: false; reason: string };

// Parses "t=169...,v0=abc..." into { t: "169...", v0: "abc..." } — order-
// independent, tolerant of extra whitespace around each pair, matching
// the loose comma-separated-key=value shape the header format implies
// rather than assuming a fixed field order.
function parseSignatureHeader(header: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const pair of header.split(",")) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    const key = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (key !== "") {
      result[key] = value;
    }
  }
  return result;
}

// Verifies both the signature AND the timestamp tolerance together — a
// signature can be cryptographically correct for a genuinely old,
// captured-and-replayed request, so checking one without the other is
// incomplete. rawBody must be the exact bytes ElevenLabs signed — the
// parsed/re-serialized JSON object is NOT guaranteed to produce identical
// bytes (key order, whitespace), so this must be called with the raw
// request body captured before JSON parsing (see src/routes/webhooks.ts's
// content-type parser override).
export function verifyElevenLabsSignature(params: {
  signatureHeader: string | undefined;
  rawBody: string;
  secret: string;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): SignatureVerificationResult {
  const { signatureHeader, rawBody, secret } = params;
  const toleranceSeconds = params.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  const nowSeconds = params.nowSeconds ?? Date.now() / 1000;

  if (signatureHeader === undefined || signatureHeader.trim() === "") {
    return { valid: false, reason: "missing ElevenLabs-Signature header" };
  }

  const parsed = parseSignatureHeader(signatureHeader);
  const timestampRaw = parsed["t"];
  const signatureHex = parsed["v0"];
  if (timestampRaw === undefined || signatureHex === undefined) {
    return {
      valid: false,
      reason: 'malformed ElevenLabs-Signature header (expected "t=...,v0=...")',
    };
  }

  const timestamp = Number(timestampRaw);
  if (!Number.isFinite(timestamp)) {
    return { valid: false, reason: "malformed timestamp in ElevenLabs-Signature header" };
  }

  if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
    return {
      valid: false,
      reason: `signature timestamp outside ${toleranceSeconds}s tolerance — possible replay or severe clock skew`,
    };
  }

  const expectedHex = createHmac("sha256", secret)
    .update(`${timestampRaw}.${rawBody}`)
    .digest("hex");

  // Buffers must be compared with matching lengths before
  // timingSafeEqual — it throws (rather than returning false) on a
  // length mismatch, and a malformed/wrong-length provided signature is
  // exactly the case this function must handle without crashing.
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const providedBuf = Buffer.from(signatureHex, "hex");
  if (
    expectedBuf.length === 0 ||
    providedBuf.length !== expectedBuf.length ||
    !timingSafeEqual(expectedBuf, providedBuf)
  ) {
    return { valid: false, reason: "signature mismatch" };
  }

  return { valid: true };
}

// Trims before both the emptiness check and the returned value — same
// pattern as config.ts's getValidatedNonEmptyString and src/lib/
// supabase.ts's getRequiredEnv. Fails loudly and immediately at import
// time: a webhook route with no way to verify signatures must never
// silently start accepting unverified requests.
function getRequiredEnv(name: string): string {
  const value = process.env[name];
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") {
    throw new Error(
      `Invalid webhook configuration: ${name} is required and was not set. See .env.example.`
    );
  }
  return trimmed;
}

export const elevenLabsWebhookSecret = getRequiredEnv("ELEVENLABS_WEBHOOK_SECRET");
