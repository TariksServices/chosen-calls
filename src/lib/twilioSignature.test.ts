/**
 * Unit tests for src/lib/twilioSignature.ts — the X-Twilio-Signature
 * scheme (HMAC-SHA1 over URL + alphabetically-sorted params, base64),
 * pinned against a reference signature computed independently here so a
 * refactor that silently changes the signed payload construction fails.
 */

import { createHmac } from "node:crypto";
import { describe, it, expect } from "vitest";
import { verifyTwilioSignature } from "./twilioSignature";

const AUTH_TOKEN = "test-auth-token-0123456789abcdef";
const URL = "https://example.onrender.com/webhooks/twilio-frontdoor";

function sign(url: string, params: Record<string, string>, token: string): string {
  const payload =
    url +
    Object.keys(params)
      .sort()
      .map((k) => k + params[k])
      .join("");
  return createHmac("sha1", token).update(payload, "utf8").digest("base64");
}

const PARAMS = {
  CallSid: "CA0123",
  From: "+15555550142",
  To: "+14106508091",
  CallStatus: "ringing",
};

describe("verifyTwilioSignature", () => {
  it("accepts a correctly signed request", () => {
    const result = verifyTwilioSignature({
      signatureHeader: sign(URL, PARAMS, AUTH_TOKEN),
      url: URL,
      params: PARAMS,
      authToken: AUTH_TOKEN,
    });
    expect(result).toEqual({ valid: true });
  });

  it("sorts parameters by name when building the signed payload", () => {
    // Same params delivered in a different insertion order must verify —
    // the payload is order-independent because verification sorts keys.
    const shuffled: Record<string, string> = {
      To: PARAMS.To,
      CallStatus: PARAMS.CallStatus,
      From: PARAMS.From,
      CallSid: PARAMS.CallSid,
    };
    const result = verifyTwilioSignature({
      signatureHeader: sign(URL, PARAMS, AUTH_TOKEN),
      url: URL,
      params: shuffled,
      authToken: AUTH_TOKEN,
    });
    expect(result).toEqual({ valid: true });
  });

  it("rejects when the signature was made with a different auth token", () => {
    const result = verifyTwilioSignature({
      signatureHeader: sign(URL, PARAMS, "some-other-token"),
      url: URL,
      params: PARAMS,
      authToken: AUTH_TOKEN,
    });
    expect(result).toEqual({ valid: false, reason: "signature mismatch" });
  });

  it("rejects when any parameter value changed after signing", () => {
    const result = verifyTwilioSignature({
      signatureHeader: sign(URL, PARAMS, AUTH_TOKEN),
      url: URL,
      params: { ...PARAMS, To: "+19999999999" },
      authToken: AUTH_TOKEN,
    });
    expect(result).toEqual({ valid: false, reason: "signature mismatch" });
  });

  it("rejects when the URL differs from the signed one", () => {
    const result = verifyTwilioSignature({
      signatureHeader: sign(URL, PARAMS, AUTH_TOKEN),
      url: "https://evil.example.com/webhooks/twilio-frontdoor",
      params: PARAMS,
      authToken: AUTH_TOKEN,
    });
    expect(result).toEqual({ valid: false, reason: "signature mismatch" });
  });

  it("rejects a missing or blank signature header", () => {
    expect(
      verifyTwilioSignature({ signatureHeader: undefined, url: URL, params: PARAMS, authToken: AUTH_TOKEN })
    ).toEqual({ valid: false, reason: "missing signature header" });
    expect(
      verifyTwilioSignature({ signatureHeader: "   ", url: URL, params: PARAMS, authToken: AUTH_TOKEN })
    ).toEqual({ valid: false, reason: "missing signature header" });
  });

  it("rejects a garbage (non-base64 / wrong length) header without throwing", () => {
    const result = verifyTwilioSignature({
      signatureHeader: "!!!not-base64!!!",
      url: URL,
      params: PARAMS,
      authToken: AUTH_TOKEN,
    });
    expect(result).toEqual({ valid: false, reason: "signature mismatch" });
  });

  it("fails closed when the auth token is blank — never skips verification", () => {
    const result = verifyTwilioSignature({
      signatureHeader: sign(URL, PARAMS, AUTH_TOKEN),
      url: URL,
      params: PARAMS,
      authToken: "  ",
    });
    expect(result).toEqual({ valid: false, reason: "auth token not configured" });
  });
});
